import {
  GameSnapshotSchema,
  type GameSnapshot,
  type GameplayMode,
  type RenderMode,
  type RuntimeEnvironmentInfo,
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

export type QualityInputCommand =
  | [method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown" | "keyUp"; key: string; code: string; windowsVirtualKeyCode: number; modifiers?: number; location?: number }]
  | [method: "Input.dispatchMouseEvent", params: { type: "mousePressed" | "mouseMoved" | "mouseReleased"; x: number; y: number; button: "left"; buttons?: number; clickCount?: number }]
  | [method: "Input.dispatchTouchEvent", params: { type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"; touchPoints: { x: number; y: number; id: number }[]; timestamp?: number }];
