import path from "node:path";
export { decodeStandardPngRgba } from "./png.js";
export { IN_PAGE_RUN_SCENE_AUDIT_FN, createEmptySceneAuditReport, parseSceneAuditViewportReport } from "./scene-audit.js";
import { assessUiCraftEvidence, assessViewportQuality, assessVisualCraft, type ViewportQuality } from "./quality-gate.js";
import { rankAndCapUiLayoutFixHints } from "./ui-layout-audit.js";
import {
  GameSnapshotSchema,
  PlaytestEvidenceSchema,
  canonicalJson,
  evaluatePromotionGate,
  sceneAuditCameraContextForProfile,
  summarizeSceneAudits,
  type AssertionResult,
  type GameSnapshot,
  type InputTraceStep,
  type GameplayMode,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RenderMode,
  type RuntimeEnvironmentInfo,
  type VisualAssessment,
} from "@pressmake/protocol";

/**
 * Mandatory gameplay telemetry fields checked on every `window.__PRESSMAKE__` run.
 * Shared across Playwright (CLI/CI) AND Electron (Desktop offline) Playtest runners so
 * promotion standards are 100% identical regardless of browser backend!
 */
export const REQUIRED_GAMEPLAY_NUMERIC_METRICS = [
  "score",
  "hull",
  "maxHull",
  "ringsPassed",
  "playerX",
  "playerY",
  "boostCharge",
  "upgradeCount",
] as const;

export interface TrajectoryPoint {
  tick: number;
  x: number;
  y: number;
  boostCharge: number;
  score: number;
  recentEvents: string[];
  snapshot: GameSnapshot;
}

export interface DrainedTrajectory {
  points: TrajectoryPoint[];
  violations: string[];
}

export interface RuntimeProbeResult {
  webgl2Available: boolean;
  vendor?: string;
  renderer?: string;
  scrollW: number;
  clientW: number;
  hasCanvas: boolean;
  hasHook: boolean;
}

export interface GameplayCanvasProbe {
  backend: NonNullable<RuntimeEnvironmentInfo["gameplayCanvasBackend"]>;
  size?: RuntimeEnvironmentInfo["gameplayCanvasSize"];
  vendor?: string;
  renderer?: string;
  software?: boolean;
}

export function withGameplayCanvasEnvironment(
  env: RuntimeEnvironmentInfo, probe: GameplayCanvasProbe | null,
): RuntimeEnvironmentInfo {
  const { gpuVendor: _vendor, gpuRenderer: _renderer, gameplayCanvasBackend: _backend,
    gameplayCanvasSize: _size, ...base } = env;
  return {
    ...base,
    gpuBackend: probe?.renderer?.slice(0, 80) || probe?.backend || "unknown",
    renderMode: probe?.software ? "software" : classifyRenderMode(probe?.renderer),
    webgl2Available: base.webgl2Available || probe?.backend === "webgl2",
    ...(probe ? { gameplayCanvasBackend: probe.backend } : {}),
    ...(probe?.size ? { gameplayCanvasSize: probe.size } : {}),
    ...(probe?.vendor ? { gpuVendor: probe.vendor } : {}),
    ...(probe?.renderer ? { gpuRenderer: probe.renderer } : {}),
  };
}

export function classifyRenderMode(renderer?: string): RenderMode {
  if (!renderer) return "unknown";
  if (/swiftshader|llvmpipe|lavapipe|software|basic render|fallback|\bwarp\b/i.test(renderer)) return "software";
  if (/apple|nvidia|amd|radeon|intel|geforce|adreno|mali|qualcomm|powervr|imagination/i.test(renderer)) {
    return "hardware";
  }
  return "unknown";
}

export type GameplayVerificationMode = GameplayMode;

export function getFiniteMetric(snap: GameSnapshot, key: string): number | null {
  const v = snap.metrics[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function missingRequiredMetrics(
  snap: GameSnapshot,
  gameplayMode: GameplayVerificationMode = "action",
): string[] {
  if (gameplayMode === "sandbox-pointer" || gameplayMode === "generic-interactive") return [];
  return REQUIRED_GAMEPLAY_NUMERIC_METRICS.filter((k) => getFiniteMetric(snap, k) === null);
}

export function parseDrainedTrajectory(
  samples: readonly unknown[],
  errors: readonly string[],
  gameplayMode: GameplayVerificationMode = "action",
): DrainedTrajectory {
  const points: TrajectoryPoint[] = [];
  const violations: string[] = [...errors];

  for (const raw of samples) {
    const parsed = GameSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      violations.push(
        `Malformed recorded snapshot: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
      continue;
    }
    const snap = parsed.data;
    const missing = missingRequiredMetrics(snap, gameplayMode);
    if (missing.length > 0) {
      violations.push(
        `Tick ${snap.tick} missing mandatory telemetry metric(s): ${missing.join(", ")}`,
      );
      continue;
    }
    points.push({
      tick: snap.tick,
      x: getFiniteMetric(snap, "playerX") ?? 0,
      y: getFiniteMetric(snap, "playerY") ?? 0,
      boostCharge: getFiniteMetric(snap, "boostCharge") ?? 0,
      score: getFiniteMetric(snap, "score") ?? 0,
      recentEvents: [...snap.recentEvents],
      snapshot: snap,
    });
  }
  return { points, violations };
}

export interface InputDeliveryBoundary {
  tick: number;
  recentEvents: readonly string[];
  snapshot?: GameSnapshot;
  nativeTouch?: { x: number; y: number; gameplayTarget: boolean };
}

// Real input can arrive several frames after the start snapshot when the browser is busy.
export const ACTION_CONTROL_END_TICK = 90;

// Keep the independent idle run alive beyond a native mobile drag and CDP scheduling.
export const SANDBOX_CONTROL_END_TICK = 64;

export interface CanvasTouchDrag {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export function canvasTouchDragTrace(tick: number, drag: CanvasTouchDrag, width: number, height: number): InputTraceStep {
  const fraction = (value: number, size: number) => Math.max(0, Math.min(1, value / size));
  return {
    tick,
    action: "pointer_drag",
    xRatio: fraction(drag.startX, width),
    yRatio: fraction(drag.startY, height),
    toXRatio: fraction(drag.endX, width),
    toYRatio: fraction(drag.endY, height),
  };
}


export function actionRecordingEndTick(startTick: number, deliveryTick?: number, responseTicks = 18): number {
  return Math.max(28, Math.max(startTick, deliveryTick ?? 0) + responseTicks);
}

export function postRestartRecordingEndTick(
  afterRestartTick: number,
  maxControlTick?: number,
  minTicksAfterClear = 12,
): number {
  const safeAfter = Number.isFinite(afterRestartTick) ? Math.max(0, Math.floor(afterRestartTick)) : 0;
  const desired = Math.max(22, safeAfter + minTicksAfterClear);
  if (typeof maxControlTick === "number" && Number.isFinite(maxControlTick)) {
    const safeMax = Math.floor(maxControlTick);
    if (safeMax >= 22) return Math.min(desired, safeMax);
  }
  return desired;
}

function appendedEvents(before: readonly string[], after: readonly string[]): readonly string[] {
  // The telemetry event list retains a rolling tail. Match its surviving prefix before
  // attributing newly appended events, including a second occurrence of the same event.
  for (let overlap = Math.min(before.length, after.length); overlap > 0; overlap--) {
    if (after.slice(0, overlap).every((event, i) => event === before[before.length - overlap + i])) {
      return after.slice(overlap);
    }
  }
  return after;
}

const CLOCK_METRIC_RE =
  /^(?:tick|fps|frames?|framecount|timestamp|(?:(?:elapsed|delta|wall|wallclock|game|sim|simulation|play|total|round|match|level|stage|wave|turn|run|session|remaining|countdown)?time(?:left|remaining)?|(?:round|match|level|stage|wave|turn|game|sim|play|countdown)?timer|(?:round|match|level|stage|wave|turn|game)?countdown|elapsed|clock|deltatime)(?:ms|s|sec|seconds)?)$/i;

/** Returns true for rendering/round/countdown clock telemetry keys that may legitimately differ across runs. */
export function isClockMetricKey(key: string): boolean {
  return CLOCK_METRIC_RE.test(key.replace(/[-_ ]/g, ""));
}

const AUDIO_AMPLITUDE_METRIC_KEYS = new Set([
  "audioOutputPeak",
  "audioPeakDelta",
  "audioRms",
  "audioWindLevel",
]);

/**
 * Returns true for real-time hardware audio amplitude telemetry keys (e.g. AnalyserNode
 * peaks/RMS from looping BGM) that depend on wall-clock audio decode/playback phase and
 * may legitimately jitter across deterministic simulation runs.
 * Deterministic audio state keys (`audioMuted`, `audioUnlocked`, `audioContextState`,
 * `audioCueCount`) remain strictly diffed, while live peaks are verified by `audio_responsiveness`.
 */
export function isNonDeterministicAudioAmplitudeKey(key: string): boolean {
  return AUDIO_AMPLITUDE_METRIC_KEYS.has(key);
}

function formatDiffValue(value: number | string | boolean | undefined, decimals?: number): string {
  if (typeof value === "number") {
    return Number.isFinite(value) && decimals !== undefined ? value.toFixed(decimals) : String(value);
  }
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

function valuesDiffer(a: unknown, b: unknown, tolerance: number): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tolerance;
  }
  return a !== b;
}

function formatObjectRef(obj: GameSnapshot["objects"][number]): string {
  return obj.sceneId ? `${obj.sceneId}/${obj.objectId}` : obj.objectId;
}

function formatSnapshotDiffSummary(diffs: readonly string[], maxItems = 6): string {
  if (diffs.length === 0) return "no field-level diff captured";
  const shown = diffs.slice(0, maxItems).join("; ");
  return diffs.length > maxItems ? `${shown} (+${diffs.length - maxItems} more)` : shown;
}

function describeObjectsDiff(
  a: GameSnapshot,
  b: GameSnapshot,
  labelA = "ctrl",
  labelB = "input",
): string[] {
  const diffs: string[] = [];
  const aObjs = a.objects;
  const bObjs = b.objects;
  if (aObjs.length !== bObjs.length) {
    diffs.push(`objects.length (${labelA}=${aObjs.length}, ${labelB}=${bObjs.length})`);
  }
  const objectKey = (obj: GameSnapshot["objects"][number]) => JSON.stringify([obj.sceneId, obj.objectId]);
  const byId = new Map<string, GameSnapshot["objects"][number]>();
  const duplicateKeys: string[] = [];
  for (const obj of bObjs) {
    const key = objectKey(obj);
    if (byId.has(key)) duplicateKeys.push(formatObjectRef(obj));
    byId.set(key, obj);
  }
  if (duplicateKeys.length > 0) {
    diffs.push(`objects duplicate id in ${labelB}: ${[...new Set(duplicateKeys)].join(", ")}`);
  }
  const seenA = new Set<string>();
  for (const oa of aObjs) {
    const key = objectKey(oa);
    const ref = formatObjectRef(oa);
    if (seenA.has(key)) {
      diffs.push(`objects duplicate id in ${labelA}: ${ref}`);
      continue;
    }
    seenA.add(key);
    const ob = byId.get(key);
    if (!ob) {
      diffs.push(`object[${ref}] missing in ${labelB}`);
      continue;
    }
    byId.delete(key);
    if (oa.kind !== ob.kind) {
      diffs.push(`object[${ref}].kind (${labelA}=${formatDiffValue(oa.kind)}, ${labelB}=${formatDiffValue(ob.kind)})`);
    }
    if (oa.label !== ob.label) {
      diffs.push(`object[${ref}].label (${labelA}=${formatDiffValue(oa.label)}, ${labelB}=${formatDiffValue(ob.label)})`);
    }
    const ba = oa.screenBounds;
    const bb = ob.screenBounds;
    if (Boolean(ba) !== Boolean(bb)) {
      diffs.push(`object[${ref}].screenBounds (${labelA}=${ba ? "present" : "missing"}, ${labelB}=${bb ? "present" : "missing"})`);
      continue;
    }
    if (ba && bb) {
      for (const field of ["x", "y", "w", "h"] as const) {
        if (valuesDiffer(ba[field], bb[field], 0.005)) {
          diffs.push(
            `object[${ref}].screenBounds.${field} (${labelA}=${formatDiffValue(ba[field], 4)}, ${labelB}=${formatDiffValue(bb[field], 4)})`,
          );
        }
      }
    }
  }
  for (const extra of byId.values()) {
    diffs.push(`object[${formatObjectRef(extra)}] unexpected in ${labelB}`);
  }
  return diffs;
}

function isNonDeterministicTelemetry(a: GameSnapshot, b: GameSnapshot, key: string): boolean {
  if (!isClockMetricKey(key) && !isNonDeterministicAudioAmplitudeKey(key)) return false;
  // Allow clock and real-time hardware audio amplitude telemetry to be sampled sparsely or jitter
  // across runs, but keep string/boolean state and malformed numeric telemetry in the comparison.
  return [a.metrics[key], b.metrics[key]].every(value => value === undefined || Number.isFinite(value));
}

export function describeMetricsDiff(
  a: GameSnapshot,
  b: GameSnapshot,
  allowedKeys?: ReadonlySet<string>,
  labelA = "ctrl",
  labelB = "input",
): string[] {
  const diffs: string[] = [];
  const keys = [...(allowedKeys ?? new Set([...Object.keys(a.metrics), ...Object.keys(b.metrics)]))].sort();
  for (const k of keys) {
    const va = Object.hasOwn(a.metrics, k) ? a.metrics[k] : undefined;
    const vb = Object.hasOwn(b.metrics, k) ? b.metrics[k] : undefined;
    if (!isNonDeterministicTelemetry(a, b, k) && valuesDiffer(va, vb, 0.01)) {
      diffs.push(`metric.${k} (${labelA}=${formatDiffValue(va)}, ${labelB}=${formatDiffValue(vb)})`);
    }
  }
  return diffs;
}

function describeInteractiveSnapshotDiff(
  a: GameSnapshot,
  b: GameSnapshot,
  labelA = "ctrl",
  labelB = "input",
  includeBaselineFields = false,
): string[] {
  const diffs: string[] = [];
  if (includeBaselineFields && a.seed !== b.seed) {
    diffs.push(`seed (${labelA}=${a.seed}, ${labelB}=${b.seed})`);
  }
  if (a.phase !== b.phase) {
    diffs.push(`phase (${labelA}=${a.phase}, ${labelB}=${b.phase})`);
  }
  if (a.sceneId !== b.sceneId) {
    diffs.push(`sceneId (${labelA}=${a.sceneId}, ${labelB}=${b.sceneId})`);
  }
  diffs.push(...describeObjectsDiff(a, b, labelA, labelB));
  diffs.push(...describeMetricsDiff(a, b, undefined, labelA, labelB));
  if (
    includeBaselineFields &&
    (a.recentEvents.length !== b.recentEvents.length ||
      !a.recentEvents.every((event, index) => event === b.recentEvents[index]))
  ) {
    diffs.push(
      `recentEvents (${labelA}=${JSON.stringify(a.recentEvents)}, ${labelB}=${JSON.stringify(b.recentEvents)})`,
    );
  }
  return diffs;
}

function interactiveSnapshotsDiffer(a: GameSnapshot, b: GameSnapshot): boolean {
  return describeInteractiveSnapshotDiff(a, b).length > 0;
}

export const GENERIC_IDLE_REPLAY_BUDGET_MS = 4500;

const MISSING_BOUNDARY_CONTROL = "No same-tick control observation at the trusted input boundary";
const MISSING_POST_INPUT_CONTROL = "No same-tick control observations after trusted interactive input";

function sameInteractiveBaseline(control: GameSnapshot, input: GameSnapshot): boolean {
  return describeInteractiveSnapshotDiff(control, input, "ctrl", "input", true).length === 0;
}

/** Recover sparse frame sampling without treating neighboring simulation ticks as evidence. */
export async function recoverGenericControlCoverage(
  result: { ok: boolean; reason?: string },
  mode: GameplayVerificationMode,
  control: DrainedTrajectory,
  active: DrainedTrajectory,
  controlStart: GameSnapshot | null,
  activeStart: GameSnapshot | null,
  delivery: InputDeliveryBoundary | null,
  collect: (targetTick: number) => Promise<{ control: DrainedTrajectory; start: GameSnapshot | null } | null>,
  maxTick = 120,
): Promise<{ ok: boolean; reason?: string; recoveredControl?: DrainedTrajectory }> {
  if (mode !== "generic-interactive" || result.ok || !delivery || !controlStart || !activeStart ||
      (result.reason !== MISSING_BOUNDARY_CONTROL && result.reason !== MISSING_POST_INPUT_CONTROL)) return result;

  // Don't repeat a long session merely to obtain additional evidence.
  const targetTick = Math.min(maxTick, delivery.tick + 24, active.points.at(-1)?.tick ?? -1);
  if (targetTick < delivery.tick) return result;
  // Frame sampling can skip the same tick in one idle run. Merge only observed points from
  // independent runs with a shared verified pre-input baseline, never neighboring guesses.
  const controlsByTick = new Map(control.points.map(point => [point.tick, point]));
  const observed = new Map([[controlStart.tick, controlStart]]);
  for (const point of control.points) observed.set(point.tick, point.snapshot);
  let latest = result;
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await collect(targetTick);
    if (!retry?.start || retry.control.violations.length > 0 || retry.start.phase !== "playing") continue;
    const startPoint = parseDrainedTrajectory([retry.start], [], mode).points[0];
    if (!startPoint) continue;
    let confirmsEarlyBaseline = false;
    for (const sample of [retry.start, ...retry.control.points.map(point => point.snapshot)]) {
      const first = observed.get(sample.tick);
      if (!first) continue;
      if (!sameInteractiveBaseline(first, sample)) {
        const diffs = describeInteractiveSnapshotDiff(first, sample, "ctrl", "replay", true);
        return {
          ok: false,
          reason: `Independent idle replays disagreed at the same simulation tick ${sample.tick}: ${formatSnapshotDiffSummary(diffs)}`,
        };
      }
      if (sample.tick <= delivery.tick && sample.phase === "playing") confirmsEarlyBaseline = true;
    }
    if (!confirmsEarlyBaseline) continue;
    for (const point of retry.control.points) {
      if (!observed.has(point.tick)) observed.set(point.tick, point.snapshot);
      if (!controlsByTick.has(point.tick)) controlsByTick.set(point.tick, point);
    }
    // Start snapshots are themselves exact observations; a replay may capture the boundary
    // as its first readable snapshot even if the RAF recorder skipped it.
    if (!observed.has(retry.start.tick)) observed.set(retry.start.tick, retry.start);
    if (!controlsByTick.has(retry.start.tick)) {
      controlsByTick.set(retry.start.tick, startPoint);
    }
    const combined: DrainedTrajectory = {
      points: [...controlsByTick.values()].sort((a, b) => a.tick - b.tick),
      violations: [],
    };
    const recovered = evaluateSameTickDifferential(combined, active, controlStart, activeStart, delivery, mode);
    if (recovered.ok) {
      return { ok: true, reason: "Exact same-tick input evidence confirmed by independent idle replay", recoveredControl: combined };
    }
    // A demonstrated mismatch or zero movement is not a sampling gap; never retry it into a pass.
    if (recovered.reason !== MISSING_BOUNDARY_CONTROL && recovered.reason !== MISSING_POST_INPUT_CONTROL) {
      return { ...recovered, recoveredControl: combined };
    }
    latest = recovered;
  }
  return latest;
}

function evaluateInteractiveDifferential(
  ctrlPoints: readonly TrajectoryPoint[],
  inputPoints: readonly TrajectoryPoint[],
  ctrlStart: GameSnapshot,
  inputStart: GameSnapshot,
  delivery: InputDeliveryBoundary,
  mode: "sandbox-pointer" | "generic-interactive",
): { ok: boolean; reason?: string } {
  const controlByTick = new Map([[ctrlStart.tick, ctrlStart]]);
  for (const pt of ctrlPoints) controlByTick.set(pt.tick, pt.snapshot);
  const beforeInput = delivery.snapshot
    ? GameSnapshotSchema.safeParse(delivery.snapshot).data
    : inputPoints.find(pt => pt.tick === delivery.tick && pt.snapshot.phase === "playing")?.snapshot ??
      (inputStart.tick === delivery.tick ? inputStart : undefined);
  if (!beforeInput || beforeInput.tick !== delivery.tick || beforeInput.phase !== "playing") {
    return { ok: false, reason: "Missing pre-input state from the trusted input boundary" };
  }

  const baselineObservations = [
    inputStart,
    ...inputPoints.filter(pt => pt.tick < delivery.tick).map(pt => pt.snapshot),
    beforeInput,
  ];
  for (const input of baselineObservations) {
    const control = controlByTick.get(input.tick);
    if (control) {
      const diffs = describeInteractiveSnapshotDiff(control, input, "ctrl", "input", true);
      if (diffs.length > 0) {
        return {
          ok: false,
          reason: `Cold-start baseline state diverged before input at tick ${input.tick}: ${formatSnapshotDiffSummary(diffs)}`,
        };
      }
    }
  }

  if (!controlByTick.has(delivery.tick)) return { ok: false, reason: MISSING_BOUNDARY_CONTROL };

  const matchedTicks = new Set<number>();
  let previousInputEvents = delivery.recentEvents;
  for (const { snapshot, tick, recentEvents } of inputPoints) {
    if (tick < delivery.tick || (tick === delivery.tick && snapshot.phase === "playing")) continue;
    const control = controlByTick.get(tick);
    if (!control) continue;
    const added = appendedEvents(previousInputEvents, recentEvents);
    previousInputEvents = recentEvents;
    matchedTicks.add(tick);
    if (interactiveSnapshotsDiffer(snapshot, control) || added.some(event =>
      countOccurrences(recentEvents, event) > countOccurrences(control.recentEvents, event),
    )) return { ok: true };
  }
  return {
    ok: false,
    reason: matchedTicks.size === 0
      ? MISSING_POST_INPUT_CONTROL
      : `Real ${mode === "sandbox-pointer" ? "pointer/touch" : "interactive"} input produced zero observable phase, scene, object, metric, or event divergence across ${matchedTicks.size} matched post-input tick(s)`,
  };
}

function findNearestTrajectoryPoint(
  points: readonly TrajectoryPoint[],
  targetTick: number,
): TrajectoryPoint {
  let best = points[0]!;
  let bestDist = Math.abs(best.tick - targetTick);
  for (let i = 1; i < points.length; i++) {
    const pt = points[i]!;
    const dist = Math.abs(pt.tick - targetTick);
    if (dist < bestDist) {
      best = pt;
      bestDist = dist;
    }
  }
  return best;
}

function countOccurrences(list: readonly string[], item: string): number {
  let count = 0;
  for (const el of list) {
    if (el === item) count++;
  }
  return count;
}

function constantControlMetricKeys(ctrlPoints: readonly TrajectoryPoint[]): Set<string> {
  const stable = new Set<string>();
  if (ctrlPoints.length === 0) return stable;
  const first = ctrlPoints[0]!.snapshot.metrics;
  const allKeys = new Set<string>();
  for (const pt of ctrlPoints) {
    for (const k of Object.keys(pt.snapshot.metrics)) allKeys.add(k);
  }
  for (const k of allKeys) {
    const base = first[k];
    let isStable = true;
    for (let i = 1; i < ctrlPoints.length; i++) {
      const cur = ctrlPoints[i]!.snapshot.metrics[k];
      if (typeof base === "number" && typeof cur === "number") {
        if (!Number.isFinite(base) || !Number.isFinite(cur) || Math.abs(base - cur) > 0.01) {
          isStable = false;
          break;
        }
      } else if (base !== cur) {
        isStable = false;
        break;
      }
    }
    if (isStable) stable.add(k);
  }
  return stable;
}

/**
 * Exact Same-Tick Matched Differential (IDENTICAL cold-start conditions, ZERO interpolation,
 * ZERO silently dropped telemetry frames, DISTINCT tick counting!).
 */
export function evaluateSameTickDifferential(
  ctrl: DrainedTrajectory,
  input: DrainedTrajectory,
  snapCtrlStart: GameSnapshot | null,
  snapInputStart: GameSnapshot | null,
  inputDelivery: InputDeliveryBoundary | null,
  gameplayMode: GameplayVerificationMode = "action",
): { ok: boolean; reason?: string; detail?: string } {
  const allViolations = [...ctrl.violations, ...input.violations];
  if (allViolations.length > 0) {
    return {
      ok: false,
      reason: `Mandatory telemetry violation during run (${allViolations.length}): ${allViolations.slice(0, 3).join(" | ")}`,
    };
  }
  if (!snapCtrlStart || !snapInputStart) {
    return {
      ok: false,
      reason: "Missing initial playing snapshot for control or input run",
    };
  }
  if (!inputDelivery || !Number.isSafeInteger(inputDelivery.tick) || inputDelivery.tick < 0 ||
      !Array.isArray(inputDelivery.recentEvents) ||
      !inputDelivery.recentEvents.every((event) => typeof event === "string")) {
    return { ok: false, reason: "Missing first trusted gameplay input delivery tick" };
  }
  const effectiveInputStartTick = Math.max(snapInputStart.tick, inputDelivery.tick);
  if (
    snapCtrlStart.seed !== snapInputStart.seed ||
    snapCtrlStart.sceneId !== snapInputStart.sceneId ||
    snapCtrlStart.phase !== "playing" ||
    snapInputStart.phase !== "playing"
  ) {
    return {
      ok: false,
      reason: `Initial state inconsistency between control (seed=${snapCtrlStart.seed}, scene=${snapCtrlStart.sceneId}, phase=${snapCtrlStart.phase}) and input (seed=${snapInputStart.seed}, scene=${snapInputStart.sceneId}, phase=${snapInputStart.phase}) runs`,
    };
  }

  if (gameplayMode === "sandbox-pointer" || gameplayMode === "generic-interactive") {
    // Pointer sandboxes have the same evidentiary requirements as any interactive game.
    // Comparing a late active tick with the idle run's final (earlier) tick makes idle
    // simulation progress look like controls work even if every input is ignored.
    return evaluateInteractiveDifferential(ctrl.points, input.points, snapCtrlStart, snapInputStart, inputDelivery, gameplayMode);
  }

  const missingCtrlStart = missingRequiredMetrics(snapCtrlStart);
  const missingInputStart = missingRequiredMetrics(snapInputStart);
  if (missingCtrlStart.length > 0 || missingInputStart.length > 0) {
    return {
      ok: false,
      reason: `Initial playing snapshot missing mandatory telemetry metrics: ${[...new Set([...missingCtrlStart, ...missingInputStart])].join(", ")}`,
    };
  }

  // Verify cold-start baseline equivalence BEFORE input is applied so an initial offset
  // between runs can NEVER masquerade as input-driven divergence!
  const ctrlStartX = getFiniteMetric(snapCtrlStart, "playerX")!;
  const ctrlStartY = getFiniteMetric(snapCtrlStart, "playerY")!;
  const inStartX = getFiniteMetric(snapInputStart, "playerX")!;
  const inStartY = getFiniteMetric(snapInputStart, "playerY")!;
  const ctrlStartBoost = getFiniteMetric(snapCtrlStart, "boostCharge")!;
  const inStartBoost = getFiniteMetric(snapInputStart, "boostCharge")!;
  const ctrlStartScore = getFiniteMetric(snapCtrlStart, "score")!;
  const inStartScore = getFiniteMetric(snapInputStart, "score")!;
  const ctrlStartRings = getFiniteMetric(snapCtrlStart, "ringsPassed")!;
  const inStartRings = getFiniteMetric(snapInputStart, "ringsPassed")!;
  const ctrlStartHull = getFiniteMetric(snapCtrlStart, "hull")!;
  const inStartHull = getFiniteMetric(snapInputStart, "hull")!;
  const ctrlStartUpgrades = getFiniteMetric(snapCtrlStart, "upgradeCount")!;
  const inStartUpgrades = getFiniteMetric(snapInputStart, "upgradeCount")!;

  const startDx = Math.abs(inStartX - ctrlStartX);
  const startDy = Math.abs(inStartY - ctrlStartY);
  const startDBoost = Math.abs(inStartBoost - ctrlStartBoost);
  // Allow slight Y progression if initial snapshot tick differs by a couple of ticks after start,
  // while comparing identical early ticks strictly if both runs captured them!
  const tickGap = Math.abs(snapInputStart.tick - snapCtrlStart.tick);
  const maxAllowedStartDy = 4 + tickGap * 8;
  if (
    startDx > 4 ||
    startDy > maxAllowedStartDy ||
    startDBoost > 0.06 ||
    ctrlStartScore !== inStartScore ||
    ctrlStartRings !== inStartRings ||
    ctrlStartHull !== inStartHull ||
    ctrlStartUpgrades !== inStartUpgrades
  ) {
    const divergedFields: string[] = [];
    if (startDx > 4) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(ctrlStartX)}, input=${formatDiffValue(inStartX)})`);
    if (startDy > maxAllowedStartDy) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(ctrlStartY)}, input=${formatDiffValue(inStartY)})`);
    if (startDBoost > 0.06) divergedFields.push(`metric.boostCharge (ctrl=${formatDiffValue(ctrlStartBoost)}, input=${formatDiffValue(inStartBoost)})`);
    if (ctrlStartScore !== inStartScore) divergedFields.push(`metric.score (ctrl=${ctrlStartScore}, input=${inStartScore})`);
    if (ctrlStartRings !== inStartRings) divergedFields.push(`metric.ringsPassed (ctrl=${ctrlStartRings}, input=${inStartRings})`);
    if (ctrlStartHull !== inStartHull) divergedFields.push(`metric.hull (ctrl=${ctrlStartHull}, input=${inStartHull})`);
    if (ctrlStartUpgrades !== inStartUpgrades) divergedFields.push(`metric.upgradeCount (ctrl=${ctrlStartUpgrades}, input=${inStartUpgrades})`);
    return {
      ok: false,
      reason: `Cold-start baseline state diverged before input (startDx=${startDx.toFixed(2)}, startDy=${startDy.toFixed(2)}, startDBoost=${startDBoost.toFixed(2)}, score=${ctrlStartScore}/${inStartScore}, tickGap=${tickGap}): ${formatSnapshotDiffSummary(divergedFields)}`,
    };
  }

  if (ctrl.points.length < 3 || input.points.length < 3) {
    return {
      ok: false,
      reason: `Insufficient telemetry samples with all required metrics (${REQUIRED_GAMEPLAY_NUMERIC_METRICS.join(", ")}) for exact same-tick differential (ctrl=${ctrl.points.length}, input=${input.points.length})`,
    };
  }

  const ctrlByTick = new Map<number, TrajectoryPoint>();
  for (const pt of ctrl.points) {
    if (!ctrlByTick.has(pt.tick)) {
      ctrlByTick.set(pt.tick, pt);
    }
  }

  // Verify trustworthy pre-input baseline anchor at `snapInputStart.tick` (exact same-tick control
  // sample, identical start snapshot tick, or tightly bounded control bracket) so an unanchored
  // constant offset can NEVER masquerade as input divergence!
  const ctrlAtInStart = ctrlByTick.get(snapInputStart.tick);
  let sameRefStart: { x: number; y: number; boost: number } | null = null;
  if (ctrlAtInStart) {
    const refDx = Math.abs(inStartX - ctrlAtInStart.x);
    const refDy = Math.abs(inStartY - ctrlAtInStart.y);
    const refDBoost = Math.abs(inStartBoost - ctrlAtInStart.boostCharge);
    if (refDx > 4 || refDy > 6 || refDBoost > 0.06) {
      const divergedFields: string[] = [];
      if (refDx > 4) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(ctrlAtInStart.x)}, input=${formatDiffValue(inStartX)})`);
      if (refDy > 6) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(ctrlAtInStart.y)}, input=${formatDiffValue(inStartY)})`);
      if (refDBoost > 0.06) divergedFields.push(`metric.boostCharge (ctrl=${formatDiffValue(ctrlAtInStart.boostCharge)}, input=${formatDiffValue(inStartBoost)})`);
      return {
        ok: false,
        reason: `Pre-input baseline diverged at input start tick ${snapInputStart.tick} (dx=${refDx.toFixed(2)}, dy=${refDy.toFixed(2)}, dBoost=${refDBoost.toFixed(2)}): ${formatSnapshotDiffSummary(divergedFields)}`,
      };
    }
    sameRefStart = {
      x: ctrlAtInStart.x,
      y: ctrlAtInStart.y,
      boost: ctrlAtInStart.boostCharge,
    };
  } else if (snapCtrlStart.tick === snapInputStart.tick) {
    // Already validated `startDx <= 4`, `startDy <= 4`, `startDBoost <= 0.06` at exact same tick above.
    sameRefStart = { x: ctrlStartX, y: ctrlStartY, boost: ctrlStartBoost };
  } else {
    // Require a tightly bounded bracket `[prevCtrl, nextCtrl]` surrounding `snapInputStart.tick`
    // (incorporating `snapCtrlStart` as a known zero-input control point if it precedes `snapInputStart`).
    type AnchorPt = { tick: number; x: number; y: number; boostCharge: number };
    const ctrlAnchors: AnchorPt[] = ctrl.points.map((pt) => ({
      tick: pt.tick,
      x: pt.x,
      y: pt.y,
      boostCharge: pt.boostCharge,
    }));
    if (!ctrlByTick.has(snapCtrlStart.tick)) {
      ctrlAnchors.push({
        tick: snapCtrlStart.tick,
        x: ctrlStartX,
        y: ctrlStartY,
        boostCharge: ctrlStartBoost,
      });
    }
    ctrlAnchors.sort((a, b) => a.tick - b.tick);

    let prevCtrl: AnchorPt | undefined;
    let nextCtrl: AnchorPt | undefined;
    for (const pt of ctrlAnchors) {
      if (pt.tick < snapInputStart.tick) prevCtrl = pt;
      else if (pt.tick > snapInputStart.tick && !nextCtrl) nextCtrl = pt;
    }

    if (!prevCtrl || !nextCtrl) {
      return {
        ok: false,
        reason: `Missing trustworthy pre-input control anchor at input start tick ${snapInputStart.tick} (no exact control sample or surrounding control bracket)`,
      };
    }
    const bracketSpan = nextCtrl.tick - prevCtrl.tick;
    if (bracketSpan > 12) {
      return {
        ok: false,
        reason: `Pre-input control bracket [${prevCtrl.tick}..${nextCtrl.tick}] is too wide (span=${bracketSpan} > 12) to anchor input start tick ${snapInputStart.tick}`,
      };
    }
    const minX = Math.min(prevCtrl.x, nextCtrl.x) - 4;
    const maxX = Math.max(prevCtrl.x, nextCtrl.x) + 4;
    const minY = Math.min(prevCtrl.y, nextCtrl.y) - 6;
    const maxY = Math.max(prevCtrl.y, nextCtrl.y) + 6;
    const minB = Math.min(prevCtrl.boostCharge, nextCtrl.boostCharge) - 0.06;
    const maxB = Math.max(prevCtrl.boostCharge, nextCtrl.boostCharge) + 0.06;
    const frac = (snapInputStart.tick - prevCtrl.tick) / bracketSpan;
    const expectedX = prevCtrl.x + (nextCtrl.x - prevCtrl.x) * frac;
    const expectedY = prevCtrl.y + (nextCtrl.y - prevCtrl.y) * frac;
    const expectedB = prevCtrl.boostCharge + (nextCtrl.boostCharge - prevCtrl.boostCharge) * frac;
    if (
      inStartX < minX ||
      inStartX > maxX ||
      inStartY < minY ||
      inStartY > maxY ||
      inStartBoost < minB ||
      inStartBoost > maxB ||
      Math.abs(inStartX - expectedX) > 4 ||
      Math.abs(inStartY - expectedY) > 6 ||
      Math.abs(inStartBoost - expectedB) > 0.06
    ) {
      return {
        ok: false,
        reason: `Pre-input baseline diverged outside bounded control bracket [${prevCtrl.tick}..${nextCtrl.tick}] at input start tick ${snapInputStart.tick}`,
      };
    }
  }

  // Treat the delivery tick as part of the baseline. Only subsequent ticks can establish a response.
  let previousInputEvents = inputDelivery.recentEvents;
  for (const pt of input.points) {
    if (pt.tick > effectiveInputStartTick) continue;
    if (pt.tick >= inputDelivery.tick) previousInputEvents = pt.recentEvents;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    const earlyDx = Math.abs(pt.x - baseline.x);
    const earlyDy = Math.abs(pt.y - baseline.y);
    const earlyDBoost = Math.abs(pt.boostCharge - baseline.boostCharge);
    const divergedStateKeys = ["score", "hull", "maxHull", "ringsPassed", "upgradeCount"].filter(
      (metric) => pt.snapshot.metrics[metric] !== baseline.snapshot.metrics[metric],
    );
    if (earlyDx > 4 || earlyDy > 6 || earlyDBoost > 0.06 || divergedStateKeys.length > 0) {
      const divergedFields: string[] = [];
      if (earlyDx > 4) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(baseline.x)}, input=${formatDiffValue(pt.x)})`);
      if (earlyDy > 6) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(baseline.y)}, input=${formatDiffValue(pt.y)})`);
      if (earlyDBoost > 0.06) divergedFields.push(`metric.boostCharge (ctrl=${formatDiffValue(baseline.boostCharge)}, input=${formatDiffValue(pt.boostCharge)})`);
      for (const metric of divergedStateKeys) {
        divergedFields.push(
          `metric.${metric} (ctrl=${formatDiffValue(baseline.snapshot.metrics[metric])}, input=${formatDiffValue(pt.snapshot.metrics[metric])})`,
        );
      }
      return {
        ok: false,
        reason: `Pre-input baseline diverged at matched pre-input tick ${pt.tick} (dx=${earlyDx.toFixed(2)}, dy=${earlyDy.toFixed(2)}, dBoost=${earlyDBoost.toFixed(2)}): ${formatSnapshotDiffSummary(divergedFields)}`,
      };
    }
  }

  let bestDx = 0;
  let bestDy = 0;
  let bestDBoost = 0;
  const matchedTickSet = new Set<number>();
  let inputBoostEvent = false;
  const minPostInputTick = Math.max(8, effectiveInputStartTick + 1);

  for (const pt of input.points) {
    if (pt.tick <= effectiveInputStartTick) continue;
    const added = appendedEvents(previousInputEvents, pt.recentEvents);
    previousInputEvents = pt.recentEvents;
    if (pt.tick < minPostInputTick) continue;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    matchedTickSet.add(pt.tick);
    if (sameRefStart) {
      // Both origins are at the EXACT SAME pre-input tick -> relative displacement eliminates any tiny sub-threshold jitter!
      const inDispX = pt.x - inStartX;
      const ctrlDispX = baseline.x - sameRefStart.x;
      const inDispY = pt.y - inStartY;
      const ctrlDispY = baseline.y - sameRefStart.y;
      bestDx = Math.max(bestDx, Math.abs(inDispX - ctrlDispX));
      bestDy = Math.max(bestDy, Math.abs(inDispY - ctrlDispY));
      bestDBoost = Math.max(
        bestDBoost,
        (baseline.boostCharge - sameRefStart.boost) - (pt.boostCharge - inStartBoost),
      );
    } else {
      // Tightly bracketed pre-input anchor: compare DIRECTLY at exact post-input matched tick.
      bestDx = Math.max(bestDx, Math.abs(pt.x - baseline.x));
      bestDy = Math.max(bestDy, Math.abs(pt.y - baseline.y));
      bestDBoost = Math.max(bestDBoost, baseline.boostCharge - pt.boostCharge);
    }
    if (added.includes("boost") && !baseline.recentEvents.includes("boost")) {
      inputBoostEvent = true;
    }
  }

  if (matchedTickSet.size < 2) {
    return {
      ok: false,
      reason: `Insufficient distinct exact matching simulation ticks between control and input runs (matchedDistinct=${matchedTickSet.size})`,
    };
  }

  if (bestDx >= 8 || bestDy >= 14 || bestDBoost >= 0.08 || inputBoostEvent) {
    return { ok: true, detail: `matchedDistinct=${matchedTickSet.size}, maxDx=${bestDx.toFixed(2)}, maxDy=${bestDy.toFixed(2)}` };
  }

  return {
    ok: false,
    reason: `Real input produced zero divergence from identical cold-start zero-input baseline across ${matchedTickSet.size} distinct matched tick(s) (maxDx=${bestDx.toFixed(2)}, maxDy=${bestDy.toFixed(2)}, maxDBoost=${bestDBoost.toFixed(2)})`,
  };
}

export function evaluateRestartCleanliness(
  inStart: GameSnapshot | null,
  inEnd: GameSnapshot | null,
  afterRestart: GameSnapshot | null,
  ctrlPoints: readonly TrajectoryPoint[],
  postRestartDrained: DrainedTrajectory,
  expectedSeed: number,
  expectedSceneId: string,
  gameplayMode: GameplayVerificationMode = "action",
): { ok: boolean; reason?: string; detail?: string } {
  if (postRestartDrained.violations.length > 0) {
    return {
      ok: false,
      reason: `Mandatory telemetry violation after restart: ${postRestartDrained.violations.slice(0, 3).join(" | ")}`,
    };
  }
  if (!inStart || !inEnd || !afterRestart) {
    return { ok: false, reason: "window.__PRESSMAKE__ snapshot unavailable for restart verification" };
  }
  if (afterRestart.seed !== expectedSeed || afterRestart.sceneId !== expectedSceneId) {
    return {
      ok: false,
      reason: `Restart mutated seed/scene: got (seed=${afterRestart.seed}, scene=${afterRestart.sceneId}), expected (seed=${expectedSeed}, scene=${expectedSceneId})`,
    };
  }
  if (gameplayMode === "sandbox-pointer") {
    if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
      return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
    }
    if (afterRestart.tick >= inEnd.tick) {
      return {
        ok: false,
        reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
      };
    }
    if (ctrlPoints.length < 2 || postRestartDrained.points.length < 1) {
      return {
        ok: false,
        reason: `Insufficient post-restart sandbox samples to verify clean reset (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
      };
    }
    for (const pt of postRestartDrained.points) {
      if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
        return {
          ok: false,
          reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}`,
        };
      }
    }
    const controlByTick = new Map(ctrlPoints.map(point => [point.tick, point.snapshot]));
    let compared = 0;
    for (const point of postRestartDrained.points) {
      if (point.snapshot.phase !== "playing") continue;
      const clean = controlByTick.get(point.tick);
      if (!clean) continue;
      compared++;
      const restartDiffs = describeInteractiveSnapshotDiff(clean, point.snapshot, "ctrl", "postRestart", false);
      if (restartDiffs.length > 0) {
        return {
          ok: false,
          reason: `Post-restart gameplay state diverged from clean baseline at tick ${point.tick}: ${formatSnapshotDiffSummary(restartDiffs)}`,
        };
      }
    }
    if (!compared) {
      return { ok: false, reason: "No same-tick control observations in playing phase after sandbox restart" };
    }
    return { ok: true };
  }
  if (gameplayMode === "generic-interactive") {
    if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
      return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
    }
    if (afterRestart.tick >= inEnd.tick) {
      return {
        ok: false,
        reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
      };
    }
    if (ctrlPoints.length < 1 || postRestartDrained.points.length < 1) {
      return {
        ok: false,
        reason: `Insufficient post-restart telemetry samples to verify clean reset (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
      };
    }
    for (const pt of postRestartDrained.points) {
      if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
        return {
          ok: false,
          reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}`,
        };
      }
    }
    const startScore = getFiniteMetric(inStart, "score");
    const afterScore = getFiniteMetric(afterRestart, "score");
    if (startScore !== null && afterScore !== null && Math.abs(afterScore - startScore) > 0.01) {
      return {
        ok: false,
        reason: `Score failed to reset to baseline after restart (baseline=${startScore}, got=${afterScore})`,
      };
    }
    const ctrlByTick = new Map<number, TrajectoryPoint>();
    for (const pt of ctrlPoints) {
      if (!ctrlByTick.has(pt.tick)) ctrlByTick.set(pt.tick, pt);
    }
    for (const { snapshot, tick } of postRestartDrained.points) {
      const baseline = ctrlByTick.get(tick)?.snapshot;
      if (!baseline || baseline.phase !== "playing" || snapshot.phase !== "playing") continue;
      const diffs = describeInteractiveSnapshotDiff(baseline, snapshot, "ctrl", "postRestart");
      if (diffs.length > 0) {
        return {
          ok: false,
          reason: `Post-restart object identities or state diverged from clean baseline at tick ${tick}: ${formatSnapshotDiffSummary(diffs)}`,
        };
      }
    }
    const postEnd = postRestartDrained.points[postRestartDrained.points.length - 1]!.snapshot;
    const exactEndBaseline = ctrlByTick.get(postEnd.tick)?.snapshot;
    const baselineRef =
      exactEndBaseline ?? findNearestTrajectoryPoint(ctrlPoints, postEnd.tick).snapshot;
    const postRestartObjDiffs = describeObjectsDiff(baselineRef, postEnd, "ctrl", "postRestart");
    if (postRestartObjDiffs.length > 0) {
      return {
        ok: false,
        reason: `Post-restart object identities or state diverged from clean baseline at tick ${postEnd.tick} (baselineTick=${baselineRef.tick}): ${formatSnapshotDiffSummary(postRestartObjDiffs)}`,
      };
    }
    const stableCtrlMetrics = constantControlMetricKeys(ctrlPoints);
    const metricDiffs = describeMetricsDiff(baselineRef, postEnd, exactEndBaseline ? undefined : stableCtrlMetrics, "ctrl", "postRestart");
    if (metricDiffs.length > 0) {
      return {
        ok: false,
        reason: `Post-restart metrics diverged from clean baseline at tick ${postEnd.tick} (baselineTick=${baselineRef.tick}): ${formatSnapshotDiffSummary(metricDiffs)}`,
      };
    }
    return { ok: true };
  }
  const missingStart = missingRequiredMetrics(inStart);
  const missingEnd = missingRequiredMetrics(inEnd);
  const missingAfter = missingRequiredMetrics(afterRestart);
  if (missingStart.length > 0 || missingEnd.length > 0 || missingAfter.length > 0) {
    return {
      ok: false,
      reason: `Missing required metrics for restart verification: ${[...new Set([...missingStart, ...missingEnd, ...missingAfter])].join(", ")}`,
    };
  }

  const movedDist = Math.hypot(
    getFiniteMetric(inEnd, "playerX")! - getFiniteMetric(inStart, "playerX")!,
    getFiniteMetric(inEnd, "playerY")! - getFiniteMetric(inStart, "playerY")!,
  );
  const inScore = getFiniteMetric(inEnd, "score")!;
  const inBoost = getFiniteMetric(inEnd, "boostCharge")!;
  const stateMutated = inEnd.tick >= 12 && (inScore > 0 || movedDist > 20 || inBoost < 0.95);
  if (!stateMutated) {
    return {
      ok: false,
      reason: `Insufficient gameplay state progression before restart (tick=${inEnd.tick}, score=${inScore}, movedDist=${movedDist.toFixed(1)})`,
    };
  }

  if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
    return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
  }

  const score = getFiniteMetric(afterRestart, "score")!;
  const ringsPassed = getFiniteMetric(afterRestart, "ringsPassed")!;
  const hull = getFiniteMetric(afterRestart, "hull")!;
  const maxHull = getFiniteMetric(afterRestart, "maxHull")!;
  const upgradeCount = getFiniteMetric(afterRestart, "upgradeCount")!;
  const boostCharge = getFiniteMetric(afterRestart, "boostCharge")!;

  if (score !== 0) {
    return { ok: false, reason: `Score failed to reset to 0 after restart (got ${score})` };
  }
  if (ringsPassed !== 0) {
    return { ok: false, reason: `ringsPassed failed to reset to 0 after restart (got ${ringsPassed})` };
  }
  if (hull !== maxHull) {
    return { ok: false, reason: `Hull failed to restore to maxHull (${hull}/${maxHull})` };
  }
  if (upgradeCount !== 0) {
    return { ok: false, reason: `upgradeCount failed to reset to 0 (got ${upgradeCount})` };
  }
  if (boostCharge < 0.9) {
    return { ok: false, reason: `boostCharge failed to reset after restart (got ${boostCharge})` };
  }
  if (afterRestart.tick >= inEnd.tick) {
    return {
      ok: false,
      reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
    };
  }

  const startX = getFiniteMetric(inStart, "playerX")!;
  const startY = getFiniteMetric(inStart, "playerY")!;
  const afterX = getFiniteMetric(afterRestart, "playerX")!;
  const afterY = getFiniteMetric(afterRestart, "playerY")!;
  const restartDist = Math.hypot(afterX - startX, afterY - startY);
  if (movedDist > 40 && restartDist >= movedDist * 0.85) {
    return {
      ok: false,
      reason: `Player position failed to reset near spawn (movedDist=${movedDist.toFixed(1)}, restartDist=${restartDist.toFixed(1)})`,
    };
  }

  if (ctrlPoints.length < 3 || postRestartDrained.points.length < 2) {
    return {
      ok: false,
      reason: `Insufficient post-restart trajectory samples to verify baseline dynamics (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
    };
  }
  const ctrlByTick = new Map<number, TrajectoryPoint>();
  for (const pt of ctrlPoints) {
    if (!ctrlByTick.has(pt.tick)) ctrlByTick.set(pt.tick, pt);
  }
  const matchedPostRestartTicks = new Set<number>();
  for (const pt of postRestartDrained.points) {
    if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
      return {
        ok: false,
        reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}: got (seed=${pt.snapshot.seed}, scene=${pt.snapshot.sceneId}), expected (seed=${expectedSeed}, scene=${expectedSceneId})`,
      };
    }
    if (pt.tick < 8) continue;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    matchedPostRestartTicks.add(pt.tick);
    const dx = Math.abs(pt.x - baseline.x);
    const dy = Math.abs(pt.y - baseline.y);
    if (dx > 6 || dy > 12) {
      const divergedFields: string[] = [];
      if (dx > 6) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(baseline.x)}, postRestart=${formatDiffValue(pt.x)})`);
      if (dy > 12) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(baseline.y)}, postRestart=${formatDiffValue(pt.y)})`);
      return {
        ok: false,
        reason: `Post-restart zero-input dynamics diverged from cold-start baseline at tick ${pt.tick} (dx=${dx.toFixed(2)}, dy=${dy.toFixed(2)}): ${formatSnapshotDiffSummary(divergedFields)} — state leaked across restart`,
      };
    }
  }
  if (matchedPostRestartTicks.size < 2) {
    return {
      ok: false,
      reason: `Insufficient distinct exact matching ticks between post-restart run and cold-start baseline (matchedDistinct=${matchedPostRestartTicks.size})`,
    };
  }

  return { ok: true, detail: `beforeTick=${inEnd.tick}, movedDist=${movedDist.toFixed(2)}, matchedDistinct=${matchedPostRestartTicks.size}` };
}

/**
 * Formats an evidence path relative to `evidenceBaseDir` (POSIX separators) when supplied so
 * evidence records stay valid even if the user moves or copies the project across machines/OSes!
 */
export function formatStoredEvidencePath(absPath: string, evidenceBaseDir?: string): string {
  if (!evidenceBaseDir) return absPath;
  const rel = path.relative(path.resolve(evidenceBaseDir), path.resolve(absPath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return absPath;
  }
  return rel.split(path.sep).join("/");
}

/**
 * Shared final evidence builder & authoritative `evaluatePromotionGate` runner used by
 * BOTH PlaywrightPlaytestRunner and ElectronPlaytestRunner!
 */
export function finalizeGatedEvidence(params: {
  evidenceId: string;
  artifactDigestHex: string;
  suiteVersion: string;
  profile: PlaytestProfile;
  seed: number;
  startSceneId: string;
  environments: RuntimeEnvironmentInfo[];
  assertions: AssertionResult[];
  contactSheetPaths: string[];
  tracePath: string;
  consoleErrors: string[];
  waivedConsoleErrors: string[];
  pageErrors: string[];
  allViewportsDetectedHook: boolean;
  durationMs: number;
  evidenceBaseDir?: string;
  qualityRuns?: ViewportQuality[];
  visualAssessment?: VisualAssessment;
  uiCraft?: import("@pressmake/protocol").UiCraftReport;
  gestureProbeEvidence?: readonly import("@pressmake/protocol").MobileGestureProbeEvidence[];
}): PlaytestEvidence {
  const hookDetected = params.allViewportsDetectedHook && params.environments.length > 0;
  const smokeAuthorized = Boolean(params.profile.allowSmokePromotion);
  const hasErrors = params.pageErrors.length > 0 || params.consoleErrors.length > 0;
  const qualityRuns = (params.qualityRuns ?? []).map(run => ({
    ...run,
    runtime: {
      ...run.runtime,
      localizedInteractionVerified: Boolean(params.profile.experienceProbe?.metric && run.frames.localizedInputExercised &&
        ["real_input_moves_player", "representative_action_replayed"].every(id => params.assertions.some(assertion =>
          assertion.id === id && assertion.viewportId === run.viewport && assertion.mandatory && assertion.passed))),
    },
  }));
  const assertions = [...params.assertions];
  const uiLayoutAudit: NonNullable<PlaytestEvidence["uiLayoutAudit"]> = [];
  if (params.profile.requireAudioResponse !== false) {
    for (const run of qualityRuns) {
      if (run.runtime.hostAudioVerified === false && run.runtime.hostAudioDiscrepancy) {
        assertions.push({
          id: "host_audio_matches_report",
          viewportId: run.viewport,
          name: "Reported audible cues match the host audio measurement",
          mandatory: true,
          passed: false,
          message: run.runtime.hostAudioDiscrepancy,
        });
      }
    }
  }
  const gameplayAssertionsPassed = !assertions.some(a => a.mandatory && !a.passed);
  for (const run of qualityRuns) {
    const uiAudit = run.uiLayoutAudit ?? run.runtime.uiLayoutAudit;
    if (uiAudit?.dimensions && params.environments.some(env => env.viewportId === run.viewport)) {
      uiLayoutAudit.push({
        viewportId: run.viewport,
        ...(uiAudit.tick !== undefined ? { tick: uiAudit.tick } : {}),
        ...(uiAudit.phase ? { phase: uiAudit.phase } : {}),
        ...(uiAudit.safeRectCss ? { safeRectCss: uiAudit.safeRectCss } : {}),
        ...(uiAudit.safeAreaSource ? { safeAreaSource: uiAudit.safeAreaSource } : {}),
        dimensions: uiAudit.dimensions,
      });
    }
    const blockingFindings = (uiAudit?.findings ?? []).filter((f) => f.severity === "blocking");
    const uiFailed = Boolean(uiAudit?.probeDetected && (uiAudit.passed === false || blockingFindings.length > 0));
    if (uiFailed && !assertions.some((a) => a.id === "ui_layout_audit" && a.viewportId === run.viewport)) {
      const topHints = rankAndCapUiLayoutFixHints(
        (uiAudit?.fixHints ?? blockingFindings).filter(hint => hint.severity === "blocking"), 3,
      );
      const message = topHints.length > 0
        ? topHints
            .map((h) => `[${h.code}] ${h.target}${h.blocker ? `<-${h.blocker}` : ""}: ${h.hint}`)
            .join("; ")
        : "UI layout or pure-canvas credibility audit failed";
      assertions.push({
        id: "ui_layout_audit",
        viewportId: run.viewport,
        name: "Dual-viewport UI layout, touch ergonomics, safe area, and pure canvas credibility",
        mandatory: true,
        passed: false,
        message,
        ...(uiAudit?.tick !== undefined ? { tick: uiAudit.tick } : {}),
      });
    }
  }
  const anyMandatoryFailed = assertions.some((a) => a.mandatory && !a.passed);
  const missingEvidenceFrames =
    params.contactSheetPaths.length < Math.max(1, params.profile.viewports.length);

  const verificationLevel: PlaytestEvidence["verificationLevel"] =
    hasErrors || anyMandatoryFailed || missingEvidenceFrames
      ? "failed"
      : hookDetected
        ? "gameplay_verified"
        : "boot_smoke_only";

  const provisionalPromotable =
    verificationLevel === "gameplay_verified" ||
    (verificationLevel === "boot_smoke_only" && smokeAuthorized);

  const storedAssertions = assertions.map((a) => ({
    ...a,
    ...(a.screenshotPath
      ? { screenshotPath: formatStoredEvidencePath(a.screenshotPath, params.evidenceBaseDir) }
      : {}),
  }));
  const storedContactSheets = params.contactSheetPaths.map((p) =>
    formatStoredEvidencePath(p, params.evidenceBaseDir),
  );
  const storedTracePath = formatStoredEvidencePath(params.tracePath, params.evidenceBaseDir);

  const qualityAssessment = assessViewportQuality(params.artifactDigestHex, params.suiteVersion, params.profile,
    params.environments, qualityRuns, hookDetected && !hasErrors && !missingEvidenceFrames && gameplayAssertionsPassed);
  const measuredVisual = assessVisualCraft(params.profile, qualityAssessment, qualityRuns);
  const detectedSceneAudits = qualityRuns.flatMap((run) =>
    run.runtime.sceneAudit?.probeDetected && run.runtime.sceneAudit.viewportId === run.viewport ? [run.runtime.sceneAudit] : [],
  );
  const sceneAuditSummary = detectedSceneAudits.length > 0
    ? summarizeSceneAudits(detectedSceneAudits, params.profile.lookPreset, params.profile.sceneAuditPolicy,
        sceneAuditCameraContextForProfile(params.profile))
    : undefined;
  let visualAssessment = params.visualAssessment ?? measuredVisual;
  if (params.visualAssessment && measuredVisual) {
    const canonicalFrames = (assessment: VisualAssessment) =>
      canonicalJson(JSON.parse(JSON.stringify(assessment.viewportEvidence ?? [])));
    if (canonicalFrames(params.visualAssessment) !== canonicalFrames(measuredVisual)) {
      visualAssessment = {
        ...params.visualAssessment,
        verdict: "rejected",
        blockingIssues: [...params.visualAssessment.blockingIssues, "Visual assessment does not match host-captured screenshots and telemetry"],
      };
    }
  }
  const effectiveUiCraft = params.uiCraft ?? visualAssessment?.uiCraft ?? assessUiCraftEvidence(params.profile, params.artifactDigestHex, qualityRuns);
  const gestureProbeEvidence = params.gestureProbeEvidence ?? qualityRuns.flatMap((run) => run.gestureProbeEvidence ? [run.gestureProbeEvidence] : []);
  const candidateEvidence: PlaytestEvidence = {
    evidenceId: params.evidenceId,
    ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
    qualityAssessment,
    ...(visualAssessment ? { visualAssessment } : {}),
    ...(sceneAuditSummary ? { sceneAudit: sceneAuditSummary } : {}),
    ...(uiLayoutAudit.length ? { uiLayoutAudit } : {}),
    ...(effectiveUiCraft ? { uiCraft: effectiveUiCraft } : {}),
    ...(params.profile.mobileControlProfile ? { mobileControlProfile: params.profile.mobileControlProfile } : {}),
    ...(gestureProbeEvidence.length ? { gestureProbeEvidence: [...gestureProbeEvidence].slice(0, 24) } : {}),
    artifactDigestHex: params.artifactDigestHex,
    testSuiteVersion: params.suiteVersion,
    seed: params.seed,
    startSceneId: params.startSceneId,
    gameplayMode: params.profile.gameplayMode ?? "action",
    hookDetected,
    smokePromotionAuthorized: smokeAuthorized,
    verificationLevel,
    promotable: provisionalPromotable,
    environments: params.environments,
    assertions: storedAssertions,
    contactSheetPaths: storedContactSheets,
    tracePath: storedTracePath,
    consoleErrors: params.consoleErrors,
    waivedConsoleErrors: params.waivedConsoleErrors,
    pageErrors: params.pageErrors,
    durationMs: Math.max(0, params.durationMs),
    createdAt: new Date().toISOString(),
  };

  const gate = evaluatePromotionGate(candidateEvidence, params.profile, {
    artifactDigestHex: params.artifactDigestHex,
    testSuiteVersion: params.suiteVersion,
    seed: params.seed,
    startSceneId: params.startSceneId,
  });

  const { visualAssessment: rawVisualAssessment, ...baseCandidate } = candidateEvidence;
  const boundVisualAssessment =
    rawVisualAssessment && rawVisualAssessment.artifactDigestHex === params.artifactDigestHex
      ? rawVisualAssessment
      : undefined;

  return PlaytestEvidenceSchema.parse({
    ...baseCandidate,
    ...(boundVisualAssessment ? { visualAssessment: boundVisualAssessment } : {}),
    promotable: gate.promotable,
    verificationLevel: gate.promotable ? candidateEvidence.verificationLevel : "failed",
  });
}

/** Shared in-page scripts usable identically in Playwright `page.evaluate` & Electron `executeJavaScript`. */
export const IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN = `(() => {
  const contexts = new WeakMap();
  const drawn = new WeakSet();
  const visibleDraws = new WeakSet();
  const drawSequence = new WeakMap();
  const pendingCaptures = new WeakMap();
  const captureIdentity = () => {
    const s = window.__PRESSMAKE__?.getSnapshot?.();
    return s && { phase: s.phase, seed: s.seed, sceneId: s.sceneId, tick: s.tick };
  };
  const sameIdentity = (a, b) => Boolean(a && b &&
    a.tick === b.tick && a.phase === b.phase && a.seed === b.seed && a.sceneId === b.sceneId);
  const nativeRequestFrame = window.requestAnimationFrame.bind(window);
  const nativeCancelFrame = window.cancelAnimationFrame.bind(window);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const nativeToDataURL = HTMLCanvasElement.prototype.toDataURL;
  const nativeApply = Reflect.apply;
  const framebuffers = new WeakMap();
  const adapters = new WeakMap();
  const configured = new WeakMap();
  const wrap = (proto, key, observe) => {
    const original = proto?.[key];
    if (typeof original !== "function") return;
    Object.defineProperty(proto, key, {
      configurable: true, writable: true,
      value: function (...args) {
        const result = Reflect.apply(original, this, args);
        observe(this, args, result);
        return result;
      },
    });
  };
  wrap(HTMLCanvasElement.prototype, "getContext", (canvas, [kind], gl) => {
    const backend = kind === "2d" ? "canvas2d" : kind === "experimental-webgl" ? "webgl" : kind;
    if (gl && ["canvas2d", "webgl", "webgl2", "webgpu"].includes(backend)) {
      contexts.set(canvas, { backend, context: gl });
    }
  });
  for (const proto of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
    wrap(proto, "bindFramebuffer", (gl, [target, framebuffer]) => {
      if (target !== gl.READ_FRAMEBUFFER) framebuffers.set(gl, framebuffer);
    });
    for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements"]) {
      wrap(proto, method, gl => {
        drawn.add(gl);
        if (!framebuffers.get(gl)) {
          visibleDraws.add(gl);
          drawSequence.set(gl, (drawSequence.get(gl) ?? 0) + 1);
          const pending = pendingCaptures.get(gl);
          if (pending && !pending.observed) {
            // Bind identity while the first fresh default-buffer draw is executed, not merely
            // later during rAF; a game could otherwise advance its tick after painting.
            pending.observed = true;
            try { pending.identity = captureIdentity(); } catch {}
          }
        }
      });
    }
  }
  wrap(window.GPUAdapter?.prototype, "requestDevice", (adapter, _, device) => {
    void device.then(value => adapters.set(value, adapter.info), () => {});
  });
  wrap(window.GPUCanvasContext?.prototype, "configure", (context, [config]) => {
    configured.set(context, config.device);
    drawn.delete(context);
  });
  wrap(window.GPUCanvasContext?.prototype, "unconfigure", context => {
    configured.delete(context);
    drawn.delete(context);
  });
  wrap(window.GPUCanvasContext?.prototype, "getCurrentTexture", context => drawn.add(context));

  const selectGameplayCanvas = () => {
    let largest;
    let area = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      if (canvas.width < 2 || canvas.height < 2 ||
          (canvas.checkVisibility && !canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) continue;
      const rect = canvas.getBoundingClientRect();
      const visibleArea = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) *
        Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      if (visibleArea > area) { area = visibleArea; largest = canvas; }
    }
    return largest;
  };
  let capturedCanvas;
  let capturedProbe;
  const resolveSceneProbe = () => {
    try {
      const raw = window.__PRESSMAKE_SCENE_PROBE__;
      return typeof raw === "function" ? raw() : raw?.scene ? raw : raw?.active;
    } catch { return null; }
  };
  const markGameplayCanvas = () => {
    capturedCanvas = selectGameplayCanvas();
    const entry = resolveSceneProbe();
    capturedProbe = entry ? { renderer: entry.renderer, scene: entry.scene, camera: entry.camera } : undefined;
  };
  const getGameplayAuditContext = entry => {
    const canvas = selectGameplayCanvas();
    const { renderer, scene, camera } = entry;
    if (!canvas || canvas !== capturedCanvas || renderer?.domElement !== canvas) return null;
    if (!capturedProbe || renderer !== capturedProbe.renderer ||
        scene !== capturedProbe.scene || camera !== capturedProbe.camera) return null;
    const active = contexts.get(canvas);
    if (!active || !["webgl2", "webgl"].includes(active.backend)) return null;
    const { context } = active;
    if (context.canvas !== canvas || !visibleDraws.has(context) || context.isContextLost() ||
        renderer.getContext?.() !== context) return null;
    return context;
  };
  Object.defineProperty(window, "__pmMarkGameplayCanvas", { value: markGameplayCanvas });
  Object.defineProperty(window, "__pmGetGameplayAuditContext", { value: getGameplayAuditContext });
  Object.defineProperty(window, "__pmCaptureGameplayAuditFrame", {
    value: (runAudit) => new Promise(resolve => {
      const active = contexts.get(selectGameplayCanvas());
      if (!active || !["webgl", "webgl2"].includes(active.backend) || !resolveSceneProbe()) return resolve(null);
      if (pendingCaptures.has(active.context)) return resolve(null);
      const initialSequence = drawSequence.get(active.context) ?? 0;
      const pending = { observed: false, identity: null };
      pendingCaptures.set(active.context, pending);
      let frameId = 0;
      const finish = result => {
        pendingCaptures.delete(active.context);
        nativeClearTimeout(deadline);
        resolve(result);
      };
      const deadline = nativeSetTimeout(() => { nativeCancelFrame(frameId); finish(null); }, 2500);
      const observe = () => {
        try {
          markGameplayCanvas();
          const entry = resolveSceneProbe();
          const context = entry && getGameplayAuditContext(entry);
          if (!context || context !== active.context) return finish(null);
          const sequence = drawSequence.get(context) ?? 0;
          // Wait for real default-buffer drawing, never reuse an old frame or audit offscreen draw.
          if (sequence <= initialSequence) { frameId = nativeRequestFrame(observe); return; }
          const identity = captureIdentity();
          if (identity?.phase !== "playing" || !Number.isSafeInteger(identity.tick) ||
              !sameIdentity(identity, pending.identity)) return finish(null);
          const png = nativeApply(nativeToDataURL, capturedCanvas, ["image/png"]);
          const audit = typeof runAudit === "function" ? runAudit() : null;
          const end = captureIdentity();
          if (!sameIdentity(identity, end) ||
              drawSequence.get(context) !== sequence || getGameplayAuditContext(resolveSceneProbe() ?? {}) !== context) {
            return finish(null);
          }
          finish({ ...identity, png, audit });
        } catch { finish(null); }
      };
      frameId = nativeRequestFrame(observe);
    }),
  });
  Object.defineProperty(window, "__pmReadGameplayCanvas", {
    value: () => {
      const canvas = selectGameplayCanvas();
      const active = contexts.get(canvas);
      if (!active) return null;
      const { backend, context } = active;
      const css = canvas.getBoundingClientRect();
      const size = {
        widthPx: context.drawingBufferWidth ?? canvas.width,
        heightPx: context.drawingBufferHeight ?? canvas.height,
        cssWidth: css.width,
        cssHeight: css.height,
      };
      if (backend === "canvas2d") return { backend, size, software: true };
      if (!drawn.has(context)) return null;
      if (backend === "webgpu") {
        const info = adapters.get(configured.get(context));
        return {
          backend,
          size,
          vendor: info?.vendor,
          renderer: info ? [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ") : undefined,
          software: info?.isFallbackAdapter === true,
        };
      }
      if (context.isContextLost()) return null;
      const dbg = context.getExtension("WEBGL_debug_renderer_info");
      return {
        backend,
        size,
        vendor: String(context.getParameter(dbg?.UNMASKED_VENDOR_WEBGL ?? context.VENDOR) ?? ""),
        renderer: String(context.getParameter(dbg?.UNMASKED_RENDERER_WEBGL ?? context.RENDERER) ?? ""),
      };
    },
  });
})()`;

export const IN_PAGE_READ_GAMEPLAY_CANVAS_FN = "window.__pmReadGameplayCanvas?.() ?? null";

interface QualityInputTarget {
  x: number;
  y: number;
  endX: number;
  endY: number;
  heldMovement?: boolean;
  boostPoint?: { x: number; y: number };
}

export function inPageQualityInputTarget(hasTouch: boolean): string {
  return `(() => {
    const groups = ${JSON.stringify(hasTouch
      ? [
          ["[data-pm-action=move-forward], [data-control=forward], [data-dir=up], #touch-forward", true],
          ["[data-pm-action=move-right], [data-control=right], [data-dir=right], #touch-right", true],
          ["#touch-boost, [data-control=boost], [data-pm-action=boost], #touch-dash", false],
          ["[data-pm-gesture-zone], [data-pm-gesture-surface]", false],
          ["canvas", false],
        ]
      : [["canvas", false]])};
    const hitPoint = (el, canvas) => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      const x = Math.round(r.left + r.width * (canvas ? .42 : .5));
      const y = Math.round(r.top + r.height * .55);
      const hit = document.elementFromPoint(x, y);
      if (!hit || !el.contains(hit)) return null;
      return { r, x, y };
    };
    const findBoostPoint = (primary) => {
      if (!${JSON.stringify(hasTouch)}) return undefined;
      for (const el of document.querySelectorAll("#touch-boost, [data-control=boost], [data-pm-action=boost], #touch-dash")) {
        if (el === primary) continue;
        const pt = hitPoint(el, false);
        if (pt) return { x: pt.x, y: pt.y };
      }
      return undefined;
    };
    for (const [selector, heldMovement] of groups) {
      for (const el of document.querySelectorAll(selector)) {
        const canvas = el instanceof HTMLCanvasElement;
        const pt = hitPoint(el, canvas);
        if (!pt) continue;
        const boostPoint = findBoostPoint(el);
        if (!canvas) {
          return boostPoint
            ? { x: pt.x, y: pt.y, endX: pt.x, endY: pt.y, heldMovement, boostPoint }
            : { x: pt.x, y: pt.y, endX: pt.x, endY: pt.y, heldMovement };
        }
        const endX = Math.min(innerWidth - 1, pt.x + Math.round(pt.r.width * .15));
        return boostPoint
          ? { x: pt.x, y: pt.y, endX, endY: pt.y, boostPoint }
          : { x: pt.x, y: pt.y, endX, endY: pt.y };
      }
    }
    return null;
  })()`;
}

export type QualityInputCommand =
  | [method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown" | "keyUp"; key: string; code: string; windowsVirtualKeyCode: number; modifiers?: number; location?: number }]
  | [method: "Input.dispatchMouseEvent", params: { type: "mousePressed" | "mouseMoved" | "mouseReleased"; x: number; y: number; button: "left"; buttons?: number; clickCount?: number }]
  | [method: "Input.dispatchTouchEvent", params: { type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"; touchPoints: { x: number; y: number; id: number }[]; timestamp?: number }];

export async function withQualityGameplayInput(
  send: (...command: QualityInputCommand) => Promise<unknown>,
  target: QualityInputTarget | null, hasTouch: boolean, observe: () => Promise<void>,
): Promise<void> {
  if (hasTouch) {
    if (!target) return;
    const { x, y, endX, endY, boostPoint } = target;
    if (boostPoint) {
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: boostPoint.x, y: boostPoint.y, id: 1 }] });
      try {
        await new Promise<void>(resolve => setTimeout(resolve, 65));
      } finally {
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => {});
      }
    }
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    let release: Promise<unknown> | undefined;
    const endTouch = () => send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => {});
    try {
      if (x !== endX || y !== endY) {
        await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: endX, y: endY, id: 1 }] });
      }
      release = new Promise<void>(resolve => setTimeout(resolve, target.heldMovement ? 340 : 260)).then(endTouch);
      await observe();
    } finally {
      await (release ?? endTouch());
    }
    return;
  }

  const keys = [
    { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
    { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
    { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
    { key: "w", code: "KeyW", windowsVirtualKeyCode: 87 },
    { key: "d", code: "KeyD", windowsVirtualKeyCode: 68 },
  ];
  try {
    for (const key of keys) await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
    if (target) {
      const { x, y, endX, endY } = target;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      try {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: endX, y: endY, button: "left", buttons: 1 });
      } finally {
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y: endY, button: "left", clickCount: 1 }).catch(() => {});
      }
    }
    await observe();
  } finally {
    for (const key of keys) await send("Input.dispatchKeyEvent", { type: "keyUp", ...key }).catch(() => {});
  }
}

/** Construct a page expression: a HUD canvas is not a ready game when the profile requires a hook. */
export function inPageBootReady(requireHook: boolean): string {
  return `(async () => {
    const h = window.__PRESSMAKE__;
    if (typeof h?.isReady === "function" && !(await h.isReady())) return false;
    if (typeof h?.getSnapshot === "function") return true;
    return ${!requireHook} && !!document.querySelector("canvas");
  })()`;
}

export const IN_PAGE_PROBE_RUNTIME_FN = `(() => {
  const canvas = document.createElement("canvas");
  const gl2 = canvas.getContext("webgl2");
  const gl = gl2 || canvas.getContext("webgl");
  let vendor;
  let renderer;
  if (gl) {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    if (dbg) {
      vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "");
      renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "");
    } else {
      vendor = String(gl.getParameter(gl.VENDOR) ?? "");
      renderer = String(gl.getParameter(gl.RENDERER) ?? "");
    }
  }
  return {
    webgl2Available: Boolean(gl2),
    vendor,
    renderer,
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    hasCanvas: Boolean(document.querySelector("canvas")),
    hasHook: Boolean(window.__PRESSMAKE__ && typeof window.__PRESSMAKE__.getSnapshot === "function"),
  };
})()`;

// Take the tick and event baseline in the trusted event's capture phase, before game input handlers.
export const IN_PAGE_ARM_INPUT_DELIVERY_FN = `(() => {
  window.__pmDisarmInputDelivery?.();
  window.__pmInputDelivery = null;
  const events = ["keydown", "touchstart", "pointerdown", "mousedown"];
  const disarm = () => {
    for (const type of events) window.removeEventListener(type, record, true);
    delete window.__pmDisarmInputDelivery;
  };
  const record = (event) => {
    if (!event.isTrusted) return;
    disarm();
    const snapshot = window.__PRESSMAKE__?.getSnapshot?.();
    if (snapshot?.phase === "playing" && Array.isArray(snapshot.recentEvents)) {
      const contact = event.pointerType === "touch" ? event : event.changedTouches?.[0];
      const target = event.target;
      const gameplayTarget = !!target?.closest?.("canvas, [data-pm-gesture-surface], [data-pm-gesture-zone], [data-pm-action], [data-pm-control], [data-control], button") &&
        !target?.closest?.("[data-pressmake-start], [data-pressmake-restart], [role=dialog], [data-pm-outcome]") &&
        !/^(?:btn-)?(?:hud-)?(?:start|restart|replay|pause|resume|mute|audio|sound|settings|menu|close|back|replay-hint)(?:-btn)?$/i.test(
          target?.closest?.("button, [data-pm-control]")?.getAttribute("data-pm-control") || target?.closest?.("button")?.id || "");
      window.__pmInputDelivery = {
        tick: snapshot.tick,
        recentEvents: [...snapshot.recentEvents],
        snapshot: structuredClone(snapshot),
        ...(contact ? { nativeTouch: { x: contact.clientX, y: contact.clientY, gameplayTarget } } : {}),
      };
    }
  };
  window.__pmDisarmInputDelivery = disarm;
  for (const type of events) window.addEventListener(type, record, true);
})()`;

export const IN_PAGE_READ_INPUT_DELIVERY_FN = "window.__pmInputDelivery ?? null";

export function inPageInstallRecorder(gameplayMode: GameplayVerificationMode, extendedReplay = false): string {
  return `(() => {
  if (window.__pmRecActive) return;
  const recordPhaseChanges = ${gameplayMode !== "action"};
  window.__pmRecActive = true;
  window.__pmSamples = [];
  window.__pmRecorderErrors = [];
  window.__pmSawPlaying = false;
  const VALID_PHASES = new Set(["menu", "playing", "paused", "upgrade", "cleared", "failed"]);
  const sample = () => {
    try {
      const s = window.__PRESSMAKE__ && window.__PRESSMAKE__.getSnapshot ? window.__PRESSMAKE__.getSnapshot() : null;
      if (!s || typeof s !== "object") {
        if (window.__pmSawPlaying) {
          window.__pmRecorderErrors.push("getSnapshot() returned null or non-object during playing");
        }
      } else if (typeof s.phase !== "string" || !VALID_PHASES.has(s.phase)) {
        if (window.__pmSawPlaying) {
          window.__pmRecorderErrors.push("getSnapshot() returned missing or invalid phase (" + String(s.phase) + ") during playing");
        }
      } else if (s.phase === "playing" || (recordPhaseChanges && window.__pmSawPlaying)) {
        window.__pmSawPlaying = true;
        if (typeof s.tick !== "number" || !Number.isFinite(s.tick)) {
          window.__pmRecorderErrors.push("getSnapshot() missing finite numeric tick during playing");
        } else {
          const arr = window.__pmSamples;
          const prev = arr.length > 0 ? arr[arr.length - 1] : null;
          if (!prev || prev.tick !== s.tick || prev.phase !== s.phase) {
            arr.push(structuredClone(s));
            if (arr.length > ${extendedReplay ? 3000 : 400}) arr.shift();
          }
        }
      }
    } catch (err) {
      window.__pmRecorderErrors.push("getSnapshot() threw during recording: " + (err && err.message ? err.message : String(err)));
    }
  };
  window.__pmSampleNow = sample;
  if (typeof window.addEventListener === "function") {
    const sampleStart = () => {
      if (!window.__pmSawPlaying) sample();
    };
    window.addEventListener("click", sampleStart, false);
    window.addEventListener("touchend", sampleStart, false);
    window.addEventListener("pointerup", sampleStart, false);
  }
  const tick = () => {
    sample();
    window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);
})()`;
}

export const IN_PAGE_CLEAR_RECORDER_FN = `(() => {
  window.__pmSamples = [];
  window.__pmRecorderErrors = [];
  window.__pmSawPlaying = false;
})()`;

export const IN_PAGE_DRAIN_RECORDER_FN = `(() => {
  window.__pmSampleNow?.();
  const samples = window.__pmSamples ? [...window.__pmSamples] : [];
  const errors = window.__pmRecorderErrors ? [...window.__pmRecorderErrors] : [];
  window.__pmSamples = [];
  window.__pmRecorderErrors = [];
  return { samples, errors };
})()`;
export const REAL_RESTART_SELECTORS = ['[data-pm-action="restart"]', "#btn-hud-restart", "#btn-restart"] as const;

// Return pointer control to the browser before clicking a restart control.
// Pointer-locked games may expose that control in their pause overlay.
export const IN_PAGE_RELEASE_POINTER_LOCK_FN = `(async () => {
  if (!document.pointerLockElement) return;
  await new Promise(resolve => {
    const finish = () => {
      document.removeEventListener("pointerlockchange", finish);
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(finish, 750);
    document.addEventListener("pointerlockchange", finish);
    document.exitPointerLock();
  });
  if (document.pointerLockElement) throw new Error("Pointer lock did not release before restart");
})()`;
