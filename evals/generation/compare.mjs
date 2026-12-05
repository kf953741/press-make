// Read-only comparator for report.json files emitted by run.mjs. No provider, project or CAS access.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  EXTERNAL_MEDIA_MODES,
  PHASE2_LANES,
  REQUIRED_MILESTONES,
  aggregatePhase2Reports,
  comparePhase2LaneBatches,
  computePercentile,
  createBlindEvalRubric,
  normalizePhase2Report,
  validatePhase2Matrix,
} from "./phase2-eval-harness.mjs";

export {
  EXTERNAL_MEDIA_MODES,
  PHASE2_LANES,
  REQUIRED_MILESTONES,
  aggregatePhase2Reports,
  comparePhase2LaneBatches,
  computePercentile,
  createBlindEvalRubric,
  normalizePhase2Report,
  validatePhase2Matrix,
};

const isRecord = v => v !== null && typeof v === "object" && !Array.isArray(v);
const nonblank = v => typeof v === "string" && v.trim().length > 0;
const validCase = v => isRecord(v) && [v.id, v.prompt, v.watchFor].every(nonblank);
const hex = (v, n) => typeof v === "string" && v.length === n && /^[a-f0-9]+$/.test(v);
const ms = v => Number.isSafeInteger(v) && v >= 0;
const budget = v => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 60;
const startValid = v => isRecord(v) && nonblank(v.engine) && nonblank(v.skeleton);

// Hash the complete embedded frozen case, not a case id, normalized prose, or a live cases.json.
// Object property order is not significant; whitespace inside strings and array order are.
const canon = v => Array.isArray(v) ? "[" + v.map(canon).join(",") + "]"
  : isRecord(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}"
  : JSON.stringify(v);
const hash = s => createHash("sha256").update(s).digest("hex");
const same = (a, b) => canon(a) === canon(b);
const owned = (o, k) => Object.hasOwn(o, k);
const STATUS = new Set(["playable", "failed", "timeout", "running", "plan-only"]);

function machineEnvironment(e) {
  if (!Array.isArray(e) || !e.length || e.some(v => !isRecord(v) ||
      ![v.viewportId, v.browserName, v.browserVersion, v.renderMode].every(nonblank) ||
      ![v.viewportWidth, v.viewportHeight].every(n => Number.isSafeInteger(n) && n > 0))) return null;
  const ids = new Set(e.map(v => v.viewportId));
  if (ids.size !== e.length) return null;
  return e.map(v => Object.fromEntries(["viewportId", "viewportWidth", "viewportHeight", "browserName",
    "browserVersion", "gpuBackend", "gpuVendor", "gpuRenderer", "renderMode", "webgl2Available"]
    .filter(k => owned(v, k)).map(k => [k, v[k]]))).sort((a, b) => a.viewportId < b.viewportId ? -1 : 1);
}

function provenanceOf(report) {
  const caseFingerprint = validCase(report.case) ? hash(canon(report.case)) : null;
  const basePromptHash = validCase(report.case) ? hash(report.case.prompt) : null;
  const declared = Object.fromEntries(["caseHash", "promptHash", "inputHash"].filter(k => owned(report, k))
    .map(k => [k, report[k]]));
  const inconsistent = [];
  if (owned(declared, "caseHash") && (!hex(declared.caseHash, 64) || declared.caseHash !== caseFingerprint))
    inconsistent.push("caseHash");
  if (owned(declared, "promptHash") && (!hex(declared.promptHash, 64) ||
      (report.directionHash === null && declared.promptHash !== basePromptHash)))
    inconsistent.push("promptHash");
  if (owned(declared, "inputHash")) {
    // Validate the recorded version's full input document, but don't compare this digest
    // across the sides: effort is intentionally one of its fields.
    const keys = ["sourceHead", "sourceDirty", "model", "effort", "externalMedia", "maxRepairRounds",
      "timeoutMinutes", "directionHash", "caseHash", "promptHash"];
    if (owned(report, "creationFlow")) keys.push("creationFlow");
    if (!hex(declared.inputHash, 64) || !keys.every(k => owned(report, k)) ||
        hash(canon(Object.fromEntries(keys.map(k => [k, report[k]])))) !== declared.inputHash)
      inconsistent.push("inputHash");
  }
  return { caseFingerprint, declared, inconsistent };
}

function evidenceOf(report) {
  const ev = report.evidence;
  if (!isRecord(ev)) return null;
  const rows = Array.isArray(ev.assertions) ? ev.assertions.filter(isRecord) : [];
  const mandatory = rows.filter(v => v.mandatory === true);
  const failedMandatory = mandatory.filter(v => v.passed !== true)
    .map(v => ({ id: v.id ?? null, viewport: v.viewportId ?? null }));
  const mandatoryKeys = mandatory.every(v => nonblank(v.id) && nonblank(v.viewportId))
    ? mandatory.map(v => canon([v.viewportId, v.id])).sort() : [];
  const artifactBound = hex(report.artifact, 64) && ev.artifactDigestHex === report.artifact;
  return {
    artifactBound,
    artifactDigest: hex(report.artifact, 64) ? report.artifact : null,
    suite: nonblank(ev.testSuiteVersion) ? ev.testSuiteVersion : null,
    seed: ms(ev.seed) ? ev.seed : null,
    startScene: nonblank(ev.startSceneId) ? ev.startSceneId : null,
    mode: nonblank(ev.gameplayMode) ? ev.gameplayMode : null,
    environments: machineEnvironment(ev.environments),
    verificationLevel: ev.verificationLevel ?? null,
    promotable: ev.promotable === true,
    assertionCount: rows.length,
    mandatoryCount: mandatory.length,
    mandatoryKeys,
    failedMandatory,
    provenanceComplete: Array.isArray(ev.assertions) && rows.length === ev.assertions.length,
    // Author-generated probes are deliberately not used to judge equivalent rules or art.
    experienceProbeFingerprint: isRecord(ev.experienceProbe) ? hash(canon(ev.experienceProbe)) : null,
    reportDurationMs: ms(ev.durationMs) ? ev.durationMs : null,
  };
}

function timingOf(report) {
  const finished = ms(report.elapsedMs) ? report.elapsedMs : null;
  const rows = report.milestones;
  const validOrder = Array.isArray(rows) && rows.every((v, i) => isRecord(v) && nonblank(v.event) &&
    ms(v.elapsedMs) && (i === 0 || rows[i - 1].elapsedMs <= v.elapsedMs) &&
    (finished === null || v.elapsedMs <= finished));
  const durations = name => validOrder ? rows.filter(v => v.event === name).map(v => v.elapsedMs) : [];
  const settled = durations("turn_settled");
  const commit = settled.length > 0 ? settled : durations("turn_committed");
  return {
    reportFinishedMs: finished,
    milestoneOrderValid: validOrder,
    lastBuildObservedMs: durations("build_finished").at(-1) ?? null,
    lastPlaytestObservedMs: durations("playtest_finished").at(-1) ?? null,
    playableCommitEventMs: commit.length === 1 ? commit[0] : null,
  };
}

function outcome(report) {
  const evidence = evidenceOf(report);
  const timing = timingOf(report);
  const stageTimingsRaw = isRecord(report.stageTimingsMs) ? report.stageTimingsMs : null;
  const lane = nonblank(report.lane) ? report.lane : (validCase(report.case) && nonblank(report.case.lane) ? report.case.lane : null);
  const externalMediaMode = nonblank(report.externalMediaMode)
    ? report.externalMediaMode
    : (typeof report.externalMedia === "boolean" ? (report.externalMedia ? "on" : "off") : null);
  const status = STATUS.has(report.status) ? report.status : "unknown";
  const hasPlayableEndpoint = status === "playable" && timing.reportFinishedMs !== null &&
    timing.milestoneOrderValid && evidence?.artifactBound && evidence.provenanceComplete &&
    evidence.promotable && evidence.verificationLevel === "gameplay_verified" &&
    evidence.mandatoryCount > 0 && new Set(evidence.mandatoryKeys).size === evidence.mandatoryCount &&
    evidence.failedMandatory.length === 0;
  const provenance = provenanceOf(report);
  return {
    effort: nonblank(report.effort) ? report.effort : null,
    model: nonblank(report.model) ? report.model : null,
    start: startValid(report.start) ? report.start : null,
    sourceHead: hex(report.sourceHead, 40) ? report.sourceHead : null,
    sourceDirty: typeof report.sourceDirty === "boolean" ? report.sourceDirty : null,
    provenance,
    provider: nonblank(report.usage?.provider) ? report.usage.provider : null,
    requestedExternalMedia: typeof report.externalMedia === "boolean" ? report.externalMedia : null,
    repairBudget: ms(report.maxRepairRounds) ? report.maxRepairRounds : null,
    timeoutMinutes: budget(report.timeoutMinutes) ? report.timeoutMinutes : null,
    caseId: validCase(report.case) ? report.case.id : null,
    lane,
    externalMediaMode,
    stageTimingsMs: stageTimingsRaw,
    phase1ZeroAgentEditRatio: typeof report.phase1ZeroAgentEditRatio === "number" && Number.isFinite(report.phase1ZeroAgentEditRatio)
      ? report.phase1ZeroAgentEditRatio
      : null,
    blindEvalRubric: isRecord(report.blindEvalRubric) ? report.blindEvalRubric : null,
    status,
    hasPlayableEndpoint: Boolean(hasPlayableEndpoint),
    timing,
    repairs: ms(report.repairs) ? report.repairs : null,
    evidence,
  };
}

export function compareGenerationReports(before, after) {
  if (!isRecord(before) || !isRecord(after)) throw new Error("Expected two generation report JSON objects.");
  const a = outcome(before), b = outcome(after);
  const blockers = [];
  const add = (code, detail) => blockers.push({ code, detail });

  if (!a.sourceHead || !b.sourceHead || a.sourceHead !== b.sourceHead)
    add("source_head_not_equal", "Both reports must name the same full source commit.");
  if (a.sourceDirty !== false || b.sourceDirty !== false)
    add("source_not_confirmed_clean", "Both sourceDirty fields must explicitly be false.");
  if (!a.provenance.caseFingerprint || !b.provenance.caseFingerprint ||
      a.provenance.caseFingerprint !== b.provenance.caseFingerprint)
    add("frozen_case_not_equal", "Complete embedded case objects (including prompt and watchFor) must match.");
  if (a.provenance.inconsistent.length || b.provenance.inconsistent.length)
    add("report_provenance_inconsistent", "A reported input, case or prompt fingerprint does not validate against its report.");
  if (hex(before.promptHash, 64) && hex(after.promptHash, 64) && before.promptHash !== after.promptHash)
    add("effective_prompt_not_equal", "Recorded effective prompt fingerprints differ.");
  if ((before.creationFlow ?? "legacy") !== (after.creationFlow ?? "legacy"))
    add("creation_flow_not_equal", "Creation flows must match on both sides.");
  if ((owned(before, "submittedPromptHash") || owned(after, "submittedPromptHash")) &&
      (!hex(before.submittedPromptHash, 64) || before.submittedPromptHash !== after.submittedPromptHash))
    add("submitted_prompt_not_equal", "Actual submitted prompt fingerprints must match.");
  if (![before.directionHash, after.directionHash].every(x => x === null || hex(x, 64)) || before.directionHash !== after.directionHash)
    add("direction_not_equal", "Optional extra direction must be explicitly absent on both or use the same digest.");
  if (!a.model || a.model !== b.model ||
      [before, after].some(v => owned(v.usage ?? {}, "modelId") && v.usage.modelId !== v.model))
    add("model_not_equal", "Requested models must match, and any observed usage model must agree with its request.");
  if (nonblank(before.usage?.provider) && nonblank(after.usage?.provider) && before.usage.provider !== after.usage.provider)
    add("provider_not_equal", "Observed providers differ.");
  if (![before.externalMedia, after.externalMedia].every(v => typeof v === "boolean") || before.externalMedia !== after.externalMedia)
    add("media_not_equal", "External media setting must be known and equal.");
  if ((a.lane || b.lane) && a.lane !== b.lane)
    add("lane_not_equal", "Refusing cross-lane comparison: capability_composition, hybrid_new_rules, and brand_new_rules must never be mixed.");
  if ([before, after].some((r) => (r.lane !== undefined && (!PHASE2_LANES.includes(r.lane) || (r.case?.lane && r.lane !== r.case.lane))) ||
      (r.split !== undefined && r.case?.split && r.split !== r.case.split))) {
    add("phase2_identity_inconsistent", "Phase 2 lane and split must match the embedded frozen case.");
  }
  if ((owned(before, "externalMediaMode") || owned(after, "externalMediaMode")) &&
      (a.externalMediaMode !== b.externalMediaMode ||
        (typeof before.externalMedia === "boolean" && before.externalMediaMode !== (before.externalMedia ? "on" : "off")) ||
        (typeof after.externalMedia === "boolean" && after.externalMediaMode !== (after.externalMedia ? "on" : "off"))))
    add("external_media_mode_not_equal", "External media mode (off vs on) must be consistent and equal on both sides.");
  if (![before.maxRepairRounds, after.maxRepairRounds].every(ms) || before.maxRepairRounds !== after.maxRepairRounds)
    add("repair_budget_not_equal", "Configured maximum repair rounds must be known and equal.");
  if (![before.timeoutMinutes, after.timeoutMinutes].every(budget) || before.timeoutMinutes !== after.timeoutMinutes)
    add("timeout_not_equal", "Configured timeouts must be known and equal.");
  for (const field of ["preflight", "mediaPolicy", "repairPolicy"]) {
    if ((owned(before, field) || owned(after, field)) &&
        (!owned(before, field) || !owned(after, field) || !same(before[field], after[field])))
      add(`${field}_not_equal`, `Optional reported invariant ${field} must be present and identical on both sides.`);
  }
  if (!a.start || !b.start || !same(a.start, b.start))
    add("start_profile_not_equal", "Starting engine/template/look/policy fields must be known and equal.");
  if (!a.effort || !b.effort || a.effort === b.effort)
    add("effort_not_varied", "The declared reasoning-effort values must both be known and differ.");

  const inputsMatched = blockers.length === 0;
  if (!a.hasPlayableEndpoint || !b.hasPlayableEndpoint)
    add("playable_endpoint_unavailable", "Both sides need a committed playable report with matching artifact-bound, promotable gameplay evidence. Failures/timeouts are not seal times.");
  if (a.hasPlayableEndpoint && b.hasPlayableEndpoint) {
    const x = a.evidence, y = b.evidence;
    if (!x.suite || !y.suite || x.seed === null || y.seed === null || !x.startScene || !y.startScene ||
        !x.mode || !y.mode || !x.environments || !y.environments ||
        !same([x.suite, x.seed, x.startScene, x.mode, x.environments, x.mandatoryKeys],
          [y.suite, y.seed, y.startScene, y.mode, y.environments, y.mandatoryKeys]))
      add("playtest_context_not_equal", "Both endpoints need equal recorded test suite, seed, scene, gameplay mode, browser/viewport environments and mandatory gate IDs.");
  }
  const comparable = blockers.length === 0;
  let timingComparison = null;
  if (comparable) {
    const bothCommitEvents = a.timing.playableCommitEventMs !== null && b.timing.playableCommitEventMs !== null;
    const metric = bothCommitEvents ? "playableCommitEventMs" : "reportFinishedMs";
    const beforeMs = a.timing[metric], afterMs = b.timing[metric];
    timingComparison = {
      metric, beforeMs, afterMs, afterMinusBeforeMs: afterMs - beforeMs,
      afterChangeFraction: beforeMs > 0 ? (afterMs - beforeMs) / beforeMs : null,
      meaning: bothCommitEvents
        ? "Elapsed to a recorded turn_committed event, not independent seal verification or human acceptance."
        : "Run start to report completion including teardown; an upper bound on playable commit time, not an exact time-to-seal measurement.",
    };
  }

  const uncertainty = [
    "One observed run per side. Machine load, model/provider queue and warm-cache differences were not controlled by these reports.",
    "This compares reasoning-effort labels, not transport/service speed settings. No confidence interval, generalized speed claim, Fast inference, art quality or human acceptance inference.",
    "Evidence linkage and verdict are read from the reports; this tool does not open the artifact, replay gameplay, or inspect frames.",
  ];
  if (a.evidence?.experienceProbeFingerprint !== b.evidence?.experienceProbeFingerprint)
    uncertainty.push("The recorded experience probes differ. Equivalent gameplay scope or quality is not established.");
  if (!(nonblank(before.usage?.provider) && nonblank(after.usage?.provider)))
    uncertainty.push("Provider identity is not recorded on both sides.");
  return {
    comparison: "observed_generation_effort_pair",
    inputsMatched,
    comparable,
    blockers,
    before: a,
    after: b,
    timingComparison,
    repairDelta: comparable && a.repairs !== null && b.repairs !== null ? b.repairs - a.repairs : null,
    uncertainty,
  };
}

export function formatGenerationComparison(r) {
  const seconds = n => n === null || n === undefined ? "not recorded" : `${(n / 1000).toFixed(3)} s`;
  const side = (label, x) => {
    const timing = x.timing;
    return [
      `## ${label}`,
      `- Effort / outcome: ${JSON.stringify(x.effort)} / ${x.status}`,
      `- Report elapsed: ${seconds(timing.reportFinishedMs)}; last build: ${seconds(timing.lastBuildObservedMs)}; last playtest: ${seconds(timing.lastPlaytestObservedMs)}; commit event: ${seconds(timing.playableCommitEventMs)}`,
      `- AI repair attempts: ${x.repairs ?? "not recorded"}`,
      x.evidence ? `- Evidence: artifact binding ${x.evidence.artifactBound ? "matches" : "not established"}, gameplay-verified ${x.evidence.verificationLevel === "gameplay_verified" ? "yes" : "no"}, promotable ${x.evidence.promotable ? "yes" : "no"}, mandatory assertions ${x.evidence.mandatoryCount - x.evidence.failedMandatory.length}/${x.evidence.mandatoryCount} recorded passing` : "- Evidence: not recorded",
    ];
  };
  const fraction = r.timingComparison?.afterChangeFraction;
  const percent = fraction === null || fraction === undefined ? "" : ` (${(fraction * 100).toFixed(1)}%)`;
  const headlines = r.comparable ? [
    "Matched reported inputs. Single-pair observations only.",
    `- Same timing basis: ${seconds(r.timingComparison.beforeMs)} → ${seconds(r.timingComparison.afterMs)}; after minus before ${seconds(r.timingComparison.afterMinusBeforeMs)}${percent}.`,
    `- ${r.timingComparison.meaning}`,
  ] : [
    "No reasoning-effort timing delta was calculated.",
    ...r.blockers.map(x => `- ${x.detail} (${x.code})`),
  ];
  return ["# Generation effort comparison", ...headlines, "", ...side("Before", r.before),
    "", ...side("After", r.after), "", "## Limits", ...r.uncertainty.map(s => "- " + s), ""].join("\n");
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectEntrypoint()) {
  try {
    const { values } = parseArgs({ options: { before: { type: "string" }, after: { type: "string" }, json: { type: "boolean" } } });
    if (!values.before || !values.after)
      throw new Error("Usage: node evals/generation/compare.mjs --before <report.json> --after <report.json> [--json]");
    const [before, after] = await Promise.all([values.before, values.after].map(async file => JSON.parse(await readFile(file, "utf8"))));
    const result = compareGenerationReports(before, after);
    process.stdout.write(values.json ? JSON.stringify(result, null, 2) + "\n" : formatGenerationComparison(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
