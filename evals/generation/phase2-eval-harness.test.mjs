import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  EXTERNAL_MEDIA_MODES,
  PHASE2_LANES,
  aggregatePhase2Reports,
  compareGenerationReports,
  comparePhase2LaneBatches,
  computePercentile,
  createBlindEvalRubric,
  normalizePhase2Report,
  validatePhase2Matrix,
} from "./compare.mjs";

const matrixPath = new URL("./phase2-matrix.json", import.meta.url);
const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));

function makeReport(caseItem, overrides = {}) {
  const externalMediaMode = overrides.externalMediaMode ?? "off";
  const externalMedia = externalMediaMode === "on";
  return {
    measurementKind: "measured",
    artifact: "b".repeat(64),
    evidence: { artifactDigestHex: "b".repeat(64), verificationLevel: "gameplay_verified", promotable: true, assertions: [{ id: "full-loop", mandatory: true, passed: true }] },
    case: caseItem,
    caseId: caseItem.id,
    lane: caseItem.lane,
    split: caseItem.split,
    repeatIndex: overrides.repeatIndex ?? 1,
    status: overrides.status ?? "playable",
    externalMedia,
    externalMediaMode,
    stageTimingsMs: {
      directorPlanMs: 3,
      compileMs: 1200,
      replayVerifyMs: 4500,
      firstPlayableMs: 38000,
      fullCommitMs: 52000,
      humanAcceptanceMs: null,
      ...(overrides.stageTimingsMs ?? {}),
    },
    milestonesCompleted: {
      core_action: true,
      error_path: true,
      outcome: true,
      recovery: true,
      restart: true,
      ...(overrides.milestonesCompleted ?? {}),
    },
    phase1ZeroAgentEditRatio: overrides.phase1ZeroAgentEditRatio ?? 0.9,
    blindEvalRubric: overrides.blindEvalRubric ?? createBlindEvalRubric(),
  };
}

test("phase2-matrix.json satisfies >=12 cases, >=4 per lane, dev/holdout split per lane, and 5 milestones", () => {
  const check = validatePhase2Matrix(matrix);
  assert.equal(check.valid, true, check.errors.join("\n"));
  assert.ok(check.summary.totalCases >= 12);
  assert.equal(check.summary.totalCases, 15);
  for (const lane of PHASE2_LANES) {
    assert.ok(check.summary.byLane[lane].total >= 4, `Expected >=4 in ${lane}`);
    assert.ok(check.summary.byLane[lane].dev >= 1, `Expected dev cases in ${lane}`);
    assert.ok(check.summary.byLane[lane].holdout >= 1, `Expected holdout cases in ${lane}`);
  }
});

test("computePercentile and split-stage per-lane aggregation calculate exact p50/p90 without cross-lane pooling", () => {
  assert.equal(computePercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50), 50);
  assert.equal(computePercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 90), 90);
  assert.equal(computePercentile([], 50), null);

  // Synthesize full offline baseline: 15 cases x 3 repeats x 2 media modes = 90 reports
  const reports = [];
  for (const mode of EXTERNAL_MEDIA_MODES) {
    for (const item of matrix.cases) {
      for (let repeat = 1; repeat <= 3; repeat++) {
        const baseFirstPlayable =
          item.lane === "capability_composition"
            ? 32_000 + repeat * 8_000 // 40s, 48s, 56s -> p50=48s <=60s, p90=56s <=120s
            : item.lane === "hybrid_new_rules"
              ? 65_000 + repeat * 15_000 // 80s, 95s, 110s
              : 105_000 + repeat * 20_000; // 125s, 145s, 165s
        const mediaPenalty = mode === "on" ? 12_000 : 0;
        reports.push(
          makeReport(item, {
            repeatIndex: repeat,
            externalMediaMode: mode,
            stageTimingsMs: {
              directorPlanMs: 2 + repeat,
              compileMs: 900 + repeat * 100,
              replayVerifyMs: 4000 + repeat * 500,
              firstPlayableMs: baseFirstPlayable + mediaPenalty,
              fullCommitMs: baseFirstPlayable + mediaPenalty + 14_000,
              humanAcceptanceMs: null,
            },
            phase1ZeroAgentEditRatio: item.lane === "brand_new_rules" ? 0.8 : 0.92,
          }),
        );
      }
    }
  }

  const agg = aggregatePhase2Reports(reports);
  assert.equal(agg.valid, true);
  assert.equal(agg.totalReports, 90);
  assert.equal(agg.pooledAcrossLanesForbidden, true);
  assert.equal(agg.pooledAcrossExternalMediaModesForbidden, true);

  // Verify capability_composition (off) exact stats & SLO pass
  const compOff = agg.lanes.capability_composition.byExternalMediaMode.off;
  assert.equal(compOff.sampleCount, 15);
  assert.equal(compOff.uniqueCaseCount, 5);
  assert.equal(compOff.minRepeatsPerCase, 3);
  assert.equal(compOff.splitBreakdown.dev, 9);
  assert.equal(compOff.splitBreakdown.holdout, 6);
  assert.equal(compOff.timingsMs.firstPlayableMs.p50, 48_000);
  assert.equal(compOff.timingsMs.firstPlayableMs.p90, 56_000);
  assert.equal(compOff.timingsMs.fullCommitMs.p50, 62_000);
  assert.equal(compOff.stopLineChecks.latencySloApplied, true);
  assert.equal(compOff.stopLineChecks.latencySloPassed, false);
  assert.equal(compOff.stopLineChecks.phase1ZeroAgentBarPassed, false);
  assert.equal(agg.lanes.capability_composition.bySplit.holdout.off.stopLineChecks.latencySloPassed, true);
  // Machine SLO passing NEVER allows claiming human quality improvement!
  assert.equal(compOff.stopLineChecks.humanBlindEval.status, "awaiting_human_raters");
  assert.equal(compOff.stopLineChecks.humanBlindEval.qualityImprovementClaimAllowed, false);

  // Verify externalMediaMode="on" stays strictly isolated from "off"
  const compOn = agg.lanes.capability_composition.byExternalMediaMode.on;
  assert.equal(compOn.timingsMs.firstPlayableMs.p50, 60_000);
  assert.equal(compOn.timingsMs.firstPlayableMs.p90, 68_000);

  // Verify hybrid_new_rules and brand_new_rules report independently (latencySloApplied: false)
  const hybridOff = agg.lanes.hybrid_new_rules.byExternalMediaMode.off;
  const brandNewOff = agg.lanes.brand_new_rules.byExternalMediaMode.off;
  assert.equal(hybridOff.timingsMs.firstPlayableMs.p50, 95_000);
  assert.equal(hybridOff.stopLineChecks.latencySloApplied, false);
  assert.equal(brandNewOff.timingsMs.firstPlayableMs.p50, 145_000);
  assert.equal(brandNewOff.stopLineChecks.latencySloApplied, false);
});

test("enforces anti-mixing blockers, 5-milestone functional completeness, and human blind-eval anti-spoofing", () => {
  const compCase = matrix.cases.find((c) => c.lane === "capability_composition");
  const hybridCase = matrix.cases.find((c) => c.lane === "hybrid_new_rules");

  // 1. Mixed lanes blocked when single-lane mode is requested
  const mixedLaneAgg = aggregatePhase2Reports(
    [makeReport(compCase), makeReport(hybridCase)],
    { requireSingleLane: true },
  );
  assert.equal(mixedLaneAgg.valid, false);
  assert.ok(mixedLaneAgg.blockers.some((b) => b.code === "mixed_lanes_forbidden"));

  // 2. Mixed externalMediaMode blocked when single-mode is requested
  const mixedMediaAgg = aggregatePhase2Reports(
    [
      makeReport(compCase, { externalMediaMode: "off" }),
      makeReport(compCase, { externalMediaMode: "on" }),
    ],
    { requireSingleExternalMediaMode: true },
  );
  assert.equal(mixedMediaAgg.valid, false);
  assert.ok(mixedMediaAgg.blockers.some((b) => b.code === "mixed_external_media_mode_forbidden"));

  // 3. Conflicting externalMedia boolean vs externalMediaMode string MUST throw
  assert.throws(
    () => normalizePhase2Report({ ...makeReport(compCase), externalMedia: false, externalMediaMode: "on" }),
    /conflicts with externalMediaMode/,
  );

  // 4. Automated visual score masquerading as human preference MUST throw
  assert.throws(
    () => createBlindEvalRubric({ automatedScoreCannotSubstituteHumanPreference: false }),
    /never substitute human preference/,
  );
  assert.throws(
    () => createBlindEvalRubric({ automatedVisualScoreUsedAsPreference: true }),
    /masquerading as human preference/,
  );

  // 5. Playable report missing `error_path` or `restart` is NOT functionally complete!
  const shallowRun = makeReport(compCase, {
    status: "playable",
    milestonesCompleted: { error_path: false },
  });
  const shallowAgg = aggregatePhase2Reports([shallowRun]);
  const bucket = shallowAgg.lanes.capability_composition.byExternalMediaMode.off;
  assert.equal(bucket.playableCount, 1);
  assert.equal(bucket.functionalCompleteCount, 0);
  assert.equal(bucket.failureRate, 1);
  assert.equal(bucket.stopLineChecks.allPlayableFunctionallyComplete, false);

  // 6. Real completed human blind-eval unlocks qualityImprovementClaimAllowed ONLY when threshold & raters met
  const humanPassed = makeReport(compCase, {
    blindEvalRubric: createBlindEvalRubric({
      status: "completed",
      humanRaterCount: 5,
      blindWinOrTieRate: 0.8,
      ratings: Array.from({ length: 5 }, (_, i) => ({ raterId: "rater-" + i, blindedPairId: "pair-1", source: "human", verdict: i < 4 ? "after" : "before" })),
      humanVerdict: "after_preferred",
    }),
  });
  const humanAgg = aggregatePhase2Reports([humanPassed]);
  assert.equal(
    humanAgg.lanes.capability_composition.byExternalMediaMode.off.stopLineChecks.humanBlindEval
      .qualityImprovementClaimAllowed,
    false,
  );

  // 7. Pairwise comparator blocks cross-lane reports & externalMediaMode mismatch
  const basePair = {
    sourceHead: "a".repeat(40),
    sourceDirty: false,
    model: "test-model",
    effort: "xhigh",
    directionHash: null,
    externalMedia: false,
    externalMediaMode: "off",
    maxRepairRounds: 2,
    timeoutMinutes: 12,
    start: { engine: "three-3d", skeleton: "blank", lookPreset: "stylized-cel" },
    status: "playable",
    repairs: 0,
    elapsedMs: 42_000,
    milestones: [{ event: "turn_settled", elapsedMs: 41_500 }],
    artifact: "b".repeat(64),
    evidence: {
      artifactDigestHex: "b".repeat(64),
      verificationLevel: "gameplay_verified",
      promotable: true,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "main",
      gameplayMode: "generic-interactive",
      environments: [
        { viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720, browserName: "chromium", browserVersion: "153", renderMode: "hardware" },
      ],
      assertions: [{ id: "input", viewportId: "desktop", passed: true, mandatory: true }],
      durationMs: 200,
    },
  };
  const crossLaneCmp = compareGenerationReports(
    { ...basePair, case: compCase, lane: "capability_composition" },
    { ...basePair, effort: "medium", case: compCase, lane: "hybrid_new_rules" },
  );
  assert.equal(crossLaneCmp.comparable, false);
  assert.ok(crossLaneCmp.blockers.some((b) => b.code === "lane_not_equal"));

  // 8. Batch comparison computes exact lane-scoped deltas without mixing media modes
  const beforeBatch = [makeReport(compCase, { stageTimingsMs: { firstPlayableMs: 75_000, fullCommitMs: 92_000 } })];
  const afterBatch = [makeReport(compCase, { stageTimingsMs: { firstPlayableMs: 45_000, fullCommitMs: 58_000 } })];
  const batchCmp = comparePhase2LaneBatches(beforeBatch, afterBatch);
  assert.equal(batchCmp.valid, true);
  assert.equal(batchCmp.laneComparisons.capability_composition.off.firstPlayableP50DeltaMs, -30_000);
  assert.equal(batchCmp.laneComparisons.capability_composition.off.fullCommitP50DeltaMs, -34_000);
  assert.equal(batchCmp.laneComparisons.capability_composition.off.qualityImprovementClaimAllowed, false);
  assert.equal(batchCmp.laneComparisons.capability_composition.on.comparable, false);

  // 9. Batch comparison blocks comparing dev-only before against holdout-only after
  const holdoutCompCase = matrix.cases.find((c) => c.lane === "capability_composition" && c.split === "holdout");
  const devVsHoldoutCmp = comparePhase2LaneBatches(
    [makeReport(compCase)],
    [makeReport(holdoutCompCase)],
  );
  assert.equal(devVsHoldoutCmp.valid, false);
  assert.ok(devVsHoldoutCmp.blockers.some((b) => b.code === "split_mismatch_forbidden"));
  assert.equal(devVsHoldoutCmp.laneComparisons.capability_composition.off.comparable, false);
});

test("rejects duplicate repeats, forged matrix identities, missing measurements and partial comparisons", () => {
  const dev = matrix.cases.find((c) => c.lane === "capability_composition" && c.split === "dev");
  const other = matrix.cases.find((c) => c.lane === dev.lane && c.split === "dev" && c.id !== dev.id);
  const report = makeReport(dev);
  const duplicated = aggregatePhase2Reports([report, report, report]);
  assert.equal(duplicated.valid, false);
  assert.ok(duplicated.blockers.some((b) => b.code === "duplicate_repeat"));
  assert.equal(duplicated.lanes.capability_composition.bySplit.dev.off.stopLineChecks.latencySloPassed, false);
  assert.throws(() => normalizePhase2Report({ ...report, lane: "hybrid_new_rules" }), /identity|matrix/);
  assert.throws(() => normalizePhase2Report({ ...report, repeatIndex: 0 }), /repeatIndex/);
  assert.throws(() => normalizePhase2Report({ ...report, stageTimingsMs: { firstPlayableMs: 20, fullCommitMs: 10 } }), /First playable/);
  const estimated = normalizePhase2Report({ ...report, measurementKind: "synthetic" });
  assert.equal(estimated.functionalComplete, false);
  const unbound = normalizePhase2Report({ ...report, artifact: "c".repeat(64) });
  assert.equal(unbound.functionalComplete, false);
  const missingTimings = aggregatePhase2Reports([{ ...report, stageTimingsMs: {} }]);
  assert.equal(missingTimings.lanes.capability_composition.bySplit.dev.off.stopLineChecks.latencySloPassed, false);
  const mismatch = comparePhase2LaneBatches([report], [makeReport(other)]);
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.laneComparisons.capability_composition.off.comparable, false);
  assert.throws(() => createBlindEvalRubric({ status: "completed", humanRaterCount: 3, blindWinOrTieRate: 1 }), /human ratings/);
  assert.throws(() => aggregatePhase2Reports([report], { thresholds: { minBlindWinOrTieRate: NaN } }), /thresholds/);
});

test("run.mjs --plan-only reads phase2-matrix.json and tags lane & externalMediaMode cleanly without touching model", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pm-p2-matrix-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const dir = path.join(repo, "evals", "generation");
  mkdirSync(dir, { recursive: true });
  copyFileSync(new URL("./run.mjs", import.meta.url), path.join(dir, "run.mjs"));
  copyFileSync(matrixPath, path.join(dir, "phase2-matrix.json"));
  copyFileSync(new URL("./phase2-eval-harness.mjs", import.meta.url), path.join(dir, "phase2-eval-harness.mjs"));

  const git = (...args) => {
    const proc = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout.trim();
  };
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "Phase2Matrix");
  const head = git("rev-parse", "HEAD");

  const runPlan = (caseId, ...extra) =>
    spawnSync(
      process.execPath,
      [
        path.join(dir, "run.mjs"),
        "--plan-only",
        "--cases-file",
        path.join(dir, "phase2-matrix.json"),
        "--case",
        caseId,
        "--expect-source-head",
        head,
        ...extra,
      ],
      { cwd: root, encoding: "utf8" },
    );

  const compOffProc = runPlan("p2-comp-coastal-kart", "--external-media", "off");
  assert.equal(compOffProc.status, 0, compOffProc.stderr);
  const compOff = JSON.parse(compOffProc.stdout);
  assert.equal(compOff.providerInvoked, false);
  assert.equal(compOff.lane, "capability_composition");
  assert.equal(compOff.split, "dev");
  assert.equal(compOff.externalMedia, false);
  assert.equal(compOff.externalMediaMode, "off");

  const hybridOnProc = runPlan("p2-hyb-foldlight-island", "--external-media", "on");
  assert.equal(hybridOnProc.status, 0, hybridOnProc.stderr);
  const hybridOn = JSON.parse(hybridOnProc.stdout);
  assert.equal(hybridOn.lane, "hybrid_new_rules");
  assert.equal(hybridOn.externalMedia, true);
  assert.equal(hybridOn.externalMediaMode, "on");
  assert.notEqual(hybridOn.inputHash, compOff.inputHash);

  const badMediaProc = runPlan("p2-new-evidence-desk", "--external-media", "maybe");
  assert.notEqual(badMediaProc.status, 0);
  assert.match(badMediaProc.stderr, /--external-media must be "off" or "on"/);
});
