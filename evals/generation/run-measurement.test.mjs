import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const brief = { id: "fixture", prompt: "做个小解谜。", watchFor: "check" };
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pressmake-eval-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const dir = path.join(repo, "evals", "generation");
  mkdirSync(dir, { recursive: true });
  copyFileSync(new URL("./run.mjs", import.meta.url), path.join(dir, "run.mjs"));
  writeFileSync(path.join(dir, "cases.json"), JSON.stringify([brief]));
  const git = (...args) => {
    const proc = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout.trim();
  };
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
  const head = git("rev-parse", "HEAD");
  const run = (...args) => spawnSync(process.execPath, [path.join(dir, "run.mjs"), "--plan-only", ...args], { cwd: root, encoding: "utf8" });
  return { root, repo, head, run, plan: (...args) => run("--case", brief.id, "--expect-source-head", head, ...args) };
}
function unpack(proc) {
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}

test("isolated unbuilt checkout plans effectively submitted prompt with repeatable identities and no output", (t) => {
  const { root, plan, head } = fixture(t);
  const out = path.join(root, "should-not-exist");
  const file = path.join(root, "direction.txt");
  writeFileSync(file, "   使用暖色灯光。 \n");
  const a = unpack(plan("--out", out, "--direction", file));
  const b = unpack(plan("--direction", file));
  const medium = unpack(plan("--direction", file, "--effort", "medium"));
  assert.deepEqual(a, b);
  assert.equal(a.status, "plan-only");
  assert.equal(a.providerInvoked, false);
  assert.equal(a.case, brief.id);
  assert.equal(a.sourceHead, head);
  assert.equal(a.sourceDirty, false);
  assert.equal(a.effort, "xhigh");
  assert.equal(a.model, "gpt-6.2-sol");
  assert.equal(a.timeoutMinutes, 12);
  assert.equal(a.promptHash, sha(brief.prompt + "\n\n制作指导\n使用暖色灯光。"));
  assert.equal(a.directionHash, sha("使用暖色灯光。"));
  assert.equal(a.caseHash, sha(JSON.stringify(brief)));
  assert.equal(medium.promptHash, a.promptHash);
  assert.notEqual(medium.inputHash, a.inputHash);
  assert.equal(unpack(plan()).promptHash, sha(brief.prompt));
  assert.ok(!existsSync(out));
  assert.ok(!JSON.stringify(a).includes(brief.prompt));
});
test("rejects unverified checkout and invalid case, model, effort, timeout, or direction before app imports", (t) => {
  const { root, repo, plan, run } = fixture(t);
  const cases = path.join(root, "duplicate.json");
  const direction = path.join(root, "direction.txt");
  writeFileSync(cases, JSON.stringify([brief, brief]));
  writeFileSync(direction, "  ");
  for (const [proc, pattern] of [
    [run("--case", brief.id), /requires --expect-source-head/],
    [plan("--cases-file", cases), /unique id/],
    [plan("--model", "gpt fake"), /model ID/],
    [plan("--effort", "fast"), /--effort must be/],
    [plan("--timeout-minutes", "61"), /timeout-minutes 1\.\.60/],
    [plan("--direction", direction), /nonempty UTF-8/],
  ]) {
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr, pattern);
    assert.equal(proc.stdout, "");
  }
  writeFileSync(path.join(repo, "dirty-file"), "uncommitted");
  assert.match(plan().stderr, /requires a clean checkout/);
});

test("enforces model, effort, direction, and empty expect-source-head validation in live mode too", (t) => {
  const { root, repo } = fixture(t);
  const runLive = (...args) => spawnSync(
    process.execPath,
    [path.join(repo, "evals", "generation", "run.mjs"), "--case", brief.id, "--out", path.join(root, "out-never-created"), ...args],
    { cwd: root, encoding: "utf8" },
  );
  const emptyDir = path.join(root, "empty-dir.txt");
  writeFileSync(emptyDir, "   \n");
  for (const [proc, pattern] of [
    [runLive("--model", " gpt-6.2-sol "), /model ID/],
    [runLive("--effort", "fast"), /--effort must be/],
    [runLive("--direction", emptyDir), /nonempty UTF-8/],
    [runLive("--expect-source-head", ""), /must not be empty/],
  ]) {
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr, pattern);
    assert.ok(!existsSync(path.join(root, "out-never-created")));
  }
});
