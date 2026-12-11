import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyChangedFile,
  detectChangedFilesFromGit,
  formatStepSummaryMarkdown,
  planCiMatrix,
} from "./plan-ci-matrix.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("plan-ci-matrix", () => {
  it("Tier 1: skips all build, browser, and package jobs for pure docs/brand/metadata changes", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      ref: "refs/pull/42/merge",
      changedFiles: [
        "README.md",
        "README.zh-CN.md",
        "docs/ARCHITECTURE-MVP.md",
        "docs/images/showcase-en.jpg",
        "brand/pressmake-icon.svg",
        "LICENSE",
        "NOTICE",
        ".gitignore",
      ],
    });

    expect(plan.tier).toBe("docs-only");
    expect(plan.run_unit_and_typecheck).toBe(false);
    expect(plan.run_browser_gates).toBe(false);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([]);
    expect(plan.browser_shards).toEqual([]);
  });

  it("does not misclassify runtime SKILL.md or AGENT_GUIDE.md as docs-only", () => {
    const skillPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/agent/skills/game-ui-frontend/SKILL.md"],
    });
    expect(skillPlan.tier).toBe("targeted");
    expect(skillPlan.run_unit_and_typecheck).toBe(true);
    expect(skillPlan.browser_shards.map((s) => s.shard)).toEqual(["workbench-cli"]);

    const engineSkillPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/engines/three-3d/skills/three-3d-creator/SKILL.md"],
    });
    expect(engineSkillPlan.tier).toBe("targeted");
    expect(engineSkillPlan.run_unit_and_typecheck).toBe(true);
    expect(engineSkillPlan.browser_shards).toEqual([]);

    const sdkGuidePlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/game-sdk/AGENT_GUIDE.md"],
    });
    expect(sdkGuidePlan.tier).toBe("full");
  });

  it("Tier 2: runs only fast Linux Build/Unit for static media, covers, i18n, and css changes", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: [
        "apps/workbench/src/rail-templates-craft/covers/tpl-toy-warehouse-night-race.webp",
        "apps/workbench/src/rail-templates-craft/covers/tpl-reedlight-post.webp",
        "apps/workbench/src/media/home-hero-cove.jpg",
        "apps/workbench/src/i18n.ts",
        "apps/workbench/src/styles.css",
        "README.md",
      ],
    });

    expect(plan.tier).toBe("light-unit");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(false);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([{ label: "Linux x64", os: "ubuntu-latest", platform: "linux" }]);
    expect(plan.browser_shards).toEqual([]);
  });

  it("Tier 3: runs only Build/Unit + workbench-cli when only apps/workbench code changes", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["apps/workbench/src/home-lobby.ts", "apps/workbench/src/partials/home-lobby.html"],
    });

    expect(plan.tier).toBe("targeted");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(true);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([{ label: "Linux x64", os: "ubuntu-latest", platform: "linux" }]);
    expect(plan.browser_shards).toEqual([
      {
        label: "Linux x64",
        os: "ubuntu-latest",
        platform: "linux",
        shard: "workbench-cli",
        script: "test:ci:workbench-cli",
      },
    ]);
  });

  it("Tier 3: prunes template changes accurately (catalog vs warehouse vs pilot)", () => {
    const catalogTemplate = planCiMatrix({
      eventName: "pull_request",
      changedFiles: [
        "packages/engines/three-3d/templates/unbound-nightline/src/main.ts",
        "packages/engines/phaser-2d/templates/cozy-garden/src/game/sim.ts",
      ],
    });
    expect(catalogTemplate.tier).toBe("targeted");
    expect(catalogTemplate.browser_shards.map((s) => s.shard)).toEqual(["host-templates"]);
    expect(catalogTemplate.run_package_and_smoke).toBe(false);

    const warehouseTemplate = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/engines/three-3d/templates/toy-warehouse-night-race/src/main.ts"],
    });
    expect(warehouseTemplate.tier).toBe("targeted");
    expect(warehouseTemplate.browser_shards.map((s) => s.shard)).toEqual([
      "host-templates",
      "host-warehouse",
    ]);

    const pilotTemplate = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/engines/three-3d/templates/harbor-post-pilot/src/main.ts"],
    });
    expect(pilotTemplate.tier).toBe("targeted");
    expect(pilotTemplate.browser_shards.map((s) => s.shard)).toEqual([
      "host-templates",
      "playtest-pilots",
    ]);
  });

  it("Tier 3: routes playtest, studio-host, cloud, agent, and cli changes to minimal shards", () => {
    const playtestPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/playtest/src/runner.ts"],
    });
    expect(playtestPlan.tier).toBe("targeted");
    expect(playtestPlan.browser_shards.map((s) => s.shard)).toEqual(["playtest-core"]);

    const hostPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/studio-host/src/host.ts"],
    });
    expect(hostPlan.tier).toBe("targeted");
    expect(hostPlan.browser_shards.map((s) => s.shard)).toEqual(["host-core"]);

    const cloudPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["apps/pressmake-cloud/src/index.ts", "packages/cloud-contract/src/index.ts"],
    });
    expect(cloudPlan.tier).toBe("targeted");
    expect(cloudPlan.run_unit_and_typecheck).toBe(true);
    expect(cloudPlan.run_browser_gates).toBe(false);
    expect(cloudPlan.browser_shards).toEqual([]);

    const agentCliPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/agent/src/tools.ts", "cli/src/index.ts"],
    });
    expect(agentCliPlan.tier).toBe("targeted");
    expect(agentCliPlan.browser_shards.map((s) => s.shard)).toEqual(["workbench-cli"]);
  });

  it("applies smart pruning on push to main as well (e.g. merged cover PR)", () => {
    const pushCoverPlan = planCiMatrix({
      eventName: "push",
      ref: "refs/heads/main",
      changedFiles: ["apps/workbench/src/rail-templates-craft/covers/tpl-reedlight-post.webp"],
    });
    expect(pushCoverPlan.tier).toBe("light-unit");
    expect(pushCoverPlan.run_unit_and_typecheck).toBe(true);
    expect(pushCoverPlan.run_browser_gates).toBe(false);
    expect(pushCoverPlan.run_package_and_smoke).toBe(false);
  });

  it.each([
    "apps/desktop/src/main.ts",
    "packages/core/src/index.ts",
    "packages/protocol/src/index.ts",
    "packages/three-runtime/src/index.ts",
    "packages/game-sdk/src/index.ts",
    "package.json",
    "pnpm-lock.yaml",
    ".github/workflows/ci.yml",
    ".github/scripts/plan-ci-matrix.mjs",
    "unknown-new-dir/file.ts",
  ])("Tier 4: triggers full 9/9 CI when %s changes", (criticalFile) => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["README.md", criticalFile],
    });

    expect(plan.tier).toBe("full");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(true);
    expect(plan.run_package_and_smoke).toBe(true);
    expect(plan.platforms).toEqual([{ label: "Windows x64", os: "windows-latest", platform: "windows" }]);
    expect(plan.browser_shards).toHaveLength(6);
  });

  it("Tier 4: triggers full CI on workflow_dispatch full_ci=true, release tags, and missing diff fallback", () => {
    const manualFull = planCiMatrix({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      inputs: { full_ci: true },
      changedFiles: ["README.md"],
    });
    expect(manualFull.tier).toBe("full");
    expect(manualFull.browser_shards).toHaveLength(6);
    expect(manualFull.run_package_and_smoke).toBe(true);

    const allPlatforms = planCiMatrix({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      inputs: { run_all_platforms: true },
      changedFiles: ["README.md"],
    });
    expect(allPlatforms.tier).toBe("full");
    expect(allPlatforms.platforms.map((p) => p.label)).toEqual([
      "macOS arm64",
      "Windows x64",
      "Windows arm64",
    ]);

    const releaseTag = planCiMatrix({
      eventName: "push",
      ref: "refs/tags/v0.2.0",
      changedFiles: null,
    });
    expect(releaseTag.tier).toBe("full");
    expect(releaseTag.platforms.map((p) => p.label)).toEqual([
      "macOS arm64",
      "Windows x64",
      "Windows arm64",
    ]);

    const diffFailed = planCiMatrix({
      eventName: "pull_request",
      ref: "refs/pull/99/merge",
      changedFiles: null,
    });
    expect(diffFailed.tier).toBe("full");
    expect(diffFailed.run_package_and_smoke).toBe(true);
    expect(diffFailed.browser_shards).toHaveLength(6);

    const emptyDiffFallback = planCiMatrix({
      eventName: "pull_request",
      changedFiles: [],
    });
    expect(emptyDiffFallback.tier).toBe("full");
  });

  it("detects changed files via git for pull_request and push, and falls back safely on invalid SHAs", () => {
    const repo = makeTempDir("pm-ci-plan-");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

    mkdirSync(path.join(repo, "docs"), { recursive: true });
    mkdirSync(path.join(repo, "apps/workbench/src/media"), { recursive: true });
    writeFileSync(path.join(repo, "README.md"), "init\n");
    git("init", "-q");
    git("config", "user.name", "CI Test");
    git("config", "user.email", "ci@example.test");
    git("config", "commit.gpgsign", "false");
    git("add", ".");
    git("commit", "-qm", "initial");
    const baseSha = git("rev-parse", "HEAD");

    git("checkout", "-qb", "feature/cover");
    writeFileSync(path.join(repo, "apps/workbench/src/media/cover.webp"), "webp");
    git("add", ".");
    git("commit", "-qm", "update cover");
    const headSha = git("rev-parse", "HEAD");

    const prFiles = detectChangedFilesFromGit({
      eventName: "pull_request",
      baseSha,
      headSha,
      cwd: repo,
    });
    expect(prFiles).toEqual(["apps/workbench/src/media/cover.webp"]);

    const pushFiles = detectChangedFilesFromGit({
      eventName: "push",
      beforeSha: baseSha,
      afterSha: headSha,
      ref: "refs/heads/main",
      cwd: repo,
    });
    expect(pushFiles).toEqual(["apps/workbench/src/media/cover.webp"]);

    const zeroBefore = detectChangedFilesFromGit({
      eventName: "push",
      beforeSha: "0000000000000000000000000000000000000000",
      afterSha: headSha,
      ref: "refs/heads/main",
      cwd: repo,
    });
    expect(zeroBefore).toBeNull();

    const missingCommit = detectChangedFilesFromGit({
      eventName: "pull_request",
      baseSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      headSha,
      cwd: repo,
    });
    expect(missingCommit).toBeNull();
  });

  it("writes expected GitHub Actions outputs and step summary when executed as CLI", () => {
    const tmp = makeTempDir("pm-ci-cli-");
    const outputFile = path.join(tmp, "github_output.txt");
    const summaryFile = path.join(tmp, "github_summary.md");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");

    const scriptPath = path.resolve(".github/scripts/plan-ci-matrix.mjs");
    const proc = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        EVENT_NAME: "pull_request",
        GITHUB_REF_STR: "refs/pull/12/merge",
        CHANGED_FILES_JSON: JSON.stringify([
          "apps/workbench/src/rail-templates-craft/covers/tpl-unbound-nightline.webp",
        ]),
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    expect(proc.status).toBe(0);

    const out = readFileSync(outputFile, "utf8");
    expect(out).toContain("tier=light-unit\n");
    expect(out).toContain("run_unit_and_typecheck=true\n");
    expect(out).toContain("run_browser_gates=false\n");
    expect(out).toContain("run_package_and_smoke=false\n");
    expect(out).toContain('platforms=[{"label":"Linux x64","os":"ubuntu-latest","platform":"linux"}]\n');
    expect(out).toContain("browser_shards=[]\n");

    const summary = readFileSync(summaryFile, "utf8");
    expect(summary).toContain("CI Smart Pruning Plan");
    expect(summary).toContain("`light-unit`");
  });

  it("normalizes Windows-style separators in paths and formats markdown summary", () => {
    expect(classifyChangedFile(".\\docs\\README.md").tier).toBe("docs-only");
    const summary = formatStepSummaryMarkdown(
      planCiMatrix({ eventName: "pull_request", changedFiles: ["docs/README.md"] }),
    );
    expect(summary).toContain("`docs-only`");
    expect(summary).toContain("skipped");
  });
});
