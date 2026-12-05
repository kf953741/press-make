// Deterministic Phase 2 three-lane cross-genre evaluation harness & anti-mixing aggregator.
// Zero LLM or network calls. Strictly separates machine timings from human blind preference.

export const PHASE2_LANES = Object.freeze([
  "capability_composition",
  "hybrid_new_rules",
  "brand_new_rules",
]);

export const EXTERNAL_MEDIA_MODES = Object.freeze(["off", "on"]);

export const REQUIRED_MILESTONES = Object.freeze([
  "core_action",
  "error_path",
  "outcome",
  "recovery",
  "restart",
]);

export const DEFAULT_PRE_REGISTERED_THRESHOLDS = Object.freeze({
  capabilityCompositionFirstPlayableP50Ms: 60_000,
  capabilityCompositionFirstPlayableP90Ms: 120_000,
  minPhase1ZeroAgentEditRatio: 0.8,
  minHumanRatersPerPair: 3,
  minBlindWinOrTieRate: 0.6,
});

const LANE_SET = new Set(PHASE2_LANES);
const MEDIA_MODE_SET = new Set(EXTERNAL_MEDIA_MODES);
const SPLIT_SET = new Set(["dev", "holdout"]);
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonblank = (v) => typeof v === "string" && v.trim().length > 0;
const nonNegFinite = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Constructs a pre-registered blind evaluation rubric record.
 * Enforces the hard Phase 2 architectural rule: automated visual/craft scores can NEVER
 * be substituted for real human preference judgments.
 */
export function createBlindEvalRubric(overrides = {}) {
  const base = {
    schemaVersion: 1,
    status: "awaiting_human_raters",
    automatedScoreCannotSubstituteHumanPreference: true,
    dimensions: ["visual_preference", "gameplay_comprehension", "willingness_to_replay"],
    minHumanRatersPerPair: DEFAULT_PRE_REGISTERED_THRESHOLDS.minHumanRatersPerPair,
    minBlindWinOrTieRate: DEFAULT_PRE_REGISTERED_THRESHOLDS.minBlindWinOrTieRate,
    humanRaterCount: 0,
    blindWinOrTieRate: null,
    humanVerdict: null,
    ...overrides,
  };
  if (base.automatedScoreCannotSubstituteHumanPreference !== true) {
    throw new Error("blindEvalRubric invariant violated: automated scores can never substitute human preference.");
  }
  if (base.status === "completed") {
    if (!Number.isInteger(base.humanRaterCount) || base.humanRaterCount <= 0) {
      throw new Error("Completed blindEvalRubric requires positive integer humanRaterCount.");
    }
    if (typeof base.blindWinOrTieRate !== "number" || !Number.isFinite(base.blindWinOrTieRate) ||
        base.blindWinOrTieRate < 0 || base.blindWinOrTieRate > 1) {
      throw new Error("Completed blindEvalRubric requires blindWinOrTieRate in [0, 1].");
    }
  }
  if (base.automatedVisualScoreUsedAsPreference === true) {
    throw new Error("Refusing blindEvalRubric: automated visual score masquerading as human preference.");
  }
  return base;
}

/**
 * Extracts cases array from either a raw array (`cases.json`) or a structured matrix (`phase2-matrix.json`).
 */
export function extractCasesArray(rawJson) {
  if (Array.isArray(rawJson)) return rawJson;
  if (isRecord(rawJson) && Array.isArray(rawJson.cases)) return rawJson.cases;
  return null;
}

/**
 * Validates the frozen Phase 2 three-lane cross-genre matrix against blueprint Section 6 stop lines:
 * - >= 12 distinct cases total
 * - >= 4 distinct cases in EACH of the 3 lanes (capability_composition, hybrid_new_rules, brand_new_rules)
 * - Every lane contains both `dev` and `holdout` splits
 * - Every case declares all 5 mandatory gameplay milestones and >= 3 required repeats
 */
export function validatePhase2Matrix(matrix) {
  const errors = [];
  const cases = extractCasesArray(matrix);
  if (!cases) {
    return { valid: false, errors: ["Matrix must contain a cases array."], summary: null };
  }

  const seenIds = new Set();
  const byLane = {
    capability_composition: { total: 0, dev: 0, holdout: 0, ids: [] },
    hybrid_new_rules: { total: 0, dev: 0, holdout: 0, ids: [] },
    brand_new_rules: { total: 0, dev: 0, holdout: 0, ids: [] },
  };

  for (let i = 0; i < cases.length; i++) {
    const item = cases[i];
    if (!isRecord(item)) {
      errors.push(`Case at index ${i} must be an object.`);
      continue;
    }
    if (!nonblank(item.id)) {
      errors.push(`Case at index ${i} is missing a non-empty id.`);
      continue;
    }
    if (seenIds.has(item.id)) {
      errors.push(`Duplicate case id "${item.id}".`);
    }
    seenIds.add(item.id);

    if (!LANE_SET.has(item.lane)) {
      errors.push(`Case "${item.id}" has invalid lane "${String(item.lane)}".`);
    }
    if (!SPLIT_SET.has(item.split)) {
      errors.push(`Case "${item.id}" has invalid split "${String(item.split)}".`);
    }
    if (!nonblank(item.prompt) || !nonblank(item.watchFor)) {
      errors.push(`Case "${item.id}" requires non-empty prompt and watchFor.`);
    }
    if (!Number.isInteger(item.repeatsRequired) || item.repeatsRequired < 3) {
      errors.push(`Case "${item.id}" must require at least 3 repeats (got ${String(item.repeatsRequired)}).`);
    }
    const milestones = Array.isArray(item.requiredMilestones) ? item.requiredMilestones : [];
    for (const reqMs of REQUIRED_MILESTONES) {
      if (!milestones.includes(reqMs)) {
        errors.push(`Case "${item.id}" is missing required milestone "${reqMs}".`);
      }
    }
    if (!Array.isArray(item.phase1EditTasks) || item.phase1EditTasks.length < 3) {
      errors.push(`Case "${item.id}" must define at least 3 Phase 1 edit tasks for zero-agent ratio testing.`);
    }

    if (LANE_SET.has(item.lane) && SPLIT_SET.has(item.split)) {
      byLane[item.lane].total += 1;
      byLane[item.lane][item.split] += 1;
      byLane[item.lane].ids.push(item.id);
    }
  }

  if (cases.length < 12) {
    errors.push(`Phase 2 matrix requires at least 12 cross-genre cases (got ${cases.length}).`);
  }
  for (const lane of PHASE2_LANES) {
    if (byLane[lane].total < 4) {
      errors.push(`Lane "${lane}" requires at least 4 cases (got ${byLane[lane].total}).`);
    }
    if (byLane[lane].dev < 1 || byLane[lane].holdout < 1) {
      errors.push(`Lane "${lane}" must contain both dev and holdout cases (got dev=${byLane[lane].dev}, holdout=${byLane[lane].holdout}).`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      totalCases: cases.length,
      byLane,
    },
  };
}

/**
 * Deterministic nearest-rank percentile calculation on numeric arrays (`p` in 0..100).
 */
export function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  if (percentile <= 0) return clean[0];
  if (percentile >= 100) return clean[clean.length - 1];
  const rank = Math.ceil((percentile / 100) * clean.length);
  const index = Math.min(clean.length - 1, Math.max(0, rank - 1));
  return clean[index];
}

function summarizeSeries(values) {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { sampleCount: 0, min: null, p50: null, p90: null, max: null };
  }
  return {
    sampleCount: clean.length,
    min: clean[0],
    p50: computePercentile(clean, 50),
    p90: computePercentile(clean, 90),
    max: clean[clean.length - 1],
  };
}

/**
 * Normalizes and strictly validates a single Phase 2 generation report record.
 * Enforces explicit lane, externalMediaMode consistency, split stage timings,
 * 5-milestone functional completion, and machine-vs-human rubric separation.
 */
export function normalizePhase2Report(raw) {
  if (!isRecord(raw)) {
    throw new Error("Phase 2 report must be an object.");
  }
  const caseObj = isRecord(raw.case) ? raw.case : null;
  const caseId = nonblank(raw.caseId) ? raw.caseId.trim() : (caseObj && nonblank(caseObj.id) ? caseObj.id.trim() : null);
  if (!caseId) throw new Error("Phase 2 report is missing caseId / case.id.");

  const lane = raw.lane ?? caseObj?.lane;
  if (!LANE_SET.has(lane)) {
    throw new Error(`Report "${caseId}" has invalid or missing lane "${String(lane)}".`);
  }
  const split = raw.split ?? caseObj?.split;
  if (!SPLIT_SET.has(split)) {
    throw new Error(`Report "${caseId}" has invalid or missing split "${String(split)}".`);
  }

  let externalMediaMode = raw.externalMediaMode;
  if (externalMediaMode === undefined && typeof raw.externalMedia === "boolean") {
    externalMediaMode = raw.externalMedia ? "on" : "off";
  }
  if (!MEDIA_MODE_SET.has(externalMediaMode)) {
    throw new Error(`Report "${caseId}" has invalid externalMediaMode "${String(externalMediaMode)}".`);
  }
  if (typeof raw.externalMedia === "boolean") {
    const expected = raw.externalMedia ? "on" : "off";
    if (externalMediaMode !== expected) {
      throw new Error(
        `Report "${caseId}" externalMedia (${String(raw.externalMedia)}) conflicts with externalMediaMode ("${externalMediaMode}").`,
      );
    }
  }

  const timingsRaw = isRecord(raw.stageTimingsMs) ? raw.stageTimingsMs : {};
  const readTiming = (key, fallback = null) => {
    const v = timingsRaw[key] ?? raw[key];
    if (v === null || v === undefined) return fallback;
    if (!nonNegFinite(v)) {
      throw new Error(`Report "${caseId}" has invalid negative or non-finite timing "${key}": ${String(v)}`);
    }
    return v;
  };

  const stageTimingsMs = {
    directorPlanMs: readTiming("directorPlanMs", null),
    compileMs: readTiming("compileMs", null),
    replayVerifyMs: readTiming("replayVerifyMs", null),
    firstPlayableMs: readTiming("firstPlayableMs", null),
    fullCommitMs: readTiming("fullCommitMs", nonNegFinite(raw.elapsedMs) ? raw.elapsedMs : null),
    humanAcceptanceMs: readTiming("humanAcceptanceMs", null),
  };

  const milestonesRaw = isRecord(raw.milestonesCompleted) ? raw.milestonesCompleted : null;
  const milestonesCompleted = Object.fromEntries(
    REQUIRED_MILESTONES.map((key) => [key, milestonesRaw ? milestonesRaw[key] === true : false]),
  );
  const functionalComplete =
    raw.status === "playable" &&
    REQUIRED_MILESTONES.every((key) => milestonesCompleted[key] === true);

  let phase1ZeroAgentEditRatio = null;
  if (raw.phase1ZeroAgentEditRatio !== null && raw.phase1ZeroAgentEditRatio !== undefined) {
    if (
      typeof raw.phase1ZeroAgentEditRatio !== "number" ||
      !Number.isFinite(raw.phase1ZeroAgentEditRatio) ||
      raw.phase1ZeroAgentEditRatio < 0 ||
      raw.phase1ZeroAgentEditRatio > 1
    ) {
      throw new Error(`Report "${caseId}" phase1ZeroAgentEditRatio must be in [0, 1].`);
    }
    phase1ZeroAgentEditRatio = raw.phase1ZeroAgentEditRatio;
  }

  const blindEvalRubric = raw.blindEvalRubric
    ? createBlindEvalRubric(raw.blindEvalRubric)
    : createBlindEvalRubric();

  return {
    caseId,
    lane,
    split,
    repeatIndex: Number.isInteger(raw.repeatIndex) && raw.repeatIndex >= 1 ? raw.repeatIndex : 1,
    status: nonblank(raw.status) ? raw.status : "unknown",
    externalMediaMode,
    stageTimingsMs,
    milestonesCompleted,
    functionalComplete,
    phase1ZeroAgentEditRatio,
    blindEvalRubric,
  };
}

function summarizeBucket(lane, externalMediaMode, records, thresholds) {
  const sampleCount = records.length;
  const uniqueCases = new Set(records.map((r) => r.caseId));
  const repeatsByCase = new Map();
  for (const r of records) {
    repeatsByCase.set(r.caseId, (repeatsByCase.get(r.caseId) ?? 0) + 1);
  }
  const minRepeatsPerCase = repeatsByCase.size > 0 ? Math.min(...repeatsByCase.values()) : 0;

  const playableRecords = records.filter((r) => r.status === "playable");
  const functionalCompleteRecords = records.filter((r) => r.functionalComplete);
  const failedCount = sampleCount - functionalCompleteRecords.length;
  const failureRate = sampleCount > 0 ? Number((failedCount / sampleCount).toFixed(4)) : null;

  const firstPlayableMs = summarizeSeries(
    functionalCompleteRecords.map((r) => r.stageTimingsMs.firstPlayableMs).filter((v) => v !== null),
  );
  const fullCommitMs = summarizeSeries(
    functionalCompleteRecords.map((r) => r.stageTimingsMs.fullCommitMs).filter((v) => v !== null),
  );
  const directorPlanMs = summarizeSeries(
    records.map((r) => r.stageTimingsMs.directorPlanMs).filter((v) => v !== null),
  );
  const compileMs = summarizeSeries(
    records.map((r) => r.stageTimingsMs.compileMs).filter((v) => v !== null),
  );
  const replayVerifyMs = summarizeSeries(
    records.map((r) => r.stageTimingsMs.replayVerifyMs).filter((v) => v !== null),
  );

  const ratioValues = records
    .map((r) => r.phase1ZeroAgentEditRatio)
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  const ratioMean =
    ratioValues.length > 0
      ? Number((ratioValues.reduce((sum, v) => sum + v, 0) / ratioValues.length).toFixed(4))
      : null;
  const ratioMin = ratioValues.length > 0 ? Math.min(...ratioValues) : null;

  // Human blind evaluation gate: strictly separated from machine metrics!
  const completedHumanRubrics = records
    .map((r) => r.blindEvalRubric)
    .filter((rubric) => rubric.status === "completed");
  const minRatersObserved =
    completedHumanRubrics.length > 0
      ? Math.min(...completedHumanRubrics.map((r) => r.humanRaterCount))
      : 0;
  const meanBlindWinOrTieRate =
    completedHumanRubrics.length > 0
      ? Number(
          (
            completedHumanRubrics.reduce((sum, r) => sum + r.blindWinOrTieRate, 0) /
            completedHumanRubrics.length
          ).toFixed(4),
        )
      : null;
  const humanBlindEvalPassed =
    sampleCount > 0 &&
    completedHumanRubrics.length === sampleCount &&
    minRatersObserved >= thresholds.minHumanRatersPerPair &&
    meanBlindWinOrTieRate !== null &&
    meanBlindWinOrTieRate >= thresholds.minBlindWinOrTieRate;

  const splitBreakdown = {
    dev: records.filter((r) => r.split === "dev").length,
    holdout: records.filter((r) => r.split === "holdout").length,
  };

  const isCompositionLane = lane === "capability_composition";
  const latencySloApplied = isCompositionLane;
  const latencySloPassed = isCompositionLane
    ? firstPlayableMs.p50 !== null &&
      firstPlayableMs.p90 !== null &&
      firstPlayableMs.p50 <= thresholds.capabilityCompositionFirstPlayableP50Ms &&
      firstPlayableMs.p90 <= thresholds.capabilityCompositionFirstPlayableP90Ms
    : null;

  return {
    lane,
    externalMediaMode,
    sampleCount,
    uniqueCaseCount: uniqueCases.size,
    uniqueCaseIds: [...uniqueCases].sort(),
    minRepeatsPerCase,
    splitBreakdown,
    playableCount: playableRecords.length,
    functionalCompleteCount: functionalCompleteRecords.length,
    failureRate,
    timingsMs: {
      firstPlayableMs,
      fullCommitMs,
      directorPlanMs,
      compileMs,
      replayVerifyMs,
    },
    phase1ZeroAgentEditRatio: {
      sampleCount: ratioValues.length,
      mean: ratioMean,
      min: ratioMin,
      passes80PctTarget:
        ratioMean !== null && ratioMean >= thresholds.minPhase1ZeroAgentEditRatio,
    },
    stopLineChecks: {
      latencySloApplied,
      latencySloPassed,
      allPlayableFunctionallyComplete:
        playableRecords.length > 0 && functionalCompleteRecords.length === playableRecords.length,
      phase1ZeroAgentBarPassed:
        ratioMean !== null && ratioMean >= thresholds.minPhase1ZeroAgentEditRatio,
      humanBlindEval: {
        status: humanBlindEvalPassed
          ? "passed"
          : completedHumanRubrics.length > 0
            ? "failed_or_insufficient_raters"
            : "awaiting_human_raters",
        completedRecords: completedHumanRubrics.length,
        minRatersObserved,
        meanBlindWinOrTieRate,
        automatedScoreCannotSubstituteHumanPreference: true,
        qualityImprovementClaimAllowed: humanBlindEvalPassed,
      },
    },
  };
}

/**
 * Aggregates Phase 2 evaluation reports strictly by `(lane, externalMediaMode)`.
 * NEVER pools across lanes or across externalMediaMode="off" vs "on".
 */
export function aggregatePhase2Reports(rawReports, options = {}) {
  if (!Array.isArray(rawReports)) {
    throw new Error("aggregatePhase2Reports expects an array of report objects.");
  }
  const thresholds = {
    ...DEFAULT_PRE_REGISTERED_THRESHOLDS,
    ...(options.thresholds ?? {}),
  };
  const normalized = rawReports.map((r) => normalizePhase2Report(r));

  const blockers = [];
  const observedLanes = [...new Set(normalized.map((r) => r.lane))].sort();
  const observedMediaModes = [...new Set(normalized.map((r) => r.externalMediaMode))].sort();
  const observedSplits = [...new Set(normalized.map((r) => r.split))].sort();

  if (options.requireSingleLane && observedLanes.length > 1) {
    blockers.push({
      code: "mixed_lanes_forbidden",
      detail: `Refusing pooled single-lane summary across mixed lanes: ${observedLanes.join(", ")}.`,
    });
  }
  if (options.requireSingleExternalMediaMode && observedMediaModes.length > 1) {
    blockers.push({
      code: "mixed_external_media_mode_forbidden",
      detail: `Refusing pooled summary across mixed externalMediaMode values: ${observedMediaModes.join(", ")}.`,
    });
  }
  if (options.requireSingleSplit && observedSplits.length > 1) {
    blockers.push({
      code: "mixed_splits_forbidden",
      detail: `Refusing pooled summary across dev and holdout splits: ${observedSplits.join(", ")}.`,
    });
  }

  const lanes = {};
  for (const lane of PHASE2_LANES) {
    const laneRecords = normalized.filter((r) => r.lane === lane);
    lanes[lane] = {
      lane,
      totalSamples: laneRecords.length,
      byExternalMediaMode: {
        off: summarizeBucket(
          lane,
          "off",
          laneRecords.filter((r) => r.externalMediaMode === "off"),
          thresholds,
        ),
        on: summarizeBucket(
          lane,
          "on",
          laneRecords.filter((r) => r.externalMediaMode === "on"),
          thresholds,
        ),
      },
      bySplit: {
        dev: {
          off: summarizeBucket(
            lane,
            "off",
            laneRecords.filter((r) => r.split === "dev" && r.externalMediaMode === "off"),
            thresholds,
          ),
          on: summarizeBucket(
            lane,
            "on",
            laneRecords.filter((r) => r.split === "dev" && r.externalMediaMode === "on"),
            thresholds,
          ),
        },
        holdout: {
          off: summarizeBucket(
            lane,
            "off",
            laneRecords.filter((r) => r.split === "holdout" && r.externalMediaMode === "off"),
            thresholds,
          ),
          on: summarizeBucket(
            lane,
            "on",
            laneRecords.filter((r) => r.split === "holdout" && r.externalMediaMode === "on"),
            thresholds,
          ),
        },
      },
    };
  }

  return {
    schemaVersion: 1,
    pooledAcrossLanesForbidden: true,
    pooledAcrossExternalMediaModesForbidden: true,
    totalReports: normalized.length,
    observedLanes,
    observedMediaModes,
    observedSplits,
    blockers,
    valid: blockers.length === 0,
    thresholds,
    lanes,
  };
}

/**
 * Compares before/after Phase 2 batches strictly lane-by-lane and externalMediaMode-by-externalMediaMode.
 * Never mixes lanes, never attributes external-media gains to core improvements, and never
 * substitutes automated scores for human blind preference.
 */
export function comparePhase2LaneBatches(beforeReports, afterReports, options = {}) {
  const beforeAgg = aggregatePhase2Reports(beforeReports, options);
  const afterAgg = aggregatePhase2Reports(afterReports, options);

  const blockers = [...beforeAgg.blockers, ...afterAgg.blockers];
  const laneComparisons = {};

  for (const lane of PHASE2_LANES) {
    laneComparisons[lane] = {};
    for (const mode of EXTERNAL_MEDIA_MODES) {
      const b = beforeAgg.lanes[lane].byExternalMediaMode[mode];
      const a = afterAgg.lanes[lane].byExternalMediaMode[mode];
      const splitMismatch =
        b.sampleCount > 0 &&
        a.sampleCount > 0 &&
        ((b.splitBreakdown.dev > 0) !== (a.splitBreakdown.dev > 0) ||
          (b.splitBreakdown.holdout > 0) !== (a.splitBreakdown.holdout > 0));
      if (splitMismatch) {
        blockers.push({
          code: "split_mismatch_forbidden",
          detail: `Lane "${lane}" (${mode}) mixes mismatched dev/holdout splits between before (${JSON.stringify(b.splitBreakdown)}) and after (${JSON.stringify(a.splitBreakdown)}).`,
        });
      }
      const comparable = b.sampleCount > 0 && a.sampleCount > 0 && !splitMismatch;
      const p50Delta =
        comparable && b.timingsMs.firstPlayableMs.p50 !== null && a.timingsMs.firstPlayableMs.p50 !== null
          ? a.timingsMs.firstPlayableMs.p50 - b.timingsMs.firstPlayableMs.p50
          : null;
      const p90Delta =
        comparable && b.timingsMs.firstPlayableMs.p90 !== null && a.timingsMs.firstPlayableMs.p90 !== null
          ? a.timingsMs.firstPlayableMs.p90 - b.timingsMs.firstPlayableMs.p90
          : null;
      const commitP50Delta =
        comparable && b.timingsMs.fullCommitMs.p50 !== null && a.timingsMs.fullCommitMs.p50 !== null
          ? a.timingsMs.fullCommitMs.p50 - b.timingsMs.fullCommitMs.p50
          : null;
      const failureRateDelta =
        comparable && b.failureRate !== null && a.failureRate !== null
          ? Number((a.failureRate - b.failureRate).toFixed(4))
          : null;

      laneComparisons[lane][mode] = {
        lane,
        externalMediaMode: mode,
        comparable,
        beforeSampleCount: b.sampleCount,
        afterSampleCount: a.sampleCount,
        firstPlayableP50DeltaMs: p50Delta,
        firstPlayableP90DeltaMs: p90Delta,
        fullCommitP50DeltaMs: commitP50Delta,
        failureRateDelta,
        afterStopLineChecks: a.stopLineChecks,
        qualityImprovementClaimAllowed: a.stopLineChecks.humanBlindEval.qualityImprovementClaimAllowed,
      };
    }
  }

  return {
    schemaVersion: 1,
    pooledAcrossLanesForbidden: true,
    pooledAcrossExternalMediaModesForbidden: true,
    blockers,
    valid: blockers.length === 0,
    laneComparisons,
  };
}
