// Opt-in live evaluation. Run after pnpm build. Each invocation preserves one complete project.
// node evals/generation/run.mjs --case evidence-desk --out /absolute/new-run-directory
// node evals/generation/run.mjs --plan-only --case evidence-desk --expect-source-head HEAD
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  case: { type: "string" }, out: { type: "string" }, model: { type: "string" },
  effort: { type: "string" }, direction: { type: "string" }, "timeout-minutes": { type: "string", default: "12" },
  "cases-file": { type: "string" }, "expect-source-head": { type: "string" },
  "plan-only": { type: "boolean" },
  "original-flow": { type: "boolean" },
  "external-media": { type: "string" },
  "repeat-index": { type: "string", default: "1" },
} });
const rawCasesJson = JSON.parse(await readFile(values["cases-file"] ?? new URL("./cases.json", import.meta.url), "utf8"));
const cases = Array.isArray(rawCasesJson)
  ? rawCasesJson
  : (rawCasesJson && typeof rawCasesJson === "object" && Array.isArray(rawCasesJson.cases) ? rawCasesJson.cases : null);
const matches = Array.isArray(cases) ? cases.filter(entry => entry?.id === values.case) : [];
const item = matches.length === 1 ? matches[0] : undefined;
const minutes = Number(values["timeout-minutes"]);
const planOnly = values["plan-only"] === true;
const phase2Case = typeof item?.lane === "string";
const repeatIndex = Number(values["repeat-index"]);
if (!Number.isInteger(repeatIndex) || repeatIndex < 1) throw new Error("--repeat-index must be a positive integer");
if (phase2Case) {
  const { validatePhase2Matrix } = await import("./phase2-eval-harness.mjs");
  const validation = validatePhase2Matrix(rawCasesJson);
  if (!validation.valid) throw new Error(validation.errors.join("; "));
}
const originalFlow = values["original-flow"] === true;
const externalMediaArg = values["external-media"];
if (externalMediaArg !== undefined && externalMediaArg !== "off" && externalMediaArg !== "on") {
  throw new Error('--external-media must be "off" or "on".');
}
const externalMedia = externalMediaArg === "on";
const externalMediaMode = externalMedia ? "on" : "off";
const model = values.model ?? "gpt-6.2-sol";
const effort = values.effort ?? "xhigh";
if ((!planOnly && !values.out) || !item || ![item.id, item.prompt, item.watchFor].every(value => typeof value === "string" && value.trim()) ||
    !Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
  throw new Error("Pass --case <unique id from cases.json>, --out <new directory>, or --plan-only; optionally --timeout-minutes 1..60.");
}
if (planOnly && !values["expect-source-head"]) {
  throw new Error("--plan-only requires --expect-source-head <commit>.");
}
if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) {
  throw new Error("--model must be a nonempty model ID without whitespace.");
}
if (!["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)) {
  throw new Error("--effort must be none, minimal, low, medium, high, xhigh, or max; provider-specific support is not checked offline.");
}
const git = (...args) => execFileSync("git", args, {cwd: new URL("../../", import.meta.url), encoding: "utf8"}).trim();
const sourceHead = git("rev-parse", "HEAD");
const sourceDirty = Boolean(git("status", "--porcelain"));
if (values["expect-source-head"] !== undefined) {
  const expectedRef = values["expect-source-head"].trim();
  if (!expectedRef) throw new Error("--expect-source-head must not be empty.");
  const expected = git("rev-parse", "--verify", "--end-of-options", expectedRef + "^{commit}");
  if (expected !== sourceHead || sourceDirty) throw new Error("The benchmark requires a clean checkout of the expected source commit. Build each comparison side in its own worktree.");
}
const directionBytes = values.direction !== undefined ? await readFile(values.direction) : null;
const direction = directionBytes === null ? "" : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(directionBytes).trim();
if (directionBytes !== null && !direction) {
  throw new Error("--direction must contain nonempty UTF-8 text.");
}
const prompt = direction ? item.prompt + "\n\n制作指导\n" + direction : item.prompt;
const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const canonicalJson = (value) => {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
};
const identity = {
  sourceHead, sourceDirty, model, effort, externalMedia, maxRepairRounds: 2, timeoutMinutes: minutes,
  directionHash: direction ? sha256(direction) : null,
  caseHash: sha256(canonicalJson(item)),
  promptHash: sha256(prompt),
  ...(originalFlow ? { creationFlow: "prepare-original" } : phase2Case ? { creationFlow: "fast-first-playable" } : {}),
};
const inputHash = sha256(canonicalJson(identity));
if (planOnly) {
  console.log(JSON.stringify({
    schemaVersion: 1, status: "plan-only", providerInvoked: false, case: item.id, ...identity, inputHash,
    ...(typeof item.lane === "string" ? { lane: item.lane } : {}),
    ...(typeof item.split === "string" && typeof item.lane === "string" ? { split: item.split } : {}),
    ...(externalMediaArg !== undefined || typeof item.lane === "string" ? { externalMediaMode } : {}),
  }, null, 2));
  process.exit(0);
}

// Keep plan-only usable on an unbuilt checkout with no app or provider dependencies.
const [{ CodexCodingSession }, { PlaywrightPlaytestRunner }, { StudioHost, planFastFirstPlayable }] = await Promise.all([
  import("@pressmake/agent"), import("@pressmake/playtest"), import("@pressmake/studio-host"),
]);
const root = path.resolve(values.out);
await mkdir(path.dirname(root), { recursive: true });
await mkdir(root);
const staging = path.join(root, "staging");
await mkdir(staging);
const runner = new PlaywrightPlaytestRunner();
const token = "generation-eval";
const host = new StudioHost({
  playtest: runner,
  externalStagingBaseDir: staging,
  codingSessionFactory: async options => new CodexCodingSession({
    modelId: model, reasoningEffort: effort,
    engineId: options.project.engineId, projectDir: options.workspaceDir,
    initialSnapshot: options.initialSnapshot, sandboxBaseDir: staging,
    webSearchMode: "disabled", imageGenerationEnabled: externalMedia,
    hostToolCallbacks: {
      playtestCandidate: options.playtestCandidate,
      ...(originalFlow && options.playSession ? { playSession: options.playSession } : {}),
    },
  }),
});
const startedPerf = performance.now();
const elapsedSinceStartMs = () => Math.max(0, Math.round(performance.now() - startedPerf));
const report = {
  case: item, ...identity, inputHash,
  measurementKind: "measured", repeatIndex,
  ...(typeof item.lane === "string" ? { lane: item.lane } : {}),
  ...(typeof item.split === "string" ? { split: item.split } : {}),
  externalMediaMode,
  toolCalls: {},
  status: "running", milestones: [], humanVerdict: null,
  phaseElapsedMs: {},
  stageTimingsMs: {
    directorPlanMs: null,
    compileMs: null,
    replayVerifyMs: null,
    firstPlayableMs: null,
    fullCommitMs: null,
    humanAcceptanceMs: null,
  },
  phase1ZeroAgentEditRatio: null,
  blindEvalRubric: {
    schemaVersion: 1,
    status: "awaiting_human_raters",
    automatedScoreCannotSubstituteHumanPreference: true,
    dimensions: ["visual_preference", "gameplay_comprehension", "willingness_to_replay"],
    minHumanRatersPerPair: 3,
    minBlindWinOrTieRate: 0.6,
    humanRaterCount: 0,
    blindWinOrTieRate: null,
    humanVerdict: null,
  },
  runtimePhaseDurations: [],
};
let measuringTurn = false;
host.subscribe(({ event }) => {
  if (!measuringTurn) return;
  const elapsed = elapsedSinceStartMs();
  if (event.type === "tool_started") {
    report.toolCalls[event.toolName] = (report.toolCalls[event.toolName] ?? 0) + 1;
    console.log("tool", event.toolName, Math.round(elapsed / 1000));
  }
  if (["build_finished", "playtest_finished"].includes(event.type) && Number.isFinite(event.durationMs)) {
    report.runtimePhaseDurations.push({ event: event.type, durationMs: event.durationMs });
  }
  if (["turn_started", "build_finished", "playtest_finished",
    "ai_repair_started", "turn_failed", "turn_settled", "candidate_preview_ready"].includes(event.type)) {
    report.milestones.push({ event: event.type, elapsedMs: elapsed });
    console.log("stage", event.type, Math.round(elapsed / 1000));
  }
  if (event.type === "candidate_preview_ready") report.firstCandidateReadyMs ??= elapsed;
  if (event.type === "playtest_finished" && event.promotable === true) report.lastVerifiedPlayableMs = elapsed;
});
const measure = async (phase, fn) => {
  const start = performance.now();
  try { return await fn(); }
  finally { report.phaseElapsedMs[phase] = Math.round(performance.now() - start); }
};
let timer;
let expired = false;
try {
  const localPlan = phase2Case && !originalFlow ? await measure("directorPlan", async () => planFastFirstPlayable({ prompt })) : null;
  if (localPlan && localPlan.creationLane !== item.lane) throw new Error("Director routing differs from frozen evaluation lane");
  report.observedLane = localPlan?.creationLane ?? null;
  const submittedPrompt = localPlan?.firstPlayablePromptBlock ?? prompt;
  report.submittedPromptHash = sha256(submittedPrompt);
  const preparedIdea = originalFlow ? await measure("prepareOriginal", () => host.enhancePrompt(
    { prompt, scope: "prepare-original" }, { signal: AbortSignal.timeout(minutes * 60_000) },
  )) : null;
  let state = await measure("createProject", () => host.createProject({
    targetDir: path.join(root, "game"), name: item.id,
    initialPrompt: preparedIdea ? prompt : item.prompt, autoBootstrapV1: false,
    ...(localPlan ? { engineId: localPlan.engineId, skeletonId: "blank" } : {}),
    ...(preparedIdea ? {
      preparationId: preparedIdea.preparationId, engineId: preparedIdea.engineId, skeletonId: "blank",
    } : {}),
  }));
  report.start = { engine: state.project.engineId, skeleton: state.project.skeletonId,
    lookPreset: state.project.lookPreset ?? null, worldTheme: state.project.worldTheme ?? null,
    sceneAuditPolicy: state.project.sceneAuditPolicy ?? null };
  if (state.project.skeletonId !== "blank") {
    state = await measure("bootstrap", async () => {
      await host.ensureV1Bootstrapped({ projectId: state.project.projectId });
      return host.getProjectState();
    });
  }
  timer = setTimeout(() => {
    expired = true;
    void host.cancelActiveTurn({ turnToken: token }).catch(() => {});
  }, Math.max(1, minutes * 60_000 - elapsedSinceStartMs()));
  measuringTurn = true;
  const result = await measure("submitTurn", () => host.submitAgentTurn({
    projectId: state.project.projectId, projectSessionId: state.projectSessionId,
    expectedRevision: state.pointers.previewRev ?? 0, expectedCasVersion: state.pointers.casVersion,
    prompt: submittedPrompt, turnToken: token, maxAiRepairRounds: 2,
  }));
  measuringTurn = false;
  report.status = result.committed ? "playable" : expired ? "timeout" : "failed";
  report.usage = result.usage;
  report.error = result.errorMessage;
  report.repairs = result.repairAttempts ?? 0;
  report.artifact = result.revision?.artifactDigestHex ?? result.evidence?.artifactDigestHex;
  report.evidence = result.evidence;
} catch (error) {
  report.status = expired ? "timeout" : "failed";
  report.error = String(error);
} finally {
  measuringTurn = false;
  clearTimeout(timer);
  await measure("closeProject", () => host.closeProject());
  report.elapsedMs = elapsedSinceStartMs();
  const buildSum = report.runtimePhaseDurations
    .filter((entry) => entry.event === "build_finished")
    .reduce((sum, entry) => sum + entry.durationMs, 0);
  const playtestSum = report.runtimePhaseDurations
    .filter((entry) => entry.event === "playtest_finished")
    .reduce((sum, entry) => sum + entry.durationMs, 0);
  const settledMilestone = report.milestones.find((entry) => entry.event === "turn_settled");
  report.stageTimingsMs = {
    directorPlanMs: report.phaseElapsedMs.directorPlan ?? report.phaseElapsedMs.prepareOriginal ?? null,
    compileMs: report.runtimePhaseDurations.some((e) => e.event === "build_finished") ? Math.round(buildSum) : null,
    replayVerifyMs: report.runtimePhaseDurations.some((e) => e.event === "playtest_finished") ? Math.round(playtestSum) : null,
    firstPlayableMs: report.status === "playable" ? report.lastVerifiedPlayableMs ?? null : null,
    fullCommitMs: report.status === "playable" ? settledMilestone?.elapsedMs ?? null : null,
    humanAcceptanceMs: null,
  };
  await writeFile(path.join(root, "report.json"), JSON.stringify(report, null, 2) + "\n");
}
console.log(JSON.stringify({ case: item.id, status: report.status, elapsedMs: report.elapsedMs, report: path.join(root, "report.json") }));
if (report.status !== "playable") process.exitCode = 1;
