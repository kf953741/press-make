import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareGenerationReports, formatGenerationComparison } from "./compare.mjs";

type Report = Record<string, any>;
const caseItem = {
  id: "brass-test",
  prompt: "Create a mechanical dial.",
  watchFor: "Undo restores the mechanism.",
  family: "puzzle",
  split: "holdout",
  options: { a: 1, b: [2, 3] },
};
const report = (effort = "xhigh", elapsedMs = 8645): Report => ({
  sourceHead: "a".repeat(40),
  sourceDirty: false,
  case: structuredClone(caseItem),
  model: "test-model",
  effort,
  directionHash: null,
  externalMedia: false,
  maxRepairRounds: 2,
  timeoutMinutes: 15,
  start: { engine: "three-3d", skeleton: "blank", lookPreset: "stylized-cel" },
  status: "playable",
  repairs: 0,
  elapsedMs,
  milestones: [
    { event: "turn_started", elapsedMs: 20 },
    { event: "build_finished", elapsedMs: elapsedMs - 2000 },
    { event: "playtest_finished", elapsedMs: elapsedMs - 130 },
  ],
  artifact: "b".repeat(64),
  evidence: {
    artifactDigestHex: "b".repeat(64), verificationLevel: "gameplay_verified", promotable: true,
    testSuiteVersion: "1", seed: 42, startSceneId: "main", gameplayMode: "generic-interactive",
    experienceProbe: { action: "turn dial" },
    environments: [
      { viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720, browserName: "chromium", browserVersion: "153", renderMode: "hardware" },
      { viewportId: "mobile", viewportWidth: 390, viewportHeight: 844, browserName: "chromium", browserVersion: "153", renderMode: "hardware" },
    ],
    assertions: [
      { id: "input", viewportId: "desktop", passed: true, mandatory: true },
      { id: "input", viewportId: "mobile", passed: true, mandatory: true },
    ],
    durationMs: 100,
  },
  usage: { provider: "test-provider", modelId: "test-model" },
});
const canon = (v: any): string => JSON.stringify(v, (_, item) =>
  !item || typeof item !== "object" || Array.isArray(item)
    ? item : Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function stamp(r: Report) {
  r.caseHash = sha(canon(r.case));
  r.promptHash = sha(r.case.prompt);
  const keys = ["sourceHead", "sourceDirty", "model", "effort", "externalMedia", "maxRepairRounds",
    "timeoutMinutes", "directionHash", "caseHash", "promptHash"];
  if (Object.hasOwn(r, "creationFlow")) keys.push("creationFlow");
  r.inputHash = sha(canon(Object.fromEntries(keys.map(k => [k, r[k]]))));
}
const codes = (out: ReturnType<typeof compareGenerationReports>) => out.blockers.map(x => x.code);

describe("native generation report comparator", () => {
  it("validates flow-bound input hashes and refuses changed submission strategies", () => {
    const a = { ...report(), creationFlow: "fast-first-playable", submittedPromptHash: "c".repeat(64) };
    const b = { ...report("medium", 4590), creationFlow: "fast-first-playable", submittedPromptHash: "c".repeat(64) };
    stamp(a); stamp(b);
    expect(compareGenerationReports(a, b).comparable).toBe(true);
    b.creationFlow = "prepare-original"; stamp(b);
    expect(codes(compareGenerationReports(a, b))).toContain("creation_flow_not_equal");
    b.creationFlow = a.creationFlow; b.submittedPromptHash = "d".repeat(64); stamp(b);
    expect(codes(compareGenerationReports(a, b))).toContain("submitted_prompt_not_equal");
  });
  it("matches equivalent frozen case objects independently of key order; compares matched elapsed scopes, repairs and proof", () => {
    const a = report(), b = report("medium", 4590);
    b.case = Object.fromEntries(Object.entries(b.case).reverse());
    b.evidence.environments.reverse();
    b.evidence.assertions.reverse();
    b.evidence.environments[0].gameplayCanvasSize = { widthPx: 424, heightPx: 780 };
    b.repairs = 1;
    b.evidence.experienceProbe.action = "rotate dial";
    const result = compareGenerationReports(a, b);
    expect(result).toMatchObject({ inputsMatched: true, comparable: true, repairDelta: 1, timingComparison: {
      metric: "reportFinishedMs", beforeMs: 8645, afterMs: 4590, afterMinusBeforeMs: -4055,
    } });
    expect(result.uncertainty.join(" ")).toContain("experience probes differ");
    expect(formatGenerationComparison(result)).toContain("upper bound on playable commit time");
    expect(formatGenerationComparison(result)).toContain("4.590 s");
  });

  it("uses two observed commit milestones; never subtracts a commit milestone from end-to-end report time", () => {
    const a = report(), b = report("medium", 4590);
    a.milestones.push({ event: "turn_committed", elapsedMs: 8580 });
    expect(compareGenerationReports(a, b).timingComparison?.metric).toBe("reportFinishedMs");
    b.milestones.push({ event: "turn_committed", elapsedMs: 4500 });
    expect(compareGenerationReports(a, b).timingComparison).toMatchObject({
      metric: "playableCommitEventMs", beforeMs: 8580, afterMs: 4500, afterMinusBeforeMs: -4080,
    });
  });

  it.each([
    ["source_head_not_equal", (b: Report) => { b.sourceHead = "b".repeat(40); }],
    ["source_not_confirmed_clean", (b: Report) => { delete b.sourceDirty; }],
    ["source_not_confirmed_clean", (b: Report) => { b.sourceDirty = true; }],
    ["frozen_case_not_equal", (b: Report) => { b.case.prompt += " "; }],
    ["frozen_case_not_equal", (b: Report) => { b.case.watchFor += " and score"; }],
    ["frozen_case_not_equal", (b: Report) => { b.case.options.b.reverse(); }],
    ["direction_not_equal", (b: Report) => { b.directionHash = "b".repeat(64); }],
    ["model_not_equal", (b: Report) => { b.model = "another"; }],
    ["model_not_equal", (b: Report) => { b.usage.modelId = "instead"; }],
    ["provider_not_equal", (b: Report) => { b.usage.provider = "other"; }],
    ["media_not_equal", (b: Report) => { b.externalMedia = true; }],
    ["repair_budget_not_equal", (b: Report) => { b.maxRepairRounds = 1; }],
    ["timeout_not_equal", (b: Report) => { b.timeoutMinutes = 30; }],
    ["start_profile_not_equal", (b: Report) => { b.start.lookPreset = "standard-pbr"; }],
    ["preflight_not_equal", (b: Report) => { b.preflight = { mode: "changed" }; }],
    ["effort_not_varied", (b: Report) => { b.effort = "xhigh"; }],
  ])("blocks deltas on input mismatch: %s", (expected, change) => {
    const a = report(), b = report("medium", 4590);
    change(b);
    const r = compareGenerationReports(a, b);
    expect(codes(r)).toContain(expected);
    expect(r).toMatchObject({ inputsMatched: false, comparable: false, timingComparison: null, repairDelta: null });
    expect(formatGenerationComparison(r)).toContain("No reasoning-effort timing delta");
  });

  it.each([
    ["timed out", (b: Report) => { b.status = "timeout"; }],
    ["planned only", (b: Report) => { b.status = "plan-only"; }],
    ["failed", (b: Report) => { b.status = "failed"; }],
    ["wrong artifact", (b: Report) => { b.artifact = "c".repeat(64); }],
    ["smoke rather than gameplay", (b: Report) => { b.evidence.verificationLevel = "smoke_only"; }],
    ["missing assertion result", (b: Report) => { delete b.evidence.assertions[0].passed; }],
    ["duplicated mandatory evidence", (b: Report) => { b.evidence.assertions.push(b.evidence.assertions[0]); }],
    ["invalid milestone order", (b: Report) => { b.milestones.reverse(); }],
  ])("retains raw status without inventing a successful endpoint: %s", (_reason, change) => {
    const b = report("medium", 4590);
    change(b);
    const r = compareGenerationReports(report(), b);
    expect(codes(r)).toContain("playable_endpoint_unavailable");
    expect(r).toMatchObject({ inputsMatched: true, comparable: false, timingComparison: null });
    expect(r.after.timing.reportFinishedMs).toBe(4590);
  });

  it("blocks differing seed or mismatched mandatory gate IDs even when both claim playable", () => {
    const a = report(), bs = report("medium", 4590), bi = report("medium", 4590);
    bs.evidence.seed = 21;
    bi.evidence.assertions[0].id = "only_boot";
    for (const b of [bs, bi]) {
      const r = compareGenerationReports(a, b);
      expect(codes(r)).toContain("playtest_context_not_equal");
      expect(r.timingComparison).toBeNull();
    }
  });

  it("verifies additive fingerprints without requiring intentional differing input hashes to be equal", () => {
    const a = report(), b = report("medium", 4590);
    stamp(a); stamp(b);
    expect(a.caseHash).toBe(b.caseHash);
    expect(a.inputHash).not.toBe(b.inputHash);
    expect(compareGenerationReports(a, b).comparable).toBe(true);
    expect(compareGenerationReports(a, report("medium", 4590)).comparable).toBe(true);
    b.inputHash = "d".repeat(64);
    expect(codes(compareGenerationReports(a, b))).toContain("report_provenance_inconsistent");
    stamp(b);
    b.promptHash = "d".repeat(64);
    expect(codes(compareGenerationReports(a, b))).toContain("effective_prompt_not_equal");
    expect(codes(compareGenerationReports(a, b))).toContain("report_provenance_inconsistent");
  });

  it("CLI emits deterministic JSON and readable scope, with no report/path mutation", () => {
    const dir = mkdtempSync(join(tmpdir(), "pressmake-effort-"));
    try {
      const a = join(dir, "a.json"), b = join(dir, "b.json");
      const before = JSON.stringify(report()), after = JSON.stringify(report("medium", 4590));
      writeFileSync(a, before); writeFileSync(b, after);
      const script = fileURLToPath(new URL("./compare.mjs", import.meta.url));
      const run = (...opts: string[]) => execFileSync(process.execPath, [script, "--before", a, "--after", b, ...opts], { encoding: "utf8" });
      expect(run("--json")).toBe(run("--json"));
      expect(JSON.parse(run("--json")).timingComparison.afterMinusBeforeMs).toBe(-4055);
      expect(run()).toContain("not an exact time-to-seal measurement");
      expect(readFileSync(a, "utf8")).toBe(before);
      expect(readFileSync(b, "utf8")).toBe(after);

      // Native runtime emits turn_settled; comparator must recognize it as playableCommitEventMs.
      const settledBefore = report();
      settledBefore.milestones.push({ event: "turn_settled", elapsedMs: 8580 });
      const settledAfter = report("medium", 4590);
      settledAfter.milestones.push({ event: "turn_settled", elapsedMs: 4500 });
      const settledCmp = compareGenerationReports(settledBefore, settledAfter);
      expect(settledCmp.comparable).toBe(true);
      expect(settledCmp.before.timing.playableCommitEventMs).toBe(8580);
      expect(settledCmp.after.timing.playableCommitEventMs).toBe(4500);
      expect(settledCmp.timingComparison).toMatchObject({ metric: "playableCommitEventMs", afterMinusBeforeMs: -4080 });
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
