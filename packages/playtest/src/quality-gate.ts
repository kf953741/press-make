import { writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  CANONICAL_TEMPLATE_CATALOG, findThreeRuntimeArchetype, GameSnapshotSchema, QualityAssessmentSchema,
  VISUAL_CRAFT_POLICY, checkVisualCraftTelemetry, evaluateSceneAuditFindings, normalizeSceneAuditViewportReport,
  requiresVisualCraft, sceneAuditCameraContextForProfile, sceneAuditContrast, sceneAuditMatchesFrame, summarizeSceneAudits,
  type ExperienceProbe, type GameSnapshot, type LookPresetId, type PlaytestProfile, type RuntimeEnvironmentInfo,
  type SceneAuditCameraContext, type SceneAuditPolicy,
  type SceneAuditViewportReport, type UiCraftReport, type ViewportId,
  type UiCraftFrame,
  type QualityAssessment,
  type QualityCheckResult,
  type QualityTier, type VisualAssessment, type VisualAssessmentSubscores, type VisualCraftTelemetry, type VisualViewportEvidence,
} from "@pressmake/protocol";
import type { InputDeliveryBoundary } from "./assertion-primitives.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  assessHostAudio,
  parseHostAudioObservation,
  type HostAudioObservation,
} from "./representative-audio.js";
import {
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_SAMPLE_WHEEL_RIG_FN,
  createEmptySceneAuditReport,
  evaluateWheelRotationSamples,
  parseSceneAuditViewportReport,
  type SampledWheelRigSnapshot,
} from "./scene-audit.js";
import {
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  IN_PAGE_SAMPLE_PURE_CANVAS_FN,
  UI_LAYOUT_REPAIR_GUARDRAIL,
  analyzePureCanvasFrame,
  buildInPageUiLayoutAuditScript,
  defaultSafeAreaInsetsForViewport,
  evaluateUiLayoutAudit,
  parsePureCanvasSample,
  parseUiLayoutAuditReport,
  rankAndCapUiLayoutFixHints,
  type CanvasCredibilitySample,
  type SafeAreaInsets,
  type UiLayoutAuditIssue,
  type UiLayoutAuditReport,
  type ViewportUiAuditReport,
} from "./ui-layout-audit.js";
import {
  evaluateUiCraftAudit,
  type UiCraftViewportInput,
} from "./ui-craft-audit.js";
import { collectUiCraftFrames, type CapturedUiCraftFrame } from "./ui-craft-capture.js";
export * from "./ui-craft-audit.js";
export {
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_SAMPLE_WHEEL_RIG_FN,
  createEmptySceneAuditReport,
  evaluateWheelRotationSamples,
  parseSceneAuditViewportReport,
  type SampledWheelRigSnapshot,
};
export {
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  IN_PAGE_SAMPLE_PURE_CANVAS_FN,
  UI_LAYOUT_REPAIR_GUARDRAIL,
  evaluateUiLayoutAudit,
  parseUiLayoutAuditReport,
  rankAndCapUiLayoutFixHints,
  type UiLayoutAuditIssue,
  type UiLayoutAuditReport,
  type ViewportUiAuditReport,
};

export type RuntimeSceneAuditReport = SceneAuditViewportReport;

function coerceSceneAuditReport(
  audit: RuntimeSceneAuditReport | SceneAuditViewportReport | undefined,
): SceneAuditViewportReport | undefined {
  if (!audit) return undefined;
  const vp = audit.viewportId;
  return vp !== undefined
    ? { ...audit, viewportId: vp }
    : (({ viewportId: _ignored, ...rest }) => rest)(audit);
}

export interface VisualFrameMetrics {
  readonly width: number;
  readonly height: number;
  readonly lumaStdDev: number;
  readonly rgbStdDev: number;
  readonly lumaDynamicRange: number;
  readonly distinctColorBins: number;
  readonly verticalHorizonContrast: number;
  readonly nonBlackRatio: number;
}

export interface ViewportFrameMotionStats {
  readonly meanDelta: number;
  readonly changedPixelRatio: number;
  readonly maxPixelDelta: number;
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
  readonly sceneAudit?: RuntimeSceneAuditReport;
  readonly hostAudio?: HostAudioObservation;
  readonly hostAudioVerified?: boolean;
  readonly hostAudioDiscrepancy?: string;
  readonly hostAudioPeak?: number;
  readonly hostAudioMaxRms?: number;
  readonly hostAudioActiveTriggers?: number;
  readonly uiLayoutAudit?: UiLayoutAuditReport;
  readonly localizedInteractionVerified?: boolean;
}

interface GameplayFrames {
  playingViewport?: ViewportId;
  actionViewport?: ViewportId;
  playingTick?: number;
  actionTick?: number;
  playingFrameIncludesDom?: boolean;
  actionFrameIncludesDom?: boolean;
  menuPng?: Buffer;
  playingPng?: Buffer;
  actionPng?: Buffer;
  /** Optional DOM-inclusive full-page captures paired with pure-canvas captures for UI skin & craft review. */
  playingDomPng?: Buffer;
  actionDomPng?: Buffer;
  inputExercised?: boolean;
  localizedInputExercised?: boolean;
}

export interface QualityGateInput extends SceneAuditCameraContext {
  readonly artifactDigestHex: string;
  readonly suiteVersion: string;
  readonly archetypeId: string;
  readonly skeletonId?: string;
  readonly lookPreset?: LookPresetId;
  readonly sceneAuditPolicy?: SceneAuditPolicy;
  readonly gameplayVerified?: boolean;
  readonly gameplayMode?: PlaytestProfile["gameplayMode"];
  readonly localizedInteractionVerified?: boolean;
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
  let sumR = 0;
  let sumRSq = 0;
  let sumG = 0;
  let sumGSq = 0;
  let sumB = 0;
  let sumBSq = 0;
  let topSum = 0;
  let topCount = 0;
  let botSum = 0;
  let botCount = 0;
  let nonBlack = 0;
  const lumas: number[] = [];
  const colorBins = new Set<number>();

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! / 255 : 1;
      const r = pixels[idx]! * alpha;
      const g = pixels[idx + 1]! * alpha;
      const b = pixels[idx + 2]! * alpha;
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const luma = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
      lumas.push(luma);
      sumLuma += luma;
      sumLumaSq += luma * luma;
      sumR += rn;
      sumRSq += rn * rn;
      sumG += gn;
      sumGSq += gn * gn;
      sumB += bn;
      sumBSq += bn * bn;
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
  const varR = count > 0 ? Math.max(0, sumRSq / count - (sumR / count) ** 2) : 0;
  const varG = count > 0 ? Math.max(0, sumGSq / count - (sumG / count) ** 2) : 0;
  const varB = count > 0 ? Math.max(0, sumBSq / count - (sumB / count) ** 2) : 0;
  const rgbStdDev = Math.sqrt((varR + varG + varB) / 3);
  lumas.sort((a, b) => a - b);
  // Trim only extreme <0.5% single-pixel speckles and bottom 1% shadows so focal actors/projectiles
  // occupying ~0.6%-2% of 1280x720 arenas remain measurable without letting 1px glitches pass.
  const p01 = count > 0 ? (lumas[Math.min(count - 1, Math.floor(count * 0.01))] ?? 0) : 0;
  const p995 = count > 0 ? (lumas[Math.min(count - 1, Math.floor(count * 0.995))] ?? 0) : 0;
  const lumaDynamicRange = Math.max(0, p995 - p01);
  const topMean = topCount > 0 ? topSum / topCount : mean;
  const botMean = botCount > 0 ? botSum / botCount : mean;

  return {
    width,
    height,
    lumaStdDev: Number(lumaStdDev.toFixed(4)),
    rgbStdDev: Number(rgbStdDev.toFixed(4)),
    lumaDynamicRange: Number(lumaDynamicRange.toFixed(4)),
    distinctColorBins: colorBins.size,
    verticalHorizonContrast: Number(Math.abs(topMean - botMean).toFixed(4)),
    nonBlackRatio: Number((count > 0 ? nonBlack / count : 0).toFixed(4)),
  };
}

/**
 * Computes mean normalized RGB pixel difference between two same-sized PNG captures (0 = frozen identical).
 */
function measureSampledMotionStats(
  a: ReturnType<typeof decodeStandardPngRgba>,
  b: ReturnType<typeof decodeStandardPngRgba>,
  idle?: ReturnType<typeof decodeStandardPngRgba>,
): ViewportFrameMotionStats {
  let sumDiff = 0;
  let changedPixels = 0;
  let maxPixelDelta = 0;
  let count = 0;
  const record = (ia: number, ib: number, idleIndex = 0) => {
    const alphaA = a.channels === 4 ? a.pixels[ia + 3]! / 255 : 1;
    const alphaB = b.channels === 4 ? b.pixels[ib + 3]! / 255 : 1;
    let pxDiff = 0;
    let idleDiff = 0;
    const idleAlpha = idle?.channels === 4 ? idle.pixels[idleIndex + 3]! / 255 : 1;
    for (let c = 0; c < 3; c++) {
      const actionColor = b.pixels[ib + c]! * alphaB;
      const beforeDiff = actionColor - a.pixels[ia + c]! * alphaA;
      pxDiff += Math.abs(beforeDiff) / 765;
      if (idle) {
        const againstIdle = actionColor - idle.pixels[idleIndex + c]! * idleAlpha;
        if (beforeDiff * againstIdle > 0) idleDiff += Math.min(Math.abs(beforeDiff), Math.abs(againstIdle)) / 765;
      }
    }
    if (idle) pxDiff = idleDiff;
    sumDiff += pxDiff;
    if (pxDiff >= 0.05) changedPixels += 1;
    if (pxDiff > maxPixelDelta) maxPixelDelta = pxDiff;
    count += 1;
  };
  if (a.width === b.width && a.height === b.height) {
    const w = a.width;
    const h = a.height;
    const stepX = Math.max(1, Math.floor(w / 96));
    const stepY = Math.max(1, Math.floor(h / 54));
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        record((y * w + x) * a.channels, (y * w + x) * b.channels, idle ? (y * w + x) * idle.channels : 0);
      }
    }
  } else {
    const cols = Math.min(96, Math.max(1, Math.min(a.width, b.width)));
    const rows = Math.min(54, Math.max(1, Math.min(a.height, b.height)));
    for (let gy = 0; gy < rows; gy++) {
      const ay = Math.min(a.height - 1, Math.floor(((gy + 0.5) * a.height) / rows));
      const by = Math.min(b.height - 1, Math.floor(((gy + 0.5) * b.height) / rows));
      for (let gx = 0; gx < cols; gx++) {
        const ax = Math.min(a.width - 1, Math.floor(((gx + 0.5) * a.width) / cols));
        const bx = Math.min(b.width - 1, Math.floor(((gx + 0.5) * b.width) / cols));
        record((ay * a.width + ax) * a.channels, (by * b.width + bx) * b.channels);
      }
    }
  }
  return {
    meanDelta: Number((count > 0 ? sumDiff / count : 0).toFixed(4)),
    changedPixelRatio: Number((count > 0 ? changedPixels / count : 0).toFixed(4)),
    maxPixelDelta: Number(maxPixelDelta.toFixed(4)),
  };
}

export function computePngMotionDelta(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  if (a.width !== b.width || a.height !== b.height) throw new Error("Gameplay frames have different dimensions");
  return measureSampledMotionStats(a, b).meanDelta;
}

/**
 * Computes motion delta and ratio of pixels changing by >= 0.05 normalized RGB,
 * tolerating backing-buffer resizes while rejecting frozen screens and faint full-frame noise.
 */
export function computeViewportFrameMotionStats(pngA: Buffer, pngB: Buffer): ViewportFrameMotionStats {
  return measureSampledMotionStats(decodeStandardPngRgba(pngA), decodeStandardPngRgba(pngB));
}

function measureMotionAgainstIdle(playingPng: Buffer, actionPng: Buffer, idlePng: Buffer): ViewportFrameMotionStats | undefined {
  const before = decodeStandardPngRgba(playingPng);
  const after = decodeStandardPngRgba(actionPng);
  const idle = decodeStandardPngRgba(idlePng);
  if (before.width !== after.width || before.height !== after.height ||
      idle.width !== after.width || idle.height !== after.height) return undefined;
  return measureSampledMotionStats(before, after, idle);
}

/**
 * Computes motion delta across two gameplay frames, tolerating backing-buffer resizes
 * (e.g. adaptive 3D render-tier switches mid-play) via normalized grid sampling while
 * keeping `computePngMotionDelta` strict for exact-dimension callers.
 */
function computeViewportFrameMotion(pngA: Buffer, pngB: Buffer): number {
  return computeViewportFrameMotionStats(pngA, pngB).meanDelta;
}

export function applyRepresentativeAudioFallback(
  runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] },
  audio: import("./representative-audio.js").RepresentativeAudio | undefined,
): void {
  if (!audio) return;
  if (audio.hostAudioVerified !== undefined && runtime.hostAudioVerified === undefined) {
    runtime.hostAudioVerified = audio.hostAudioVerified;
  }
  if (audio.hostAudioDiscrepancy && !runtime.hostAudioDiscrepancy) {
    runtime.hostAudioDiscrepancy = audio.hostAudioDiscrepancy;
  }
  if (audio.hostAudioPeak !== undefined && runtime.hostAudioPeak === undefined) {
    runtime.hostAudioPeak = audio.hostAudioPeak;
  }
  if (audio.hostAudioMaxRms !== undefined && runtime.hostAudioMaxRms === undefined) {
    runtime.hostAudioMaxRms = audio.hostAudioMaxRms;
  }
  if (audio.hostAudioActiveTriggers !== undefined && runtime.hostAudioActiveTriggers === undefined) {
    runtime.hostAudioActiveTriggers = audio.hostAudioActiveTriggers;
  }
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

/** Prefer host AnalyserNode waveform measurements when available, and flag silent self-reported audio. */
export function applyHostAudioObservation(
  runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] },
  host: HostAudioObservation | undefined,
): void {
  if (!host || host.contextsCreated === 0 || host.destinationConnections === 0) return;
  if (host.runningSamples < 4 || host.renderedSeconds < 0.1) return;
  runtime.hostAudioPeak = host.peak;
  runtime.hostAudioMaxRms = host.maxRms;
  runtime.hostAudioActiveTriggers = host.activeTriggers;
  if (host.peak >= HOST_AUDIO_SILENCE_PEAK) {
    runtime.hostAudioVerified = true;
    delete runtime.hostAudioDiscrepancy;
    if (runtime.audioMuted !== true) {
      runtime.audioMuted = false;
      runtime.audioUnlocked = true;
      if (host.contextStates.includes("running")) {
        runtime.audioContextState = "running";
      } else if (!runtime.audioContextState && host.contextStates[0]) {
        runtime.audioContextState = host.contextStates[0];
      }
      if (host.activeTriggers > 0) {
        runtime.audioCueCount = host.activeTriggers;
      } else if (!finite(runtime.audioCueCount) || runtime.audioCueCount <= 0) {
        runtime.audioCueCount = 1;
      }
      runtime.audioPeakDelta = Number(
        Math.max(host.peak, finite(runtime.audioPeakDelta) ? runtime.audioPeakDelta : 0).toFixed(6),
      );
    }
    return;
  }
  const verdict = assessHostAudio(runtime, host);
  runtime.hostAudioVerified = false;
  if (verdict.discrepancy) {
    runtime.hostAudioDiscrepancy = verdict.discrepancy;
  }
}

interface ControlProbe {
  key: string; low: number | boolean; high: number | boolean; metric: string; threshold: number;
}

function slopeControls(): ControlProbe[] {
  return [
    { key: "carveSpeed", low: 0.6, high: 1.8, metric: "speed", threshold: 0.5 },
    { key: "turnGrip", low: 0.5, high: 2, metric: "playerX", threshold: 1 },
    { key: "kiteLift", low: 0.6, high: 2, metric: "altitude", threshold: 0.15 },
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
  const isCustom2D = !template && !runtimeArchetype && contract.archetypeId === "custom-2d-runtime";
  const trustedProfile = Boolean(template) || isCustom3D || isCustom2D;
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
    isCustom2D,
    hardware: contract.requireHardwareBackend ??
      (template?.engineId === "three-3d" || template?.archetypeId === "godot-puzzle-3d" || isCustom3D),
    requiresAnimatedRig,
    requireFootSlip: slope || contract.actorContact === "grounded" || footObserved || !requireAttachment,
    requireAttachment,
    requiresSurfaceTrails: Boolean(
      template?.requiresSurfaceTrails ||
      runtimeArchetype?.requiresSurfaceTrails ||
      contract.requiresSurfaceTrails ||
      (isCustom3D &&
        contract.requiresSurfaceTrails !== false &&
        observations.some(rt => finite(rt.surfaceTrailPoints) && rt.surfaceTrailPoints > 0)),
    ),
    audio: contract.requireAudioResponse ?? true,
    controls: slope ? slopeControls() : [],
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

function isFocusedLocalizedInteraction(params: {
  inputExercised?: boolean | undefined;
  localizedInteractionVerified?: boolean | undefined;
  gameplayMode?: PlaytestProfile["gameplayMode"] | undefined;
  motionStats: ViewportFrameMotionStats;
  minDistinctColorBins: number;
}): boolean {
  const { inputExercised, localizedInteractionVerified, gameplayMode, motionStats, minDistinctColorBins } = params;
  return (
    inputExercised === true &&
    localizedInteractionVerified === true &&
    (gameplayMode === "generic-interactive" || gameplayMode === "sandbox-pointer") &&
    motionStats.meanDelta >= 0.0005 &&
    motionStats.changedPixelRatio >= 0.002 &&
    motionStats.maxPixelDelta >= 0.08 &&
    minDistinctColorBins >= 24
  );
}

function hasGameplayMotion(stats: ViewportFrameMotionStats): boolean {
  return stats.meanDelta >= 0.012 || (stats.meanDelta >= 0.0012 && stats.changedPixelRatio >= 0.006);
}

function formatVisualCraftMissing(
  missing: readonly string[],
  expectedLookPreset: string | undefined,
): string[] {
  return missing.map((key) =>
    key === "lookPreset" && expectedLookPreset
      ? `missing lookPreset (expected="${expectedLookPreset}")`
      : `missing ${key}`,
  );
}

function formatVisualCraftViolations(
  violations: readonly string[],
  runtimeLookPreset: string | undefined,
  expectedLookPreset: string | undefined,
): string[] {
  if (!expectedLookPreset || !runtimeLookPreset || runtimeLookPreset === expectedLookPreset) {
    return [...violations];
  }
  const rawLookPresetViolation = `lookPreset=${runtimeLookPreset}`;
  const formattedMismatch = `lookPreset mismatch: runtime="${runtimeLookPreset}", expected="${expectedLookPreset}"`;
  return violations.map((violation) => (violation === rawLookPresetViolation ? formattedMismatch : violation));
}

export function evaluateDeliverableQuality(input: QualityGateInput): QualityAssessment {
  return evaluateQuality(input, resolveQualityRequirements(input, [input.runtime]));
}

function evaluateQuality(input: QualityGateInput, requirements: ReturnType<typeof resolveQualityRequirements>): QualityAssessment {
  const rt = input.runtime, frames = input.frames;
  const rawSceneAudit = coerceSceneAuditReport(rt.sceneAudit);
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
  if ((isCustom3D || frames.inputExercised === false) && !frames.inputExercised) {
    visualDetail = "A gameplay input window is required";
  } else if (frames.playingPng && frames.actionPng && frames.playingViewport && frames.playingViewport === frames.actionViewport &&
      Number.isSafeInteger(frames.playingTick) && Number.isSafeInteger(frames.actionTick) && frames.actionTick! > frames.playingTick!) {
    try {
      const motionStats = computeViewportFrameMotionStats(frames.playingPng, frames.actionPng);
      const motion = motionStats.meanDelta;
      const metrics = [frames.playingPng, frames.actionPng].map(analyzePngVisualMetrics);
      frameEvidence = true;
      const minDistinctColorBins = Math.min(...metrics.map(m => m.distinctColorBins));
      const hasFocusedLocalizedMotion = isFocusedLocalizedInteraction({
        inputExercised: frames.inputExercised,
        localizedInteractionVerified: input.localizedInteractionVerified ?? rt.localizedInteractionVerified,
        gameplayMode: input.gameplayMode,
        motionStats,
        minDistinctColorBins,
      });
      const hasVisibleMotion = hasGameplayMotion(motionStats) || hasFocusedLocalizedMotion;
      const hasRichVisuals = (m: VisualFrameMetrics) =>
        (m.distinctColorBins >= 18 && (m.lumaStdDev >= 0.085 || darkSubject)) ||
        (m.distinctColorBins >= 20 && m.lumaStdDev >= 0.042 && (m.rgbStdDev >= 0.075 || m.lumaDynamicRange >= 0.25));
      visual = hasVisibleMotion && metrics.every(m => hasRichVisuals(m) && m.nonBlackRatio >= (darkSubject ? 0.08 : 0.25));
      visualDetail = frames.playingViewport + " ticks " + frames.playingTick + "/" + frames.actionTick +
        ", motion=" + motion + ", changed=" + motionStats.changedPixelRatio + ", maxDelta=" + motionStats.maxPixelDelta +
        ", color bins=" + metrics.map(m => m.distinctColorBins).join("/") +
        ", luminance spread=" + metrics.map(m => m.lumaStdDev).join("/") +
        ", rgb spread=" + metrics.map(m => m.rgbStdDev).join("/") +
        ", luma range=" + metrics.map(m => m.lumaDynamicRange).join("/") +
        ", nonblack=" + metrics.map(m => m.nonBlackRatio).join("/");
    } catch (err) { visualDetail = String(err); }
  }
  check("visual_non_graybox_variance", "Gameplay frame richness and motion", true, frameEvidence, visual, visualDetail);
  const sceneAuditFindings = sceneAuditDetected && rawSceneAudit
    ? evaluateSceneAuditFindings(rawSceneAudit, input.lookPreset, input.sceneAuditPolicy, input)
    : [];
  const sceneAuditBlocking = sceneAuditFindings.filter(f => f.severity === "blocking");
  const sceneAuditWarnings = sceneAuditFindings.filter(f => f.severity === "warning");
  const geometry = boundSceneAudit ? rawSceneAudit : undefined;
  const craft = checkVisualCraftTelemetry(input.lookPreset ?? "", rt, geometry);
  const craftViolations = [
    ...formatVisualCraftViolations(craft.violations, rt.lookPreset, input.lookPreset),
    ...sceneAuditBlocking.filter(f => f.code === "UNLIT_WORLD_MATERIALS" || f.code === "PRIMITIVE_DRESSING_SPAM")
      .map(f => `${f.code}: ${f.message}`),
  ];
  const missingCraft = [
    ...craft.missing,
    ...(input.sceneAuditPolicy && !boundSceneAudit ? ["live scene audit bound to the gameplay frame"] : []),
  ];
  check("visual_craft_pipeline", "3D post-process, IBL, and non-box craft pipeline",
    requirements.requiresVisualCraftPipeline, missingCraft.length === 0 || craftViolations.length > 0,
    missingCraft.length === 0 && craftViolations.length === 0,
    [...formatVisualCraftMissing(missingCraft, input.lookPreset), ...craftViolations].join(", ") ||
      [rt.lookPreset, rt.renderCapabilityTier, geometry?.focalGeometry ?? rt.heroAssetKind, "foreground ratio=" + craft.foregroundBoxRatio].join(", "));
  const uiLayout = rt.uiLayoutAudit;
  const uiLayoutDetected = Boolean(uiLayout?.probeDetected);
  const uiLayoutBlockingFindings = (uiLayout?.findings ?? []).filter((f) => f.severity === "blocking");
  const uiLayoutFailed = uiLayoutDetected && (uiLayout?.passed === false || uiLayoutBlockingFindings.length > 0);
  const uiLayoutIssueDetails = uiLayoutBlockingFindings.length > 0
    ? uiLayoutBlockingFindings.slice(0, 5).map((f) => `${f.code} (${f.target}${f.blocker ? `<-${f.blocker}` : ""}): ${f.hint}`)
    : [...(uiLayout?.issues ?? [])];
  const uiLayoutFixHints = rankAndCapUiLayoutFixHints(
    uiLayout?.fixHints ?? uiLayout?.findings ?? [],
    5,
  );
  const sceneAuditRequired = Boolean(input.sceneAuditPolicy) || sceneAuditDetected || uiLayoutFailed;
  const sceneAuditAvailable = input.sceneAuditPolicy ? boundSceneAudit : sceneAuditDetected || uiLayoutDetected;
  const sceneAuditPassed = sceneAuditBlocking.length === 0 && !uiLayoutFailed;
  check(
    "visual_scene_craft_audit",
    "Live scene-graph & pixel visual craft audit",
    sceneAuditRequired,
    sceneAuditAvailable,
    sceneAuditPassed,
    sceneAuditDetected && rawSceneAudit
      ? sceneAuditBlocking.length > 0 || uiLayoutFailed
        ? [...sceneAuditBlocking.map(f => `${f.code}: ${f.message}`), ...(uiLayoutFailed ? uiLayoutIssueDetails : [])].join("; ")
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
            ...(uiLayoutDetected ? [`uiLayout=${uiLayout!.passed ? "ok" : "failed"}`] : []),
          ].join(", ")
      : uiLayoutDetected && uiLayout
        ? uiLayout.passed && !uiLayoutFailed
          ? `uiLayout=ok (overflow=${uiLayout.horizontalOverflowPx}px)`
          : `UI layout audit failed: ${uiLayoutIssueDetails.join("; ")}`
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
    rt.hostAudioVerified !== false && rt.audioMuted === false && rt.audioUnlocked === true &&
      rt.audioContextState === "running" && (rt.audioCueCount ?? 0) > 0 && (rt.audioPeakDelta ?? 0) > 0,
    "context=" + rt.audioContextState + ", muted=" + rt.audioMuted + ", new cues=" + rt.audioCueCount + ", peak change=" + rt.audioPeakDelta +
      (rt.audioRepresentativeMatchedTicks ? " (verified action vs independent idle, " + rt.audioRepresentativeMatchedTicks + " matched ticks)" : "") +
      (rt.hostAudioVerified === true ? ", hostAudioVerified=true (peak=" + rt.hostAudioPeak + ", triggers=" + rt.hostAudioActiveTriggers + ")"
        : rt.hostAudioVerified === false ? ", hostAudioVerified=false" + (rt.hostAudioDiscrepancy ? " [" + rt.hostAudioDiscrepancy + "]" : "")
        : ""));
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
    tier, score0to10, checks, rejectionReasons: reasons,
    ...(uiLayoutFixHints.length > 0 ? { uiLayoutFixHints, uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
    createdAt: new Date().toISOString() });
}

export interface ViewportQuality {
  viewport: ViewportId;
  frames: QualityGateInput["frames"];
  runtime: RuntimeQualitySignal;
  capturedFrames?: Pick<VisualViewportEvidence, "playing" | "action">;
  uiLayoutAudit?: UiLayoutAuditReport;
  uiLayoutFixHints?: readonly UiLayoutAuditIssue[];
  uiCraftViewport?: UiCraftViewportInput;
  uiCraftViewports?: readonly UiCraftViewportInput[];
  uiCraftFrames?: readonly CapturedUiCraftFrame[];
  gestureProbeEvidence?: import("@pressmake/protocol").MobileGestureProbeEvidence;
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
  if (run.uiCraftViewports?.length && run.uiCraftFrames?.length) {
    const references: UiCraftFrame[] = [];
    for (const { png, ...frame } of run.uiCraftFrames) {
      const file = path.join(framesDir, `ui-craft-${run.viewport}-${frame.role}.png`);
      await writeFile(file, png, { signal });
      references.push({ ...frame, path: path.relative(evidenceBaseDir, file).split(path.sep).join("/") });
    }
    function withFrameRef<T extends { tick?: number; screenshotSha256Hex?: string }>(
      sample: T,
      role: UiCraftFrame["role"],
    ): T {
      const frame = references.find((item) =>
        item.role === role && item.sha256Hex === sample.screenshotSha256Hex && item.tick === sample.tick,
      );
      return frame ? { ...sample, screenshotRef: frame.path } : sample;
    }
    run.uiCraftViewports = run.uiCraftViewports.map(input => {
      const title = input.phase === "menu";
      const matching = references.filter((frame) => title === frame.role.startsWith("title"));
      return {
        ...withFrameRef(input, title ? "title" : "before-hit"),
        frames: matching,
        ...(input.titleOcclusion ? { titleOcclusion: withFrameRef(input.titleOcclusion, "title") } : {}),
        ...(input.fighterHudTrace ? { fighterHudTrace: {
          ...input.fighterHudTrace,
          beforeHit: withFrameRef(input.fighterHudTrace.beforeHit, "before-hit"),
          holdFrame: withFrameRef(input.fighterHudTrace.holdFrame, "hold"),
          settledFrame: withFrameRef(input.fighterHudTrace.settledFrame, "settled"),
        } } : {}),
        ...(input.roundTimer ? { roundTimer: withFrameRef(input.roundTimer, "before-hit") } : {}),
        ...(input.portraitFighterHeight ? { portraitFighterHeight: withFrameRef(input.portraitFighterHeight, "before-hit") } : {}),
        ...(input.firstActionHint ? { firstActionHint: withFrameRef(input.firstActionHint, "before-hit") } : {}),
        ...(input.actorRigDiagnostics ? { actorRigDiagnostics: input.actorRigDiagnostics.map((actor) => withFrameRef(actor, "hold")) } : {}),
      };
    });
  }
  if (run.uiLayoutAudit || run.runtime.uiLayoutAudit) {
    const attachRef = (list: readonly UiLayoutAuditIssue[]): UiLayoutAuditIssue[] =>
      list.map((item) => {
        if (item.screenshotRef || item.tick === undefined) return item;
        const needsDom = item.code !== "CANVAS_BLACK_OR_FROZEN" && item.code !== "CANVAS_OVEREXPOSED";
        for (const kind of ["action", "playing"] as const) {
          if (run.frames[`${kind}FrameIncludesDom`] !== needsDom) continue;
          const frame = run.capturedFrames?.[kind];
          if (frame?.tick === item.tick) return { ...item, screenshotRef: frame.path };
        }
        return item;
      });
    if (run.uiLayoutFixHints?.length) {
      run.uiLayoutFixHints = attachRef(run.uiLayoutFixHints);
    }
    const bindReport = (report: UiLayoutAuditReport): UiLayoutAuditReport => ({
      ...report,
      ...(report.findings ? { findings: attachRef(report.findings) } : {}),
      ...(report.fixHints ? { fixHints: attachRef(report.fixHints) } : {}),
    });
    if (run.uiLayoutAudit) run.uiLayoutAudit = bindReport(run.uiLayoutAudit);
    if (run.runtime.uiLayoutAudit) {
      run.runtime = { ...run.runtime, uiLayoutAudit: bindReport(run.runtime.uiLayoutAudit) };
    }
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
  gameplayMode?: PlaytestProfile["gameplayMode"],
  cameraContext?: SceneAuditCameraContext,
): { scores: VisualAssessmentSubscores; issues: string[] } {
  const rt = sample.telemetry;
  const rawAudit = sample.sceneAudit ?? coerceSceneAuditReport(run?.runtime.sceneAudit);
  const boundGeometry = sceneAuditMatchesFrame(rawAudit, sample.viewportId, sample.action) ? rawAudit : undefined;
  const craft = checkVisualCraftTelemetry(lookPreset, rt, boundGeometry);
  const issues = [
    ...formatVisualCraftMissing(craft.missing, lookPreset),
    ...formatVisualCraftViolations(craft.violations, rt.lookPreset, lookPreset),
  ];
  const { playingPng, actionPng } = run?.frames ?? {};
  let contrast = 0, colors = 0, coverage = 0, motion = 0;
  let motionStats: ViewportFrameMotionStats | undefined;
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
      motionStats = computeViewportFrameMotionStats(playingPng, actionPng);
      motion = motionStats.meanDelta;
    } catch (err) {
      issues.push(String(err));
    }
  }
  // Frame measurements are reproducible proxies for readability, motion, and lighting.
  // When a live V2 scene probe is present, measured scene-graph & world-canvas contrast
  // strictly penalize shadowless worlds, unlit MeshBasicMaterial terrain, primitive spam,
  // untextured surfaces, clipped heroes, and bright-HUD contrast spoofing.
  const score = (observed: number, baseline: number) => Math.round(Math.min(100, VISUAL_CRAFT_POLICY.minimumScore * observed / baseline));
  const ratio = craft.foregroundBoxRatio;
  const colorScore = score(colors, 18);
  const subjectContrast = readableNocturnalSubjectContrast(policy, boundGeometry);
  const coverageScore = score(coverage, subjectContrast !== undefined ? 0.08 : 0.25);
  const contrastScore = subjectContrast !== undefined ? score(subjectContrast, 0.09) : score(contrast, 0.085);
  const visibleFocal = boundGeometry?.focalGeometry === "detailed" ||
    (boundGeometry?.focalGeometry === undefined && rt.heroAssetKind && rt.heroAssetKind !== "primitive-box");
  let heroSilhouette = visibleFocal ? coverageScore : 0;
  let worldComposition = ratio === undefined || ratio < 0 || ratio > 1 ? 0 : score(1 - ratio, 1 - VISUAL_CRAFT_POLICY.maxForegroundBoxRatio);
  let lightingMaterials = rt.postProcessActive && rt.iblLoaded ? contrastScore : 0;
  let artCohesion = craft.missing.length || craft.violations.length ? 0 : colorScore;
  let motionEffects = score(motion, 0.012);
  if (motionStats && isFocusedLocalizedInteraction({
    inputExercised: run?.frames.inputExercised,
    localizedInteractionVerified: run?.runtime.localizedInteractionVerified,
    gameplayMode,
    motionStats,
    minDistinctColorBins: colors,
  })) {
    motionEffects = Math.max(
      motionEffects,
      Math.min(
        score(motion, 0.0005),
        score(motionStats.changedPixelRatio, 0.002),
        score(motionStats.maxPixelDelta, 0.08),
      ),
    );
  }
  let gameplayReadability = Math.min(colorScore, coverageScore, contrastScore);

  if (rawAudit?.probeDetected) {
    const audit = normalizeSceneAuditViewportReport(rawAudit, lookPreset, policy, cameraContext);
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
    const occlusionDefect = byCode.get("HERO_OCCLUDED");
    if (occlusionDefect) {
      if (occlusionDefect.severity === "blocking") {
        heroSilhouette = Math.min(heroSilhouette, 20);
        gameplayReadability = Math.min(gameplayReadability, 25);
      } else {
        heroSilhouette = Math.min(heroSilhouette, 55);
        gameplayReadability = Math.max(0, gameplayReadability - 15);
      }
    }
    if (byCode.has("HERO_SAFE_AREA_CLIPPED")) {
      heroSilhouette = Math.min(heroSilhouette, 30);
      gameplayReadability = Math.min(gameplayReadability, 30);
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
  const cameraContext = sceneAuditCameraContextForProfile(profile);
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
    const audit = coerceSceneAuditReport(run?.runtime.sceneAudit);
    const sceneVpId = vp.id;
    const normalizedSceneAudit = audit?.probeDetected && audit.viewportId === sceneVpId
      ? normalizeSceneAuditViewportReport(audit, lookPreset, policy, cameraContext)
      : undefined;
    if (normalizedSceneAudit) detectedSceneAudits.push(normalizedSceneAudit);
    const sample: VisualViewportEvidence = {
      viewportId: vp.id,
      telemetry: run ? craftTelemetry(run.runtime) : {},
      ...run?.capturedFrames,
      ...(normalizedSceneAudit ? { sceneAudit: normalizedSceneAudit } : {}),
    };
    viewportEvidence.push(sample);
    const { scores, issues } = scoreVisualViewport(run, sample, lookPreset, policy, profile.gameplayMode, cameraContext);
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
    ? summarizeSceneAudits(detectedSceneAudits, lookPreset, policy, cameraContext)
    : undefined;

  const uiCraftReport = assessUiCraftEvidence(profile, quality.artifactDigestHex, runs);

  let verdict: VisualAssessment["verdict"] = blockingIssues.length
    ? "rejected"
    : score0to100 < threshold0to100
      ? "needs_polish"
      : "ship";
  if (profile.uiCraftProfile === "fighting-ui-v1" && uiCraftReport?.verdict === "fix_first") {
    const notice = uiCraftReport.noticeZh ?? "游戏界面待调整";
    const detail = uiCraftReport.findings
      .filter((f) => f.severity === "blocking")
      .slice(0, 3)
      .map((f) => `${f.code}(${f.target})`)
      .join(", ");
    blockingIssues.push(detail ? `${notice}: ${detail}` : `${notice}: uiCraft evidence missing or failed`);
    if (verdict !== "rejected") verdict = "fix_first";
  }

  return {
    schemaVersion: 1,
    artifactDigestHex: quality.artifactDigestHex,
    rubricVersion: profile.sceneAuditPolicy || sceneAuditSummary ? VISUAL_CRAFT_POLICY.sceneAuditRubricVersion : VISUAL_CRAFT_POLICY.rubricVersion,
    score0to100, threshold0to100, subscores, blockingIssues, viewportEvidence,
    ...(sceneAuditSummary ? { sceneAudit: sceneAuditSummary } : {}),
    ...(uiCraftReport ? { uiCraft: uiCraftReport } : {}),
    verdict,
    createdAt: quality.createdAt,
  };
}

export function assessUiCraftEvidence(profile: PlaytestProfile, artifactDigestHex: string, runs: readonly ViewportQuality[]): UiCraftReport | undefined {
  const viewports = runs.flatMap((run) => run.uiCraftViewports ?? (run.uiCraftViewport ? [run.uiCraftViewport] : []));
  if (!profile.uiCraftProfile && viewports.length === 0) return undefined;
  return evaluateUiCraftAudit({
    profile: profile.uiCraftProfile ?? "advisory", artifactDigestHex, viewports,
    requiredViewports: profile.viewports.map((vp) => vp.id),
  });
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
  const customFallbackArchetype =
    profile.engineId === "three-3d"
      ? "custom-3d-runtime"
      : profile.engineId === "phaser-2d" || profile.engineId === "godot-4"
        ? profile.archetypeId === "custom-3d-runtime" || profile.archetypeId === "custom-2d-runtime"
          ? profile.archetypeId
          : "custom-2d-runtime"
        : "unknown";
  const contract: QualityContract = {
    archetypeId: runtimeArchetype?.archetypeId ?? template?.archetypeId ?? customFallbackArchetype,
    ...(template ? { skeletonId: template.skeletonId } : {}),
    ...(profile.lookPreset ? { lookPreset: profile.lookPreset } : {}),
    ...(profile.sceneAuditPolicy ? { sceneAuditPolicy: profile.sceneAuditPolicy } : {}),
    ...sceneAuditCameraContextForProfile(profile),
    ...(profile.gameplayMode ? { gameplayMode: profile.gameplayMode } : {}),
    ...(profile.requiresAnimatedRig ? { requiresAnimatedRig: true } : {}),
    ...(profile.requiresSurfaceTrails !== undefined ? { requiresSurfaceTrails: profile.requiresSurfaceTrails } : {}),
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
        ...(run?.uiLayoutAudit ? { uiLayoutAudit: run.uiLayoutAudit } : {}),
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
  const combinedHints = rankAndCapUiLayoutFixHints(assessments.flatMap((a) => a.uiLayoutFixHints ?? []));
  return {
    ...worst,
    checks,
    score0to10,
    rejectionReasons: assessments.flatMap(a => a.rejectionReasons),
    ...(combinedHints.length > 0 ? { uiLayoutFixHints: combinedHints, uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
  };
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

/** Captures both gameplay frames, audio changes, pure-canvas credibility, UI layout audit, and paired tuning trials in one live page. */
export async function collectViewportQuality(options: {
  viewport: ViewportId; profile: PlaytestProfile; seed: number;
  hasTouch?: boolean;
  artifactDigestHex?: string;
  injectedSafeAreaInsets?: SafeAreaInsets;
  gameplayTouchProbe?: InputDeliveryBoundary["nativeTouch"];
  gestureProbeEvidence?: import("@pressmake/protocol").MobileGestureProbeEvidence;
  verifiedCombatInput?: boolean;
  screenshotRef?: string;
  evaluate: (script: string) => Promise<unknown>;
  capture: (label: "playing" | "action") => Promise<Buffer | undefined>;
  observeGameplayCanvas?: () => Promise<void>;
  withGameplayInput?: (observe: () => Promise<void>) => Promise<void>;
  replayRepresentativeAction?: (probe: ExperienceProbe) => Promise<void>;
  startGameplay?: () => Promise<void>;
  representativeAudio?: import("./representative-audio.js").RepresentativeAudio | undefined;
  signal?: AbortSignal;
}): Promise<ViewportQuality> {
  const { viewport, evaluate, capture, profile } = options;
  const frames: GameplayFrames = { playingViewport: viewport, actionViewport: viewport };
  const runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] } = { rendererBackend: "unknown", degraded: false };
  const template = profileTemplate(profile);
  const isCustom3D = !template && profile.engineId === "three-3d";
  const isCustom2DOrGodot = !template && (profile.engineId === "phaser-2d" || profile.engineId === "godot-4");
  if (!template && !isCustom3D && !isCustom2DOrGodot) return { viewport, frames, runtime };
  const hook = "window.__PRESSMAKE__";
  const read = async () => GameSnapshotSchema.safeParse(await evaluate(hook + "?.getSnapshot?.()")).data;
  const replay = template?.archetypeId === "slope-glide-3d";
  const seed = JSON.stringify(options.seed);
  const inputs = { right: true, throttle: true };
  const step = (ticks: number, boost: boolean) => hook + ".step?.(" + ticks + "," + JSON.stringify({ ...inputs, boost }) + ")";
  const reset = hook + ".restart?.(" + seed + ",true);";
  const waitFrame = () => evaluate("new Promise(resolve => setTimeout(resolve, 16))");
  const pureCanvasSamples: (CanvasCredibilitySample | null)[] = [];
  let canvasRun: Pick<GameSnapshot, "seed" | "sceneId"> | undefined;
  let rawUiAuditSnapshot: unknown = null;
  let uiLayoutAudit: UiLayoutAuditReport | undefined;
  let uiLayoutFixHints: UiLayoutAuditIssue[] = [];
  const effectiveInjectedSafeArea =
    options.injectedSafeAreaInsets ??
    (profile.mobileControlProfile || viewport === "mobile-landscape" ? defaultSafeAreaInsetsForViewport(viewport) : undefined);
  const pushCanvasSample = (sample: CanvasCredibilitySample | undefined) => {
    if (!sample) return;
    if (pureCanvasSamples.length < 8) pureCanvasSamples.push(sample);
  };
  const samplePureCanvasDom = async (inputExercised = false) => {
    if (pureCanvasSamples.length >= 6) return;
    const rawSample = await evaluate(IN_PAGE_SAMPLE_PURE_CANVAS_FN).catch(err => {
      if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
      return null;
    });
    const parsed = parsePureCanvasSample(rawSample);
    if (parsed) {
      pushCanvasSample({ ...parsed, inputExercised });
    } else if (pureCanvasSamples.at(-1)?.source === "canvas-readback") {
      pureCanvasSamples.push(null);
    }
  };
  const captureAuditFrame = async (includeAudit: boolean, triggerStep?: string, inputExercised = false) => {
    if (profile.engineId !== "three-3d") return undefined;
    const captureCall = "window.__pmCaptureGameplayAuditFrame?.(" +
      (includeAudit ? "() => " + IN_PAGE_RUN_SCENE_AUDIT_FN : "") + ") ?? null";
    const script = triggerStep
      ? "(() => { const p = " + captureCall + "; " + triggerStep + "; return (p && typeof p.then === 'function') ? p : (" + captureCall + "); })()"
      : captureCall;
    const atom = await evaluate(script) as {
      phase?: unknown; tick?: number; seed?: unknown; sceneId?: unknown; png?: string; audit?: unknown;
    } | null | undefined;
    if (atom?.phase !== "playing" || atom.seed !== canvasRun?.seed || atom.sceneId !== canvasRun?.sceneId ||
        !Number.isSafeInteger(atom.tick) || typeof atom.png !== "string" ||
        !atom.png.startsWith("data:image/png;base64,")) {
      if (pureCanvasSamples.at(-1)?.source === "audit-frame") pureCanvasSamples.push(null);
      return undefined;
    }
    const png = Buffer.from(atom.png.slice("data:image/png;base64,".length), "base64");
    // Record pure-canvas credibility even when the rendered WebGL buffer is opaque all-black so
    // a bright DOM HUD fallback screenshot can never mask a dead black WebGL canvas.
    try {
      const pureSample = analyzePureCanvasFrame(png, {
        phase: "playing",
        tick: atom.tick!,
        ...(canvasRun ? { seed: canvasRun.seed, sceneId: canvasRun.sceneId } : {}),
        source: "audit-frame",
        inputExercised,
      });
      pushCanvasSample(pureSample);
    } catch {
      // Ignore malformed PNG here; analyzePngVisualMetrics below handles decoding failures.
    }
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
    } else if (isCustom2DOrGodot && (!playing || playing.phase !== "playing")) {
      await evaluate(hook + "?.restart?.(" + seed + ",true)");
      playing = await read();
    }
    if ((isCustom3D || isCustom2DOrGodot) && playing?.phase === "menu" && options.startGameplay) {
      await options.startGameplay();
      playing = await read();
    }
    if (playing?.phase !== "playing") return { viewport, frames, runtime };
    canvasRun = playing;
    const hasStep = (isCustom3D || isCustom2DOrGodot) && await evaluate("typeof " + hook + ".step === 'function'") === true;
    const hasAuditCapturer = profile.engineId === "three-3d" &&
      await evaluate("typeof window.__pmCaptureGameplayAuditFrame === 'function'") === true;
    const probe = profile.experienceProbe;
    const usePuzzleGesture = profile.skeletonId === "clockwork-puzzle-pilot" && hasAuditCapturer &&
      Boolean(probe?.metric && options.replayRepresentativeAction);
    let automaticStepDisabled = false;
    // Capture playing frame before disabling automatic stepping so live-rAF games render naturally,
    // and fall back to a 1-tick armed step for step-driven renderers that only draw inside step().
    let canvasStart = hasAuditCapturer ? await captureAuditFrame(false) : undefined;
    if (!canvasStart && hasAuditCapturer && (replay || hasStep)) {
      canvasStart = await captureAuditFrame(false, step(1, false));
    }
    if (!canvasStart) {
      await samplePureCanvasDom(false);
    }
    if (hasStep) {
      automaticStepDisabled = await evaluate(
        "typeof " + hook + ".setAutomaticStep === 'function' && (" + hook + ".setAutomaticStep(false), true)",
      ) === true;
    }
    const canvasCapture = canvasStart?.seed === playing.seed && canvasStart?.sceneId === playing.sceneId &&
      canvasStart.tick >= playing.tick ? canvasStart : undefined;
    const first = canvasCapture?.png ?? await capture("playing");
    const afterFirst = !canvasCapture && first ? await read() : undefined;
    const playingFrameTick = canvasCapture?.tick ?? (
      afterFirst?.phase === "playing" && afterFirst.seed === playing.seed &&
      afterFirst.sceneId === playing.sceneId && afterFirst.tick >= playing.tick
        ? afterFirst.tick
        : playing.tick
    );
    if (first) {
      frames.playingPng = first;
      frames.playingTick = playingFrameTick;
      if (canvasCapture) frames.playingFrameIncludesDom = false;
      else if (afterFirst?.tick === playing.tick && afterFirst.phase === "playing" &&
          afterFirst.seed === playing.seed && afterFirst.sceneId === playing.sceneId) frames.playingFrameIncludesDom = true;
    }
    const baseline = playing;
    const samples: QualitySample[] = [];
    let lastPlaying = afterFirst?.phase === "playing" && afterFirst.seed === baseline.seed &&
      afterFirst.sceneId === baseline.sceneId && afterFirst.tick >= baseline.tick
      ? afterFirst
      : baseline;
    let bestMotion = -1;
    let captureInvocations = 0;
    let lastCaptureInvocationTick = frames.playingTick ?? baseline.tick;
    const samePlayingRun = (state: GameSnapshot | undefined): state is GameSnapshot =>
      state?.phase === "playing" && state.seed === baseline.seed && state.sceneId === baseline.sceneId && state.tick >= baseline.tick;
    type AtomicCapture = Awaited<ReturnType<typeof captureAuditFrame>>;
    const observe = async (captureFrame: boolean, inputExercised = false, preArmedAtomic?: AtomicCapture | null) => {
      const action = await read();
      if (!samePlayingRun(action)) return false;
      lastPlaying = action;
      if (action.tick === baseline.tick) return true;
      samples.push(action);
      if (inputExercised) frames.inputExercised = true;
      const minActionTick = frames.playingTick ?? baseline.tick;
      if (captureFrame && action.tick > minActionTick) {
        captureInvocations += 1;
        lastCaptureInvocationTick = action.tick;
        const atomic = canvasCapture
          ? (preArmedAtomic !== undefined ? preArmedAtomic : await captureAuditFrame(true, undefined, inputExercised))
          : hasAuditCapturer
            ? (preArmedAtomic !== undefined ? preArmedAtomic : await captureAuditFrame(false, undefined, inputExercised))
            : undefined;
        if (canvasCapture && (!atomic || atomic.seed !== action.seed || atomic.sceneId !== action.sceneId ||
            atomic.tick < action.tick || atomic.tick <= minActionTick)) return true;
        if (!atomic) {
          await samplePureCanvasDom(inputExercised);
        }
        const second = (canvasCapture ? atomic?.png : undefined) ?? await capture("action");
        const afterCapture = await read();
        if (!samePlayingRun(afterCapture)) return false;
        if (!second) return true;
        const motion = first ? computeViewportFrameMotion(first, second) : 0;
        if (motion >= bestMotion) {
          delete runtime.sceneAudit;
          if (canvasCapture && atomic) {
            const audit = parseSceneAuditViewportReport(atomic.audit, viewport, profile.lookPreset,
              profile.sceneAuditPolicy, sceneAuditCameraContextForProfile(profile));
            if (audit?.probeDetected && audit.worldLuminanceSpreadP95P10 !== undefined) {
              runtime.sceneAudit = { ...audit, actionFrame: { tick: atomic.tick, sha256Hex: sha256Hex(second) } };
            }
          }
          await options.observeGameplayCanvas?.();
          frames.actionPng = second;
          frames.actionTick = (canvasCapture ? atomic?.tick : undefined) ?? action.tick;
          if (canvasCapture) frames.actionFrameIncludesDom = false;
          else if (afterCapture.tick === action.tick) frames.actionFrameIncludesDom = true;
          else delete frames.actionFrameIncludesDom;
          bestMotion = motion;
        }
      }
      return true;
    };

    const refreshUiLayoutAudit = () => {
      const vpPreset = profile.viewports.find((v) => v.id === viewport);
      const effectiveHasTouch = options.hasTouch ?? vpPreset?.hasTouch;
      const enforceDesktopNoTouchControls =
        profile.enforceDesktopNoTouchControls ?? (profile.engineId === "three-3d");
      const evaluated = evaluateUiLayoutAudit(rawUiAuditSnapshot, {
        viewport,
        phase: lastPlaying.phase,
        tick: lastPlaying.tick,
        ...(effectiveHasTouch !== undefined ? { hasTouch: effectiveHasTouch } : {}),
        ...(enforceDesktopNoTouchControls ? { enforceDesktopNoTouchControls: true } : {}),
        ...(options.artifactDigestHex ? { artifactDigestHex: options.artifactDigestHex } : {}),
        ...(options.screenshotRef ? { screenshotRef: options.screenshotRef } : {}),
        ...(effectiveInjectedSafeArea ? { injectedSafeAreaInsets: effectiveInjectedSafeArea } : {}),
        ...(profile.mobileControlProfile ? { mobileControlProfile: profile.mobileControlProfile, enforceMobileErgonomics: true } : {}),
        ...(profile.uiCraftProfile ? { uiCraftProfile: profile.uiCraftProfile } : {}),
        ...(options.gameplayTouchProbe ? { gameplayTouchProbe: options.gameplayTouchProbe } : {}),
        pureCanvasSamples,
        ...(runtime.sceneAudit ? { sceneAudit: coerceSceneAuditReport(runtime.sceneAudit)! } : {}),
        ...(frames.inputExercised !== undefined ? { inputExercised: frames.inputExercised } : {}),
        ...(frames.localizedInputExercised !== undefined
          ? { localizedInteractionVerified: frames.localizedInputExercised }
          : {}),
      });
      if (evaluated?.probeDetected) {
        uiLayoutAudit = evaluated;
        uiLayoutFixHints = [...(evaluated.fixHints ?? [])];
        runtime.uiLayoutAudit = evaluated;
      }
    };

    await evaluate("(" + recordQualityWindow.toString() + ")()");
    try {
      // Clockwork's step hook takes a named action. The generic steering object
      // only advances idle ticks there, so capture its declared gesture below.
      if ((replay || hasStep) && !usePuzzleGesture) {
        let stepped = 0;
        const target = replay ? 34 : 28;
        while (stepped < target) {
          const ticks = Math.min(replay ? 6 : stepped === 0 ? 1 : 3, target - stepped);
          const crossesMiddle = stepped < target / 2 && stepped + ticks >= target / 2;
          const wantCapture = (!replay && !frames.actionPng) || stepped + ticks === target;
          if (hasAuditCapturer && (wantCapture || crossesMiddle)) {
            if (ticks > 1) await evaluate(step(ticks - 1, true));
            const atomic = await captureAuditFrame(Boolean(canvasCapture && wantCapture), step(1, true), true);
            stepped += ticks;
            if (!await observe(wantCapture, true, atomic ?? null)) break;
          } else {
            await evaluate(step(ticks, true));
            stepped += ticks;
            if (!await observe(wantCapture, true)) break;
            if (crossesMiddle && !wantCapture) await samplePureCanvasDom(true);
          }
          await waitFrame();
        }
      }
      if (!usePuzzleGesture && !frames.inputExercised && options.withGameplayInput) {
        if (automaticStepDisabled) {
          await evaluate(hook + ".setAutomaticStep(true)");
          automaticStepDisabled = false;
        }
        await options.withGameplayInput(async () => {
          const startTick = frames.playingTick ?? baseline.tick;
          const loopStartedAt = Date.now();
          let stalledIterations = 0;
          let prevTick = lastPlaying.tick;
          for (let i = 0; i < 45; i++) {
            const elapsedBefore = Date.now() - loopStartedAt;
            const maxCaptures = elapsedBefore >= 1500 ? (bestMotion >= 0.015 ? 1 : 2) : 5;
            const ticksSinceLastCapture = lastPlaying.tick - lastCaptureInvocationTick;
            const wantCapture =
              !frames.actionPng ||
              (captureInvocations < maxCaptures && (ticksSinceLastCapture >= 6 || i === 4 || i === 10 || i === 17 || i === 30));
            if (!await observe(wantCapture, true)) break;
            if (lastPlaying.tick > prevTick) {
              prevTick = lastPlaying.tick;
              stalledIterations = 0;
            } else {
              stalledIterations += 1;
            }
            const ticksAdvanced = lastPlaying.tick - startTick;
            const elapsedMs = Date.now() - loopStartedAt;
            if (stalledIterations >= 18) break;
            if (frames.actionPng && (
              (i >= 17 && (ticksAdvanced >= 16 || bestMotion >= 0.015 || elapsedMs >= 1200)) ||
              (elapsedMs >= 1500 && ticksAdvanced >= 12 && (bestMotion >= 0.015 || captureInvocations >= 2))
            )) break;
            await waitFrame();
          }
        });
      } else if (!replay && !isCustom3D && !hasStep) {
        await evaluate("new Promise(resolve => setTimeout(resolve, 120))");
        if (await observe(true) && pureCanvasSamples.length >= 2) {
          await evaluate("new Promise(resolve => setTimeout(resolve, 120))");
          await samplePureCanvasDom(false);
        }
      }
    } finally {
      const observations = await evaluate("window.__pmStopQualityWindow?.() ?? []");
      if (Array.isArray(observations)) samples.push(...observations as QualitySample[]);
      Object.assign(runtime, summarizeQualityWindow(baseline, lastPlaying, samples, profile.lookPreset));
      applyRepresentativeAudioFallback(runtime, options.representativeAudio);
      const rawHostAudio = await evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN).catch(() => null);
      const hostAudio = parseHostAudioObservation(rawHostAudio);
      if (hostAudio) {
        runtime.hostAudio = hostAudio;
        applyHostAudioObservation(runtime, hostAudio);
      }
      rawUiAuditSnapshot = await evaluate(
        buildInPageUiLayoutAuditScript(effectiveInjectedSafeArea),
      ).catch(err => {
        if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
        return null;
      });
      refreshUiLayoutAudit();
    }
    if (isCustom3D && hasAuditCapturer && probe?.metric && options.replayRepresentativeAction &&
        (profile.gameplayMode === "generic-interactive" || profile.gameplayMode === "sandbox-pointer") &&
        (!frames.playingPng || !frames.actionPng || !hasGameplayMotion(computeViewportFrameMotionStats(frames.playingPng, frames.actionPng)))) {
      const canStepPuzzleIdle = usePuzzleGesture && automaticStepDisabled;
      if (automaticStepDisabled) await evaluate(hook + ".setAutomaticStep(true)");
      await evaluate(reset);
      const before = await captureAuditFrame(false);
      if (before && before.seed === baseline.seed && before.sceneId === baseline.sceneId) {
        await options.replayRepresentativeAction(probe);
        const action = await captureAuditFrame(true, undefined, true);
        if (action && action.tick > before.tick && action.seed === before.seed && action.sceneId === before.sceneId) {
          const audit = parseSceneAuditViewportReport(action.audit, viewport, profile.lookPreset,
            profile.sceneAuditPolicy, sceneAuditCameraContextForProfile(profile));
          if (audit?.probeDetected && audit.worldLuminanceSpreadP95P10 !== undefined) {
            const normalMotion = hasGameplayMotion(computeViewportFrameMotionStats(before.png, action.png));
            let localizedMotion = false;
            if (!normalMotion) {
              let idle: AtomicCapture;
              if (canStepPuzzleIdle) {
                // Clockwork can render its no-input counterfactual at the exact
                // live action tick. An rAF poll can skip that tick on a busy GPU.
                await evaluate(hook + ".setAutomaticStep(false);" + reset);
                try {
                  idle = await captureAuditFrame(false, hook + ".step(" + action.tick + ");");
                } finally {
                  await evaluate(hook + ".setAutomaticStep(true)");
                }
              } else {
                await evaluate(reset);
                const targetTick = Math.max(0, action.tick - 2);
                const reached = await evaluate(`new Promise(resolve => {
                  const deadline = performance.now() + 3500;
                  function check() {
                    const state = window.__PRESSMAKE__?.getSnapshot?.();
                    if (!state || state.phase !== "playing" || performance.now() > deadline) return resolve(false);
                    if (state.tick >= ${targetTick}) return resolve(true);
                    requestAnimationFrame(check);
                  }
                  check();
                })`);
                idle = reached === true ? await captureAuditFrame(false) : undefined;
              }
              const maxIdleTickGap = canStepPuzzleIdle ? 0 : 5;
              if (idle && idle.seed === action.seed && idle.sceneId === action.sceneId && Math.abs(idle.tick - action.tick) <= maxIdleTickGap) {
                const motionStats = measureMotionAgainstIdle(before.png, action.png, idle.png);
                localizedMotion = motionStats !== undefined && isFocusedLocalizedInteraction({
                  inputExercised: true,
                  localizedInteractionVerified: true,
                  gameplayMode: profile.gameplayMode,
                  motionStats,
                  minDistinctColorBins: Math.min(
                    analyzePngVisualMetrics(before.png).distinctColorBins,
                    analyzePngVisualMetrics(action.png).distinctColorBins,
                  ),
                });
              }
            }
            if (normalMotion || localizedMotion) {
              frames.playingPng = before.png;
              frames.playingTick = before.tick;
              frames.playingFrameIncludesDom = false;
              frames.actionPng = action.png;
              frames.actionTick = action.tick;
              frames.actionFrameIncludesDom = false;
              frames.inputExercised = true;
              if (localizedMotion) frames.localizedInputExercised = true;
              runtime.sceneAudit = { ...audit, actionFrame: { tick: action.tick, sha256Hex: sha256Hex(action.png) } };
              await options.observeGameplayCanvas?.();
              refreshUiLayoutAudit();
            }
          }
        }
      }
    }
    if (replay) {
      runtime.tuningDeltas = {};
      const controls = slopeControls();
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
    if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
    // Retain partial observations so missing evidence is reported as unverified.
    runtime.degradedReason = String(err);
  }
  const craft = profile.uiCraftProfile ? await collectUiCraftFrames({
    viewport, profile, seed: options.seed, evaluate, capture: () => capture("action"),
    startGameplay: options.startGameplay, replayRepresentativeAction: options.replayRepresentativeAction,
    verifiedCombatInput: options.verifiedCombatInput, signal: options.signal,
  }) : undefined;
  return {
    viewport,
    frames,
    runtime,
    ...(uiLayoutAudit ? { uiLayoutAudit } : {}),
    ...(uiLayoutFixHints.length > 0 ? { uiLayoutFixHints } : {}),
    ...(craft ? { uiCraftViewports: craft.viewports, uiCraftFrames: craft.frames } : {}),
    ...(options.gestureProbeEvidence ? { gestureProbeEvidence: options.gestureProbeEvidence } : {}),
  };
}
