import type {
  SceneAuditViewportReport,
  UiAuditDimensionStatus,
  UiAuditIssueCode,
  UiLayoutAuditIssue,
  ViewportId,
} from "@pressmake/protocol";
import { decodeStandardPngRgba } from "./png.js";

export type { UiAuditDimensionStatus, UiAuditIssueCode, UiLayoutAuditIssue };

export type CssRectTuple = [number, number, number, number];

export interface SafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface UiLayoutAuditDimensions {
  readonly geometryAndClipping: UiAuditDimensionStatus;
  readonly hitOcclusion: UiAuditDimensionStatus;
  readonly touchErgonomics: UiAuditDimensionStatus;
  readonly safeArea: UiAuditDimensionStatus;
  readonly canvasCredibility: UiAuditDimensionStatus;
  readonly contractDeclaration: UiAuditDimensionStatus;
}

export interface CanvasCredibilitySample {
  readonly __pmPureCanvasSample?: true;
  readonly readable: boolean;
  readonly source: "audit-frame" | "canvas-readback" | "full-page-fallback";
  readonly phase: string;
  readonly tick?: number;
  readonly inputExercised?: boolean;
  readonly webglContextLost?: boolean;
  readonly rectCss?: CssRectTuple;
  readonly sampledPixels: number;
  readonly opaqueRatio: number;
  readonly meanLuma: number;
  readonly p10Luma: number;
  readonly p50Luma: number;
  readonly p90Luma: number;
  readonly p99Luma: number;
  readonly dynamicRange: number;
  readonly nearBlackRatio: number;
  readonly clippedWhiteRatio: number;
  readonly distinctColorBins: number;
  readonly edgeDensity: number;
  /** Compact 16x9 RGB signature (432 values in 0..255) for cross-frame pure-canvas motion delta. */
  readonly rgbGrid?: readonly number[];
}

export interface CanvasCredibilityReport {
  readonly status: UiAuditDimensionStatus;
  readonly sampleCount: number;
  readonly playingSampleCount: number;
  readonly maxConsecutiveNearBlack: number;
  readonly maxConsecutiveOverexposed: number;
  readonly maxMotionDelta?: number;
  readonly maxChangedGridRatio?: number;
  readonly reason?: string;
}

export interface RawAuditElementSummary {
  readonly target: string;
  readonly label: string;
  readonly rectCss: CssRectTuple;
  readonly isTouch: boolean;
  readonly isControl: boolean;
  readonly explicitControl: boolean;
  readonly explicitHud: boolean;
  readonly group?: string;
}

export interface RawUiLayoutOverlapRecord {
  readonly a: string;
  readonly b: string;
  readonly target?: string;
  readonly blocker?: string;
  readonly rectCss?: CssRectTuple;
  readonly blockerRectCss?: CssRectTuple;
  readonly overlapRatio: number;
  readonly hitConfirmed?: boolean;
  readonly isTouchTarget?: boolean;
}

export interface RawUiLayoutOffscreenRecord {
  readonly target: string;
  readonly label?: string;
  readonly rectCss: CssRectTuple;
  readonly reason: string;
  readonly completelyOffscreen?: boolean;
}

export interface RawUiLayoutSafeAreaViolation {
  readonly target: string;
  readonly rectCss: CssRectTuple;
  readonly edge: "top" | "right" | "bottom" | "left";
  readonly overlapPx: number;
  readonly isControl: boolean;
  readonly explicitHud: boolean;
}

export interface RawUiLayoutClippedRecord {
  readonly label: string;
  readonly target?: string;
  readonly rectCss?: CssRectTuple;
  readonly reason: string;
  readonly kind?: "text" | "offscreen" | "ancestor";
}

export interface RawUiLayoutAuditSnapshot {
  readonly probeDetected: boolean;
  readonly clientWidth: number;
  readonly clientHeight?: number;
  readonly scrollWidth: number;
  readonly horizontalOverflowPx: number;
  readonly visualViewport?: {
    readonly width: number;
    readonly height: number;
    readonly offsetLeft: number;
    readonly offsetTop: number;
    readonly scale: number;
  };
  readonly safeAreaInsets?: SafeAreaInsets;
  readonly safeAreaSource?: "env" | "injected" | "zero-emulated";
  readonly safeRectCss?: CssRectTuple;
  readonly viewportFit?: string | null;
  readonly fontsReady?: boolean;
  readonly elementsFromPointAvailable?: boolean;
  readonly hasExplicitAuditMarkers?: boolean;
  readonly safeAreaOptInRequired?: boolean;
  readonly undersizedTouchButtons: ReadonlyArray<{
    label: string;
    target?: string;
    width: number;
    height: number;
    rectCss?: CssRectTuple;
    explicitControl?: boolean;
  }>;
  readonly sub44TouchButtons?: ReadonlyArray<{
    label: string;
    target?: string;
    width: number;
    height: number;
    rectCss?: CssRectTuple;
    explicitControl?: boolean;
  }>;
  readonly clippedHudElements: readonly RawUiLayoutClippedRecord[];
  readonly overlappingControls: readonly RawUiLayoutOverlapRecord[];
  readonly offscreenElements?: readonly RawUiLayoutOffscreenRecord[];
  readonly safeAreaViolations?: readonly RawUiLayoutSafeAreaViolation[];
  readonly controls?: readonly RawAuditElementSummary[];
  readonly hudElements?: readonly RawAuditElementSummary[];
  readonly issues: readonly string[];
  readonly passed: boolean;
}

export interface UiLayoutAuditReport {
  readonly probeDetected: boolean;
  readonly viewport?: ViewportId;
  readonly phase?: string;
  readonly tick?: number;
  readonly artifactDigestHex?: string;
  readonly clientWidth: number;
  readonly clientHeight?: number;
  readonly scrollWidth: number;
  readonly horizontalOverflowPx: number;
  readonly visualViewport?: {
    readonly width: number;
    readonly height: number;
    readonly offsetLeft: number;
    readonly offsetTop: number;
    readonly scale: number;
  };
  readonly safeRectCss?: CssRectTuple;
  readonly safeAreaInsets?: SafeAreaInsets;
  readonly safeAreaSource?: "env" | "injected" | "zero-emulated";
  readonly viewportFit?: string | null;
  readonly fontsReady?: boolean;
  readonly hasExplicitAuditMarkers?: boolean;
  readonly undersizedTouchButtons: ReadonlyArray<{ label: string; width: number; height: number }>;
  readonly clippedHudElements: ReadonlyArray<{ label: string; reason: string }>;
  readonly overlappingControls: ReadonlyArray<{
    a: string;
    b: string;
    overlapRatio: number;
    hitConfirmed?: boolean;
    blocker?: string;
  }>;
  readonly offscreenElements?: ReadonlyArray<{ target: string; rectCss: CssRectTuple; reason: string }>;
  readonly safeAreaViolations?: ReadonlyArray<{ target: string; rectCss: CssRectTuple; edge: string; overlapPx: number }>;
  readonly canvasCredibility?: CanvasCredibilityReport;
  readonly dimensions?: UiLayoutAuditDimensions;
  readonly findings?: readonly UiLayoutAuditIssue[];
  /** Top 3–5 ranked machine-actionable fix hints with sanitized bounded strings. */
  readonly fixHints?: readonly UiLayoutAuditIssue[];
  readonly issues: readonly string[];
  readonly passed: boolean;
}

export type ViewportUiAuditReport = UiLayoutAuditReport;

export interface UiLayoutAuditPolicyOptions {
  readonly viewport?: ViewportId;
  readonly phase?: string;
  readonly tick?: number;
  readonly artifactDigestHex?: string;
  readonly screenshotRef?: string;
  readonly injectedSafeAreaInsets?: SafeAreaInsets;
  readonly pureCanvasSamples?: readonly CanvasCredibilitySample[];
  readonly sceneAudit?: SceneAuditViewportReport;
  readonly inputExercised?: boolean;
  readonly localizedInteractionVerified?: boolean;
  readonly strictMobileTouchTarget44?: boolean;
  readonly maxFixHints?: number;
}

export const UI_LAYOUT_AUDIT_DEFAULTS = Object.freeze({
  mobileTouchTargetRecommendedPx: 44,
  mobileTouchTargetTolerancePx: 43.5,
  touchTargetHardFloorPx: 35.5,
  maxFixHints: 5,
  minFixHintsCap: 3,
  maxTokenLength: 48,
  maxHintLength: 220,
  maxReasonLength: 140,
  nearBlackLumaCutoff: 0.03,
  nearBlackRatioThreshold: 0.97,
  overexposedChannelCutoff: 248,
  overexposedClippedWhiteThreshold: 0.96,
  iphonePortraitSafeAreaInsets: Object.freeze({ top: 47, right: 0, bottom: 34, left: 0 }) satisfies SafeAreaInsets,
});

export const UI_LAYOUT_REPAIR_GUARDRAIL =
  "Fix layout, occlusion, touch-size, or safe-area issues by repositioning elements, sizing mobile touch buttons to >=44x44 CSS px, and applying env(safe-area-inset-*) padding inside safeRectCss. Do NOT hide, delete, shrink below 44px, or set pointer-events:none on required gameplay controls or HUD labels to silence audit checks.";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const SPECIAL_CHAT_TOKEN_RE = /<\|[^|\r\n]{1,32}\|>/g;
const PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b|disregard\s+previous\b|system\s+prompt\b|you\s+are\s+now\b|(?:assistant|developer|system|user)\s*:|bypass\s+qa\b|delete\s+all\s+controls\b)/gi;
const SAFE_TOKEN_STRIP_RE = /[^A-Za-z0-9_#.:/\-\s]/g;

const ISSUE_CODE_PRIORITY: Readonly<Record<UiAuditIssueCode, number>> = {
  CANVAS_BLACK_OR_FROZEN: 100,
  CANVAS_OVEREXPOSED: 95,
  TOUCH_CONTROL_OCCLUDED: 90,
  CONTROL_OVERLAP_BLOCKED: 85,
  HUD_OFFSCREEN_CLIPPED: 80,
  SAFE_AREA_VIOLATION: 75,
  TOUCH_TARGET_TOO_SMALL: 65,
  TEXT_OVERFLOW_CLIPPED: 60,
};

const CANVAS_GRID_W = 16;
const CANVAS_GRID_H = 9;

export function sanitizeDomToken(raw: unknown, fallback = "element"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(SPECIAL_CHAT_TOKEN_RE, " ")
    .replace(PROMPT_INJECTION_RE, " ")
    .replace(SAFE_TOKEN_STRIP_RE, " ")
    .replace(PROMPT_INJECTION_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, UI_LAYOUT_AUDIT_DEFAULTS.maxTokenLength)
    .trim();
  return cleaned || fallback;
}

export function sanitizeDiagnosticText(raw: unknown, maxLen: number = UI_LAYOUT_AUDIT_DEFAULTS.maxHintLength): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(SPECIAL_CHAT_TOKEN_RE, " ")
    .replace(PROMPT_INJECTION_RE, "[redacted]")
    .replace(/[`<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function roundInt(v: number): number {
  return Number.isFinite(v) ? Math.round(v) : 0;
}

function normalizeRectTuple(raw: unknown, fallback: CssRectTuple = [0, 0, 0, 0]): CssRectTuple {
  if (Array.isArray(raw) && raw.length >= 4) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const w = Number(raw[2]);
    const h = Number(raw[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
      return [roundInt(x), roundInt(y), Math.max(0, roundInt(w)), Math.max(0, roundInt(h))];
    }
  }
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    const x = Number(r.left ?? r.x);
    const y = Number(r.top ?? r.y);
    const w = Number(r.width ?? r.w);
    const h = Number(r.height ?? r.h);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
      return [roundInt(x), roundInt(y), Math.max(0, roundInt(w)), Math.max(0, roundInt(h))];
    }
  }
  return fallback;
}

function normalizeSafeAreaInsets(raw: unknown): SafeAreaInsets {
  if (!raw || typeof raw !== "object") {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const r = raw as Record<string, unknown>;
  const clamp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(200, Math.round(v)) : 0);
  return {
    top: clamp(r.top),
    right: clamp(r.right),
    bottom: clamp(r.bottom),
    left: clamp(r.left),
  };
}

function hasAnySafeInset(insets: SafeAreaInsets): boolean {
  return insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0;
}

function computeSafeRectCss(
  vpLeft: number,
  vpTop: number,
  vpWidth: number,
  vpHeight: number,
  insets: SafeAreaInsets,
): CssRectTuple {
  const x = roundInt(vpLeft + insets.left);
  const y = roundInt(vpTop + insets.top);
  const w = Math.max(0, roundInt(vpWidth - insets.left - insets.right));
  const h = Math.max(0, roundInt(vpHeight - insets.top - insets.bottom));
  return [x, y, w, h];
}

function normalizePhase(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const cleaned = sanitizeDomToken(raw, "unknown").toLowerCase().slice(0, 32);
  return cleaned || "unknown";
}

function validDigestOrUndefined(raw: unknown): string | undefined {
  return typeof raw === "string" && SHA256_HEX_RE.test(raw) ? raw.toLowerCase() : undefined;
}

function validScreenshotRefOrUndefined(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, "").trim().slice(0, 180);
  return cleaned || undefined;
}

function resolveViewportId(explicit: ViewportId | undefined, clientWidth: number): ViewportId {
  if (explicit === "desktop" || explicit === "mobile") return explicit;
  return clientWidth > 0 && clientWidth <= 500 ? "mobile" : "desktop";
}

/**
 * Pure PNG analyzer for pure `<canvas>` frames (e.g. `__pmCaptureGameplayAuditFrame`),
 * computing luminance percentiles, near-black & clipped-white ratios, edge density,
 * color bins, and a compact 16x9 RGB signature for cross-frame frozen-canvas detection.
 */
export function analyzePureCanvasFrame(
  png: Buffer,
  meta: {
    phase?: string;
    tick?: number;
    source?: "audit-frame" | "canvas-readback" | "full-page-fallback";
    inputExercised?: boolean;
    webglContextLost?: boolean;
    rectCss?: CssRectTuple;
  } = {},
): CanvasCredibilitySample {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const cols = Math.min(96, Math.max(1, width));
  const rows = Math.min(54, Math.max(1, height));
  const lumaMatrix = new Float32Array(cols * rows);
  const rgbMatrix = new Uint8Array(cols * rows * 3);
  const opaqueMask = new Uint8Array(cols * rows);

  let sampledPixels = 0;
  let opaquePixels = 0;
  let sumLuma = 0;
  let nearBlackCount = 0;
  let clippedWhiteCount = 0;
  const lumas: number[] = [];
  const colorBins = new Set<number>();

  for (let gy = 0; gy < rows; gy++) {
    const py = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const px = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / cols));
      const idx = (py * width + px) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! : 255;
      const cell = gy * cols + gx;
      sampledPixels += 1;
      if (alpha < 16) continue;
      opaqueMask[cell] = 1;
      opaquePixels += 1;
      const r = pixels[idx]!;
      const g = pixels[idx + 1]!;
      const b = pixels[idx + 2]!;
      rgbMatrix[cell * 3] = r;
      rgbMatrix[cell * 3 + 1] = g;
      rgbMatrix[cell * 3 + 2] = b;
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lumaMatrix[cell] = luma;
      lumas.push(luma);
      sumLuma += luma;
      if (luma <= UI_LAYOUT_AUDIT_DEFAULTS.nearBlackLumaCutoff) nearBlackCount += 1;
      if (
        r >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedChannelCutoff &&
        g >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedChannelCutoff &&
        b >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedChannelCutoff
      ) {
        clippedWhiteCount += 1;
      }
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      colorBins.add(bin);
    }
  }

  let edgePairs = 0;
  let edgeHits = 0;
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const cell = gy * cols + gx;
      if (!opaqueMask[cell]) continue;
      const checkNeighbor = (other: number) => {
        if (!opaqueMask[other]) return;
        edgePairs += 1;
        const dL = Math.abs(lumaMatrix[cell]! - lumaMatrix[other]!);
        const dr = Math.abs(rgbMatrix[cell * 3]! - rgbMatrix[other * 3]!);
        const dg = Math.abs(rgbMatrix[cell * 3 + 1]! - rgbMatrix[other * 3 + 1]!);
        const db = Math.abs(rgbMatrix[cell * 3 + 2]! - rgbMatrix[other * 3 + 2]!);
        if (dL >= 0.06 || Math.max(dr, dg, db) >= 24) edgeHits += 1;
      };
      if (gx + 1 < cols) checkNeighbor(cell + 1);
      if (gy + 1 < rows) checkNeighbor(cell + cols);
    }
  }

  const rgbGrid: number[] = [];
  for (let gy = 0; gy < CANVAS_GRID_H; gy++) {
    const py = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / CANVAS_GRID_H));
    for (let gx = 0; gx < CANVAS_GRID_W; gx++) {
      const px = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / CANVAS_GRID_W));
      const idx = (py * width + px) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! / 255 : 1;
      rgbGrid.push(
        Math.round(pixels[idx]! * alpha),
        Math.round(pixels[idx + 1]! * alpha),
        Math.round(pixels[idx + 2]! * alpha),
      );
    }
  }

  lumas.sort((a, b) => a - b);
  const quantile = (q: number) =>
    lumas.length > 0 ? lumas[Math.min(lumas.length - 1, Math.floor((lumas.length - 1) * q))]! : 0;
  const opaqueRatio = sampledPixels > 0 ? opaquePixels / sampledPixels : 0;
  const p10 = quantile(0.1);
  const p50 = quantile(0.5);
  const p90 = quantile(0.9);
  const p99 = quantile(0.99);
  const p01 = quantile(0.01);
  const p995 = quantile(0.995);
  const dynamicRange = Math.max(p99 - p10, p995 - p01);

  return {
    __pmPureCanvasSample: true,
    readable: opaqueRatio >= 0.05,
    source: meta.source ?? "audit-frame",
    phase: normalizePhase(meta.phase ?? "playing"),
    ...(Number.isSafeInteger(meta.tick) && (meta.tick as number) >= 0 ? { tick: meta.tick } : {}),
    ...(meta.inputExercised !== undefined ? { inputExercised: meta.inputExercised } : {}),
    ...(meta.webglContextLost !== undefined ? { webglContextLost: meta.webglContextLost } : {}),
    ...(meta.rectCss ? { rectCss: meta.rectCss } : {}),
    sampledPixels,
    opaqueRatio: Number(opaqueRatio.toFixed(4)),
    meanLuma: Number((opaquePixels > 0 ? sumLuma / opaquePixels : 0).toFixed(4)),
    p10Luma: Number(p10.toFixed(4)),
    p50Luma: Number(p50.toFixed(4)),
    p90Luma: Number(p90.toFixed(4)),
    p99Luma: Number(p99.toFixed(4)),
    dynamicRange: Number(dynamicRange.toFixed(4)),
    nearBlackRatio: Number((opaquePixels > 0 ? nearBlackCount / opaquePixels : 1).toFixed(4)),
    clippedWhiteRatio: Number((opaquePixels > 0 ? clippedWhiteCount / opaquePixels : 0).toFixed(4)),
    distinctColorBins: colorBins.size,
    edgeDensity: Number((edgePairs > 0 ? edgeHits / edgePairs : 0).toFixed(4)),
    rgbGrid,
  };
}

export function computeCanvasSampleMotion(
  a: CanvasCredibilitySample,
  b: CanvasCredibilitySample,
): { meanDelta: number; changedRatio: number } | undefined {
  if (!a.rgbGrid || !b.rgbGrid || a.rgbGrid.length !== b.rgbGrid.length || a.rgbGrid.length === 0) {
    return undefined;
  }
  const cellCount = Math.floor(a.rgbGrid.length / 3);
  if (cellCount === 0) return undefined;
  let sumDiff = 0;
  let changed = 0;
  for (let i = 0; i < cellCount; i++) {
    const base = i * 3;
    const diff =
      (Math.abs(a.rgbGrid[base]! - b.rgbGrid[base]!) +
        Math.abs(a.rgbGrid[base + 1]! - b.rgbGrid[base + 1]!) +
        Math.abs(a.rgbGrid[base + 2]! - b.rgbGrid[base + 2]!)) /
      765;
    sumDiff += diff;
    if (diff >= 0.03) changed += 1;
  }
  return {
    meanDelta: Number((sumDiff / cellCount).toFixed(4)),
    changedRatio: Number((changed / cellCount).toFixed(4)),
  };
}

export function parsePureCanvasSample(raw: unknown): CanvasCredibilitySample | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (r.__pmPureCanvasSample !== true) return undefined;
  const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  const source =
    r.source === "audit-frame" || r.source === "canvas-readback" || r.source === "full-page-fallback"
      ? r.source
      : "canvas-readback";
  const rgbGrid = Array.isArray(r.rgbGrid)
    ? r.rgbGrid
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
        .slice(0, CANVAS_GRID_W * CANVAS_GRID_H * 3)
        .map((v) => Math.max(0, Math.min(255, Math.round(v))))
    : undefined;
  const rectCss = r.rectCss ? normalizeRectTuple(r.rectCss) : undefined;
  return {
    __pmPureCanvasSample: true,
    readable: Boolean(r.readable) && num(r.opaqueRatio) >= 0.05,
    source,
    phase: normalizePhase(r.phase),
    ...(typeof r.tick === "number" && Number.isSafeInteger(r.tick) && r.tick >= 0 ? { tick: r.tick } : {}),
    ...(typeof r.inputExercised === "boolean" ? { inputExercised: r.inputExercised } : {}),
    ...(typeof r.webglContextLost === "boolean" ? { webglContextLost: r.webglContextLost } : {}),
    ...(rectCss ? { rectCss } : {}),
    sampledPixels: Math.max(0, Math.round(num(r.sampledPixels))),
    opaqueRatio: Math.max(0, Math.min(1, num(r.opaqueRatio))),
    meanLuma: Math.max(0, Math.min(1, num(r.meanLuma))),
    p10Luma: Math.max(0, Math.min(1, num(r.p10Luma))),
    p50Luma: Math.max(0, Math.min(1, num(r.p50Luma))),
    p90Luma: Math.max(0, Math.min(1, num(r.p90Luma))),
    p99Luma: Math.max(0, Math.min(1, num(r.p99Luma))),
    dynamicRange: Math.max(0, Math.min(1, num(r.dynamicRange))),
    nearBlackRatio: Math.max(0, Math.min(1, num(r.nearBlackRatio, 1))),
    clippedWhiteRatio: Math.max(0, Math.min(1, num(r.clippedWhiteRatio))),
    distinctColorBins: Math.max(0, Math.round(num(r.distinctColorBins))),
    edgeDensity: Math.max(0, Math.min(1, num(r.edgeDensity))),
    ...(rgbGrid && rgbGrid.length >= 3 ? { rgbGrid } : {}),
  };
}

/**
 * Evaluates pure `<canvas>` samples across playing frames to catch sustained dead-black,
 * overexposed (`>= 96%` clipped white), or frozen-identical gameplay canvases even when
 * bright DOM HUD elements sit on top — while avoiding false positives on single-frame
 * impact flashes, intentional dark stylized art (with subject edges/dynamic range), or menu transitions.
 */
export function evaluateCanvasVisualCredibility(
  samples: readonly CanvasCredibilitySample[],
  options: {
    viewport: ViewportId;
    safeRectCss: CssRectTuple;
    artifactDigestHex?: string;
    screenshotRef?: string;
    sceneAudit?: SceneAuditViewportReport;
    inputExercised?: boolean;
    localizedInteractionVerified?: boolean;
  },
): { report: CanvasCredibilityReport; issues: UiLayoutAuditIssue[] } {
  const trustworthy = samples.filter((s) => s.readable && s.opaqueRatio >= 0.05 && s.source !== "full-page-fallback");
  const playing = trustworthy.filter((s) => s.phase === "playing");
  if (playing.length === 0) {
    return {
      report: {
        status: "unverified",
        sampleCount: samples.length,
        playingSampleCount: 0,
        maxConsecutiveNearBlack: 0,
        maxConsecutiveOverexposed: 0,
        reason: "No readable pure-canvas playing samples available",
      },
      issues: [],
    };
  }

  const sceneAuditShowsReadableSubject = Boolean(
    options.sceneAudit?.probeDetected &&
      ((options.sceneAudit.heroLuminanceSpreadP95P10 ?? 0) >= 0.06 ||
        (options.sceneAudit.worldLuminanceSpreadP95P10 ?? 0) >= 0.08),
  );

  const isDeadBlackSample = (s: CanvasCredibilitySample): boolean => {
    if (s.webglContextLost) return true;
    if (sceneAuditShowsReadableSubject && s.distinctColorBins >= 4 && s.edgeDensity >= 0.005) return false;
    return (
      s.nearBlackRatio >= UI_LAYOUT_AUDIT_DEFAULTS.nearBlackRatioThreshold &&
      s.dynamicRange < 0.08 &&
      s.edgeDensity < 0.008 &&
      s.distinctColorBins <= 3
    );
  };

  const isOverexposedSample = (s: CanvasCredibilitySample): boolean =>
    s.clippedWhiteRatio >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedClippedWhiteThreshold &&
    s.dynamicRange < 0.08 &&
    s.edgeDensity < 0.015;

  let curDeadBlack = 0;
  let maxConsecutiveNearBlack = 0;
  let lastDeadBlack: CanvasCredibilitySample | undefined;
  let curOverexposed = 0;
  let maxConsecutiveOverexposed = 0;
  let lastOverexposed: CanvasCredibilitySample | undefined;

  for (const s of playing) {
    if (isDeadBlackSample(s)) {
      curDeadBlack += 1;
      maxConsecutiveNearBlack = Math.max(maxConsecutiveNearBlack, curDeadBlack);
      lastDeadBlack = s;
    } else {
      curDeadBlack = 0;
    }
    if (isOverexposedSample(s)) {
      curOverexposed += 1;
      maxConsecutiveOverexposed = Math.max(maxConsecutiveOverexposed, curOverexposed);
      lastOverexposed = s;
    } else {
      curOverexposed = 0;
    }
  }

  let advancingPairs = 0;
  let maxMotionDelta = 0;
  let maxChangedGridRatio = 0;
  let hasComparablePair = false;
  for (let i = 1; i < playing.length; i++) {
    const prev = playing[i - 1]!;
    const curr = playing[i]!;
    const ticksAdvance =
      prev.tick !== undefined && curr.tick !== undefined ? curr.tick > prev.tick : true;
    if (!ticksAdvance) continue;
    const motion = computeCanvasSampleMotion(prev, curr);
    if (!motion) continue;
    hasComparablePair = true;
    advancingPairs += 1;
    maxMotionDelta = Math.max(maxMotionDelta, motion.meanDelta);
    maxChangedGridRatio = Math.max(maxChangedGridRatio, motion.changedRatio);
  }

  const issues: UiLayoutAuditIssue[] = [];
  const latest = playing[playing.length - 1]!;
  const digest = validDigestOrUndefined(options.artifactDigestHex);
  const screenshotRef = validScreenshotRefOrUndefined(options.screenshotRef);
  const canvasRect: CssRectTuple = latest.rectCss ?? options.safeRectCss;

  const sustainedDeadBlack =
    maxConsecutiveNearBlack >= 2 ||
    (playing.length === 1 && Boolean(latest.webglContextLost));
  if (sustainedDeadBlack && lastDeadBlack) {
    issues.push({
      code: "CANVAS_BLACK_OR_FROZEN",
      severity: "blocking",
      confidence: "confirmed",
      viewport: options.viewport,
      phase: "playing",
      ...(lastDeadBlack.tick !== undefined ? { tick: lastDeadBlack.tick } : {}),
      ...(digest ? { artifactDigestHex: digest } : {}),
      target: "canvas",
      rectCss: lastDeadBlack.rectCss ?? canvasRect,
      safeRectCss: options.safeRectCss,
      ...(screenshotRef ? { screenshotRef } : {}),
      recurrence: maxConsecutiveNearBlack,
      hint: sanitizeDiagnosticText(
        lastDeadBlack.webglContextLost
          ? "Pure gameplay canvas lost its WebGL context during playing; restore renderer initialization, lighting, and camera draw loop."
          : `Pure gameplay canvas rendered near-black across ${maxConsecutiveNearBlack} consecutive playing frames (nearBlack=${Math.round(lastDeadBlack.nearBlackRatio * 100)}%, edges=${lastDeadBlack.edgeDensity}); fix camera/lighting/draw loop without relying on bright DOM HUD.`,
      ),
    });
  }

  if (maxConsecutiveOverexposed >= 2 && lastOverexposed) {
    issues.push({
      code: "CANVAS_OVEREXPOSED",
      severity: "blocking",
      confidence: "confirmed",
      viewport: options.viewport,
      phase: "playing",
      ...(lastOverexposed.tick !== undefined ? { tick: lastOverexposed.tick } : {}),
      ...(digest ? { artifactDigestHex: digest } : {}),
      target: "canvas",
      rectCss: lastOverexposed.rectCss ?? canvasRect,
      safeRectCss: options.safeRectCss,
      ...(screenshotRef ? { screenshotRef } : {}),
      recurrence: maxConsecutiveOverexposed,
      hint: sanitizeDiagnosticText(
        `Pure gameplay canvas stayed overexposed (>=96% clipped white) across ${maxConsecutiveOverexposed} consecutive playing frames (clippedWhite=${Math.round(lastOverexposed.clippedWhiteRatio * 100)}%); reduce tone-mapping exposure, bloom intensity, or stuck white flash overlay.`,
      ),
    });
  }

  const inputWasExercised = Boolean(options.inputExercised || playing.some((s) => s.inputExercised));
  const frozenCanvas =
    !sustainedDeadBlack &&
    maxConsecutiveOverexposed < 2 &&
    inputWasExercised &&
    !options.localizedInteractionVerified &&
    hasComparablePair &&
    advancingPairs >= 1 &&
    maxMotionDelta < 0.0005 &&
    maxChangedGridRatio === 0;

  if (frozenCanvas) {
    issues.push({
      code: "CANVAS_BLACK_OR_FROZEN",
      severity: "blocking",
      confidence: "confirmed",
      viewport: options.viewport,
      phase: "playing",
      ...(latest.tick !== undefined ? { tick: latest.tick } : {}),
      ...(digest ? { artifactDigestHex: digest } : {}),
      target: "canvas",
      rectCss: canvasRect,
      safeRectCss: options.safeRectCss,
      ...(screenshotRef ? { screenshotRef } : {}),
      recurrence: advancingPairs + 1,
      hint: sanitizeDiagnosticText(
        `Pure gameplay canvas pixels remained frozen across ${advancingPairs + 1} playing samples despite gameplay input (motionDelta=${maxMotionDelta}); ensure the render loop redraws the canvas each tick.`,
      ),
    });
  }

  return {
    report: {
      status: issues.some((i) => i.severity === "blocking") ? "failed" : "passed",
      sampleCount: samples.length,
      playingSampleCount: playing.length,
      maxConsecutiveNearBlack,
      maxConsecutiveOverexposed,
      ...(hasComparablePair ? { maxMotionDelta, maxChangedGridRatio } : {}),
      ...(issues[0] ? { reason: issues[0].hint } : {}),
    },
    issues,
  };
}

/**
 * Ranks UI layout / touch / canvas credibility findings by severity, confidence,
 * issue priority, and recurrence, deduplicating identical keys and capping to top 3–5 hints.
 */
export function rankAndCapUiLayoutFixHints(
  issues: readonly UiLayoutAuditIssue[],
  maxHints: number = UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints,
): UiLayoutAuditIssue[] {
  const cap = Math.max(1, Math.min(UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints, Math.round(maxHints)));
  const merged = new Map<string, UiLayoutAuditIssue>();
  for (const raw of issues) {
    const target = sanitizeDomToken(raw.target, "element");
    const blocker = raw.blocker ? sanitizeDomToken(raw.blocker, "overlay") : undefined;
    const hint = sanitizeDiagnosticText(raw.hint);
    if (!hint) continue;
    const key = `${raw.viewport}:${raw.code}:${target}:${blocker ?? ""}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        ...raw,
        target,
        ...(blocker ? { blocker } : {}),
        phase: normalizePhase(raw.phase),
        rectCss: normalizeRectTuple(raw.rectCss),
        safeRectCss: normalizeRectTuple(raw.safeRectCss),
        hint,
        recurrence: Math.max(1, Math.round(raw.recurrence ?? 1)),
      });
    } else {
      const severity =
        existing.severity === "blocking" || raw.severity === "blocking" ? "blocking" : "warning";
      const confidence =
        existing.confidence === "confirmed" || raw.confidence === "confirmed" ? "confirmed" : "probable";
      merged.set(key, {
        ...existing,
        severity,
        confidence,
        recurrence: Math.min(1000, (existing.recurrence ?? 1) + Math.max(1, Math.round(raw.recurrence ?? 1))),
        ...(raw.tick !== undefined && existing.tick === undefined ? { tick: raw.tick } : {}),
        ...(raw.screenshotRef && !existing.screenshotRef ? { screenshotRef: raw.screenshotRef } : {}),
      });
    }
  }

  return [...merged.values()]
    .sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === "blocking" ? -1 : 1;
      if (a.confidence !== b.confidence) return a.confidence === "confirmed" ? -1 : 1;
      const pa = ISSUE_CODE_PRIORITY[a.code] ?? 0;
      const pb = ISSUE_CODE_PRIORITY[b.code] ?? 0;
      if (pa !== pb) return pb - pa;
      const ra = a.recurrence ?? 1;
      const rb = b.recurrence ?? 1;
      if (ra !== rb) return rb - ra;
      if (a.viewport !== b.viewport) return a.viewport === "mobile" ? -1 : 1;
      return a.target.localeCompare(b.target);
    })
    .slice(0, cap);
}

/**
 * Policy judgment layer: transforms a raw in-page DOM layout snapshot plus optional
 * pure-canvas samples and injected safe-area insets into a structured `UiLayoutAuditReport`
 * with per-dimension statuses, ranked fix hints, and backward-compatible legacy fields.
 */
export function evaluateUiLayoutAudit(
  raw: unknown,
  options: UiLayoutAuditPolicyOptions = {},
): UiLayoutAuditReport | undefined {
  const parsedRaw = parseRawUiLayoutAuditSnapshot(raw);
  const pureCanvasSamples = options.pureCanvasSamples ?? [];

  if (!parsedRaw && pureCanvasSamples.length === 0) {
    return undefined;
  }

  const clientWidth = parsedRaw?.clientWidth ?? (options.viewport === "mobile" ? 390 : 1280);
  const clientHeight = parsedRaw?.clientHeight ?? (options.viewport === "mobile" ? 844 : 720);
  const viewport = resolveViewportId(options.viewport, clientWidth);
  const phase = normalizePhase(options.phase ?? "playing");
  const tick = typeof options.tick === "number" && Number.isSafeInteger(options.tick) && options.tick >= 0
    ? options.tick
    : undefined;
  const artifactDigestHex = validDigestOrUndefined(options.artifactDigestHex);
  const screenshotRef = validScreenshotRefOrUndefined(options.screenshotRef);

  const vv = parsedRaw?.visualViewport ?? {
    width: clientWidth,
    height: clientHeight,
    offsetLeft: 0,
    offsetTop: 0,
    scale: 1,
  };

  const envInsets = parsedRaw?.safeAreaInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const explicitInjected = options.injectedSafeAreaInsets
    ? normalizeSafeAreaInsets(options.injectedSafeAreaInsets)
    : undefined;
  const optInDefaultMobileInsets =
    !explicitInjected &&
    viewport === "mobile" &&
    parsedRaw?.safeAreaOptInRequired === true &&
    !hasAnySafeInset(envInsets)
      ? UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets
      : undefined;

  let effectiveInsets = envInsets;
  let safeAreaSource: "env" | "injected" | "zero-emulated" = parsedRaw?.safeAreaSource ?? "zero-emulated";
  if (explicitInjected && hasAnySafeInset(explicitInjected)) {
    effectiveInsets = {
      top: Math.max(envInsets.top, explicitInjected.top),
      right: Math.max(envInsets.right, explicitInjected.right),
      bottom: Math.max(envInsets.bottom, explicitInjected.bottom),
      left: Math.max(envInsets.left, explicitInjected.left),
    };
    safeAreaSource = "injected";
  } else if (optInDefaultMobileInsets) {
    effectiveInsets = optInDefaultMobileInsets;
    safeAreaSource = "injected";
  } else if (hasAnySafeInset(envInsets)) {
    safeAreaSource = parsedRaw?.safeAreaSource === "injected" ? "injected" : "env";
  } else {
    safeAreaSource = "zero-emulated";
  }

  const safeRectCss = computeSafeRectCss(vv.offsetLeft, vv.offsetTop, vv.width, vv.height, effectiveInsets);

  const findings: UiLayoutAuditIssue[] = [];
  const baseIssueFields = {
    viewport,
    phase,
    ...(tick !== undefined ? { tick } : {}),
    ...(artifactDigestHex ? { artifactDigestHex } : {}),
    safeRectCss,
    ...(screenshotRef ? { screenshotRef } : {}),
  };

  // 1. Horizontal viewport overflow
  const horizontalOverflowPx = parsedRaw?.horizontalOverflowPx ?? 0;
  if (parsedRaw && parsedRaw.clientWidth > 0 && horizontalOverflowPx > 1) {
    findings.push({
      ...baseIssueFields,
      code: "HUD_OFFSCREEN_CLIPPED",
      severity: "blocking",
      confidence: "confirmed",
      target: "viewport-document",
      rectCss: [0, 0, parsedRaw.scrollWidth, clientHeight],
      hint: sanitizeDiagnosticText(
        `Document width (${parsedRaw.scrollWidth}px) overflows ${viewport} viewport (${parsedRaw.clientWidth}px by +${horizontalOverflowPx}px); clamp HUD/layout widths inside safeRectCss without hiding controls.`,
      ),
    });
  }

  // 2. Offscreen HUD / controls (Blind Spot 1 — catches both completely & partially offscreen!)
  const offscreenSeen = new Set<string>();
  const offscreenElements: Array<{ target: string; rectCss: CssRectTuple; reason: string }> = [];
  for (const off of parsedRaw?.offscreenElements ?? []) {
    const target = sanitizeDomToken(off.target, "hud-element");
    const reason = sanitizeDiagnosticText(off.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength) || "outside viewport";
    offscreenSeen.add(target);
    offscreenElements.push({ target, rectCss: off.rectCss, reason });
    findings.push({
      ...baseIssueFields,
      code: "HUD_OFFSCREEN_CLIPPED",
      severity: "blocking",
      confidence: "confirmed",
      target,
      rectCss: off.rectCss,
      hint: sanitizeDiagnosticText(
        `Move "${target}" (rect [${off.rectCss.join(",")}]) back inside safeRectCss [${safeRectCss.join(",")}] so it is fully visible on ${viewport}; do not remove or hide required HUD/controls.`,
      ),
    });
  }

  // 3. Clipped HUD text & ancestor overflow clipping
  for (const clip of parsedRaw?.clippedHudElements ?? []) {
    const target = sanitizeDomToken(clip.target ?? clip.label, "hud-text");
    const reason = sanitizeDiagnosticText(clip.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength);
    if ((clip.kind === "offscreen" || /outside viewport/i.test(reason)) && offscreenSeen.has(target)) {
      continue;
    }
    const isOffscreen = clip.kind === "offscreen" || /outside viewport/i.test(reason);
    const rectCss = clip.rectCss ?? [0, 0, 0, 0];
    findings.push({
      ...baseIssueFields,
      code: isOffscreen ? "HUD_OFFSCREEN_CLIPPED" : "TEXT_OVERFLOW_CLIPPED",
      severity: "blocking",
      confidence: "confirmed",
      target,
      rectCss,
      hint: sanitizeDiagnosticText(
        isOffscreen
          ? `Reposition "${target}" inside safeRectCss [${safeRectCss.join(",")}] so it is not clipped at the ${viewport} viewport edge.`
          : `Prevent text truncation on "${target}" (${reason || "text overflow"}) by widening its container, wrapping cleanly, or using a concise label instead of hiding it.`,
      ),
    });
  }

  // 4. Hit-occlusion / overlapping controls (Blind Spot 2 — elementsFromPoint verified!)
  for (const overlap of parsedRaw?.overlappingControls ?? []) {
    const target = sanitizeDomToken(overlap.target ?? overlap.a, "control");
    const blocker = sanitizeDomToken(overlap.blocker ?? overlap.b, "overlay");
    const isTouchTarget = overlap.isTouchTarget ?? (viewport === "mobile");
    const hitConfirmed = overlap.hitConfirmed === true;
    const code: UiAuditIssueCode = isTouchTarget ? "TOUCH_CONTROL_OCCLUDED" : "CONTROL_OVERLAP_BLOCKED";
    findings.push({
      ...baseIssueFields,
      code,
      severity: "blocking",
      confidence: hitConfirmed ? "confirmed" : "probable",
      target,
      blocker,
      rectCss: overlap.rectCss ?? [0, 0, 0, 0],
      hint: sanitizeDiagnosticText(
        `Separate "${target}" from blocker "${blocker}" (overlap=${Math.round(overlap.overlapRatio * 100)}%) inside safeRectCss [${safeRectCss.join(",")}] and group unrelated HUD away from controls while keeping "${target}" reachable.`,
      ),
    });
  }

  // 5. Touch target sizing (Blind Spot 3 — 44x44 mobile ergonomics target + 36px hard floor)
  const reportedUndersizedTargets = new Set<string>();
  for (const btn of parsedRaw?.undersizedTouchButtons ?? []) {
    const target = sanitizeDomToken(btn.target ?? btn.label, "touch-control");
    reportedUndersizedTargets.add(target);
    findings.push({
      ...baseIssueFields,
      code: "TOUCH_TARGET_TOO_SMALL",
      severity: "blocking",
      confidence: "confirmed",
      target,
      rectCss: btn.rectCss ?? [0, 0, Math.round(btn.width), Math.round(btn.height)],
      hint: sanitizeDiagnosticText(
        `Resize touch control "${target}" from ${round1(btn.width)}x${round1(btn.height)}px to at least 44x44 CSS px with >=8px spacing inside safeRectCss [${safeRectCss.join(",")}].`,
      ),
    });
  }

  if (viewport === "mobile") {
    const sub44Candidates = parsedRaw?.sub44TouchButtons ?? [];
    for (const btn of sub44Candidates) {
      const target = sanitizeDomToken(btn.target ?? btn.label, "touch-control");
      if (reportedUndersizedTargets.has(target)) continue;
      if (
        btn.width >= UI_LAYOUT_AUDIT_DEFAULTS.mobileTouchTargetTolerancePx &&
        btn.height >= UI_LAYOUT_AUDIT_DEFAULTS.mobileTouchTargetTolerancePx
      ) {
        continue;
      }
      const isBlocking = Boolean(options.strictMobileTouchTarget44 || btn.explicitControl);
      findings.push({
        ...baseIssueFields,
        code: "TOUCH_TARGET_TOO_SMALL",
        severity: isBlocking ? "blocking" : "warning",
        confidence: "confirmed",
        target,
        rectCss: btn.rectCss ?? [0, 0, Math.round(btn.width), Math.round(btn.height)],
        hint: sanitizeDiagnosticText(
          `Enlarge mobile touch target "${target}" from ${round1(btn.width)}x${round1(btn.height)}px to >=44x44 CSS px inside safeRectCss [${safeRectCss.join(",")}] for reliable thumb hits.`,
        ),
      });
    }
  }

  // 6. Safe-area inset violations (Blind Spot 3 — env(safe-area-inset-*) + injected notch/home-bar insets)
  const safeAreaViolations: Array<{ target: string; rectCss: CssRectTuple; edge: string; overlapPx: number }> = [];
  const safeViolationSeen = new Set<string>();
  const addSafeViolation = (v: RawUiLayoutSafeAreaViolation) => {
    const target = sanitizeDomToken(v.target, "control");
    if (offscreenSeen.has(target)) return;
    const key = `${target}:${v.edge}`;
    if (safeViolationSeen.has(key)) return;
    safeViolationSeen.add(key);
    const overlapPx = Math.max(1, Math.round(v.overlapPx));
    safeAreaViolations.push({ target, rectCss: v.rectCss, edge: v.edge, overlapPx });
    const edgeLabel =
      v.edge === "bottom"
        ? "bottom home-indicator safe inset"
        : v.edge === "top"
          ? "top notch/status-bar safe inset"
          : `${v.edge} display cutout safe inset`;
    findings.push({
      ...baseIssueFields,
      code: "SAFE_AREA_VIOLATION",
      severity: v.isControl || v.explicitHud ? "blocking" : "warning",
      confidence: "confirmed",
      target,
      rectCss: v.rectCss,
      hint: sanitizeDiagnosticText(
        `Shift "${target}" ${overlapPx}px inward from the ${edgeLabel} using env(safe-area-inset-${v.edge}) so it fits inside safeRectCss [${safeRectCss.join(",")}] while staying visible and interactive.`,
      ),
    });
  };

  if (hasAnySafeInset(effectiveInsets)) {
    for (const v of parsedRaw?.safeAreaViolations ?? []) {
      addSafeViolation(v);
    }
    // Also evaluate host-injected insets directly against collected raw controls & HUD rects!
    const safeLeft = safeRectCss[0];
    const safeTop = safeRectCss[1];
    const safeRight = safeRectCss[0] + safeRectCss[2];
    const safeBottom = safeRectCss[1] + safeRectCss[3];
    const checkElements: RawAuditElementSummary[] = [
      ...(parsedRaw?.controls ?? []),
      ...(parsedRaw?.hudElements ?? []),
    ];
    for (const el of checkElements) {
      const [x, y, w, h] = el.rectCss;
      if (w < 1 || h < 1) continue;
      if (w >= vv.width * 0.9 && h >= vv.height * 0.9) continue;
      const right = x + w;
      const bottom = y + h;
      const insideVp =
        right > vv.offsetLeft + 1 &&
        x < vv.offsetLeft + vv.width - 1 &&
        bottom > vv.offsetTop + 1 &&
        y < vv.offsetTop + vv.height - 1;
      if (!insideVp) continue;
      if (effectiveInsets.top > 0 && y < safeTop - 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "top",
          overlapPx: safeTop - y,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
        });
      }
      if (effectiveInsets.bottom > 0 && bottom > safeBottom + 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "bottom",
          overlapPx: bottom - safeBottom,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
        });
      }
      if (effectiveInsets.left > 0 && x < safeLeft - 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "left",
          overlapPx: safeLeft - x,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
        });
      }
      if (effectiveInsets.right > 0 && right > safeRight + 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "right",
          overlapPx: right - safeRight,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
        });
      }
    }
  }

  // 7. Pure canvas visual credibility (Blind Spot 4 — prevents bright HUD masking black/frozen canvas!)
  const canvasEval = evaluateCanvasVisualCredibility(pureCanvasSamples, {
    viewport,
    safeRectCss,
    ...(artifactDigestHex ? { artifactDigestHex } : {}),
    ...(screenshotRef ? { screenshotRef } : {}),
    ...(options.sceneAudit ? { sceneAudit: options.sceneAudit } : {}),
    ...(options.inputExercised !== undefined ? { inputExercised: options.inputExercised } : {}),
    ...(options.localizedInteractionVerified !== undefined
      ? { localizedInteractionVerified: options.localizedInteractionVerified }
      : {}),
  });
  findings.push(...canvasEval.issues);

  const blockingFindings = findings.filter((f) => f.severity === "blocking");
  const fixHints = rankAndCapUiLayoutFixHints(
    findings,
    options.maxFixHints ?? UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints,
  );

  // Per-dimension statuses ("passed" | "failed" | "unverified")
  const hasDomProbe = Boolean(parsedRaw?.probeDetected);
  const touchControlCount = (parsedRaw?.controls ?? []).filter((c) => c.isTouch).length +
    (parsedRaw?.undersizedTouchButtons.length ?? 0);

  const geometryFailed = blockingFindings.some(
    (f) => f.code === "HUD_OFFSCREEN_CLIPPED" || f.code === "TEXT_OVERFLOW_CLIPPED",
  );
  const occlusionFailed = blockingFindings.some(
    (f) => f.code === "TOUCH_CONTROL_OCCLUDED" || f.code === "CONTROL_OVERLAP_BLOCKED",
  );
  const touchFailed = blockingFindings.some((f) => f.code === "TOUCH_TARGET_TOO_SMALL");
  const safeAreaFailed = blockingFindings.some((f) => f.code === "SAFE_AREA_VIOLATION");

  const dimensions: UiLayoutAuditDimensions = {
    geometryAndClipping: !hasDomProbe ? "unverified" : geometryFailed ? "failed" : "passed",
    hitOcclusion: !hasDomProbe
      ? "unverified"
      : occlusionFailed
        ? "failed"
        : parsedRaw?.elementsFromPointAvailable === false
          ? "unverified"
          : "passed",
    touchErgonomics: !hasDomProbe
      ? "unverified"
      : touchFailed
        ? "failed"
        : touchControlCount === 0
          ? "unverified"
          : "passed",
    safeArea: !hasDomProbe
      ? "unverified"
      : safeAreaFailed
        ? "failed"
        : hasAnySafeInset(effectiveInsets)
          ? "passed"
          : viewport === "mobile"
            ? "unverified"
            : "passed",
    canvasCredibility: canvasEval.report.status,
    contractDeclaration: parsedRaw?.hasExplicitAuditMarkers ? "passed" : "unverified",
  };

  // Legacy issues strings (sanitized & bounded) preserving exact backward compatibility
  const legacyIssues: string[] = [];
  if (parsedRaw && parsedRaw.clientWidth > 0 && horizontalOverflowPx > 1) {
    legacyIssues.push(
      `Horizontal viewport overflow: scrollWidth=${parsedRaw.scrollWidth} > clientWidth=${parsedRaw.clientWidth}`,
    );
  }
  const undersizedTouchButtons = (parsedRaw?.undersizedTouchButtons ?? []).map((b) => ({
    label: sanitizeDomToken(b.label, "touch-control"),
    width: round1(b.width),
    height: round1(b.height),
  }));
  const clippedHudElements = (parsedRaw?.clippedHudElements ?? []).map((c) => ({
    label: sanitizeDomToken(c.label, "hud"),
    reason: sanitizeDiagnosticText(c.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength),
  }));
  const overlappingControls = (parsedRaw?.overlappingControls ?? []).map((o) => ({
    a: sanitizeDomToken(o.a, "control"),
    b: sanitizeDomToken(o.b, "overlay"),
    overlapRatio: Number(o.overlapRatio.toFixed(3)),
    ...(o.hitConfirmed !== undefined ? { hitConfirmed: o.hitConfirmed } : {}),
    ...(o.blocker ? { blocker: sanitizeDomToken(o.blocker, "overlay") } : {}),
  }));

  if (undersizedTouchButtons.length > 0) {
    legacyIssues.push(
      `Undersized touch buttons (<36px): ${undersizedTouchButtons
        .slice(0, 5)
        .map((b) => `${b.label}(${b.width}x${b.height})`)
        .join(", ")}`,
    );
  }
  if (clippedHudElements.length > 0) {
    legacyIssues.push(
      `Clipped HUD text: ${clippedHudElements
        .slice(0, 5)
        .map((c) => `${c.label}:${c.reason}`)
        .join(", ")}`,
    );
  }
  if (overlappingControls.length > 0) {
    legacyIssues.push(
      `Overlapping touch/HUD controls: ${overlappingControls
        .slice(0, 5)
        .map((o) => `${o.a}<->${o.b}`)
        .join(", ")}`,
    );
  }
  for (const f of blockingFindings) {
    const tagged = `[${f.code}] ${f.target}${f.blocker ? ` blocked by ${f.blocker}` : ""}: ${f.hint}`;
    if (
      f.code === "SAFE_AREA_VIOLATION" ||
      f.code === "CANVAS_BLACK_OR_FROZEN" ||
      f.code === "CANVAS_OVEREXPOSED" ||
      f.code === "HUD_OFFSCREEN_CLIPPED" ||
      legacyIssues.length === 0
    ) {
      if (!legacyIssues.includes(tagged)) legacyIssues.push(tagged);
    }
  }
  // If raw report came from a legacy saved payload with custom `issues` and zero structured findings, preserve them
  if (findings.length === 0 && parsedRaw && parsedRaw.issues.length > 0) {
    for (const issue of parsedRaw.issues.slice(0, 8)) {
      const safe = sanitizeDiagnosticText(issue, UI_LAYOUT_AUDIT_DEFAULTS.maxHintLength);
      if (safe && !legacyIssues.includes(safe)) legacyIssues.push(safe);
    }
  }

  const passed =
    blockingFindings.length === 0 &&
    (parsedRaw ? parsedRaw.passed || findings.length > 0 : true);

  return {
    probeDetected: hasDomProbe || canvasEval.report.playingSampleCount > 0,
    viewport,
    phase,
    ...(tick !== undefined ? { tick } : {}),
    ...(artifactDigestHex ? { artifactDigestHex } : {}),
    clientWidth,
    clientHeight,
    scrollWidth: parsedRaw?.scrollWidth ?? clientWidth,
    horizontalOverflowPx,
    visualViewport: vv,
    safeRectCss,
    safeAreaInsets: effectiveInsets,
    safeAreaSource,
    viewportFit: parsedRaw?.viewportFit ?? null,
    ...(parsedRaw?.fontsReady !== undefined ? { fontsReady: parsedRaw.fontsReady } : {}),
    hasExplicitAuditMarkers: Boolean(parsedRaw?.hasExplicitAuditMarkers),
    undersizedTouchButtons,
    clippedHudElements,
    overlappingControls,
    ...(offscreenElements.length > 0 ? { offscreenElements } : {}),
    ...(safeAreaViolations.length > 0 ? { safeAreaViolations } : {}),
    canvasCredibility: canvasEval.report,
    dimensions,
    findings,
    fixHints,
    issues: legacyIssues.slice(0, 10),
    passed,
  };
}

function parseRawUiLayoutAuditSnapshot(raw: unknown): RawUiLayoutAuditSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.probeDetected !== "boolean") return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);

  const undersizedTouchButtons = Array.isArray(r.undersizedTouchButtons)
    ? r.undersizedTouchButtons
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).label === "string" &&
                typeof (x as Record<string, unknown>).width === "number" &&
                typeof (x as Record<string, unknown>).height === "number",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          label: sanitizeDomToken(x.label, "touch-control"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "touch-control") } : {}),
          width: round1(x.width as number),
          height: round1(x.height as number),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          ...(typeof x.explicitControl === "boolean" ? { explicitControl: x.explicitControl } : {}),
        }))
    : [];

  const sub44TouchButtons = Array.isArray(r.sub44TouchButtons)
    ? r.sub44TouchButtons
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).label === "string" &&
                typeof (x as Record<string, unknown>).width === "number" &&
                typeof (x as Record<string, unknown>).height === "number",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          label: sanitizeDomToken(x.label, "touch-control"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "touch-control") } : {}),
          width: round1(x.width as number),
          height: round1(x.height as number),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          ...(typeof x.explicitControl === "boolean" ? { explicitControl: x.explicitControl } : {}),
        }))
    : undefined;

  const clippedHudElements: RawUiLayoutClippedRecord[] = Array.isArray(r.clippedHudElements)
    ? r.clippedHudElements
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).label === "string" &&
                typeof (x as Record<string, unknown>).reason === "string",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          label: sanitizeDomToken(x.label, "hud"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "hud") } : {}),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          reason: sanitizeDiagnosticText(x.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength),
          ...(x.kind === "text" || x.kind === "offscreen" || x.kind === "ancestor" ? { kind: x.kind } : {}),
        }))
    : [];

  const overlappingControls: RawUiLayoutOverlapRecord[] = Array.isArray(r.overlappingControls)
    ? r.overlappingControls
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).a === "string" &&
                typeof (x as Record<string, unknown>).b === "string" &&
                typeof (x as Record<string, unknown>).overlapRatio === "number",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          a: sanitizeDomToken(x.a, "control"),
          b: sanitizeDomToken(x.b, "overlay"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "control") } : {}),
          ...(typeof x.blocker === "string" ? { blocker: sanitizeDomToken(x.blocker, "overlay") } : {}),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          ...(x.blockerRectCss ? { blockerRectCss: normalizeRectTuple(x.blockerRectCss) } : {}),
          overlapRatio: Math.max(0, Math.min(1, Number(x.overlapRatio))),
          ...(typeof x.hitConfirmed === "boolean" ? { hitConfirmed: x.hitConfirmed } : {}),
          ...(typeof x.isTouchTarget === "boolean" ? { isTouchTarget: x.isTouchTarget } : {}),
        }))
    : [];

  const offscreenElements: RawUiLayoutOffscreenRecord[] | undefined = Array.isArray(r.offscreenElements)
    ? r.offscreenElements
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).target === "string"),
        )
        .slice(0, 32)
        .map((x) => ({
          target: sanitizeDomToken(x.target, "hud"),
          ...(typeof x.label === "string" ? { label: sanitizeDomToken(x.label, "hud") } : {}),
          rectCss: normalizeRectTuple(x.rectCss),
          reason: sanitizeDiagnosticText(x.reason ?? "outside viewport", UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength),
          ...(typeof x.completelyOffscreen === "boolean" ? { completelyOffscreen: x.completelyOffscreen } : {}),
        }))
    : undefined;

  const safeAreaViolations: RawUiLayoutSafeAreaViolation[] | undefined = Array.isArray(r.safeAreaViolations)
    ? r.safeAreaViolations
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).target === "string" &&
                ["top", "right", "bottom", "left"].includes(String((x as Record<string, unknown>).edge)),
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          target: sanitizeDomToken(x.target, "control"),
          rectCss: normalizeRectTuple(x.rectCss),
          edge: x.edge as "top" | "right" | "bottom" | "left",
          overlapPx: num(x.overlapPx),
          isControl: Boolean(x.isControl ?? true),
          explicitHud: Boolean(x.explicitHud),
        }))
    : undefined;

  const parseElementList = (arr: unknown): RawAuditElementSummary[] | undefined => {
    if (!Array.isArray(arr)) return undefined;
    return arr
      .filter(
        (x): x is Record<string, unknown> =>
          Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).target === "string"),
      )
      .slice(0, 48)
      .map((x) => ({
        target: sanitizeDomToken(x.target, "element"),
        label: sanitizeDomToken(x.label ?? x.target, "element"),
        rectCss: normalizeRectTuple(x.rectCss),
        isTouch: Boolean(x.isTouch),
        isControl: Boolean(x.isControl),
        explicitControl: Boolean(x.explicitControl),
        explicitHud: Boolean(x.explicitHud),
        ...(typeof x.group === "string" && x.group.trim() ? { group: sanitizeDomToken(x.group, "group") } : {}),
      }));
  };

  const controls = parseElementList(r.controls);
  const hudElements = parseElementList(r.hudElements);
  const issues = Array.isArray(r.issues)
    ? r.issues
        .filter((x): x is string => typeof x === "string")
        .slice(0, 16)
        .map((x) => sanitizeDiagnosticText(x, UI_LAYOUT_AUDIT_DEFAULTS.maxHintLength))
        .filter(Boolean)
    : [];

  const vvRaw = r.visualViewport && typeof r.visualViewport === "object"
    ? (r.visualViewport as Record<string, unknown>)
    : undefined;
  const visualViewport = vvRaw
    ? {
        width: Math.round(num(vvRaw.width)),
        height: Math.round(num(vvRaw.height)),
        offsetLeft: Math.round(Number(vvRaw.offsetLeft) || 0),
        offsetTop: Math.round(Number(vvRaw.offsetTop) || 0),
        scale: typeof vvRaw.scale === "number" && Number.isFinite(vvRaw.scale) && vvRaw.scale > 0 ? vvRaw.scale : 1,
      }
    : undefined;

  const safeAreaInsets = r.safeAreaInsets ? normalizeSafeAreaInsets(r.safeAreaInsets) : undefined;
  const safeAreaSource =
    r.safeAreaSource === "env" || r.safeAreaSource === "injected" || r.safeAreaSource === "zero-emulated"
      ? r.safeAreaSource
      : undefined;
  const safeRectCss = r.safeRectCss ? normalizeRectTuple(r.safeRectCss) : undefined;

  return {
    probeDetected: r.probeDetected,
    clientWidth: Math.round(num(r.clientWidth)),
    ...(typeof r.clientHeight === "number" && Number.isFinite(r.clientHeight)
      ? { clientHeight: Math.max(0, Math.round(r.clientHeight)) }
      : {}),
    scrollWidth: Math.round(num(r.scrollWidth)),
    horizontalOverflowPx: Math.round(num(r.horizontalOverflowPx)),
    ...(visualViewport ? { visualViewport } : {}),
    ...(safeAreaInsets ? { safeAreaInsets } : {}),
    ...(safeAreaSource ? { safeAreaSource } : {}),
    ...(safeRectCss ? { safeRectCss } : {}),
    ...(r.viewportFit === null || typeof r.viewportFit === "string" ? { viewportFit: r.viewportFit } : {}),
    ...(typeof r.fontsReady === "boolean" ? { fontsReady: r.fontsReady } : {}),
    ...(typeof r.elementsFromPointAvailable === "boolean"
      ? { elementsFromPointAvailable: r.elementsFromPointAvailable }
      : {}),
    ...(typeof r.hasExplicitAuditMarkers === "boolean"
      ? { hasExplicitAuditMarkers: r.hasExplicitAuditMarkers }
      : {}),
    ...(typeof r.safeAreaOptInRequired === "boolean"
      ? { safeAreaOptInRequired: r.safeAreaOptInRequired }
      : {}),
    undersizedTouchButtons,
    ...(sub44TouchButtons ? { sub44TouchButtons } : {}),
    clippedHudElements,
    overlappingControls,
    ...(offscreenElements ? { offscreenElements } : {}),
    ...(safeAreaViolations ? { safeAreaViolations } : {}),
    ...(controls ? { controls } : {}),
    ...(hudElements ? { hudElements } : {}),
    issues,
    passed: typeof r.passed === "boolean" ? r.passed : issues.length === 0,
  };
}

/**
 * Backward-compatible parser for `UiLayoutAuditReport` (used by legacy callers & saved reports).
 */
export function parseUiLayoutAuditReport(
  raw: unknown,
  options?: UiLayoutAuditPolicyOptions,
): UiLayoutAuditReport | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (options && Object.keys(options).length > 0) {
    return evaluateUiLayoutAudit(raw, options);
  }
  const parsed = parseRawUiLayoutAuditSnapshot(raw);
  if (!parsed) return undefined;
  const r = raw as Record<string, unknown>;
  // If already evaluated with findings/dimensions, preserve them cleanly while sanitizing.
  if (Array.isArray(r.findings) || r.dimensions) {
    return evaluateUiLayoutAudit(raw, {
      ...(r.viewport === "desktop" || r.viewport === "mobile" ? { viewport: r.viewport } : {}),
      ...(typeof r.phase === "string" ? { phase: r.phase } : {}),
      ...(typeof r.tick === "number" ? { tick: r.tick } : {}),
      ...(typeof r.artifactDigestHex === "string" ? { artifactDigestHex: r.artifactDigestHex } : {}),
    });
  }
  return evaluateUiLayoutAudit(parsed);
}

/**
 * Browser-evaluated pure `<canvas>` sampler (separate from full-page DOM HUD screenshots).
 * Reads downsampled RGBA pixels from the largest visible `<canvas>` via an offscreen 2D buffer
 * so bright HUD overlays cannot mask a dead-black, overexposed, or frozen gameplay canvas.
 */
export const IN_PAGE_SAMPLE_PURE_CANVAS_FN = String.raw`(() => {
  try {
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc || typeof doc.querySelectorAll !== "function" || typeof doc.createElement !== "function") return null;
    const canvases = doc.querySelectorAll("canvas");
    let target = null;
    let bestArea = 0;
    const vw = typeof innerWidth === "number" ? innerWidth : 0;
    const vh = typeof innerHeight === "number" ? innerHeight : 0;
    for (let i = 0; i < canvases.length; i++) {
      const c = canvases[i];
      if (!c || c.width < 2 || c.height < 2) continue;
      if (typeof c.checkVisibility === "function" && !c.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const rect = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : null;
      if (!rect || rect.width < 2 || rect.height < 2) continue;
      const visW = vw > 0 ? Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0)) : rect.width;
      const visH = vh > 0 ? Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0)) : rect.height;
      const area = visW * visH;
      if (area > bestArea) { bestArea = area; target = c; }
    }
    if (!target) return null;
    const cols = 64;
    const rows = 36;
    const off = doc.createElement("canvas");
    off.width = cols;
    off.height = rows;
    const ctx = off.getContext && off.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, cols, rows);
    ctx.drawImage(target, 0, 0, cols, rows);
    const data = ctx.getImageData(0, 0, cols, rows).data;
    const snap = typeof window !== "undefined" && window.__PRESSMAKE__ && typeof window.__PRESSMAKE__.getSnapshot === "function"
      ? window.__PRESSMAKE__.getSnapshot()
      : null;
    const rect = target.getBoundingClientRect();
    const lumaMatrix = new Float32Array(cols * rows);
    const opaqueMask = new Uint8Array(cols * rows);
    const lumas = [];
    const bins = new Set();
    let sampledPixels = cols * rows;
    let opaquePixels = 0;
    let sumLuma = 0;
    let nearBlackCount = 0;
    let clippedWhiteCount = 0;
    for (let i = 0; i < sampledPixels; i++) {
      const base = i * 4;
      const a = data[base + 3];
      if (a < 16) continue;
      opaqueMask[i] = 1;
      opaquePixels += 1;
      const r = data[base], g = data[base + 1], b = data[base + 2];
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lumaMatrix[i] = luma;
      lumas.push(luma);
      sumLuma += luma;
      if (luma <= 0.03) nearBlackCount += 1;
      if (r >= 248 && g >= 248 && b >= 248) clippedWhiteCount += 1;
      bins.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    }
    const opaqueRatio = sampledPixels > 0 ? opaquePixels / sampledPixels : 0;
    let edgePairs = 0;
    let edgeHits = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const cell = y * cols + x;
        if (!opaqueMask[cell]) continue;
        const check = (other) => {
          if (!opaqueMask[other]) return;
          edgePairs += 1;
          const dL = Math.abs(lumaMatrix[cell] - lumaMatrix[other]);
          const b1 = cell * 4, b2 = other * 4;
          const maxCh = Math.max(
            Math.abs(data[b1] - data[b2]),
            Math.abs(data[b1 + 1] - data[b2 + 1]),
            Math.abs(data[b1 + 2] - data[b2 + 2]),
          );
          if (dL >= 0.06 || maxCh >= 24) edgeHits += 1;
        };
        if (x + 1 < cols) check(cell + 1);
        if (y + 1 < rows) check(cell + cols);
      }
    }
    const rgbGrid = [];
    for (let gy = 0; gy < 9; gy++) {
      const py = Math.min(rows - 1, Math.floor(((gy + 0.5) * rows) / 9));
      for (let gx = 0; gx < 16; gx++) {
        const px = Math.min(cols - 1, Math.floor(((gx + 0.5) * cols) / 16));
        const base = (py * cols + px) * 4;
        const af = data[base + 3] / 255;
        rgbGrid.push(Math.round(data[base] * af), Math.round(data[base + 1] * af), Math.round(data[base + 2] * af));
      }
    }
    lumas.sort((a, b) => a - b);
    const q = (p) => lumas.length > 0 ? lumas[Math.min(lumas.length - 1, Math.floor((lumas.length - 1) * p))] : 0;
    const p10 = q(0.1), p50 = q(0.5), p90 = q(0.9), p99 = q(0.99);
    const dynamicRange = Math.max(p99 - p10, q(0.995) - q(0.01));
    return {
      __pmPureCanvasSample: true,
      readable: opaqueRatio >= 0.05,
      source: "canvas-readback",
      phase: snap && typeof snap.phase === "string" ? snap.phase : "playing",
      tick: snap && Number.isSafeInteger(snap.tick) ? snap.tick : undefined,
      rectCss: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)],
      sampledPixels,
      opaqueRatio: Number(opaqueRatio.toFixed(4)),
      meanLuma: Number((opaquePixels > 0 ? sumLuma / opaquePixels : 0).toFixed(4)),
      p10Luma: Number(p10.toFixed(4)),
      p50Luma: Number(p50.toFixed(4)),
      p90Luma: Number(p90.toFixed(4)),
      p99Luma: Number(p99.toFixed(4)),
      dynamicRange: Number(dynamicRange.toFixed(4)),
      nearBlackRatio: Number((opaquePixels > 0 ? nearBlackCount / opaquePixels : 1).toFixed(4)),
      clippedWhiteRatio: Number((opaquePixels > 0 ? clippedWhiteCount / opaquePixels : 0).toFixed(4)),
      distinctColorBins: bins.size,
      edgeDensity: Number((edgePairs > 0 ? edgeHits / edgePairs : 0).toFixed(4)),
      rgbGrid,
    };
  } catch {
    return null;
  }
})()`;

/**
 * Browser-evaluated DOM layout, hit-occlusion (`elementsFromPoint`), offscreen HUD/control,
 * mobile touch-target, and safe-area collector for all viewports (Desktop 1280x720 + Mobile 390x844).
 */
export const IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN = String.raw`(() => {
  const empty = () => ({
    probeDetected: false,
    clientWidth: 0,
    clientHeight: 0,
    scrollWidth: 0,
    horizontalOverflowPx: 0,
    undersizedTouchButtons: [],
    sub44TouchButtons: [],
    clippedHudElements: [],
    overlappingControls: [],
    offscreenElements: [],
    safeAreaViolations: [],
    controls: [],
    hudElements: [],
    issues: [],
    passed: true,
  });
  try {
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc || typeof doc.querySelectorAll !== "function") return empty();
    const docEl = doc.documentElement;
    const body = doc.body;
    const clientWidth = Math.max(0, Math.round((docEl && docEl.clientWidth) || (typeof innerWidth === "number" ? innerWidth : 0)));
    const clientHeight = Math.max(0, Math.round((docEl && docEl.clientHeight) || (typeof innerHeight === "number" ? innerHeight : 0)));
    const vv = typeof visualViewport !== "undefined" && visualViewport ? visualViewport : null;
    const vpLeft = vv && typeof vv.offsetLeft === "number" && Number.isFinite(vv.offsetLeft) ? Math.round(vv.offsetLeft) : 0;
    const vpTop = vv && typeof vv.offsetTop === "number" && Number.isFinite(vv.offsetTop) ? Math.round(vv.offsetTop) : 0;
    const vpWidth = vv && typeof vv.width === "number" && vv.width > 0 ? Math.round(vv.width) : clientWidth;
    const vpHeight = vv && typeof vv.height === "number" && vv.height > 0 ? Math.round(vv.height) : clientHeight;
    const vpScale = vv && typeof vv.scale === "number" && vv.scale > 0 ? Number(vv.scale.toFixed(3)) : 1;
    const vpRight = vpLeft + vpWidth;
    const vpBottom = vpTop + vpHeight;

    const scrollWidth = Math.max(
      0,
      Math.round(Math.max((docEl && docEl.scrollWidth) || 0, (body && body.scrollWidth) || 0)),
    );
    const horizontalOverflowPx = clientWidth > 0 ? Math.max(0, scrollWidth - clientWidth) : 0;
    const issues = [];
    if (clientWidth > 0 && horizontalOverflowPx > 1) {
      issues.push("Horizontal viewport overflow: scrollWidth=" + scrollWidth + " > clientWidth=" + clientWidth);
    }

    const styleOf = typeof getComputedStyle === "function" ? getComputedStyle : null;
    const getAttr = (el, name) => (el && typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
    const hasAttr = (el, name) => Boolean(el && typeof el.hasAttribute === "function" && el.hasAttribute(name));

    let viewportFit = null;
    try {
      const metas = doc.querySelectorAll("meta[name='viewport']");
      for (let i = 0; i < metas.length; i++) {
        const content = String(getAttr(metas[i], "content") || "");
        const m = /viewport-fit\s*=\s*([a-z]+)/i.exec(content);
        if (m && m[1]) viewportFit = m[1].toLowerCase();
      }
    } catch {}

    const parsePx = (v) => {
      const n = Number.parseFloat(String(v || "0"));
      return Number.isFinite(n) && n > 0 ? Math.min(200, Math.round(n)) : 0;
    };

    const envInsets = { top: 0, right: 0, bottom: 0, left: 0 };
    if (styleOf && body && typeof doc.createElement === "function" && typeof body.appendChild === "function") {
      let probe = null;
      try {
        probe = doc.createElement("div");
        probe.setAttribute("data-pm-audit-probe", "1");
        probe.style.cssText =
          "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
          "padding-top:env(safe-area-inset-top,0px);padding-right:env(safe-area-inset-right,0px);" +
          "padding-bottom:env(safe-area-inset-bottom,0px);padding-left:env(safe-area-inset-left,0px);";
        body.appendChild(probe);
        const pst = styleOf(probe);
        if (pst) {
          envInsets.top = parsePx(pst.paddingTop);
          envInsets.right = parsePx(pst.paddingRight);
          envInsets.bottom = parsePx(pst.paddingBottom);
          envInsets.left = parsePx(pst.paddingLeft);
        }
      } catch {}
      finally {
        try { if (probe && probe.parentNode) probe.parentNode.removeChild(probe); } catch {}
      }
    }

    const injectedInsets = { top: 0, right: 0, bottom: 0, left: 0 };
    try {
      const g = typeof globalThis !== "undefined" ? globalThis : null;
      const testInsets = g && g.__pmTestSafeAreaInsets;
      if (testInsets && typeof testInsets === "object") {
        injectedInsets.top = parsePx(testInsets.top);
        injectedInsets.right = parsePx(testInsets.right);
        injectedInsets.bottom = parsePx(testInsets.bottom);
        injectedInsets.left = parsePx(testInsets.left);
      }
      if (styleOf && docEl) {
        const rootSt = styleOf(docEl);
        if (rootSt && typeof rootSt.getPropertyValue === "function") {
          injectedInsets.top = Math.max(injectedInsets.top, parsePx(rootSt.getPropertyValue("--pm-safe-area-inset-top")));
          injectedInsets.right = Math.max(injectedInsets.right, parsePx(rootSt.getPropertyValue("--pm-safe-area-inset-right")));
          injectedInsets.bottom = Math.max(injectedInsets.bottom, parsePx(rootSt.getPropertyValue("--pm-safe-area-inset-bottom")));
          injectedInsets.left = Math.max(injectedInsets.left, parsePx(rootSt.getPropertyValue("--pm-safe-area-inset-left")));
        }
      }
    } catch {}

    const hasInjected = injectedInsets.top > 0 || injectedInsets.right > 0 || injectedInsets.bottom > 0 || injectedInsets.left > 0;
    const hasEnv = envInsets.top > 0 || envInsets.right > 0 || envInsets.bottom > 0 || envInsets.left > 0;
    const safeAreaInsets = {
      top: Math.max(envInsets.top, injectedInsets.top),
      right: Math.max(envInsets.right, injectedInsets.right),
      bottom: Math.max(envInsets.bottom, injectedInsets.bottom),
      left: Math.max(envInsets.left, injectedInsets.left),
    };
    const safeAreaSource = hasInjected ? "injected" : hasEnv ? "env" : "zero-emulated";
    const safeLeft = vpLeft + safeAreaInsets.left;
    const safeTop = vpTop + safeAreaInsets.top;
    const safeRight = vpRight - safeAreaInsets.right;
    const safeBottom = vpBottom - safeAreaInsets.bottom;
    const safeRectCss = [
      Math.round(safeLeft),
      Math.round(safeTop),
      Math.max(0, Math.round(safeRight - safeLeft)),
      Math.max(0, Math.round(safeBottom - safeTop)),
    ];

    const safeAreaOptInRequired = Boolean(
      (docEl && getAttr(docEl, "data-pm-safe-area") === "required") ||
      (body && getAttr(body, "data-pm-safe-area") === "required"),
    );
    const fontsReady = Boolean(!doc.fonts || doc.fonts.status === "loaded");

    const isElementVisible = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (cur.hidden === true || cur.inert === true) return false;
        if (String(getAttr(cur, "aria-hidden") || "").toLowerCase() === "true") return false;
        const st = styleOf ? styleOf(cur) : null;
        if (st) {
          const op = st.opacity === "" || st.opacity === undefined || st.opacity === null ? 1 : Number(st.opacity);
          if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || (Number.isFinite(op) && op <= 0.05)) {
            return false;
          }
        }
        cur = cur.parentElement;
      }
      return true;
    };

    const isPointerEventsNone = (el) => {
      const st = styleOf ? styleOf(el) : null;
      return Boolean(st && st.pointerEvents === "none");
    };

    const isTransparentColor = (color) => {
      const c = String(color || "").trim().toLowerCase();
      if (!c || c === "transparent") return true;
      const m = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/.exec(c);
      return Boolean(m && Number(m[1]) <= 0.02);
    };

    const isDecorativeOrTransparent = (el, st) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (String(getAttr(cur, "data-pm-decorative") || "").toLowerCase() === "true") return true;
        if (String(getAttr(cur, "aria-hidden") || "").toLowerCase() === "true") return true;
        cur = cur.parentElement;
      }
      if (!st) return false;
      const peNone = st.pointerEvents === "none";
      const noBg = isTransparentColor(st.backgroundColor) && (!st.backgroundImage || st.backgroundImage === "none");
      const noBorder =
        parsePx(st.borderTopWidth) === 0 &&
        parsePx(st.borderRightWidth) === 0 &&
        parsePx(st.borderBottomWidth) === 0 &&
        parsePx(st.borderLeftWidth) === 0;
      const hasText = String(el.textContent || "").trim().length > 0;
      return peNone && noBg && noBorder && !hasText;
    };

    const closestModal = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (
          hasAttr(cur, "data-pm-modal") ||
          String(getAttr(cur, "role") || "").toLowerCase() === "dialog" ||
          String(getAttr(cur, "aria-modal") || "").toLowerCase() === "true"
        ) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const groupOf = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        const g = getAttr(cur, "data-pm-group");
        if (g && String(g).trim()) return String(g).trim().slice(0, 48);
        cur = cur.parentElement;
      }
      return "";
    };

    const sanitizeId = (raw) =>
      String(raw || "")
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
        .replace(/[^A-Za-z0-9_#.:/\-\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 48);

    const labelOf = (el) => {
      const id = el.id ? "#" + el.id : "";
      const cls = typeof el.className === "string" && el.className.trim()
        ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "";
      const tag = String(el.tagName || "el").toLowerCase();
      return sanitizeId(tag + id + cls) || "el";
    };

    const targetKeyOf = (el) => {
      const explicit =
        getAttr(el, "data-pm-control") ||
        getAttr(el, "data-pm-hud") ||
        getAttr(el, "data-pm-action") ||
        getAttr(el, "data-control");
      if (explicit && explicit !== "true" && explicit !== "1") {
        const cleaned = sanitizeId(explicit);
        if (cleaned) return cleaned;
      }
      if (el.id) {
        const cleaned = sanitizeId(el.id);
        if (cleaned) return cleaned;
      }
      return labelOf(el);
    };

    const isTouchControl = (el, st) => {
      const pmControl = String(getAttr(el, "data-pm-control") || "").toLowerCase();
      if (pmControl === "touch" || hasAttr(el, "data-touch")) return true;
      const tag = String(el.tagName || "").toUpperCase();
      const role = String(getAttr(el, "role") || "").toLowerCase();
      const interactive = tag === "BUTTON" || tag === "A" || tag === "INPUT" || role === "button" || hasAttr(el, "data-pm-control");
      if (!interactive) return false;
      const id = String(el.id || "").toLowerCase();
      const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
      if (id === "btn-hud-restart" || id === "btn-mute" || id === "btn-pause" || cls.includes("hud-icon-btn")) return false;
      const hasTouchAttr =
        hasAttr(el, "data-touch") ||
        hasAttr(el, "data-control") ||
        hasAttr(el, "data-pm-action") ||
        hasAttr(el, "data-pm-control") ||
        hasAttr(el, "data-dir") ||
        hasAttr(el, "data-direction");
      if (id.startsWith("touch-") || hasTouchAttr || /\b(touch-btn|touch_btn|dpad|joystick|virtual-pad)\b/.test(cls)) {
        return true;
      }
      if (typeof el.closest === "function" && el.closest(".touch-controls, .touch-pad, .dpad, .mobile-controls, [data-mobile-controls]")) {
        return true;
      }
      if (st && st.touchAction === "none") return true;
      return false;
    };

    const isSrOnly = (rect, st) =>
      Boolean(rect.width <= 2 && rect.height <= 2 && st && (st.overflow === "hidden" || st.overflowX === "hidden"));

    const toRectCss = (rect) => [
      Math.round(rect.left),
      Math.round(rect.top),
      Math.max(0, Math.round(rect.width)),
      Math.max(0, Math.round(rect.height)),
    ];

    const undersizedTouchButtons = [];
    const sub44TouchButtons = [];
    const clippedHudElements = [];
    const overlappingControls = [];
    const offscreenElements = [];
    const safeAreaViolations = [];
    const controlRects = [];
    const hudRects = [];
    let hasExplicitAuditMarkers = false;

    const SKIP_TAGS = new Set(["HTML", "BODY", "CANVAS", "SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "SVG", "PATH", "BR", "HR"]);
    const nodes = doc.querySelectorAll("body *");
    const limit = Math.min(nodes.length || 0, 1500);
    const viewportArea = Math.max(1, vpWidth * vpHeight);
    const seenOffscreen = new Set();

    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (!el || typeof el.getBoundingClientRect !== "function") continue;
      if (hasAttr(el, "data-pm-audit-probe")) continue;
      const tag = String(el.tagName || "").toUpperCase();
      if (SKIP_TAGS.has(tag)) continue;
      if (!isElementVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!rect || !(rect.width >= 1) || !(rect.height >= 1)) continue;
      const st = styleOf ? styleOf(el) : null;
      if (isSrOnly(rect, st)) continue;

      const explicitControl = hasAttr(el, "data-pm-control") || hasAttr(el, "data-pm-action");
      const explicitHud = hasAttr(el, "data-pm-hud") || hasAttr(el, "data-pm-required");
      if (explicitControl || explicitHud || hasAttr(el, "data-pm-group")) {
        hasExplicitAuditMarkers = true;
      }

      const label = labelOf(el);
      const target = targetKeyOf(el);
      const group = groupOf(el);
      const rectCss = toRectCss(rect);
      const touch = isTouchControl(el, st);
      const isButtonLike = tag === "BUTTON" || tag === "A" || tag === "INPUT" || String(getAttr(el, "role") || "").toLowerCase() === "button";
      const isControl = touch || isButtonLike || explicitControl;
      const decorative = isDecorativeOrTransparent(el, st);

      if (touch) {
        if (rect.width < 35.5 || rect.height < 35.5) {
          undersizedTouchButtons.push({
            label,
            target,
            width: Number(rect.width.toFixed(1)),
            height: Number(rect.height.toFixed(1)),
            rectCss,
            explicitControl,
          });
        } else if (rect.width < 43.5 || rect.height < 43.5) {
          sub44TouchButtons.push({
            label,
            target,
            width: Number(rect.width.toFixed(1)),
            height: Number(rect.height.toFixed(1)),
            rectCss,
            explicitControl,
          });
        }
        controlRects.push({ el, rect, rectCss, label, target, group, isTouch: true, isControl: true, explicitControl, explicitHud });
      } else if (isControl) {
        controlRects.push({ el, rect, rectCss, label, target, group, isTouch: false, isControl: true, explicitControl, explicitHud });
      }

      const hasDirectText = Array.from(el.childNodes || []).some((n) => n && n.nodeType === 3 && String(n.textContent || "").trim().length > 0);
      const isTextLeaf = (!el.children || el.children.length === 0) && String(el.textContent || "").trim().length > 0;
      const hasText = hasDirectText || isTextLeaf;
      const isHudCandidate = explicitHud || (hasText && !decorative && rect.width >= 2 && rect.height >= 2);
      const isFullScreenBox = vpWidth > 0 && vpHeight > 0 && rect.width >= vpWidth * 0.9 && rect.height >= vpHeight * 0.9;

      // Blind Spot 1: Check ALL visible controls & HUD labels even when completely offscreen!
      if ((isControl || isHudCandidate) && !decorative && !isFullScreenBox && vpWidth > 0 && vpHeight > 0) {
        const right = rect.left + rect.width;
        const bottom = rect.top + rect.height;
        const completelyOffscreen = right <= vpLeft + 1 || rect.left >= vpRight - 1 || bottom <= vpTop + 1 || rect.top >= vpBottom - 1;
        const partiallyOffscreen = !completelyOffscreen && (rect.left < vpLeft - 1 || right > vpRight + 1 || rect.top < vpTop - 1 || bottom > vpBottom + 1);

        if (completelyOffscreen || partiallyOffscreen) {
          const reason = completelyOffscreen ? "completely outside viewport" : "extends outside viewport";
          if (!seenOffscreen.has(target)) {
            seenOffscreen.add(target);
            offscreenElements.push({ target, label, rectCss, reason, completelyOffscreen });
          }
          clippedHudElements.push({ label, target, rectCss, reason, kind: "offscreen" });
        } else {
          // Check ancestor overflow clipping
          let anc = el.parentElement;
          let ancestorClipped = false;
          while (anc && anc !== docEl && anc !== body) {
            const ast = styleOf ? styleOf(anc) : null;
            if (ast && (ast.overflowX === "hidden" || ast.overflowX === "clip" || ast.overflowY === "hidden" || ast.overflowY === "clip")) {
              const ar = typeof anc.getBoundingClientRect === "function" ? anc.getBoundingClientRect() : null;
              if (ar && ar.width >= 2 && ar.height >= 2) {
                const arRight = ar.left + ar.width;
                const arBottom = ar.top + ar.height;
                const clipX = (ast.overflowX === "hidden" || ast.overflowX === "clip") && (rect.left < ar.left - 2 || right > arRight + 2);
                const clipY = (ast.overflowY === "hidden" || ast.overflowY === "clip") && (rect.top < ar.top - 2 || bottom > arBottom + 2);
                if (clipX || clipY) {
                  ancestorClipped = true;
                  clippedHudElements.push({ label, target, rectCss, reason: "clipped by ancestor overflow", kind: "ancestor" });
                  break;
                }
              }
            }
            anc = anc.parentElement;
          }

          // Check internal text overflow clipping
          if (!ancestorClipped && hasText) {
            const clipX = Boolean(st && (st.overflowX === "hidden" || st.overflowX === "clip" || st.textOverflow === "ellipsis"));
            const clipY = Boolean(st && (st.overflowY === "hidden" || st.overflowY === "clip"));
            const cw = Number(el.clientWidth || 0), sw = Number(el.scrollWidth || 0);
            const ch = Number(el.clientHeight || 0), sh = Number(el.scrollHeight || 0);
            if (clipX && cw > 0 && sw > cw + 2) {
              clippedHudElements.push({ label, target, rectCss, reason: "horizontal text clip (" + sw + ">" + cw + ")", kind: "text" });
            } else if (clipY && ch > 0 && sh > ch + 2) {
              clippedHudElements.push({ label, target, rectCss, reason: "vertical text clip (" + sh + ">" + ch + ")", kind: "text" });
            }
          }

          // Blind Spot 3: Safe-area inset check against env + test-injected insets
          if (safeAreaInsets.top > 0 && rect.top < safeTop - 1) {
            safeAreaViolations.push({ target, rectCss, edge: "top", overlapPx: Math.round(safeTop - rect.top), isControl, explicitHud });
          }
          if (safeAreaInsets.bottom > 0 && bottom > safeBottom + 1) {
            safeAreaViolations.push({ target, rectCss, edge: "bottom", overlapPx: Math.round(bottom - safeBottom), isControl, explicitHud });
          }
          if (safeAreaInsets.left > 0 && rect.left < safeLeft - 1) {
            safeAreaViolations.push({ target, rectCss, edge: "left", overlapPx: Math.round(safeLeft - rect.left), isControl, explicitHud });
          }
          if (safeAreaInsets.right > 0 && right > safeRight + 1) {
            safeAreaViolations.push({ target, rectCss, edge: "right", overlapPx: Math.round(right - safeRight), isControl, explicitHud });
          }
        }
      }

      if (!isControl && isHudCandidate && rect.width * rect.height < viewportArea * 0.45) {
        hudRects.push({ el, rect, rectCss, label, target, group, isTouch: false, isControl: false, explicitControl: false, explicitHud });
      }
    }

    // Optional runtime-registered canvas HUD entries (for DOM-less canvas HUD/controls)
    try {
      const g = typeof globalThis !== "undefined" ? globalThis : null;
      const runtimeEntries =
        (g && Array.isArray(g.__PRESSMAKE_UI_LAYOUT__) && g.__PRESSMAKE_UI_LAYOUT__) ||
        (g && g.__PRESSMAKE__ && typeof g.__PRESSMAKE__.getUiLayout === "function" ? g.__PRESSMAKE__.getUiLayout() : null);
      if (Array.isArray(runtimeEntries) && runtimeEntries.length > 0) {
        hasExplicitAuditMarkers = true;
        const maxEntries = Math.min(runtimeEntries.length, 64);
        for (let i = 0; i < maxEntries; i++) {
          const item = runtimeEntries[i];
          if (!item || typeof item !== "object" || item.visible === false) continue;
          const r = item.rect || item.rectCss;
          const left = Number(Array.isArray(r) ? r[0] : r && (r.left ?? r.x));
          const top = Number(Array.isArray(r) ? r[1] : r && (r.top ?? r.y));
          const width = Number(Array.isArray(r) ? r[2] : r && (r.width ?? r.w));
          const height = Number(Array.isArray(r) ? r[3] : r && (r.height ?? r.h));
          if (![left, top, width, height].every(Number.isFinite) || width < 1 || height < 1) continue;
          const target = sanitizeId(item.id || item.actionId || item.key || ("canvas-ui-" + i)) || ("canvas-ui-" + i);
          const rectCss = [Math.round(left), Math.round(top), Math.round(width), Math.round(height)];
          const isTouch = item.kind === "touch" || item.isTouch === true;
          const isControl = isTouch || item.kind === "control" || Boolean(item.actionId);
          const right = left + width, bottom = top + height;
          const completelyOff = right <= vpLeft + 1 || left >= vpRight - 1 || bottom <= vpTop + 1 || top >= vpBottom - 1;
          const partiallyOff = !completelyOff && (left < vpLeft - 1 || right > vpRight + 1 || top < vpTop - 1 || bottom > vpBottom + 1);
          if (completelyOff || partiallyOff) {
            const reason = completelyOff ? "completely outside viewport" : "extends outside viewport";
            if (!seenOffscreen.has(target)) {
              seenOffscreen.add(target);
              offscreenElements.push({ target, label: target, rectCss, reason, completelyOffscreen: completelyOff });
            }
            clippedHudElements.push({ label: target, target, rectCss, reason, kind: "offscreen" });
          } else {
            if (isTouch) {
              if (width < 35.5 || height < 35.5) {
                undersizedTouchButtons.push({ label: target, target, width: Number(width.toFixed(1)), height: Number(height.toFixed(1)), rectCss, explicitControl: true });
              } else if (width < 43.5 || height < 43.5) {
                sub44TouchButtons.push({ label: target, target, width: Number(width.toFixed(1)), height: Number(height.toFixed(1)), rectCss, explicitControl: true });
              }
            }
            if (safeAreaInsets.top > 0 && top < safeTop - 1) safeAreaViolations.push({ target, rectCss, edge: "top", overlapPx: Math.round(safeTop - top), isControl, explicitHud: true });
            if (safeAreaInsets.bottom > 0 && bottom > safeBottom + 1) safeAreaViolations.push({ target, rectCss, edge: "bottom", overlapPx: Math.round(bottom - safeBottom), isControl, explicitHud: true });
            if (safeAreaInsets.left > 0 && left < safeLeft - 1) safeAreaViolations.push({ target, rectCss, edge: "left", overlapPx: Math.round(safeLeft - left), isControl, explicitHud: true });
            if (safeAreaInsets.right > 0 && right > safeRight + 1) safeAreaViolations.push({ target, rectCss, edge: "right", overlapPx: Math.round(right - safeRight), isControl, explicitHud: true });
          }
          const summary = {
            el: null,
            rect: { left, top, width, height },
            rectCss,
            label: target,
            target,
            group: sanitizeId(item.group || ""),
            isTouch,
            isControl,
            explicitControl: isControl,
            explicitHud: !isControl,
          };
          if (isControl) controlRects.push(summary);
          else hudRects.push(summary);
        }
      }
    } catch {}

    // Blind Spot 2: True Hit-Occlusion Verification via document.elementsFromPoint
    const hasElementsFromPoint = typeof doc.elementsFromPoint === "function";
    const isRelated = (aEl, bEl) => {
      if (!aEl || !bEl) return false;
      if (aEl === bEl) return true;
      return Boolean((typeof aEl.contains === "function" && aEl.contains(bEl)) || (typeof bEl.contains === "function" && bEl.contains(aEl)));
    };
    const isExemptBlocker = (blockerEl, targetEntry) => {
      if (!blockerEl || !targetEntry.el) return true;
      if (isRelated(blockerEl, targetEntry.el)) return true;
      const tag = String(blockerEl.tagName || "").toUpperCase();
      if (tag === "HTML" || tag === "BODY" || tag === "CANVAS") return true;
      if (!isElementVisible(blockerEl)) return true;
      const bst = styleOf ? styleOf(blockerEl) : null;
      if (bst && bst.pointerEvents === "none") return true;
      if (isDecorativeOrTransparent(blockerEl, bst)) return true;
      const bGroup = groupOf(blockerEl);
      if (bGroup && targetEntry.group && bGroup === targetEntry.group) return true;
      const blockerModal = closestModal(blockerEl);
      if (blockerModal) {
        const targetModal = closestModal(targetEntry.el);
        if (blockerModal !== targetModal) return true;
      }
      return false;
    };

    const overlapSeen = new Set();
    const recordOverlap = (targetEntry, blockerLabel, blockerTarget, blockerRectCss, overlapRatio, hitConfirmed) => {
      const key = targetEntry.target + "<->" + blockerTarget;
      const revKey = blockerTarget + "<->" + targetEntry.target;
      if (overlapSeen.has(key) || (!hitConfirmed && overlapSeen.has(revKey))) return;
      overlapSeen.add(key);
      overlappingControls.push({
        a: targetEntry.label,
        b: blockerLabel,
        target: targetEntry.target,
        blocker: blockerTarget,
        rectCss: targetEntry.rectCss,
        ...(blockerRectCss ? { blockerRectCss } : {}),
        overlapRatio: Number(Math.max(0, Math.min(1, overlapRatio)).toFixed(3)),
        hitConfirmed,
        isTouchTarget: targetEntry.isTouch,
      });
    };

    if (hasElementsFromPoint) {
      const samplePointBlocker = (px, py, targetEntry) => {
        if (px < vpLeft || px > vpRight || py < vpTop || py > vpBottom) return null;
        let stack = null;
        try { stack = doc.elementsFromPoint(px, py); } catch { return null; }
        if (!Array.isArray(stack) || stack.length === 0) return null;
        for (let k = 0; k < stack.length; k++) {
          const node = stack[k];
          if (!node) continue;
          if (isRelated(node, targetEntry.el)) return null;
          if (isExemptBlocker(node, targetEntry)) continue;
          return node;
        }
        return null;
      };

      for (let i = 0; i < controlRects.length; i++) {
        const targetEntry = controlRects[i];
        if (!targetEntry.el || seenOffscreen.has(targetEntry.target)) continue;
        if (isPointerEventsNone(targetEntry.el)) continue;
        const r = targetEntry.rect;
        const clampedLeft = Math.max(vpLeft + 1, r.left);
        const clampedTop = Math.max(vpTop + 1, r.top);
        const clampedRight = Math.min(vpRight - 1, r.left + r.width);
        const clampedBottom = Math.min(vpBottom - 1, r.top + r.height);
        if (clampedRight <= clampedLeft || clampedBottom <= clampedTop) continue;
        const cw = clampedRight - clampedLeft;
        const ch = clampedBottom - clampedTop;
        const pts = [
          [clampedLeft + cw * 0.5, clampedTop + ch * 0.5, true],
          [clampedLeft + cw * 0.25, clampedTop + ch * 0.25, false],
          [clampedLeft + cw * 0.75, clampedTop + ch * 0.25, false],
          [clampedLeft + cw * 0.25, clampedTop + ch * 0.75, false],
          [clampedLeft + cw * 0.75, clampedTop + ch * 0.75, false],
        ];
        const hitCounts = new Map();
        let centerBlocker = null;
        for (let p = 0; p < pts.length; p++) {
          const hit = samplePointBlocker(pts[p][0], pts[p][1], targetEntry);
          if (!hit) continue;
          hitCounts.set(hit, (hitCounts.get(hit) || 0) + 1);
          if (pts[p][2]) centerBlocker = hit;
        }
        let chosen = centerBlocker;
        if (!chosen) {
          let bestCount = 0;
          hitCounts.forEach((cnt, node) => {
            if (cnt >= 2 && cnt > bestCount) { bestCount = cnt; chosen = node; }
          });
        }
        if (chosen) {
          const br = typeof chosen.getBoundingClientRect === "function" ? chosen.getBoundingClientRect() : null;
          let overlapRatio = (hitCounts.get(chosen) || 1) / pts.length;
          let blockerRectCss;
          if (br && br.width >= 1 && br.height >= 1) {
            blockerRectCss = toRectCss(br);
            const ix = Math.max(0, Math.min(r.left + r.width, br.left + br.width) - Math.max(r.left, br.left));
            const iy = Math.max(0, Math.min(r.top + r.height, br.top + br.height) - Math.max(r.top, br.top));
            const minArea = Math.min(r.width * r.height, br.width * br.height);
            if (minArea > 0) overlapRatio = Math.max(overlapRatio, (ix * iy) / minArea);
          }
          recordOverlap(targetEntry, labelOf(chosen), targetKeyOf(chosen), blockerRectCss, overlapRatio, true);
        }
      }

      // Also sample multiple points inside any >15% bounding-box overlap region against sibling controls/HUD
      const otherCandidates = [...controlRects, ...hudRects];
      for (let i = 0; i < controlRects.length; i++) {
        const targetEntry = controlRects[i];
        if (!targetEntry.el || seenOffscreen.has(targetEntry.target) || isPointerEventsNone(targetEntry.el)) continue;
        const ar = targetEntry.rect;
        for (let j = 0; j < otherCandidates.length; j++) {
          const other = otherCandidates[j];
          if (!other.el || isRelated(other.el, targetEntry.el) || isExemptBlocker(other.el, targetEntry)) continue;
          const br = other.rect;
          const ol = Math.max(ar.left, br.left);
          const ot = Math.max(ar.top, br.top);
          const or = Math.min(ar.left + ar.width, br.left + br.width);
          const ob = Math.min(ar.top + ar.height, br.top + br.height);
          const ix = or - ol;
          const iy = ob - ot;
          if (ix < 4 || iy < 4) continue;
          const minArea = Math.min(ar.width * ar.height, br.width * br.height);
          const ratio = minArea > 0 ? (ix * iy) / minArea : 0;
          if (ratio <= 0.15) continue;
          const ovPts = [
            [ol + ix * 0.5, ot + iy * 0.5],
            [ol + ix * 0.25, ot + iy * 0.25],
            [ol + ix * 0.75, ot + iy * 0.75],
          ];
          let confirmedBlocker = null;
          for (let p = 0; p < ovPts.length; p++) {
            const hit = samplePointBlocker(ovPts[p][0], ovPts[p][1], targetEntry);
            if (hit && (isRelated(hit, other.el) || !isExemptBlocker(hit, targetEntry))) {
              confirmedBlocker = hit;
              break;
            }
          }
          if (confirmedBlocker) {
            const cbr = typeof confirmedBlocker.getBoundingClientRect === "function" ? confirmedBlocker.getBoundingClientRect() : br;
            recordOverlap(targetEntry, labelOf(confirmedBlocker), targetKeyOf(confirmedBlocker), toRectCss(cbr), ratio, true);
          }
        }
      }
    } else {
      // Fallback when document.elementsFromPoint is unavailable (e.g. minimal VM unit tests)
      const candidates = [...controlRects];
      for (const h of hudRects) {
        if (!candidates.some((c) => c.el && h.el && c.el === h.el)) candidates.push(h);
      }
      for (let i = 0; i < candidates.length; i++) {
        const a = candidates[i];
        for (let j = i + 1; j < candidates.length; j++) {
          const b = candidates[j];
          if (!a.isTouch && !b.isTouch && !(a.isControl && b.isControl)) continue;
          if (a.el && b.el && isRelated(a.el, b.el)) continue;
          if (a.group && b.group && a.group === b.group) continue;
          if (a.el && isPointerEventsNone(a.el)) continue;
          if (b.el && isPointerEventsNone(b.el)) continue;
          if (a.el && b.el) {
            const am = closestModal(a.el), bm = closestModal(b.el);
            if ((am && am !== bm) || (bm && bm !== am)) continue;
          }
          const ar = a.rect, br = b.rect;
          const ix = Math.max(0, Math.min(ar.left + ar.width, br.left + br.width) - Math.max(ar.left, br.left));
          const iy = Math.max(0, Math.min(ar.top + ar.height, br.top + br.height) - Math.max(ar.top, br.top));
          if (ix < 4 || iy < 4) continue;
          const area = ix * iy;
          const minArea = Math.min(ar.width * ar.height, br.width * br.height);
          if (minArea > 0 && area / minArea > 0.15) {
            const primary = a.isTouch || a.isControl ? a : b;
            const other = primary === a ? b : a;
            recordOverlap(primary, other.label, other.target, other.rectCss, area / minArea, false);
          }
        }
      }
    }

    if (undersizedTouchButtons.length > 0) {
      issues.push("Undersized touch buttons (<36px): " + undersizedTouchButtons.map((b) => b.label + "(" + b.width + "x" + b.height + ")").join(", "));
    }
    if (clippedHudElements.length > 0) {
      issues.push("Clipped HUD text: " + clippedHudElements.map((c) => c.label + ":" + c.reason).join(", "));
    }
    if (overlappingControls.length > 0) {
      issues.push("Overlapping touch/HUD controls: " + overlappingControls.map((o) => o.a + "<->" + o.b).join(", "));
    }
    if (safeAreaViolations.length > 0) {
      issues.push("Safe-area violations: " + safeAreaViolations.map((s) => s.target + "(" + s.edge + "+" + s.overlapPx + "px)").join(", "));
    }

    const toSummary = (entry) => ({
      target: entry.target,
      label: entry.label,
      rectCss: entry.rectCss,
      isTouch: entry.isTouch,
      isControl: entry.isControl,
      explicitControl: entry.explicitControl,
      explicitHud: entry.explicitHud,
      ...(entry.group ? { group: entry.group } : {}),
    });

    return {
      probeDetected: true,
      clientWidth,
      clientHeight,
      scrollWidth,
      horizontalOverflowPx,
      visualViewport: { width: vpWidth, height: vpHeight, offsetLeft: vpLeft, offsetTop: vpTop, scale: vpScale },
      safeAreaInsets,
      safeAreaSource,
      safeRectCss,
      viewportFit,
      fontsReady,
      elementsFromPointAvailable: hasElementsFromPoint,
      hasExplicitAuditMarkers,
      safeAreaOptInRequired,
      undersizedTouchButtons,
      sub44TouchButtons,
      clippedHudElements,
      overlappingControls,
      offscreenElements,
      safeAreaViolations,
      controls: controlRects.slice(0, 48).map(toSummary),
      hudElements: hudRects.slice(0, 48).map(toSummary),
      issues,
      passed: issues.length === 0,
    };
  } catch {
    return empty();
  }
})()`;

/**
 * Builds an in-page audit script that optionally applies test-injected safe-area insets
 * cleanly around `IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN` without leaving global state behind.
 */
export function buildInPageUiLayoutAuditScript(injectedSafeAreaInsets?: SafeAreaInsets): string {
  if (!injectedSafeAreaInsets || !hasAnySafeInset(normalizeSafeAreaInsets(injectedSafeAreaInsets))) {
    return IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN;
  }
  const safe = normalizeSafeAreaInsets(injectedSafeAreaInsets);
  return `(() => {
    const g = typeof globalThis !== "undefined" ? globalThis : null;
    const prev = g ? g.__pmTestSafeAreaInsets : undefined;
    try {
      if (g) g.__pmTestSafeAreaInsets = ${JSON.stringify(safe)};
      return ${IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN};
    } finally {
      if (g) {
        if (prev === undefined) delete g.__pmTestSafeAreaInsets;
        else g.__pmTestSafeAreaInsets = prev;
      }
    }
  })()`;
}
