import { writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  CANONICAL_TEMPLATE_CATALOG, findThreeRuntimeArchetype, GameSnapshotSchema, QualityAssessmentSchema,
  VISUAL_CRAFT_POLICY, checkVisualCraftTelemetry, evaluateSceneAuditFindings, normalizeSceneAuditViewportReport,
  requiresVisualCraft, sceneAuditContrast, sceneAuditMatchesFrame, summarizeSceneAudits,
  type GameSnapshot, type LookPresetId, type PlaytestProfile, type RuntimeEnvironmentInfo, type SceneAuditPolicy,
  type SceneAuditViewportReport, type ViewportId,
  type QualityAssessment,
  type QualityCheckResult,
  type QualityTier, type VisualAssessment, type VisualAssessmentSubscores, type VisualCraftTelemetry, type VisualViewportEvidence,
} from "@pressmake/protocol";
import { decodeStandardPngRgba } from "./png.js";
import { IN_PAGE_RUN_SCENE_AUDIT_FN, createEmptySceneAuditReport, parseSceneAuditViewportReport } from "./scene-audit.js";
export { IN_PAGE_RUN_SCENE_AUDIT_FN, createEmptySceneAuditReport, parseSceneAuditViewportReport };

export interface VisualFrameMetrics {
  readonly width: number;
  readonly height: number;
  readonly lumaStdDev: number;
  readonly distinctColorBins: number;
  readonly verticalHorizonContrast: number;
  readonly nonBlackRatio: number;
}

export type HeroAssetKind = "glb" | "kitbash" | "procedural-hero" | "primitive-box";

export interface RuntimeQualitySignal {
  readonly rendererBackend: string;
  readonly degraded: boolean;
  readonly degradedReason?: string | null;
  readonly visibleActorCount?: number;
  readonly activeBoneCount?: number;
  readonly animatedBoneDelta?: number;
  readonly footSlipMeters?: number | null;
  readonly attachmentErrorMeters?: number | null;
  readonly renderMode?: string;
  readonly gpuRenderer?: string;
  readonly audioContextState?: string;
  readonly audioUnlocked?: boolean;
  readonly audioCueCount?: number;
  readonly audioPeakDelta?: number;
  readonly audioRepresentativeMatchedTicks?: number;
  readonly tuningDeltas?: Record<string, number>;
  readonly surfaceTrailPoints?: number;
  readonly contactEventsCount?: number;
  readonly audioMuted?: boolean;
  readonly audioActiveCues?: number;
  readonly audioWindLevel?: number;
  readonly frameTimeP95Ms?: number;
  readonly tuningDeltaMagnitude?: number;
  readonly postProcessActive?: boolean;
  readonly iblLoaded?: boolean;
  readonly lookPreset?: string;
  readonly foregroundBoxCityRatio?: number;
  readonly heroAssetKind?: string;
  readonly renderCapabilityTier?: string;
  readonly sceneAudit?: SceneAuditViewportReport;
}

interface GameplayFrames {
  playingViewport?: ViewportId;
  actionViewport?: ViewportId;
  playingTick?: number;
  actionTick?: number;
  menuPng?: Buffer;
  playingPng?: Buffer;
  actionPng?: Buffer;
  inputExercised?: boolean;
}

export interface QualityGateInput {
  readonly artifactDigestHex: string;
  readonly suiteVersion: string;
  readonly archetypeId: string;
  readonly skeletonId?: string;
  readonly lookPreset?: LookPresetId;
  readonly sceneAuditPolicy?: SceneAuditPolicy;
  readonly gameplayVerified?: boolean;
  readonly requiresAnimatedRig?: boolean;
  readonly requiresSurfaceTrails?: boolean;
  readonly requireHardwareBackend?: boolean;
  readonly requireAudioResponse?: boolean;
  readonly requireTuningSensitivity?: boolean;
  readonly actorContact?: "grounded" | "mounted";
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

/**
 * Computes motion delta across two gameplay frames, tolerating backing-buffer resizes
 * (e.g. adaptive 3D render-tier switches mid-play) via normalized grid sampling while
 * keeping `computePngMotionDelta` strict for exact-dimension callers.
 */
function computeViewportFrameMotion(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  if (a.width === b.width && a.height === b.height) return computePngMotionDelta(pngA, pngB);
  const cols = Math.min(96, Math.max(1, Math.min(a.width, b.width)));
  const rows = Math.min(54, Math.max(1, Math.min(a.height, b.height)));
  let sumDiff = 0;
  let count = 0;
  for (let gy = 0; gy < rows; gy++) {
    const ay = Math.min(a.height - 1, Math.floor(((gy + 0.5) * a.height) / rows));
    const by = Math.min(b.height - 1, Math.floor(((gy + 0.5) * b.height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const ax = Math.min(a.width - 1, Math.floor(((gx + 0.5) * a.width) / cols));
      const bx = Math.min(b.width - 1, Math.floor(((gx + 0.5) * b.width) / cols));
      const ia = (ay * a.width + ax) * a.channels;
      const ib = (by * b.width + bx) * b.channels;
      const alphaA = a.channels === 4 ? a.pixels[ia + 3]! / 255 : 1;
      const alphaB = b.channels === 4 ? b.pixels[ib + 3]! / 255 : 1;
      for (let c = 0; c < 3; c++) sumDiff += Math.abs(a.pixels[ia + c]! * alphaA - b.pixels[ib + c]! * alphaB) / 765;
      count += 1;
    }
  }
  return Number((count > 0 ? sumDiff / count : 0).toFixed(4));
}

export function applyRepresentativeAudioFallback(
  runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] },
  audio: import("./representative-audio.js").RepresentativeAudio | undefined,
): void {
  if (!audio) return;
  if ((runtime.audioCueCount ?? 0) > 0 && (runtime.audioPeakDelta ?? 0) > 0 &&
      runtime.audioUnlocked && runtime.audioMuted === false && runtime.audioContextState === "running") {
    return;
  }
  const { audioCueCount, audioPeakDelta, matchedTicks } = audio;
  Object.assign(runtime, {
    audioCueCount,
    audioPeakDelta,
    audioRepresentativeMatchedTicks: matchedTicks,
    audioUnlocked: true,
    audioMuted: false,
    audioContextState: "running",
  });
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

type QualityContract = Omit<QualityGateInput, "artifactDigestHex" | "suiteVersion" | "frames" | "runtime" | "gameplayVerified">;

function resolveQualityRequirements(contract: QualityContract, observations: readonly RuntimeQualitySignal[]) {
  const runtimeArchetype = findThreeRuntimeArchetype(contract.archetypeId);
  const template = runtimeArchetype ? undefined : CANONICAL_TEMPLATE_CATALOG.find(t => contract.skeletonId
    ? t.skeletonId === contract.skeletonId : t.archetypeId === contract.archetypeId);
  const isCustom3D = Boolean(runtimeArchetype) || (!template && contract.archetypeId === "custom-3d-runtime");
  const trustedProfile = Boolean(template) || isCustom3D;
  const slope = template?.archetypeId === "slope-glide-3d";
  const footObserved = observations.some(rt => rt.footSlipMeters != null);
  const attachmentObserved = observations.some(rt => rt.attachmentErrorMeters != null);
  const requiresAnimatedRig = Boolean(template?.requiresAnimatedRig || runtimeArchetype?.requiresAnimatedRig ||
    contract.requiresAnimatedRig || contract.actorContact || (isCustom3D &&
      (footObserved || attachmentObserved || observations.some(rt => (rt.activeBoneCount ?? 0) > 0 || (rt.animatedBoneDelta ?? 0) > 0))));
  const requireAttachment = contract.actorContact === "mounted" || runtimeArchetype?.archetypeId === "ocean-skiff-3d" || attachmentObserved;
  return {
    archetypeId: runtimeArchetype?.archetypeId ?? template?.archetypeId ?? contract.archetypeId,
    trustedProfile,
    isCustom3D,
    hardware: contract.requireHardwareBackend ??
      (template?.engineId === "three-3d" || template?.archetypeId === "godot-puzzle-3d" || isCustom3D),
    requiresAnimatedRig,
    requireFootSlip: slope || contract.actorContact === "grounded" || footObserved || !requireAttachment,
    requireAttachment,
    requiresSurfaceTrails: Boolean(template?.requiresSurfaceTrails || runtimeArchetype?.requiresSurfaceTrails ||
      contract.requiresSurfaceTrails || (isCustom3D &&
        observations.some(rt => rt.surfaceTrailPoints !== undefined || rt.contactEventsCount !== undefined))),
    audio: contract.requireAudioResponse ?? true,
    controls: slope ? slopeControls(contract.skeletonId) : [],
    tuning: slope || Boolean(contract.requireTuningSensitivity),
    requiresVisualCraftPipeline: requiresVisualCraft(contract),
  };
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function readableNocturnalSubjectContrast(policy: SceneAuditPolicy | undefined, audit?: SceneAuditViewportReport): number | undefined {
  if (policy?.lighting !== "nocturnal" || audit?.heroClipped !== false) return undefined;
  const spread = audit.heroLuminanceSpreadP95P10;
  return spread !== undefined && spread >= sceneAuditContrast(audit, policy).warningMin ? spread : undefined;
}

export function evaluateDeliverableQuality(input: QualityGateInput): QualityAssessment {
  return evaluateQuality(input, resolveQualityRequirements(input, [input.runtime]));
}

function evaluateQuality(input: QualityGateInput, requirements: ReturnType<typeof resolveQualityRequirements>): QualityAssessment {
  const rt = input.runtime, frames = input.frames;
  const rawSceneAudit = rt.sceneAudit;
  const sceneAuditDetected = Boolean(rawSceneAudit?.probeDetected);
  const boundSceneAudit = sceneAuditDetected && sceneAuditMatchesFrame(rawSceneAudit, frames.actionViewport,
    frames.actionPng && frames.actionTick !== undefined
      ? { tick: frames.actionTick, sha256Hex: sha256Hex(frames.actionPng) }
      : undefined);
  const darkSubject = boundSceneAudit && readableNocturnalSubjectContrast(input.sceneAuditPolicy, rawSceneAudit) !== undefined;
  const { trustedProfile, isCustom3D, hardware } = requirements;
  const checks: QualityCheckResult[] = [];
  let incomplete = !trustedProfile;
  function check(id: QualityCheckResult["id"], name: string, required: boolean, available: boolean, passed: boolean, detail: string) {
    if (required && !available) incomplete = true;
    checks.push({ id, name, required, passed: !required || (available && passed),
      score: available && passed ? 1 : 0, detail: available ? detail : "Missing evidence. " + detail });
  }

  let visual = false, frameEvidence = false, visualDetail = "Two playing frames from the same viewport at distinct ticks are required";
  if (isCustom3D && !frames.inputExercised) {
    visualDetail = "A gameplay input window is required";
  } else if (frames.playingPng && frames.actionPng && frames.playingViewport && frames.playingViewport === frames.actionViewport &&
      Number.isSafeInteger(frames.playingTick) && Number.isSafeInteger(frames.actionTick) && frames.actionTick! > frames.playingTick!) {
    try {
      const motion = computeViewportFrameMotion(frames.playingPng, frames.actionPng);
      const metrics = [frames.playingPng, frames.actionPng].map(analyzePngVisualMetrics);
      frameEvidence = true;
      visual = motion >= 0.012 && metrics.every(m => m.distinctColorBins >= 18 &&
        (m.lumaStdDev >= 0.085 || darkSubject) && m.nonBlackRatio >= (darkSubject ? 0.08 : 0.25));
      visualDetail = frames.playingViewport + " ticks " + frames.playingTick + "/" + frames.actionTick +
        ", motion=" + motion + ", color bins=" + metrics.map(m => m.distinctColorBins).join("/") +
        ", luminance spread=" + metrics.map(m => m.lumaStdDev).join("/") +
        ", nonblack=" + metrics.map(m => m.nonBlackRatio).join("/");
    } catch (err) { visualDetail = String(err); }
  }
  check("visual_non_graybox_variance", "Gameplay frame richness and motion", true, frameEvidence, visual, visualDetail);
  const craft = checkVisualCraftTelemetry(input.lookPreset ?? "", rt);
  check("visual_craft_pipeline", "3D post-process, IBL, and non-box craft pipeline",
    requirements.requiresVisualCraftPipeline, craft.missing.length === 0 || craft.violations.length > 0,
    craft.missing.length === 0 && craft.violations.length === 0,
    [...craft.missing.map(key => "missing " + key), ...craft.violations].join(", ") ||
      [rt.lookPreset, rt.renderCapabilityTier, rt.heroAssetKind, "foreground ratio=" + rt.foregroundBoxCityRatio].join(", "));
  const sceneAuditFindings = sceneAuditDetected && rawSceneAudit
    ? evaluateSceneAuditFindings(rawSceneAudit, input.lookPreset, input.sceneAuditPolicy)
    : [];
  const sceneAuditBlocking = sceneAuditFindings.filter(f => f.severity === "blocking");
  const sceneAuditWarnings = sceneAuditFindings.filter(f => f.severity === "warning");
  check(
    "visual_scene_craft_audit",
    "Live scene-graph & pixel visual craft audit",
    Boolean(input.sceneAuditPolicy) || sceneAuditDetected,
    input.sceneAuditPolicy ? boundSceneAudit : sceneAuditDetected,
    sceneAuditBlocking.length === 0,
    sceneAuditDetected && rawSceneAudit
      ? sceneAuditBlocking.length > 0
        ? sceneAuditBlocking.map(f => `${f.code}: ${f.message}`).join("; ")
        : [
            `shadows=${rawSceneAudit.shadowMapEnabled ? "on" : "off"}(lights=${rawSceneAudit.activeShadowLightCount},casters=${rawSceneAudit.visibleShadowCasterCount},receivers=${rawSceneAudit.visibleShadowReceiverCount}${rawSceneAudit.shadowReceiverDeltaRatio !== undefined ? `,delta=${rawSceneAudit.shadowReceiverDeltaRatio}` : ""})`,
            `unlitTris=${rawSceneAudit.unlitOpaqueWorldTriangleRatio}`,
            `primSpam=${rawSceneAudit.repeatedPrimitiveDressingInstances}`,
            `textured=${rawSceneAudit.texturedWorldSurfaceCount}`,
            ...(rawSceneAudit.detectedCoastalKitInstances ? [`coastalKit=${rawSceneAudit.detectedCoastalKitInstances}`] : []),
            ...(rawSceneAudit.visibleDriverDetected !== undefined ? [`driver=${rawSceneAudit.visibleDriverDetected ? "visible" : "missing"}`] : []),
            ...(rawSceneAudit.rivalGlbCount !== undefined || rawSceneAudit.rivalPrimitiveBlobCount !== undefined
              ? [`rivals=${rawSceneAudit.rivalGlbCount ?? 0}glb/${rawSceneAudit.rivalPrimitiveBlobCount ?? 0}prim`]
              : []),
            ...(sceneAuditWarnings.length ? [`warnings=${sceneAuditWarnings.map(w => w.code).join(",")}`] : []),
          ].join(", ")
      : input.sceneAuditPolicy ? "No scene audit bound to the gameplay frame" : "No live scene audit",
  );
  const backend = rt.rendererBackend ?? "unknown";
  const isGpu = /^(webgl2|webgpu)$/i.test(backend) && rt.renderMode === "hardware" && !rt.degraded &&
    !/swiftshader|software|llvmpipe|lavapipe|basic render|fallback/i.test(rt.gpuRenderer ?? "");
  const backendObserved = backend !== "unknown" && (rt.renderMode === "hardware" || rt.renderMode === "software" ||
    backend === "canvas2d" || backend === "webgl");
  check("runtime_backend_verified", "Hardware 3D rendering", hardware, backendObserved,
    isGpu, [rt.renderMode, rt.gpuRenderer, backend].filter(Boolean).join(", "));
  const contactMetrics = [
    ...(requirements.requireFootSlip ? [{ key: "footSlipMeters", value: rt.footSlipMeters, max: 0.14 }] : []),
    ...(requirements.requireAttachment ? [{ key: "attachmentErrorMeters", value: rt.attachmentErrorMeters, max: 0.25 }] : []),
  ];
  check("actor_animation_and_contact", "Articulated pose and actor contact", requirements.requiresAnimatedRig,
    finite(rt.activeBoneCount) && finite(rt.animatedBoneDelta) && contactMetrics.every(({ value }) => finite(value)),
    (rt.activeBoneCount ?? 0) >= 6 && (rt.animatedBoneDelta ?? 0) > 0.001 &&
      contactMetrics.every(({ value, max }) => finite(value) && value >= 0 && value <= max),
    ["bones=" + rt.activeBoneCount, "pose delta=" + rt.animatedBoneDelta,
      ...contactMetrics.map(({ key, value }) => key + "=" + value)].join(", "));
  check("surface_feedback_and_trails", "Contact-driven surface trails", requirements.requiresSurfaceTrails,
    finite(rt.surfaceTrailPoints) && finite(rt.contactEventsCount), (rt.surfaceTrailPoints ?? 0) >= 4 && (rt.contactEventsCount ?? 0) >= 2,
    "trail points=" + rt.surfaceTrailPoints + ", contacts=" + rt.contactEventsCount);
  check("audio_responsiveness", "Running audio responds to gameplay input", requirements.audio,
    typeof rt.audioMuted === "boolean" && typeof rt.audioUnlocked === "boolean" && !!rt.audioContextState && finite(rt.audioCueCount) && finite(rt.audioPeakDelta),
    rt.audioMuted === false && rt.audioUnlocked === true && rt.audioContextState === "running" && (rt.audioCueCount ?? 0) > 0 && (rt.audioPeakDelta ?? 0) > 0,
    "context=" + rt.audioContextState + ", muted=" + rt.audioMuted + ", new cues=" + rt.audioCueCount + ", peak change=" + rt.audioPeakDelta +
      (rt.audioRepresentativeMatchedTicks ? " (verified action vs independent idle, " + rt.audioRepresentativeMatchedTicks + " matched ticks)" : ""));
  const { controls } = requirements;
  const tuning = rt.tuningDeltas ?? {};
  check("tuning_slider_sensitivity", "Per-control observable response", requirements.tuning,
    controls.length > 0 && controls.every(c => finite(tuning[c.key])), controls.every(c => (tuning[c.key] ?? 0) >= c.threshold),
    controls.map(c => c.key + " (" + c.metric + ")=" + (tuning[c.key] ?? "missing")).join(", ") || "No control probes specified");
  const applicable = checks.filter(c => c.required), failed = applicable.filter(c => !c.passed);
  const score0to10 = Number((10 * applicable.reduce((sum, c) => sum + c.score, 0) / applicable.length).toFixed(2));
  const reasons = failed.map(c => c.id + ": " + c.detail);
  if (!trustedProfile) reasons.push("Unknown trusted template or archetype");
  if (input.gameplayVerified === false) reasons.push("Functional gameplay verification did not pass");
  const visualFailure = failed.some(c =>
    (c.id === "visual_non_graybox_variance" || c.id === "visual_craft_pipeline" || c.id === "visual_scene_craft_audit" || c.id === "runtime_backend_verified") &&
    !c.detail.startsWith("Missing evidence."));
  const tier: QualityTier = visualFailure && (requirements.requiresVisualCraftPipeline || (!incomplete && input.gameplayVerified !== false))
    ? "graybox_rejected" : incomplete || input.gameplayVerified === false ? "unverified"
    : !failed.length ? "deliverable" : "playable_needs_polish";
  return QualityAssessmentSchema.parse({ schemaVersion: 1, archetypeId: requirements.archetypeId,
    artifactDigestHex: input.artifactDigestHex, suiteVersion: input.suiteVersion, renderBackend: backend,
    tier, score0to10, checks, rejectionReasons: reasons, createdAt: new Date().toISOString() });
}

export interface ViewportQuality {
  viewport: ViewportId;
  frames: QualityGateInput["frames"];
  runtime: RuntimeQualitySignal;
  capturedFrames?: Pick<VisualViewportEvidence, "playing" | "action">;
}

/** Write the exact selected PNG bytes used for scoring, with stable paths relative to the evidence store. */
export async function persistViewportQualityFrames(
  run: ViewportQuality, framesDir: string, evidenceBaseDir = path.dirname(framesDir), signal?: AbortSignal,
): Promise<void> {
  run.capturedFrames = {};
  for (const label of ["playing", "action"] as const) {
    const png = label === "playing" ? run.frames.playingPng : run.frames.actionPng;
    const tick = label === "playing" ? run.frames.playingTick : run.frames.actionTick;
    if (!png || tick === undefined) continue;
    const file = path.join(framesDir, `quality-${run.viewport}-${label}.png`);
    await writeFile(file, png, { signal });
    run.capturedFrames[label] = {
      path: path.relative(evidenceBaseDir, file).split(path.sep).join("/"),
      sha256Hex: sha256Hex(png),
      tick,
    };
  }
}

function craftTelemetry(runtime: RuntimeQualitySignal): VisualCraftTelemetry {
  const { lookPreset, postProcessActive, iblLoaded, heroAssetKind, foregroundBoxCityRatio, renderCapabilityTier, degraded } = runtime;
  return Object.fromEntries(Object.entries({
    lookPreset, postProcessActive, iblLoaded, heroAssetKind, foregroundBoxCityRatio, renderCapabilityTier, degraded,
  }).filter(([, value]) => value !== undefined));
}

function scoreVisualViewport(
  run: ViewportQuality | undefined, sample: VisualViewportEvidence, lookPreset: LookPresetId, policy?: SceneAuditPolicy,
): { scores: VisualAssessmentSubscores; issues: string[] } {
  const rt = sample.telemetry;
  const craft = checkVisualCraftTelemetry(lookPreset, rt);
  const issues = [...craft.missing.map(key => "missing " + key), ...craft.violations];
  const { playingPng, actionPng } = run?.frames ?? {};
  let contrast = 0, colors = 0, coverage = 0, motion = 0;
  if (!run || !playingPng || !actionPng || !sample.playing || !sample.action ||
      sample.playing.sha256Hex !== sha256Hex(playingPng) || sample.action.sha256Hex !== sha256Hex(actionPng) ||
      sample.playing.tick !== run?.frames.playingTick || sample.action.tick !== run?.frames.actionTick ||
      sample.playing.tick >= sample.action.tick ||
      run.frames.playingViewport !== sample.viewportId || run.frames.actionViewport !== sample.viewportId) {
    issues.push("missing matching captured frame pair");
  } else {
    try {
      const [playing, action] = [playingPng, actionPng].map(analyzePngVisualMetrics) as [VisualFrameMetrics, VisualFrameMetrics];
      contrast = Math.min(playing.lumaStdDev, action.lumaStdDev);
      colors = Math.min(playing.distinctColorBins, action.distinctColorBins);
      coverage = Math.min(playing.nonBlackRatio, action.nonBlackRatio);
      motion = computeViewportFrameMotion(playingPng, actionPng);
    } catch (err) {
      issues.push(String(err));
    }
  }
  // Frame measurements are reproducible proxies for readability, motion, and lighting.
  // When a live V2 scene probe is present, measured scene-graph & world-canvas contrast
  // strictly penalize shadowless worlds, unlit MeshBasicMaterial terrain, primitive spam,
  // untextured surfaces, clipped heroes, and bright-HUD contrast spoofing.
  const score = (observed: number, baseline: number) => Math.round(Math.min(100, VISUAL_CRAFT_POLICY.minimumScore * observed / baseline));
  const ratio = rt.foregroundBoxCityRatio;
  const colorScore = score(colors, 18);
  const rawAudit = sample.sceneAudit ?? run?.runtime.sceneAudit;
  const subjectContrast = sceneAuditMatchesFrame(rawAudit, sample.viewportId, sample.action)
    ? readableNocturnalSubjectContrast(policy, rawAudit)
    : undefined;
  const coverageScore = score(coverage, subjectContrast !== undefined ? 0.08 : 0.25);
  const contrastScore = subjectContrast !== undefined ? score(subjectContrast, 0.09) : score(contrast, 0.085);
  let heroSilhouette = !rt.heroAssetKind || rt.heroAssetKind === "primitive-box" ? 0 : coverageScore;
  let worldComposition = ratio === undefined || ratio < 0 || ratio > 1 ? 0 : score(1 - ratio, 1 - VISUAL_CRAFT_POLICY.maxForegroundBoxRatio);
  let lightingMaterials = rt.postProcessActive && rt.iblLoaded ? contrastScore : 0;
  let artCohesion = craft.missing.length || craft.violations.length ? 0 : colorScore;
  let motionEffects = score(motion, 0.012);
  let gameplayReadability = Math.min(colorScore, coverageScore, contrastScore);

  if (rawAudit?.probeDetected) {
    const audit = normalizeSceneAuditViewportReport(rawAudit, lookPreset, policy);
    const measured = sceneAuditContrast(audit, policy);
    if (measured.spread !== undefined) {
      const nocturnal = policy?.lighting === "nocturnal";
      lightingMaterials = Math.min(lightingMaterials, score(measured.spread, nocturnal ? 0.09 : 0.3));
      gameplayReadability = Math.min(gameplayReadability, score(measured.spread, nocturnal ? 0.08 : 0.25));
      if (measured.spread < measured.blockingMin) {
        motionEffects = Math.min(motionEffects, 40);
      }
    }
    const byCode = new Map(audit.defects.map(defect => [defect.code, defect]));
    for (const defect of audit.defects) {
      if (defect.severity === "blocking") {
        issues.push(`${defect.code}: ${defect.message}`);
      }
    }
    if (byCode.has("SHADOWLESS_SUNLIT_WORLD")) {
      lightingMaterials = Math.min(lightingMaterials, 25);
      artCohesion = Math.min(artCohesion, 45);
    }
    if (byCode.has("UNLIT_WORLD_MATERIALS")) {
      const unlitPenalty = Math.round(Math.max(audit.unlitOpaqueWorldTriangleRatio, audit.unlitOpaqueWorldMeshRatio) * 60);
      lightingMaterials = Math.min(lightingMaterials, Math.max(10, 45 - unlitPenalty));
      artCohesion = Math.min(artCohesion, 35);
    }
    if (byCode.has("PRIMITIVE_DRESSING_SPAM")) {
      const excess = Math.max(0, audit.repeatedPrimitiveDressingInstances - 24);
      worldComposition = Math.min(worldComposition, Math.max(10, 40 - Math.round(excess * 0.15)));
      artCohesion = Math.min(artCohesion, 40);
    }
    const untextured = byCode.get("UNTEXTURED_WORLD_SURFACES");
    if (untextured) {
      if (untextured.severity === "blocking") {
        lightingMaterials = Math.min(lightingMaterials, 35);
        worldComposition = Math.min(worldComposition, 45);
        artCohesion = Math.min(artCohesion, 45);
      } else {
        lightingMaterials = Math.max(0, lightingMaterials - 15);
        worldComposition = Math.max(0, worldComposition - 10);
        artCohesion = Math.max(0, artCohesion - 10);
      }
    }
    const heroOff = byCode.get("HERO_FRAMING_OFF");
    if (heroOff) {
      if (heroOff.severity === "blocking") {
        heroSilhouette = Math.min(heroSilhouette, 25);
        gameplayReadability = Math.min(gameplayReadability, 35);
      } else {
        heroSilhouette = Math.min(heroSilhouette, 60);
        gameplayReadability = Math.max(0, gameplayReadability - 15);
      }
    }
    const lowContrast = byCode.get("LOW_WORLD_CONTRAST");
    if (lowContrast) {
      if (lowContrast.severity === "blocking") {
        lightingMaterials = Math.min(lightingMaterials, 20);
        gameplayReadability = Math.min(gameplayReadability, 20);
      } else {
        lightingMaterials = Math.min(lightingMaterials, 60);
        gameplayReadability = Math.min(gameplayReadability, 60);
      }
    }
    const offBriefKit = audit.defects.filter(d => d.code === "OFF_BRIEF_THEME_KIT");
    if (offBriefKit.length > 0) {
      if (offBriefKit.some(d => d.severity === "blocking")) {
        worldComposition = Math.min(worldComposition, 30);
        artCohesion = Math.min(artCohesion, 25);
      } else {
        worldComposition = Math.max(0, worldComposition - 12);
        artCohesion = Math.max(0, artCohesion - 12);
      }
    }
    const cohesionDefects = audit.defects.filter(d => d.code === "HERO_OR_FLEET_COHESION");
    if (cohesionDefects.length > 0) {
      if (cohesionDefects.some(d => d.severity === "blocking")) {
        heroSilhouette = Math.min(heroSilhouette, 30);
        artCohesion = Math.min(artCohesion, 35);
      }
      if (cohesionDefects.some(d => d.severity === "warning")) {
        artCohesion = Math.max(0, artCohesion - 12);
      }
    }
  }

  return { issues, scores: {
    heroSilhouette,
    worldComposition,
    lightingMaterials,
    artCohesion,
    motionEffects,
    gameplayReadability,
  } };
}

/** Host-only rubric shared by the Electron and Playwright runners. */
export function assessVisualCraft(
  profile: PlaytestProfile, quality: QualityAssessment, runs: readonly ViewportQuality[],
): VisualAssessment | undefined {
  const lookPreset = profile.lookPreset;
  const policy = profile.sceneAuditPolicy;
  if (!lookPreset || !requiresVisualCraft(profile)) return undefined;
  const viewportEvidence: VisualViewportEvidence[] = [];
  const subscores: VisualAssessmentSubscores = {
    heroSilhouette: 100, worldComposition: 100, lightingMaterials: 100,
    artCohesion: 100, motionEffects: 100, gameplayReadability: 100,
  };
  const blockingIssues = quality.checks.filter(check => check.required && !check.passed &&
    ["visual_non_graybox_variance", "visual_craft_pipeline", "visual_scene_craft_audit", "runtime_backend_verified"].includes(check.id))
    .map(check => check.name + ": " + check.detail);
  const detectedSceneAudits: SceneAuditViewportReport[] = [];
  for (const vp of profile.viewports) {
    const run = runs.find(entry => entry.viewport === vp.id);
    const audit = run?.runtime.sceneAudit;
    const normalizedSceneAudit = audit?.probeDetected && audit.viewportId === vp.id
      ? normalizeSceneAuditViewportReport(audit, lookPreset, policy)
      : undefined;
    if (normalizedSceneAudit) detectedSceneAudits.push(normalizedSceneAudit);
    const sample: VisualViewportEvidence = {
      viewportId: vp.id,
      telemetry: run ? craftTelemetry(run.runtime) : {},
      ...run?.capturedFrames,
      ...(normalizedSceneAudit ? { sceneAudit: normalizedSceneAudit } : {}),
    };
    viewportEvidence.push(sample);
    const { scores, issues } = scoreVisualViewport(run, sample, lookPreset, policy);
    for (const key of Object.keys(scores) as (keyof VisualAssessmentSubscores)[]) {
      subscores[key] = Math.min(subscores[key], scores[key]);
    }
    blockingIssues.push(...issues.map(issue => vp.id + ": " + issue));
  }
  if (!viewportEvidence.length) blockingIssues.push("No required visual assessment viewports");
  const score0to100 = viewportEvidence.length
    ? Math.round(Object.values(subscores).reduce((total, value) => total + value, 0) / Object.keys(subscores).length)
    : 0;
  const threshold0to100 = VISUAL_CRAFT_POLICY.minimumScore;
  const sceneAuditSummary = detectedSceneAudits.length > 0
    ? summarizeSceneAudits(detectedSceneAudits, lookPreset, policy)
    : undefined;
  return {
    schemaVersion: 1,
    artifactDigestHex: quality.artifactDigestHex,
    rubricVersion: policy || sceneAuditSummary ? VISUAL_CRAFT_POLICY.sceneAuditRubricVersion : VISUAL_CRAFT_POLICY.rubricVersion,
    score0to100, threshold0to100, subscores, blockingIssues, viewportEvidence,
    ...(sceneAuditSummary ? { sceneAudit: sceneAuditSummary } : {}),
    verdict: blockingIssues.length ? "rejected" : score0to100 < threshold0to100 ? "needs_polish" : "ship",
    createdAt: quality.createdAt,
  };
}

function profileTemplate(profile: PlaytestProfile) {
  if (profile.engineId === "three-3d" && findThreeRuntimeArchetype(profile.archetypeId)) return undefined;
  return CANONICAL_TEMPLATE_CATALOG.find(t => t.engineId === profile.engineId &&
    (profile.skeletonId ? t.skeletonId === profile.skeletonId : t.defaultSceneId === profile.defaultSceneId));
}

export function assessViewportQuality(digest: string, suite: string, profile: PlaytestProfile,
  environments: RuntimeEnvironmentInfo[], runs: ViewportQuality[], gameplayVerified: boolean): QualityAssessment {
  const template = profileTemplate(profile);
  const runtimeArchetype = profile.engineId === "three-3d" ? findThreeRuntimeArchetype(profile.archetypeId) : undefined;
  const contract: QualityContract = {
    archetypeId: runtimeArchetype?.archetypeId ?? template?.archetypeId ?? (profile.engineId === "three-3d" ? "custom-3d-runtime" : "unknown"),
    ...(template ? { skeletonId: template.skeletonId } : {}),
    ...(profile.lookPreset ? { lookPreset: profile.lookPreset } : {}),
    ...(profile.sceneAuditPolicy ? { sceneAuditPolicy: profile.sceneAuditPolicy } : {}),
    ...(profile.requiresAnimatedRig ? { requiresAnimatedRig: true } : {}),
    ...(profile.requiresSurfaceTrails ? { requiresSurfaceTrails: true } : {}),
    ...(profile.actorContact ? { actorContact: profile.actorContact } : {}),
    ...(profile.requireHardware3D !== undefined ? { requireHardwareBackend: profile.requireHardware3D } : {}),
    ...(profile.requireAudioResponse !== undefined ? { requireAudioResponse: profile.requireAudioResponse } : {}),
  };
  const viewportRuns = profile.viewports.flatMap(vp => {
    const run = runs.find(r => r.viewport === vp.id);
    return run ? [run.runtime] : [];
  });
  const requirements = resolveQualityRequirements(contract, viewportRuns);
  const assessments = profile.viewports.map(vp => {
    const run = runs.find(r => r.viewport === vp.id), env = environments.find(e => e.viewportId === vp.id);
    const a = evaluateQuality({ ...contract, artifactDigestHex: digest, suiteVersion: suite, gameplayVerified,
      frames: run?.frames.playingViewport === vp.id && run.frames.actionViewport === vp.id ? run.frames : {},
      runtime: { degraded: false, ...run?.runtime,
        rendererBackend: env?.gameplayCanvasBackend ?? "unknown",
        renderMode: env?.renderMode ?? "unknown",
        gpuRenderer: env?.gpuRenderer ?? env?.gpuBackend ?? "unknown" },
    }, requirements);
    return { ...a, rejectionReasons: a.rejectionReasons.map(reason => vp.id + ": " + reason) };
  });
  if (!assessments.length) {
    return evaluateQuality({ ...contract, artifactDigestHex: digest, suiteVersion: suite, gameplayVerified: false,
      frames: {}, runtime: { rendererBackend: "unknown", degraded: false } }, requirements);
  }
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

type QualitySample = Pick<GameSnapshot, "phase" | "tick" | "seed" | "sceneId" | "metrics">;

// Audio peaks can change between simulation ticks and while the compositor captures a screenshot.
function recordQualityWindow() {
  const page = globalThis as unknown as {
    __PRESSMAKE__?: { getSnapshot?: () => GameSnapshot };
    __pmStopQualityWindow?: () => QualitySample[];
  };
  const samples: QualitySample[] = [];
  const sample = () => {
    const state = page.__PRESSMAKE__?.getSnapshot?.();
    if (state?.phase === "playing" && samples.length < 240) {
      const { phase, tick, seed, sceneId, metrics } = state;
      samples.push({ phase, tick, seed, sceneId, metrics: { ...metrics } });
    }
    request = requestAnimationFrame(sample);
  };
  let request = requestAnimationFrame(sample);
  page.__pmStopQualityWindow = () => {
    cancelAnimationFrame(request);
    delete page.__pmStopQualityWindow;
    return samples;
  };
}

function summarizeQualityWindow(
  playing: GameSnapshot, lastPlaying: GameSnapshot, samples: readonly QualitySample[], expectedLookPreset?: LookPresetId,
): RuntimeQualitySignal {
  const start = playing.metrics;
  const metrics = lastPlaying.metrics;
  const window = samples
    .filter(s => s.phase === "playing" && s.tick >= playing.tick && s.seed === playing.seed && s.sceneId === playing.sceneId)
    .map(s => s.metrics);
  const peakChanges = window.flatMap(sample => [
    sample.audioPeakDelta,
    finite(sample.audioOutputPeak) && finite(start.audioOutputPeak)
      ? Math.abs(sample.audioOutputPeak - start.audioOutputPeak)
      : undefined,
  ]).filter(finite);
  const cueCounts = finite(start.audioCueCount)
    ? window.map(s => s.audioCueCount).filter(finite).map(count => count - Number(start.audioCueCount))
    : [];
  const footSlips = [start, ...window].filter(sample => sample.grounded !== false).map(s => s.footSlipMeters).filter(finite);
  const attachments = [start, ...window].map(s => s.attachmentErrorMeters).filter(finite);
  const worstResidual = (errors: number[]) => Math.min(...errors) < 0 ? Math.min(...errors) : Math.max(...errors);
  const timeline = [start, ...window, metrics];
  // All observed playing snapshots must support the craft claims. A later healthy
  // frame cannot erase a missing or degraded sample from the capture window.
  const windowFlag = (key: string) => {
    const values = timeline.map(sample => sample[key]);
    return values.includes(false) ? false : values.every(value => value === true) ? true : undefined;
  };
  const windowString = (key: string, accept: (value: string) => boolean) => {
    const values = timeline.map(sample => sample[key]);
    const violation = values.find(value => typeof value === "string" && value.trim() && !accept(value));
    if (typeof violation === "string") return violation;
    return values.every(value => typeof value === "string" && value.trim()) ? values[0] as string : undefined;
  };
  const postProcessActive = windowFlag("postProcessActive");
  const iblLoaded = windowFlag("iblLoaded");
  const lookPreset = windowString("lookPreset", value => value === expectedLookPreset);
  const heroAssetKind = windowString("heroAssetKind", value =>
    !checkVisualCraftTelemetry("", { heroAssetKind: value }).violations.length);
  const renderCapabilityTier = windowString("renderCapabilityTier", value =>
    !checkVisualCraftTelemetry("", { renderCapabilityTier: value }).violations.length);
  const boxRatios = timeline.map(sample => sample.foregroundBoxCityRatio);
  const badRatio = boxRatios.find(value => finite(value) && (value < 0 || value > 1));
  const foregroundBoxCityRatio = finite(badRatio) ? badRatio : boxRatios.every(finite) ? Math.max(...boxRatios) : undefined;
  return {
    rendererBackend: String(metrics.renderer ?? metrics.rendererBackend ?? "unknown"),
    degraded: timeline.some(s => s.degraded === true || s.degraded === 1),
    ...(finite(metrics.activeBoneCount) ? { activeBoneCount: metrics.activeBoneCount } : {}),
    ...(finite(metrics.animatedBoneDelta) ? { animatedBoneDelta: metrics.animatedBoneDelta } : {}),
    ...(finite(metrics.surfaceTrailPoints) ? { surfaceTrailPoints: metrics.surfaceTrailPoints } : {}),
    ...(finite(metrics.contactEventsCount) ? { contactEventsCount: metrics.contactEventsCount } : {}),
    ...(footSlips.length ? { footSlipMeters: worstResidual(footSlips) } : {}),
    ...(attachments.length ? { attachmentErrorMeters: worstResidual(attachments) } : {}),
    ...(typeof metrics.audioMuted === "boolean" ? { audioMuted: metrics.audioMuted } : {}),
    ...(typeof metrics.audioUnlocked === "boolean" ? { audioUnlocked: metrics.audioUnlocked } : {}),
    ...(typeof metrics.audioContextState === "string" ? { audioContextState: metrics.audioContextState } : {}),
    ...(cueCounts.length ? { audioCueCount: Math.max(0, ...cueCounts) } : {}),
    ...(peakChanges.length ? { audioPeakDelta: Math.max(0, ...peakChanges) } : {}),
    ...(postProcessActive !== undefined ? { postProcessActive } : {}),
    ...(iblLoaded !== undefined ? { iblLoaded } : {}),
    ...(lookPreset !== undefined ? { lookPreset } : {}),
    ...(foregroundBoxCityRatio !== undefined ? { foregroundBoxCityRatio } : {}),
    ...(renderCapabilityTier !== undefined ? { renderCapabilityTier } : {}),
    ...(heroAssetKind !== undefined ? { heroAssetKind } : {}),
  };
}

/** Captures both gameplay frames, audio changes and paired tuning trials in one live page. */
export async function collectViewportQuality(options: {
  viewport: ViewportId; profile: PlaytestProfile; seed: number;
  evaluate: (script: string) => Promise<unknown>;
  capture: (label: "playing" | "action") => Promise<Buffer | undefined>;
  observeGameplayCanvas?: () => Promise<void>;
  withGameplayInput?: (observe: () => Promise<void>) => Promise<void>;
  startGameplay?: () => Promise<void>;
  representativeAudio?: import("./representative-audio.js").RepresentativeAudio | undefined;
}): Promise<ViewportQuality> {
  const { viewport, evaluate, capture, profile } = options;
  const frames: GameplayFrames = { playingViewport: viewport, actionViewport: viewport };
  const runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] } = { rendererBackend: "unknown", degraded: false };
  const template = profileTemplate(profile);
  const isCustom3D = !template && profile.engineId === "three-3d";
  if (!template && !isCustom3D) return { viewport, frames, runtime };
  const hook = "window.__PRESSMAKE__";
  const read = async () => GameSnapshotSchema.safeParse(await evaluate(hook + "?.getSnapshot?.()")).data;
  const replay = template?.archetypeId === "slope-glide-3d";
  const seed = JSON.stringify(options.seed);
  const inputs = { right: true, throttle: true };
  const step = (ticks: number, boost: boolean) => hook + ".step?.(" + ticks + "," + JSON.stringify({ ...inputs, boost }) + ")";
  const reset = hook + ".restart?.(" + seed + ",true);";
  const waitFrame = () => evaluate("new Promise(resolve => setTimeout(resolve, 16))");
  const captureAuditFrame = async (includeAudit: boolean, triggerStep?: string) => {
    if (profile.engineId !== "three-3d") return undefined;
    const captureCall = "window.__pmCaptureGameplayAuditFrame?.(" +
      (includeAudit ? "() => " + IN_PAGE_RUN_SCENE_AUDIT_FN : "") + ") ?? null";
    const script = triggerStep
      ? "(() => { const p = " + captureCall + "; " + triggerStep + "; return (p && typeof p.then === 'function') ? p : (" + captureCall + "); })()"
      : captureCall;
    const atom = await evaluate(script) as {
      phase?: unknown; tick?: number; seed?: unknown; sceneId?: unknown; png?: string; audit?: unknown;
    } | null | undefined;
    if (atom?.phase !== "playing" || !Number.isSafeInteger(atom.tick) || typeof atom.png !== "string" ||
        !atom.png.startsWith("data:image/png;base64,")) return undefined;
    const png = Buffer.from(atom.png.slice("data:image/png;base64,".length), "base64");
    // A transparent/cleared buffer is not part of the visible gameplay. Apart from rejecting
    // it, do not substitute screenshots from a second render or a different simulation tick.
    const metrics = analyzePngVisualMetrics(png);
    if (metrics.nonBlackRatio === 0) return undefined;
    return { ...atom, tick: atom.tick!, png };
  };
  try {
    if (replay) await evaluate(hook + ".setAutomaticStep?.(false);" + reset + step(32, false));
    let playing = await read();
    if (isCustom3D && (!playing || playing.phase !== "playing" || playing.tick >= 16)) {
      await evaluate(hook + "?.restart?.(" + seed + ",true)");
      playing = await read();
    }
    if (isCustom3D && playing?.phase === "menu" && options.startGameplay) {
      await options.startGameplay();
      playing = await read();
    }
    if (playing?.phase !== "playing") return { viewport, frames, runtime };
    const hasStep = isCustom3D && await evaluate("typeof " + hook + ".step === 'function'") === true;
    const hasAuditCapturer = profile.engineId === "three-3d" &&
      await evaluate("typeof window.__pmCaptureGameplayAuditFrame === 'function'") === true;
    let automaticStepDisabled = false;
    // Capture playing frame before disabling automatic stepping so live-rAF games render naturally,
    // and fall back to a 1-tick armed step for step-driven renderers that only draw inside step().
    let canvasStart = hasAuditCapturer ? await captureAuditFrame(false) : undefined;
    if (!canvasStart && hasAuditCapturer && (replay || hasStep)) {
      canvasStart = await captureAuditFrame(false, step(1, false));
    }
    if (hasStep) {
      automaticStepDisabled = await evaluate(
        "typeof " + hook + ".setAutomaticStep === 'function' && (" + hook + ".setAutomaticStep(false), true)",
      ) === true;
    }
    const canvasCapture = canvasStart?.seed === playing.seed && canvasStart?.sceneId === playing.sceneId &&
      canvasStart.tick >= playing.tick ? canvasStart : undefined;
    const first = canvasCapture?.png ?? await capture("playing");
    if (first) { frames.playingPng = first; frames.playingTick = canvasCapture?.tick ?? playing.tick; }
    const baseline = playing;
    const samples: QualitySample[] = [];
    let lastPlaying = baseline;
    let bestMotion = -1;
    const samePlayingRun = (state: GameSnapshot | undefined): state is GameSnapshot =>
      state?.phase === "playing" && state.seed === baseline.seed && state.sceneId === baseline.sceneId && state.tick >= baseline.tick;
    type AtomicCapture = Awaited<ReturnType<typeof captureAuditFrame>>;
    const observe = async (captureFrame: boolean, inputExercised = false, preArmedAtomic?: AtomicCapture) => {
      const action = await read();
      if (!samePlayingRun(action)) return false;
      lastPlaying = action;
      if (action.tick === baseline.tick) return true;
      samples.push(action);
      if (inputExercised) frames.inputExercised = true;
      const minActionTick = frames.playingTick ?? baseline.tick;
      if (captureFrame && action.tick > minActionTick) {
        const atomic = canvasCapture ? (preArmedAtomic !== undefined ? preArmedAtomic : await captureAuditFrame(true)) : undefined;
        if (canvasCapture && (!atomic || atomic.seed !== action.seed || atomic.sceneId !== action.sceneId ||
            atomic.tick < action.tick || atomic.tick <= minActionTick)) return true;
        const second = atomic?.png ?? await capture("action");
        const afterCapture = await read();
        if (!samePlayingRun(afterCapture)) return false;
        if (!second) return true;
        const motion = first ? computeViewportFrameMotion(first, second) : 0;
        if (motion >= bestMotion) {
          delete runtime.sceneAudit;
          if (atomic) {
            const audit = parseSceneAuditViewportReport(atomic.audit, viewport, profile.lookPreset, profile.sceneAuditPolicy);
            if (audit?.probeDetected && audit.worldLuminanceSpreadP95P10 !== undefined) {
              runtime.sceneAudit = { ...audit, actionFrame: { tick: atomic.tick, sha256Hex: sha256Hex(second) } };
            }
          }
          await options.observeGameplayCanvas?.();
          frames.actionPng = second;
          frames.actionTick = atomic?.tick ?? action.tick;
          bestMotion = motion;
        }
      }
      return true;
    };

    await evaluate("(" + recordQualityWindow.toString() + ")()");
    try {
      if (replay || hasStep) {
        let stepped = 0;
        const target = replay ? 34 : 28;
        while (stepped < target) {
          const ticks = Math.min(replay ? 6 : stepped === 0 ? 1 : 3, target - stepped);
          const wantCapture = (!replay && !frames.actionPng) || stepped + ticks === target;
          if (wantCapture && canvasCapture) {
            if (ticks > 1) await evaluate(step(ticks - 1, true));
            const atomic = await captureAuditFrame(true, step(1, true));
            stepped += ticks;
            if (!await observe(true, true, atomic)) break;
          } else {
            await evaluate(step(ticks, true));
            stepped += ticks;
            if (!await observe(wantCapture, true)) break;
          }
          await waitFrame();
        }
      }
      if (isCustom3D && !frames.inputExercised && options.withGameplayInput) {
        if (automaticStepDisabled) {
          await evaluate(hook + ".setAutomaticStep(true)");
          automaticStepDisabled = false;
        }
        await options.withGameplayInput(async () => {
          for (let i = 0; i < 18; i++) {
            if (!await observe(!frames.actionPng || i === 8 || i === 17, true)) break;
            await waitFrame();
          }
        });
      } else if (!replay && !isCustom3D) {
        await evaluate("new Promise(resolve => setTimeout(resolve, 120))");
        await observe(true);
      }
    } finally {
      const observations = await evaluate("window.__pmStopQualityWindow?.() ?? []");
      if (Array.isArray(observations)) samples.push(...observations as QualitySample[]);
      Object.assign(runtime, summarizeQualityWindow(baseline, lastPlaying, samples, profile.lookPreset));
      applyRepresentativeAudioFallback(runtime, options.representativeAudio);
    }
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
