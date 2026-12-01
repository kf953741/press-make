import {
  CANONICAL_TEMPLATE_CATALOG, GameSnapshotSchema, QualityAssessmentSchema,
  type GameSnapshot, type PlaytestProfile, type RuntimeEnvironmentInfo, type ViewportId,
  type QualityAssessment,
  type QualityCheckResult,
  type QualityTier,
} from "@pressmake/protocol";
import { decodeStandardPngRgba } from "./png.js";

export interface VisualFrameMetrics {
  readonly width: number;
  readonly height: number;
  readonly lumaStdDev: number;
  readonly distinctColorBins: number;
  readonly verticalHorizonContrast: number;
  readonly nonBlackRatio: number;
}

export interface RuntimeQualitySignal {
  readonly rendererBackend: string;
  readonly degraded: boolean;
  readonly degradedReason?: string | null;
  readonly visibleActorCount?: number;
  readonly activeBoneCount?: number;
  readonly animatedBoneDelta?: number;
  readonly footSlipMeters?: number | null;
  readonly renderMode?: string;
  readonly gpuRenderer?: string;
  readonly audioContextState?: string;
  readonly audioUnlocked?: boolean;
  readonly audioCueCount?: number;
  readonly audioPeakDelta?: number;
  readonly tuningDeltas?: Record<string, number>;
  readonly surfaceTrailPoints?: number;
  readonly contactEventsCount?: number;
  readonly audioMuted?: boolean;
  readonly audioActiveCues?: number;
  readonly audioWindLevel?: number;
  readonly frameTimeP95Ms?: number;
  readonly tuningDeltaMagnitude?: number;
}

interface GameplayFrames {
  playingViewport?: ViewportId;
  actionViewport?: ViewportId;
  playingTick?: number;
  actionTick?: number;
  menuPng?: Buffer;
  playingPng?: Buffer;
  actionPng?: Buffer;
}

export interface QualityGateInput {
  readonly artifactDigestHex: string;
  readonly suiteVersion: string;
  readonly archetypeId: string;
  readonly skeletonId?: string;
  readonly gameplayVerified?: boolean;
  readonly requiresAnimatedRig?: boolean;
  readonly requiresSurfaceTrails?: boolean;
  readonly requireHardwareBackend?: boolean;
  readonly requireAudioResponse?: boolean;
  readonly requireTuningSensitivity?: boolean;
  readonly frames: GameplayFrames;
  readonly runtime: RuntimeQualitySignal;
}

/**
 * Pure PNG visual analyzer that measures luminance spread, color palette richness (quantized RGB bins),
 * and upper-vs-lower vertical horizon separation — catching blank screens and flat single-color grayboxes.
 */
export function analyzePngVisualMetrics(png: Buffer): VisualFrameMetrics {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const stepX = Math.max(1, Math.floor(width / 96));
  const stepY = Math.max(1, Math.floor(height / 54));

  let count = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let topSum = 0;
  let topCount = 0;
  let botSum = 0;
  let botCount = 0;
  let nonBlack = 0;
  const colorBins = new Set<number>();

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! / 255 : 1;
      const r = pixels[idx]! * alpha;
      const g = pixels[idx + 1]! * alpha;
      const b = pixels[idx + 2]! * alpha;
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      sumLuma += luma;
      sumLumaSq += luma * luma;
      count += 1;
      if (luma > 0.04) nonBlack += 1;
      if (y < height * 0.35) {
        topSum += luma;
        topCount += 1;
      } else if (y > height * 0.65) {
        botSum += luma;
        botCount += 1;
      }
      // 4-bit quantized RGB color bin (16x16x16 = 4096 bins)
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      colorBins.add(bin);
    }
  }

  const mean = count > 0 ? sumLuma / count : 0;
  const variance = count > 0 ? Math.max(0, sumLumaSq / count - mean * mean) : 0;
  const lumaStdDev = Math.sqrt(variance);
  const topMean = topCount > 0 ? topSum / topCount : mean;
  const botMean = botCount > 0 ? botSum / botCount : mean;

  return {
    width,
    height,
    lumaStdDev: Number(lumaStdDev.toFixed(4)),
    distinctColorBins: colorBins.size,
    verticalHorizonContrast: Number(Math.abs(topMean - botMean).toFixed(4)),
    nonBlackRatio: Number((count > 0 ? nonBlack / count : 0).toFixed(4)),
  };
}

/**
 * Computes mean normalized RGB pixel difference between two same-sized PNG captures (0 = frozen identical).
 */
export function computePngMotionDelta(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  if (a.width !== b.width || a.height !== b.height) throw new Error("Gameplay frames have different dimensions");
  const w = a.width, h = a.height;
  const stepX = Math.max(1, Math.floor(w / 96));
  const stepY = Math.max(1, Math.floor(h / 54));

  let sumDiff = 0;
  let count = 0;
  for (let y = 0; y < h; y += stepY) {
    for (let x = 0; x < w; x += stepX) {
      const ia = (y*w+x) * a.channels, ib = (y*w+x) * b.channels;
      const alphaA = a.channels === 4 ? a.pixels[ia+3]! / 255 : 1;
      const alphaB = b.channels === 4 ? b.pixels[ib+3]! / 255 : 1;
      for (let c = 0; c < 3; c++) sumDiff += Math.abs(a.pixels[ia+c]! * alphaA - b.pixels[ib+c]! * alphaB) / 765;
      count += 1;
    }
  }
  return Number((count > 0 ? sumDiff / count : 0).toFixed(4));
}

interface ControlProbe {
  key: string; low: number | boolean; high: number | boolean; metric: string; threshold: number;
}

function slopeControls(skeletonId?: string): ControlProbe[] {
  const alpine = skeletonId === "alpine-drift";
  return [
    { key: "carveSpeed", low: alpine ? 18 : 0.6, high: alpine ? 52 : 1.8, metric: "speed", threshold: 0.5 },
    { key: "turnGrip", low: alpine ? 0.6 : 0.5, high: 2, metric: "playerX", threshold: 1 },
    { key: alpine ? "jetpackThrust" : "kiteLift", low: 0.6, high: 2, metric: "altitude", threshold: 0.15 },
    { key: "vfxIntensity", low: 0.1, high: 1.4, metric: "vfxSpawnedCount", threshold: 2 },
    { key: "reducedMotion", low: false, high: true, metric: "cameraFov", threshold: 0.1 },
  ];
}

export function evaluateDeliverableQuality(input: QualityGateInput): QualityAssessment {
  const rt = input.runtime, frames = input.frames;
  const template = CANONICAL_TEMPLATE_CATALOG.find(t => input.skeletonId
    ? t.skeletonId === input.skeletonId : t.archetypeId === input.archetypeId);
  const slope = template?.archetypeId === "slope-glide-3d";
  const checks: QualityCheckResult[] = [];
  let incomplete = !template;
  function check(id: QualityCheckResult["id"], name: string, required: boolean, available: boolean, passed: boolean, detail: string) {
    if (required && !available) incomplete = true;
    checks.push({ id, name, required, passed: !required || (available && passed),
      score: available && passed ? 1 : 0, detail: available ? detail : "Missing evidence. " + detail });
  }

  let visual = false, frameEvidence = false, visualDetail = "Two playing frames from the same viewport at distinct ticks are required";
  if (frames.playingPng && frames.actionPng && frames.playingViewport && frames.playingViewport === frames.actionViewport &&
      Number.isSafeInteger(frames.playingTick) && Number.isSafeInteger(frames.actionTick) && frames.actionTick! > frames.playingTick!) {
    try {
      const motion = computePngMotionDelta(frames.playingPng, frames.actionPng);
      const metrics = [frames.playingPng, frames.actionPng].map(analyzePngVisualMetrics);
      frameEvidence = true;
      visual = motion >= 0.012 && metrics.every(m => m.distinctColorBins >= 18 && m.lumaStdDev >= 0.085 && m.nonBlackRatio >= 0.25);
      visualDetail = frames.playingViewport + " ticks " + frames.playingTick + "/" + frames.actionTick +
        ", motion=" + motion + ", color bins=" + metrics.map(m => m.distinctColorBins).join("/");
    } catch (err) { visualDetail = String(err); }
  }
  check("visual_non_graybox_variance", "Gameplay frame richness and motion", true, frameEvidence, visual, visualDetail);
  const hardware = input.requireHardwareBackend ?? (template?.engineId === "three-3d" || template?.archetypeId === "godot-puzzle-3d");
  const backend = rt.rendererBackend ?? "unknown";
  const isGpu = /^(webgl2?|webgpu)$/i.test(backend) && rt.renderMode === "hardware" && !rt.degraded &&
    !/swiftshader|software|llvmpipe|basic render|fallback|canvas2d/i.test(backend + " " + (rt.gpuRenderer ?? ""));
  check("runtime_backend_verified", "Hardware 3D rendering", hardware, !!rt.renderMode && rt.renderMode !== "unknown" && backend !== "unknown",
    isGpu, [rt.renderMode, rt.gpuRenderer, backend].filter(Boolean).join(", "));
  const rig = !!template?.requiresAnimatedRig || !!input.requiresAnimatedRig;
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  check("actor_animation_and_contact", "Articulated pose and grounded foot contact", rig,
    [rt.activeBoneCount, rt.animatedBoneDelta, rt.footSlipMeters].every(finite),
    (rt.activeBoneCount ?? 0) >= 6 && (rt.animatedBoneDelta ?? 0) > 0.001 && finite(rt.footSlipMeters) && rt.footSlipMeters >= 0 && rt.footSlipMeters <= 0.14,
    "bones=" + rt.activeBoneCount + ", pose delta=" + rt.animatedBoneDelta + ", grounded slip=" + rt.footSlipMeters);
  check("surface_feedback_and_trails", "Contact-driven surface trails", !!template?.requiresSurfaceTrails || !!input.requiresSurfaceTrails,
    finite(rt.surfaceTrailPoints) && finite(rt.contactEventsCount), (rt.surfaceTrailPoints ?? 0) >= 4 && (rt.contactEventsCount ?? 0) >= 2,
    "trail points=" + rt.surfaceTrailPoints + ", contacts=" + rt.contactEventsCount);
  check("audio_responsiveness", "Running audio responds to gameplay input", !!template || (input.requireAudioResponse ?? true),
    typeof rt.audioMuted === "boolean" && typeof rt.audioUnlocked === "boolean" && !!rt.audioContextState && finite(rt.audioCueCount) && finite(rt.audioPeakDelta),
    rt.audioMuted === false && rt.audioUnlocked === true && rt.audioContextState === "running" && (rt.audioCueCount ?? 0) > 0 && (rt.audioPeakDelta ?? 0) > 0,
    "context=" + rt.audioContextState + ", muted=" + rt.audioMuted + ", new cues=" + rt.audioCueCount + ", peak change=" + rt.audioPeakDelta);
  const controls = slope ? slopeControls(input.skeletonId) : [];
  const tuning = rt.tuningDeltas ?? {};
  check("tuning_slider_sensitivity", "Per-control observable response", slope || !!input.requireTuningSensitivity,
    controls.length > 0 && controls.every(c => finite(tuning[c.key])), controls.every(c => (tuning[c.key] ?? 0) >= c.threshold),
    controls.map(c => c.key + " (" + c.metric + ")=" + (tuning[c.key] ?? "missing")).join(", ") || "No control probes specified");
  const applicable = checks.filter(c => c.required), failed = applicable.filter(c => !c.passed);
  const score0to10 = Number((10 * applicable.reduce((sum, c) => sum + c.score, 0) / applicable.length).toFixed(2));
  const reasons = failed.map(c => c.id + ": " + c.detail);
  if (!template) reasons.push("Unknown trusted template or archetype");
  if (input.gameplayVerified === false) reasons.push("Functional gameplay verification did not pass");
  const tier: QualityTier = incomplete || input.gameplayVerified === false ? "unverified" : !failed.length ? "deliverable"
    : failed.some(c => c.id === "visual_non_graybox_variance" || c.id === "runtime_backend_verified") ? "graybox_rejected" : "playable_needs_polish";
  return QualityAssessmentSchema.parse({ schemaVersion: 1, archetypeId: template?.archetypeId ?? input.archetypeId,
    artifactDigestHex: input.artifactDigestHex, suiteVersion: input.suiteVersion, renderBackend: backend,
    tier, score0to10, checks, rejectionReasons: reasons, createdAt: new Date().toISOString() });
}

export interface ViewportQuality {
  viewport: ViewportId;
  frames: QualityGateInput["frames"];
  runtime: RuntimeQualitySignal;
}

function profileTemplate(profile: PlaytestProfile) {
  return CANONICAL_TEMPLATE_CATALOG.find(t => t.engineId === profile.engineId &&
    (profile.skeletonId ? t.skeletonId === profile.skeletonId : t.defaultSceneId === profile.defaultSceneId));
}

export function assessViewportQuality(digest: string, suite: string, profile: PlaytestProfile,
  environments: RuntimeEnvironmentInfo[], runs: ViewportQuality[], gameplayVerified: boolean): QualityAssessment {
  const template = profileTemplate(profile);
  const assessments = profile.viewports.map(vp => {
    const run = runs.find(r => r.viewport === vp.id), env = environments.find(e => e.viewportId === vp.id);
    const a = evaluateDeliverableQuality({ artifactDigestHex: digest, suiteVersion: suite, gameplayVerified,
      archetypeId: template?.archetypeId ?? "unknown", ...(template ? { skeletonId: template.skeletonId } : {}),
      ...(profile.requireHardware3D !== undefined ? { requireHardwareBackend: profile.requireHardware3D } : {}),
      frames: run?.frames ?? {}, runtime: { rendererBackend: "unknown", degraded: false, ...run?.runtime,
        ...(env ? { renderMode: env.renderMode, gpuRenderer: env.gpuRenderer ?? env.gpuBackend } : {}) } });
    return { ...a, rejectionReasons: a.rejectionReasons.map(reason => vp.id + ": " + reason) };
  });
  const order: QualityTier[] = ["unverified", "graybox_rejected", "playable_needs_polish", "deliverable"];
  assessments.sort((a,b) => order.indexOf(a.tier) - order.indexOf(b.tier) || a.score0to10-b.score0to10);
  const worst = assessments[0]!;
  const checks = worst.checks.map(check => {
    const samples = assessments.map(a => a.checks.find(c => c.id === check.id)!);
    return { ...check, passed: samples.every(c => c.passed), score: Math.min(...samples.map(c => c.score)),
      detail: samples.map(c => c.detail).join(" | ") };
  });
  const required = checks.filter(c => c.required);
  const score0to10 = Number((10 * required.reduce((sum,c) => sum + c.score, 0) / required.length).toFixed(2));
  return { ...worst, checks, score0to10, rejectionReasons: assessments.flatMap(a => a.rejectionReasons) };
}

type ProbeValue = number | boolean;
interface Trial {
  seed: number;
  patch: Record<string, ProbeValue>;
  ticks: number;
  boostTicks: number;
  metric: string;
}

// Serialized into both browser backends. Only use values passed as arguments and the public game hook.
function runControlTrial(trial: Trial) {
  const hook = (globalThis as unknown as { __PRESSMAKE__?: {
    applyConfigPatch?: (values: Trial["patch"]) => unknown;
    restart?: (seed: number, play: boolean) => GameSnapshot;
    step?: (ticks: number, input: Record<string,boolean>) => GameSnapshot;
  } }).__PRESSMAKE__;
  if (!hook?.applyConfigPatch || !hook.step || !hook.restart) return null;
  hook.applyConfigPatch(trial.patch);
  const start = hook.restart(trial.seed, true);
  const inputs = { right: true, throttle: true, boost: false };
  let state = hook.step(trial.ticks, inputs);
  if (trial.boostTicks) state = hook.step(trial.boostTicks, { ...inputs, boost: true });
  if (state.phase !== "playing" || state.seed !== trial.seed || state.tick !== start.tick + trial.ticks + trial.boostTicks) return null;
  return state.metrics[trial.metric];
}

/** Captures both gameplay frames, audio changes and paired tuning trials in one live page. */
export async function collectViewportQuality(options: {
  viewport: ViewportId; profile: PlaytestProfile; seed: number;
  evaluate: (script: string) => Promise<unknown>;
  capture: (label: "playing" | "action") => Promise<Buffer | undefined>;
}): Promise<ViewportQuality> {
  const { viewport, evaluate, capture, profile } = options;
  const frames: GameplayFrames = { playingViewport: viewport, actionViewport: viewport };
  const runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] } = { rendererBackend: "unknown", degraded: false };
  const template = profileTemplate(profile);
  if (!template) return { viewport, frames, runtime };
  const hook = "window.__PRESSMAKE__";
  const read = async () => GameSnapshotSchema.safeParse(await evaluate(hook + "?.getSnapshot?.()")).data;
  const replay = template.archetypeId === "slope-glide-3d";
  const seed = JSON.stringify(options.seed);
  const inputs = { right: true, throttle: true };
  const step = (ticks: number, boost: boolean) => hook + ".step?.(" + ticks + "," + JSON.stringify({ ...inputs, boost }) + ")";
  const reset = hook + ".restart?.(" + seed + ",true);";
  try {
    if (replay) await evaluate(hook + ".setAutomaticStep?.(false);" + reset + step(32, false));
    const playing = await read();
    if (playing?.phase !== "playing") return { viewport, frames, runtime };
    const first = await capture("playing");
    if (first) { frames.playingPng = first; frames.playingTick = playing.tick; }
    if (replay) await evaluate(step(34, true));
    // Give the audio graph a render quantum and the browser compositor a new frame.
    await evaluate("new Promise(resolve => setTimeout(resolve, 120))");
    const action = await read();
    if (action?.phase !== "playing") return { viewport, frames, runtime };
    const second = await capture("action");
    if (second) { frames.actionPng = second; frames.actionTick = action.tick; }
    const m = action.metrics, start = playing.metrics;
    runtime.rendererBackend = String(m.renderer ?? m.rendererBackend ?? "unknown");
    runtime.degraded = m.degraded === true || m.degraded === 1;
    for (const key of ["activeBoneCount", "animatedBoneDelta", "surfaceTrailPoints", "contactEventsCount", "audioPeakDelta"] as const) {
      if (typeof m[key] === "number") runtime[key] = m[key];
    }
    const slips = [start, m].filter(sample => sample.grounded === true && typeof sample.footSlipMeters === "number");
    if (slips.length) runtime.footSlipMeters = Math.max(...slips.map(s => Number(s.footSlipMeters)));
    if (typeof m.audioOutputPeak === "number" && typeof start.audioOutputPeak === "number") {
      runtime.audioPeakDelta = Math.abs(m.audioOutputPeak - start.audioOutputPeak);
    }
    if (typeof m.audioMuted === "boolean") runtime.audioMuted = m.audioMuted;
    if (typeof m.audioUnlocked === "boolean") runtime.audioUnlocked = m.audioUnlocked;
    if (typeof m.audioContextState === "string") runtime.audioContextState = m.audioContextState;
    if (typeof m.audioCueCount === "number" && typeof start.audioCueCount === "number") runtime.audioCueCount = m.audioCueCount - start.audioCueCount;
    if (replay) {
      runtime.tuningDeltas = {};
      const controls = slopeControls(template.skeletonId);
      const initial = await evaluate(hook + ".applyConfigPatch?.({})") as Record<string, unknown> | undefined;
      const baseline: Record<string, ProbeValue> = {};
      for (const { key } of controls) {
        const value = initial?.[key];
        if (typeof value === "number" || typeof value === "boolean") baseline[key] = value;
      }
      for (const control of controls) {
        const sample = (value: ProbeValue) => {
          const trial: Trial = { seed: options.seed, patch: { ...baseline, [control.key]: value }, ticks: 45,
            boostTicks: ["kiteLift","jetpackThrust"].includes(control.key) ? 24 : 0, metric: control.metric };
          return evaluate("(" + runControlTrial.toString() + ")(" + JSON.stringify(trial) + ")");
        };
        const low = await sample(control.low), high = await sample(control.high);
        if (typeof low === "number" && typeof high === "number" && Number.isFinite(high-low)) runtime.tuningDeltas[control.key] = Math.abs(high-low);
      }
    }
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    // Retain partial observations so missing evidence is reported as unverified.
    runtime.degradedReason = String(err);
  }
  return { viewport, frames, runtime };
}
