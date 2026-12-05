import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("./dev-check.mjs", import.meta.url));
const runner = "evals/generation/run.mjs";
const comparator = "evals/generation/compare.mjs";
const lockfile = "pnpm-lock.yaml";
const providerAdapter = "packages/studio-host/src/deploy/cloudflare-pages.ts";
const sharedAudit = "packages/studio-host/src/deploy/audit.ts";
function makeRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pressmake-dev-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const proc = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout.trim();
  };
  mkdirSync(path.join(root, "evals/generation"), { recursive: true });
  mkdirSync(path.join(root, "packages/studio-host/src/deploy"), { recursive: true });
  for (const [f, contents] of [[runner, "// runner\n"], [comparator, "// comparator\n"], [lockfile, "LOCK\n"],
    [providerAdapter, "// provider-specific logic\n"], [sharedAudit, "// shared release audit\n"]]) {
    writeFileSync(path.join(root, f), contents);
  }
  git("init", "-q");
  git("config", "user.name", "Planner Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "Initial");
  const head = git("rev-parse", "HEAD");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
  const plan = (...args) => {
    const result = run("--base", head, "--plan", ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, git, run, plan, head, edit: (name) => appendFileSync(path.join(root, name), "// changed\n") };
}

test("clean gets no plan; three change layers retain all focused checks through root Vitest", (t) => {
  const { git, edit, plan } = makeRepo(t);
  assert.equal(plan().status, "none");
  edit(comparator); git("add", "."); git("commit", "-qm", "Comparator");
  edit(runner); git("add", ".");
  edit(comparator);
  const result = plan();
  assert.equal(result.status, "focused");
  assert.deepEqual(result.changes.map(({ layer }) => layer), ["committed", "staged", "unstaged"]);
  assert.equal(result.commands.length, 3);
  assert.ok(result.commands.some((c) => c.join(" ") === "pnpm exec vitest run evals/generation/compare.test.ts"));
  assert.ok(result.commands.some((c) => c.join(" ") === "node --test evals/generation/run-measurement.test.mjs"));
});

test("direct provider edit gets real local tests; a simultaneous shared-audit edit upgrades to full", (t) => {
  const { edit, plan } = makeRepo(t);
  edit(providerAdapter);
  const targeted = plan();
  assert.equal(targeted.status, "focused");
  assert.deepEqual(targeted.commands, [["pnpm", "exec", "vitest", "run", "packages/studio-host/src/deploy/deploy.test.ts"]]);
  edit(sharedAudit);
  assert.equal(plan().status, "full");
});

test("lockfile and unusual untracked path require full without auto-running it", (t) => {
  const { edit, plan, run, head, root } = makeRepo(t);
  edit(lockfile);
  const unusualPath = process.platform === "win32" ? "unknown module (draft).ts" : "unknown module\nline.ts";
  writeFileSync(path.join(root, unusualPath), "");
  const result = plan();
  assert.equal(result.status, "full");
  assert.ok(result.changes.some((c) => c.layer === "untracked" && c.paths[0] === unusualPath));
  const applied = run("--base", head, "--apply");
  assert.notEqual(applied.status, 0);
  assert.match(applied.stderr, /nothing ran/);
});

test("rename and a Git index that suppresses modifications require full", (t) => {
  const { git, plan } = makeRepo(t);
  git("mv", runner, "evals/generation/renamed.mjs");
  const renamed = plan();
  assert.equal(renamed.status, "full");
  assert.ok(renamed.changes.some((c) => c.status.startsWith("R") && c.paths.length === 2));
  git("reset", "--hard", "HEAD");
  git("update-index", "--assume-unchanged", runner);
  const hidden = plan();
  assert.equal(hidden.status, "full");
  assert.ok(hidden.reasons.some((reason) => reason.includes("assume-unchanged")));
});

test("resolves diverged base via merge-base; invalid base is rejected", (t) => {
  const { git, run, head, edit } = makeRepo(t);
  git("checkout", "-qb", "other");
  edit(lockfile); git("add", "."); git("commit", "-qm", "Unrelated base-side change");
  const base = git("rev-parse", "HEAD");
  git("checkout", "--detach", head);
  edit(runner); git("add", "."); git("commit", "-qm", "Benchmark change");
  const proc = run("--base", base, "--plan");
  assert.equal(proc.status, 0, proc.stderr);
  const result = JSON.parse(proc.stdout);
  assert.equal(result.mergeBase, head);
  assert.equal(result.status, "focused");
  assert.notEqual(run("--base", "not-a-ref", "--plan").status, 0);
});
