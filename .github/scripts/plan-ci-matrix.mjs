import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PLATFORM_LINUX_X64 = Object.freeze({
  label: "Linux x64",
  os: "ubuntu-latest",
  platform: "linux",
});

export const PLATFORM_WINDOWS_X64 = Object.freeze({
  label: "Windows x64",
  os: "windows-latest",
  platform: "windows",
});

export const PLATFORM_MACOS_ARM64 = Object.freeze({
  label: "macOS arm64",
  os: "macos-latest",
  platform: "macos",
});

export const PLATFORM_WINDOWS_ARM64 = Object.freeze({
  label: "Windows arm64",
  os: "windows-11-arm",
  platform: "windows",
});

export const PLATFORM_SHARDS = Object.freeze([
  { shard: "host-core", script: "test:ci:host-core" },
  { shard: "playtest-core", script: "test:ci:playtest-core" },
  { shard: "workbench-cli", script: "test:ci:workbench-cli" },
]);

export const HEAVY_WEBGL_SHARDS = Object.freeze([
  { shard: "host-templates", script: "test:ci:host-templates" },
  { shard: "host-warehouse", script: "test:ci:host-warehouse" },
  { shard: "playtest-pilots", script: "test:ci:playtest-pilots" },
]);

export const ALL_SHARD_DEFS = Object.freeze([
  ...PLATFORM_SHARDS,
  ...HEAVY_WEBGL_SHARDS,
]);

const SHARD_SCRIPT_MAP = new Map(ALL_SHARD_DEFS.map((entry) => [entry.shard, entry.script]));

const PILOT_TEMPLATE_NAMES = new Set([
  "harbor-post-pilot",
  "clockwork-puzzle-pilot",
  "gate-rush",
  "skyward-drift",
  "sunlit-cove",
  "blank",
]);

const PLAYTEST_PILOT_TEST_FILES = new Set([
  "packages/playtest/src/original-3d-pilots.test.ts",
  "packages/playtest/src/local-rule-puzzle-playable.test.ts",
  "packages/playtest/src/starter-art-recipe-playable.test.ts",
  "packages/playtest/src/harbor-post-playable.test.ts",
  "packages/playtest/src/original-stage-second-sentence.test.ts",
  "packages/playtest/src/cloud-mobile-play-shell.test.ts",
  "packages/playtest/src/f1-gates.browser.test.ts",
  "packages/playtest/src/creator-chat-boundary.browser.test.ts",
  "packages/playtest/src/f1-actor.browser.test.ts",
  "packages/playtest/src/f1-audio.browser.test.ts",
  "packages/playtest/src/f1-first-playable.browser.test.ts",
  "packages/playtest/src/creator-chat-display.browser.test.ts",
]);

const HOST_WAREHOUSE_TEST_FILES = new Set([
  "packages/studio-host/src/m9-toy-warehouse-night-race.test.ts",
  "packages/studio-host/src/session/phase1-e2e-real.test.ts",
  "packages/studio-host/src/curated-3d-art-recipe.test.ts",
]);

const ROOT_FULL_CI_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "tsconfig.json",
  "vitest.config.ts",
]);

const DOCS_ONLY_ROOT_FILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  "LICENSE",
  "NOTICE",
  "CHANGELOG",
  "AUTHORS",
  "CODEOWNERS",
  ".github/CODEOWNERS",
]);

const TIER_RANK = Object.freeze({
  "docs-only": 1,
  "light-unit": 2,
  targeted: 3,
  full: 4,
});

export function normalizeChangedPath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function isSkillOrAgentGuideMarkdown(file) {
  if (file === "packages/game-sdk/AGENT_GUIDE.md") return true;
  if (/^packages\/(?:engines\/)?[^/]+\/skills\//.test(file)) return true;
  return false;
}

function isFullCiTriggerPath(file) {
  if (ROOT_FULL_CI_FILES.has(file)) return true;
  if (file.startsWith(".github/workflows/") || file.startsWith(".github/scripts/")) return true;
  if (file.startsWith(".github/") && !/\.(md|mdx)$/i.test(file) && file !== ".github/CODEOWNERS") {
    return true;
  }
  if (
    file.startsWith("apps/desktop/") ||
    file.startsWith("packages/core/") ||
    file.startsWith("packages/protocol/") ||
    file.startsWith("packages/three-runtime/") ||
    file.startsWith("packages/game-sdk/") ||
    file.startsWith("packages/engines/godot-4/scripts/") ||
    file.startsWith("packages/engines/godot-4/native/")
  ) {
    return true;
  }
  return false;
}

function isDocsOnlyPath(file) {
  if (DOCS_ONLY_ROOT_FILES.has(file)) return true;
  if (file.startsWith("docs/") || file.startsWith("brand/")) return true;
  if (/\.(md|mdx)$/i.test(file) && !isSkillOrAgentGuideMarkdown(file)) return true;
  return false;
}

function isLightUnitPath(file) {
  if (file.startsWith("apps/workbench/src/media/")) return true;
  if (file.startsWith("apps/workbench/src/rail-templates-craft/covers/")) return true;
  if (file.startsWith("apps/workbench/src/i18n")) return true;
  if (/\.css$/i.test(file)) return true;
  return false;
}

export function classifyChangedFile(rawPath) {
  const file = normalizeChangedPath(rawPath);
  if (!file) {
    return { tier: "full", shards: ALL_SHARD_DEFS.map((s) => s.shard), reason: "empty path" };
  }

  if (isFullCiTriggerPath(file)) {
    return {
      tier: "full",
      shards: ALL_SHARD_DEFS.map((s) => s.shard),
      reason: `core/packaging/ci path (${file})`,
    };
  }

  if (isDocsOnlyPath(file)) {
    return { tier: "docs-only", shards: [], reason: `docs/brand metadata (${file})` };
  }

  if (isLightUnitPath(file)) {
    return { tier: "light-unit", shards: [], reason: `static media/copy/css (${file})` };
  }

  if (file.startsWith("apps/workbench/")) {
    return { tier: "targeted", shards: ["workbench-cli"], reason: `workbench (${file})` };
  }

  const templateMatch = /^packages\/engines\/(?:three-3d|phaser-2d|godot-4)\/templates\/([^/]+)\//.exec(file);
  if (templateMatch) {
    const templateName = templateMatch[1];
    const shards = ["host-templates"];
    if (templateName === "toy-warehouse-night-race") {
      shards.push("host-warehouse");
    }
    if (PILOT_TEMPLATE_NAMES.has(templateName) || templateName.includes("pilot")) {
      shards.push("playtest-pilots");
    }
    return { tier: "targeted", shards, reason: `engine template ${templateName} (${file})` };
  }

  if (file === "packages/engines/wave3-template-projections.test.ts") {
    return { tier: "targeted", shards: ["workbench-cli"], reason: `template projection test (${file})` };
  }

  if (
    file === "packages/engines/m9-preview-bridge.test.ts" ||
    /^packages\/engines\/[^/]+\/skills\//.test(file)
  ) {
    return { tier: "targeted", shards: [], reason: `engine unit/skill check (${file})` };
  }

  if (file.startsWith("packages/engines/")) {
    return {
      tier: "targeted",
      shards: ["host-core", "host-templates", "playtest-core"],
      reason: `engine adapter/core (${file})`,
    };
  }

  if (file.startsWith("packages/playtest/")) {
    if (file.startsWith("packages/playtest/src/workbench-")) {
      return { tier: "targeted", shards: ["workbench-cli"], reason: `playtest workbench spec (${file})` };
    }
    if (PLAYTEST_PILOT_TEST_FILES.has(file)) {
      return { tier: "targeted", shards: ["playtest-pilots"], reason: `playtest pilot spec (${file})` };
    }
    return { tier: "targeted", shards: ["playtest-core"], reason: `playtest core (${file})` };
  }

  if (file.startsWith("packages/studio-host/")) {
    if (file === "packages/studio-host/src/m9-templates.test.ts") {
      return { tier: "targeted", shards: ["host-templates"], reason: `studio-host template spec (${file})` };
    }
    if (HOST_WAREHOUSE_TEST_FILES.has(file)) {
      return { tier: "targeted", shards: ["host-warehouse"], reason: `studio-host warehouse spec (${file})` };
    }
    return { tier: "targeted", shards: ["host-core"], reason: `studio-host (${file})` };
  }

  if (file.startsWith("apps/pressmake-cloud/") || file.startsWith("packages/cloud-contract/")) {
    return { tier: "targeted", shards: [], reason: `cloud/contract unit (${file})` };
  }

  if (file.startsWith("packages/agent/") || file.startsWith("cli/") || file.startsWith("evals/")) {
    return { tier: "targeted", shards: ["workbench-cli"], reason: `agent/cli/evals (${file})` };
  }

  if (file.startsWith("scripts/")) {
    return { tier: "targeted", shards: [], reason: `repo script (${file})` };
  }

  return {
    tier: "full",
    shards: ALL_SHARD_DEFS.map((s) => s.shard),
    reason: `unclassified path fallback (${file})`,
  };
}

function buildFullMatrix({ incMac, incWinArm64, reason, changedFiles }) {
  const platforms = [];
  if (incMac) platforms.push({ ...PLATFORM_MACOS_ARM64 });
  platforms.push({ ...PLATFORM_WINDOWS_X64 });
  if (incWinArm64) platforms.push({ ...PLATFORM_WINDOWS_ARM64 });

  const browserShards = [
    ...platforms.flatMap((p) => {
      const shardsForPlatform = p.platform === "macos"
        ? ALL_SHARD_DEFS
        : PLATFORM_SHARDS;
      return shardsForPlatform.map((s) => ({ ...p, ...s }));
    }),
    ...HEAVY_WEBGL_SHARDS.map((s) => ({
      ...PLATFORM_LINUX_X64,
      ...s,
    })),
  ];

  return {
    tier: "full",
    reason,
    changedFilesCount: changedFiles ? changedFiles.length : null,
    changedFiles,
    run_unit_and_typecheck: true,
    run_browser_gates: true,
    run_package_and_smoke: true,
    platforms,
    browser_shards: browserShards,
  };
}

export function planCiMatrix({
  eventName = "",
  ref = "",
  inputs = {},
  changedFiles = null,
} = {}) {
  const isDispatch = eventName === "workflow_dispatch";
  const fullCiInput = Boolean(inputs.full_ci);
  const runAllInput = Boolean(inputs.run_all_platforms);
  const incMacInput = Boolean(inputs.include_macos);
  const incWinArm64Input = Boolean(inputs.include_win_arm64);

  const isReleaseTag =
    ref.startsWith("refs/tags/v") ||
    ref.startsWith("refs/tags/mac") ||
    ref.startsWith("refs/tags/win-arm64");

  const incMac =
    ref.startsWith("refs/tags/v") ||
    ref.startsWith("refs/tags/mac") ||
    (isDispatch && (runAllInput || incMacInput));

  const incWinArm64 =
    ref.startsWith("refs/tags/v") ||
    ref.startsWith("refs/tags/win-arm64") ||
    (isDispatch && (runAllInput || incWinArm64Input));

  const normalizedFiles = Array.isArray(changedFiles)
    ? Array.from(new Set(changedFiles.map(normalizeChangedPath).filter(Boolean)))
    : null;

  if (isReleaseTag) {
    return buildFullMatrix({
      incMac,
      incWinArm64,
      reason: `release tag (${ref})`,
      changedFiles: normalizedFiles,
    });
  }

  if (isDispatch && (fullCiInput || runAllInput || incMacInput || incWinArm64Input)) {
    const flags = [
      fullCiInput && "full_ci",
      runAllInput && "run_all_platforms",
      incMacInput && "include_macos",
      incWinArm64Input && "include_win_arm64",
    ].filter(Boolean);
    return buildFullMatrix({
      incMac,
      incWinArm64,
      reason: `workflow_dispatch (${flags.join(", ")})`,
      changedFiles: normalizedFiles,
    });
  }

  if (!normalizedFiles || normalizedFiles.length === 0) {
    return buildFullMatrix({
      incMac,
      incWinArm64,
      reason: normalizedFiles === null
        ? "changed files unavailable (safe fallback to full CI)"
        : "empty changed file list (safe fallback to full CI)",
      changedFiles: normalizedFiles,
    });
  }

  let highestTier = "docs-only";
  const shardSet = new Set();
  const fullReasons = [];
  const tierReasons = [];

  for (const file of normalizedFiles) {
    const result = classifyChangedFile(file);
    if (TIER_RANK[result.tier] > TIER_RANK[highestTier]) {
      highestTier = result.tier;
    }
    for (const shard of result.shards) {
      shardSet.add(shard);
    }
    if (result.tier === "full") {
      fullReasons.push(result.reason);
    } else if (tierReasons.length < 4) {
      tierReasons.push(result.reason);
    }
  }

  if (highestTier === "full") {
    return buildFullMatrix({
      incMac,
      incWinArm64,
      reason: fullReasons.slice(0, 3).join("; "),
      changedFiles: normalizedFiles,
    });
  }

  if (highestTier === "docs-only") {
    return {
      tier: "docs-only",
      reason: `Tier 1 docs/brand only (${normalizedFiles.length} file${normalizedFiles.length === 1 ? "" : "s"})`,
      changedFilesCount: normalizedFiles.length,
      changedFiles: normalizedFiles,
      run_unit_and_typecheck: false,
      run_browser_gates: false,
      run_package_and_smoke: false,
      platforms: [],
      browser_shards: [],
    };
  }

  const fastPlatforms = [{ ...PLATFORM_LINUX_X64 }];

  if (highestTier === "light-unit") {
    return {
      tier: "light-unit",
      reason: `Tier 2 static media/copy/css only (${normalizedFiles.length} file${normalizedFiles.length === 1 ? "" : "s"})`,
      changedFilesCount: normalizedFiles.length,
      changedFiles: normalizedFiles,
      run_unit_and_typecheck: true,
      run_browser_gates: false,
      run_package_and_smoke: false,
      platforms: fastPlatforms,
      browser_shards: [],
    };
  }

  // Tier 3: targeted
  const orderedShards = ALL_SHARD_DEFS
    .filter((def) => shardSet.has(def.shard))
    .map((def) => ({
      ...PLATFORM_LINUX_X64,
      shard: def.shard,
      script: SHARD_SCRIPT_MAP.get(def.shard),
    }));

  const shardListLabel = orderedShards.length > 0
    ? orderedShards.map((s) => s.shard).join(", ")
    : "none (unit/typecheck only)";

  return {
    tier: "targeted",
    reason: `Tier 3 targeted (${normalizedFiles.length} file${normalizedFiles.length === 1 ? "" : "s"}; shards: ${shardListLabel})`,
    changedFilesCount: normalizedFiles.length,
    changedFiles: normalizedFiles,
    run_unit_and_typecheck: true,
    run_browser_gates: orderedShards.length > 0,
    run_package_and_smoke: false,
    platforms: fastPlatforms,
    browser_shards: orderedShards,
  };
}

function runGit(args, cwd) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitExists(sha, cwd) {
  if (!sha || /^0+$/.test(sha)) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function detectChangedFilesFromGit({
  eventName = "",
  baseSha = "",
  headSha = "",
  beforeSha = "",
  afterSha = "",
  ref = "",
  cwd = process.cwd(),
} = {}) {
  try {
    if (eventName === "pull_request") {
      if (!baseSha || !headSha) return null;
      if (!commitExists(baseSha, cwd) || !commitExists(headSha, cwd)) {
        try {
          runGit(["fetch", "--no-tags", "origin", baseSha, headSha], cwd);
        } catch {
          return null;
        }
      }
      if (!commitExists(baseSha, cwd) || !commitExists(headSha, cwd)) return null;
      const out = runGit(["diff", "--no-renames", "--name-only", `${baseSha}...${headSha}`], cwd);
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }

    if (eventName === "push") {
      if (ref.startsWith("refs/tags/")) return null;
      if (!beforeSha || /^0+$/.test(beforeSha) || !afterSha) return null;
      if (!commitExists(beforeSha, cwd) || !commitExists(afterSha, cwd)) return null;
      const out = runGit(["diff", "--no-renames", "--name-only", `${beforeSha}..${afterSha}`], cwd);
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }

    if (eventName === "workflow_dispatch") {
      if (ref === "refs/heads/main") {
        if (!commitExists("HEAD^", cwd)) return null;
        const out = runGit(["diff", "--no-renames", "--name-only", "HEAD^..HEAD"], cwd);
        return out ? out.split(/\r?\n/).filter(Boolean) : [];
      }
      if (!commitExists("origin/main", cwd)) {
        try {
          runGit(["fetch", "--no-tags", "origin", "main"], cwd);
        } catch {
          return null;
        }
      }
      if (!commitExists("origin/main", cwd)) return null;
      const out = runGit(["diff", "--no-renames", "--name-only", "origin/main...HEAD"], cwd);
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }

    return null;
  } catch {
    return null;
  }
}

export function formatStepSummaryMarkdown(plan) {
  const lines = [
    "### CI Smart Pruning Plan",
    "",
    `- **Tier**: \`${plan.tier}\``,
    `- **Reason**: ${plan.reason}`,
    `- **Changed files**: ${plan.changedFilesCount === null ? "unavailable (fallback)" : plan.changedFilesCount}`,
    `- **Build, Typecheck & Unit**: ${plan.run_unit_and_typecheck ? plan.platforms.map((p) => p.label).join(", ") : "skipped"}`,
    `- **Browser Gates**: ${plan.run_browser_gates ? plan.browser_shards.map((s) => `${s.label} · ${s.shard}`).join(", ") : "skipped"}`,
    `- **Desktop Package & Smoke**: ${plan.run_package_and_smoke ? plan.platforms.map((p) => p.label).join(", ") : "skipped"}`,
  ];
  if (Array.isArray(plan.changedFiles) && plan.changedFiles.length > 0) {
    lines.push("", "<details><summary>Changed files</summary>", "");
    for (const f of plan.changedFiles.slice(0, 100)) {
      lines.push(`- \`${f}\``);
    }
    if (plan.changedFiles.length > 100) {
      lines.push(`- ...and ${plan.changedFiles.length - 100} more`);
    }
    lines.push("", "</details>");
  }
  return `${lines.join("\n")}\n`;
}

function parseBoolEnv(val) {
  return String(val ?? "").toLowerCase() === "true";
}

function main() {
  const args = process.argv.slice(2);
  let filesArg = null;
  let printJson = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--files" && args[i + 1]) {
      filesArg = args[i + 1].split(",").map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (args[i] === "--json") {
      printJson = true;
    }
  }

  const eventName = process.env.EVENT_NAME || "";
  const ref = process.env.GITHUB_REF_STR || "";
  const inputs = {
    full_ci: parseBoolEnv(process.env.FULL_CI),
    run_all_platforms: parseBoolEnv(process.env.RUN_ALL),
    include_macos: parseBoolEnv(process.env.INC_MAC),
    include_win_arm64: parseBoolEnv(process.env.INC_WIN_ARM64),
  };

  let changedFiles = filesArg;
  if (changedFiles === null && process.env.CHANGED_FILES_JSON) {
    try {
      const parsed = JSON.parse(process.env.CHANGED_FILES_JSON);
      changedFiles = Array.isArray(parsed) ? parsed : null;
    } catch {
      changedFiles = null;
    }
  }
  if (changedFiles === null && eventName) {
    changedFiles = detectChangedFilesFromGit({
      eventName,
      baseSha: process.env.BASE_SHA || "",
      headSha: process.env.HEAD_SHA || "",
      beforeSha: process.env.BEFORE_SHA || "",
      afterSha: process.env.AFTER_SHA || "",
      ref,
      cwd: process.cwd(),
    });
  }

  const plan = planCiMatrix({ eventName, ref, inputs, changedFiles });

  if (process.env.GITHUB_OUTPUT) {
    const safeReason = String(plan.reason).replace(/[\r\n]+/g, " ");
    const out = [
      `tier=${plan.tier}`,
      `reason=${safeReason}`,
      `run_unit_and_typecheck=${String(plan.run_unit_and_typecheck)}`,
      `run_browser_gates=${String(plan.run_browser_gates)}`,
      `run_package_and_smoke=${String(plan.run_package_and_smoke)}`,
      `platforms=${JSON.stringify(plan.platforms)}`,
      `browser_shards=${JSON.stringify(plan.browser_shards)}`,
      "",
    ].join("\n");
    appendFileSync(process.env.GITHUB_OUTPUT, out);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatStepSummaryMarkdown(plan));
  }

  if (printJson || !process.env.GITHUB_OUTPUT) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
