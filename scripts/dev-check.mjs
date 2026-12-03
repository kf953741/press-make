// Local opt-in planner; intentionally independent of package installation and CI.
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const full = [
  ["pnpm", "build"],
  ["pnpm", "typecheck"],
  ["pnpm", "test"],
];
// This is local feedback, NOT an affected-test proof or a release gate. Add only
// exact paths with a named regression. Shared audit/runtime/config stays full.
const lanes = new Map([
  ["evals/generation/run.mjs", "generation-run"],
  ["evals/generation/run-measurement.test.mjs", "generation-run"],
  ["evals/generation/compare.mjs", "generation-compare"],
  ["evals/generation/compare.test.ts", "generation-compare"],
  ["scripts/dev-check.mjs", "dev-check"],
  ["scripts/dev-check.test.mjs", "dev-check"],
  ["packages/studio-host/src/deploy/cloudflare-pages.ts", "cloudflare-adapter"],
  ["packages/studio-host/src/deploy/deploy.test.ts", "cloudflare-adapter"],
]);
const focused = new Map([
  ["generation-run", [
    ["node", "--check", "evals/generation/run.mjs"],
    ["node", "--test", "evals/generation/run-measurement.test.mjs"],
  ]],
  ["generation-compare", [["pnpm", "exec", "vitest", "run", "evals/generation/compare.test.ts"]]],
  ["dev-check", [["node", "--test", "scripts/dev-check.test.mjs"]]],
  ["cloudflare-adapter", [[
    "pnpm", "exec", "vitest", "run", "packages/studio-host/src/deploy/deploy.test.ts",
  ]]],
]);

const splitNul = (text) => text ? text.replace(/\0$/, "").split("\0") : [];
const git = (cwd, ...args) => {
  const proc = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(proc.stderr.trim() || "Git could not safely resolve the requested comparison.");
  return proc.stdout;
};
const diffFlags = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--find-renames", "--find-copies", "--name-status", "-z"];
const safePath = (name) => typeof name === "string" && name.length > 0 &&
  !/^[\/]|[\\\x00-\x1f\x7f\ufffd]/u.test(name) &&
  name.split("/").every((segment) => segment && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");

function readDiff(stdout, layer) {
  const values = splitNul(stdout);
  const changes = [];
  for (let index = 0; index < values.length;) {
    const status = values[index++];
    const count = /^[RC]/.test(status) ? 2 : 1;
    if (!/^[ACDMRTUXB](?:\d+)?$/.test(status) || values.length - index < count) {
      throw new Error("Git returned ambiguous change data.");
    }
    const paths = values.slice(index, index + count);
    index += count;
    changes.push({ layer, status, paths });
  }
  return changes;
}

function makePlan(cwd, base) {
  const root = git(cwd, "rev-parse", "--show-toplevel").replace(/\n$/, "");
  const resolvedBase = git(root, "rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const head = git(root, "rev-parse", "--verify", "HEAD^{commit}").trim();
  if (![resolvedBase, head].every((sha) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))) {
    throw new Error("Git did not resolve an unambiguous commit.");
  }
  const plan = { schemaVersion: 1, status: "none", base: resolvedBase, head, mergeBase: null, changes: [], reasons: [], commands: [] };
  const fallback = (reason) => {
    plan.status = "full";
    if (!plan.reasons.includes(reason)) plan.reasons.push(reason);
    plan.commands = full;
    return plan;
  };
  try {
    const bases = git(root, "merge-base", "--all", resolvedBase, head).trim().split(/\s+/);
    if (bases.length !== 1 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(bases[0])) {
      return { root, plan: fallback("No unique merge-base; focused scope is unsafe.") };
    }
    plan.mergeBase = bases[0];
    const indexFlags = splitNul(git(root, "ls-files", "-v", "-z", "--"));
    if (indexFlags.some((entry) => /^[a-zS] /.test(entry))) {
      fallback("Git index has assume-unchanged or skip-worktree paths; diff may omit inputs.");
    }
    plan.changes = [
      ...readDiff(git(root, "diff", ...diffFlags, plan.mergeBase, head, "--"), "committed"),
      ...readDiff(git(root, "diff", ...diffFlags, "--cached", head, "--"), "staged"),
      ...readDiff(git(root, "diff", ...diffFlags, "--"), "unstaged"),
      ...splitNul(git(root, "ls-files", "--others", "--exclude-standard", "-z", "--")).map((name) => ({ layer: "untracked", status: "?", paths: [name] })),
    ];
  } catch {
    return { root, plan: fallback("Git could not confirm a unique merge-base and all change layers.") };
  }
  const known = new Set();
  for (const { status, paths } of plan.changes) {
    if (paths.some((name) => !safePath(name))) {
      fallback("Unsupported or ambiguous path spelling.");
      continue;
    }
    if (status !== "M") {
      fallback("Structural change, rename, untracked file, or unresolved diff.");
      continue;
    }
    const name = paths[0];
    const lane = lanes.get(name);
    if (!lane) {
      fallback("Changed path is outside the focused allowlist.");
      continue;
    }
    // Validate leaf shape without following symlink ancestors or escaping the worktree.
    let current = root;
    try {
      const segments = name.split("/");
      for (const [index, segment] of segments.entries()) {
        current = path.join(current, segment);
        const stat = lstatSync(current);
        if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
          throw new Error("not a normal file under the checkout");
        }
      }
    } catch {
      fallback("Allowlisted input is not a normal tracked worktree path.");
      continue;
    }
    known.add(lane);
  }
  if (plan.status !== "full" && known.size) {
    plan.status = "focused";
    plan.commands = [...known].sort().flatMap((lane) => focused.get(lane));
  }
  return { root, plan };
}

function main() {
  const { values } = parseArgs({ options: {
    base: { type: "string" }, plan: { type: "boolean" }, apply: { type: "boolean" }, "allow-full": { type: "boolean" },
  } });
  if (!values.base || values.base.trim() !== values.base || values.base.startsWith("-") ||
      Boolean(values.plan) === Boolean(values.apply) || (values["allow-full"] && !values.apply)) {
    throw new Error("Usage: node scripts/dev-check.mjs --base <commit> (--plan | --apply [--allow-full])");
  }
  const { root, plan } = makePlan(process.cwd(), values.base);
  console.log(JSON.stringify(plan, null, 2));
  if (!values.apply || plan.status === "none") return;
  if (plan.status === "full" && !values["allow-full"]) {
    throw new Error("Full checks required; nothing ran. Re-run with --apply --allow-full to opt in.");
  }
  for (const [program, ...args] of plan.commands) {
    const isWindowsPnpm = process.platform === "win32" && program === "pnpm";
    const resolvedProgram = program === "node" ? process.execPath : isWindowsPnpm ? "pnpm.cmd" : program;
    const proc = spawnSync(resolvedProgram, args, {
      cwd: root,
      stdio: "inherit",
      ...(isWindowsPnpm ? { shell: true } : {}),
    });
    if (proc.error) throw proc.error;
    if (proc.status !== 0) {
      process.exitCode = proc.status ?? 1;
      return;
    }
  }
}

try { main(); }
catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
