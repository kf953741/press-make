import { sha256Hex } from "@pressmake/protocol/node";
import {
  decodeImageRgba,
  encodePngRgba,
  removeBackgroundRgba,
  removeIsolatedAlphaSpecksRgba,
  trimTransparentRgba,
  type DecodedRgbaImage,
} from "./media-workshop.js";

export type UiSkinAssetRole = "emblem" | "frame" | "button" | "icon";
export type UiSkinEdgeMode = "stretch" | "repeat" | "round";
export type UiSkinConfidence = "validated" | "ornament-only";
export type UiSkinAlphaMode = "native-alpha" | "chroma-keyed" | "opaque";

export type UiSkinEdgeName = "top" | "right" | "bottom" | "left";

export interface UiSkinInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface UiSkinContentPadding {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export type UiAssetRejectionCode =
  | "DECODE_FAILED"
  | "PAINTED_CHECKERBOARD_REJECTED"
  | "DEGENERATE_EMPTY_MASK"
  | "UNIFORM_CHROMA_REQUIRED"
  | "CLIPPED_SUBJECT_REJECTED";

export type UiNineSliceRejectReason =
  | "IMAGE_TOO_SMALL"
  | "NON_POSITIVE_CENTER"
  | "INSUFFICIENT_CONTENT_PADDING"
  | "CENTER_ORNAMENT_DETECTED"
  | "SKEWED_FRAME_DETECTED"
  | "CORNER_EDGE_JOIN_MISMATCH"
  | "STRETCH_DISTORTION_DETECTED";

export interface UiAlphaInspection {
  readonly width: number;
  readonly height: number;
  readonly hasNativeAlpha: boolean;
  readonly hasTransparentExteriorMargin: boolean;
  readonly transparentBorderRatio: number;
  readonly opaqueSubjectRatio: number;
  readonly semitransparentRatio: number;
  readonly checkerboardSuspected: boolean;
  readonly detectedBorderKeyColor?: readonly [number, number, number];
  readonly borderColorUniformity: number;
  readonly clippedSubjectEdges: readonly UiSkinEdgeName[];
}

export interface PrepareTransparentUiAssetOptions {
  /** Explicit chroma key RGB override if known; otherwise sampled from uniform border. */
  readonly keyColor?: [number, number, number];
  /** Chroma key tolerance (0..200). Default 28. */
  readonly tolerance?: number;
  /** Soft edge feather in chroma mode (0..64). Default 6. */
  readonly feather?: number;
  /** Despill fringe decontamination on chroma outputs. Default true. */
  readonly despill?: boolean;
  /** Clear enclosed background holes (e.g. hollow UI ring frames). Default false. */
  readonly removeInteriorHoles?: boolean;
  /** Trim chroma-keyed outputs to subject bounds + guard margin. Default true. */
  readonly trimChroma?: boolean;
  /** Trim native-alpha outputs as well. Default false (preserve native-alpha pixels verbatim). */
  readonly trimNativeAlpha?: boolean;
  /** Transparent guard margin pixels kept around trimmed bounds. Default 2. */
  readonly guardMarginPx?: number;
  /** Reject chroma images where the subject touches/clips across the image edges. Default true. */
  readonly rejectClippedSubject?: boolean;
  /** Reject chroma images with noisy/non-uniform background borders. Default true. */
  readonly requireUniformChromaBackdrop?: boolean;
  /** Remove tiny 1-3px isolated chroma specks. Default true. */
  readonly removeSpecks?: boolean;
}

export type PrepareTransparentUiAssetResult =
  | {
      readonly ok: true;
      readonly pngBuffer: Buffer;
      readonly image: DecodedRgbaImage;
      readonly sha256: string;
      readonly alphaMode: Exclude<UiSkinAlphaMode, "opaque">;
      readonly backgroundRemoved: boolean;
      readonly preservedNativeAlpha: boolean;
      readonly inspection: UiAlphaInspection;
      readonly trimmedBox?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    }
  | {
      readonly ok: false;
      readonly code: UiAssetRejectionCode;
      readonly reason: string;
      readonly inspection?: UiAlphaInspection;
    };

export interface UiSkinDescriptor {
  readonly schemaVersion: 1;
  readonly role: UiSkinAssetRole;
  readonly path: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly insets: UiSkinInsets;
  readonly contentPadding: UiSkinContentPadding;
  readonly edgeMode: UiSkinEdgeMode;
  readonly confidence: UiSkinConfidence;
  readonly alphaMode: UiSkinAlphaMode;
  readonly warnings?: readonly string[];
}

export interface NineSliceStretchSampleMetric {
  readonly variant: "narrow" | "nominal" | "wide2x" | "tall";
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly edgeUniformityScore: number;
  readonly passed: boolean;
}

export interface AnalyzeNineSliceOptions {
  /** Optional explicit source-pixel insets; when provided, scanner skips auto-proposal and validates them. */
  readonly insets?: UiSkinInsets;
  /** Optional override for edge tiling mode. */
  readonly edgeMode?: UiSkinEdgeMode;
}

export interface NineSliceAnalysisResult {
  readonly insets: UiSkinInsets;
  readonly contentPadding: UiSkinContentPadding;
  readonly edgeMode: UiSkinEdgeMode;
  readonly confidence: UiSkinConfidence;
  readonly reasons: readonly UiNineSliceRejectReason[];
  readonly stretchSamples: readonly NineSliceStretchSampleMetric[];
  readonly metrics: {
    readonly centerWidth: number;
    readonly centerHeight: number;
    readonly centerVariance: number;
    readonly maxEdgeSkewPx: number;
    readonly maxCornerJoinDelta: number;
    readonly edgeStretchVariance: number;
  };
}

export interface NineSliceDrawRect {
  readonly region:
    | "top-left"
    | "top"
    | "top-right"
    | "left"
    | "center"
    | "right"
    | "bottom-left"
    | "bottom"
    | "bottom-right";
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pxOffset(width: number, x: number, y: number): number {
  return (y * width + x) * 4;
}

function colorDistMax(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  return Math.max(Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2));
}

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function rgbaDist(rgba: Uint8Array, i1: number, i2: number): number {
  return (
    Math.abs(rgba[i1]! - rgba[i2]!) +
    Math.abs(rgba[i1 + 1]! - rgba[i2 + 1]!) +
    Math.abs(rgba[i1 + 2]! - rgba[i2 + 2]!) +
    Math.abs(rgba[i1 + 3]! - rgba[i2 + 3]!)
  ) / 4;
}

/**
 * Detects painted gray/white transparency checkerboards on opaque borders
 * (alternating low-saturation 2-tone square tiles along both axes).
 */
function detectPaintedCheckerboard(img: DecodedRgbaImage): boolean {
  const { width, height, rgba } = img;
  if (width < 12 || height < 12) return false;

  // Collect opaque border band pixels (outer 2 rows & cols)
  const samples: Array<[number, number, number]> = [];
  const pushPx = (x: number, y: number) => {
    const o = pxOffset(width, x, y);
    if (rgba[o + 3]! < 230) return;
    samples.push([rgba[o]!, rgba[o + 1]!, rgba[o + 2]!]);
  };
  for (let x = 0; x < width; x++) {
    pushPx(x, 0);
    pushPx(x, 1);
    pushPx(x, height - 1);
    pushPx(x, height - 2);
  }
  for (let y = 2; y < height - 2; y++) {
    pushPx(0, y);
    pushPx(1, y);
    pushPx(width - 1, y);
    pushPx(width - 2, y);
  }
  if (samples.length < 24) return false;

  // Checkerboards are low-saturation neutral tones (gray/white/off-white)
  let neutralCount = 0;
  let minLum = 255;
  let maxLum = 0;
  for (const [r, g, b] of samples) {
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (sat <= 24) {
      neutralCount++;
      const l = luma(r, g, b);
      if (l < minLum) minLum = l;
      if (l > maxLum) maxLum = l;
    }
  }
  if (neutralCount / samples.length < 0.78) return false;
  const lumSpread = maxLum - minLum;
  if (lumSpread < 18 || lumSpread > 175) return false;

  // Split neutral pixels into 2 clusters around midpoint luminance
  const midLum = (minLum + maxLum) * 0.5;
  let lowSum = 0;
  let lowCount = 0;
  let highSum = 0;
  let highCount = 0;
  for (const [r, g, b] of samples) {
    if (Math.max(r, g, b) - Math.min(r, g, b) > 24) continue;
    const l = luma(r, g, b);
    if (l < midLum) {
      lowSum += l;
      lowCount++;
    } else {
      highSum += l;
      highCount++;
    }
  }
  if (lowCount === 0 || highCount === 0) return false;
  const lowFrac = lowCount / samples.length;
  const highFrac = highCount / samples.length;
  if (lowFrac < 0.2 || highFrac < 0.2) return false;
  const cLow = lowSum / lowCount;
  const cHigh = highSum / highCount;
  if (cHigh - cLow < 18) return false;

  // Verify bimodal tightness: most samples should sit close to either cLow or cHigh
  let bimodalMatch = 0;
  const tol = Math.max(10, (cHigh - cLow) * 0.25);
  for (const [r, g, b] of samples) {
    if (Math.max(r, g, b) - Math.min(r, g, b) > 24) continue;
    const l = luma(r, g, b);
    if (Math.abs(l - cLow) <= tol || Math.abs(l - cHigh) <= tol) bimodalMatch++;
  }
  if (bimodalMatch / samples.length < 0.76) return false;

  // Measure periodic run-length transitions on top/bottom rows AND left/right cols
  const classifyAt = (x: number, y: number): -1 | 0 | 1 => {
    const o = pxOffset(width, x, y);
    if (rgba[o + 3]! < 230) return -1;
    const r = rgba[o]!;
    const g = rgba[o + 1]!;
    const b = rgba[o + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) > 24) return -1;
    const l = luma(r, g, b);
    if (Math.abs(l - cLow) <= tol) return 0;
    if (Math.abs(l - cHigh) <= tol) return 1;
    return -1;
  };

  const countRegularRuns = (len: number, at: (i: number) => -1 | 0 | 1): { transitions: number; medianRun: number } => {
    const runs: number[] = [];
    let cur = at(0);
    let runLen = cur === -1 ? 0 : 1;
    let transitions = 0;
    for (let i = 1; i < len; i++) {
      const next = at(i);
      if (next === cur && next !== -1) {
        runLen++;
      } else {
        if (cur !== -1 && runLen > 0) runs.push(runLen);
        if (cur !== -1 && next !== -1 && cur !== next) transitions++;
        cur = next;
        runLen = next === -1 ? 0 : 1;
      }
    }
    if (cur !== -1 && runLen > 0) runs.push(runLen);
    if (runs.length < 3) return { transitions, medianRun: 0 };
    // Ignore first/last potentially partial tiles when estimating tile size
    const interior = runs.length > 4 ? runs.slice(1, -1) : runs;
    interior.sort((a, b) => a - b);
    const medianRun = interior[Math.floor(interior.length / 2)] ?? 0;
    const consistent = interior.filter((r) => Math.abs(r - medianRun) <= Math.max(1, Math.round(medianRun * 0.25))).length;
    if (medianRun < 2 || medianRun > 40 || consistent / interior.length < 0.65) {
      return { transitions: 0, medianRun: 0 };
    }
    return { transitions, medianRun };
  };

  const topRuns = countRegularRuns(width, (x) => classifyAt(x, 0));
  const botRuns = countRegularRuns(width, (x) => classifyAt(x, height - 1));
  const leftRuns = countRegularRuns(height, (y) => classifyAt(0, y));
  const rightRuns = countRegularRuns(height, (y) => classifyAt(width - 1, y));

  const horizOk = topRuns.transitions >= 3 || botRuns.transitions >= 3;
  const vertOk = leftRuns.transitions >= 3 || rightRuns.transitions >= 3;
  if (!horizOk || !vertOk) return false;

  // Verify 2D phase flip: square tile (x, y) vs (x, y + tileSize) should invert class
  const tileSize = Math.max(
    topRuns.medianRun,
    botRuns.medianRun,
    leftRuns.medianRun,
    rightRuns.medianRun,
  );
  if (tileSize >= 2 && tileSize < Math.min(width, height) / 2) {
    let checked = 0;
    let inverted = 0;
    for (let x = 0; x < width; x += Math.max(1, Math.floor(tileSize / 2))) {
      const a = classifyAt(x, 0);
      const b = classifyAt(x, Math.min(height - 1, tileSize));
      if (a !== -1 && b !== -1) {
        checked++;
        if (a !== b) inverted++;
      }
    }
    if (checked >= 4 && inverted / checked >= 0.6) return true;
  }
  return topRuns.transitions >= 4 && leftRuns.transitions >= 4;
}

/**
 * Inspects decoded RGBA pixels before background removal to decide between
 * preserving native alpha, rejecting painted checkerboards/degenerate masks,
 * or running border-connected chroma key removal.
 */
export function inspectUiAssetAlpha(img: DecodedRgbaImage): UiAlphaInspection {
  const { width, height, rgba } = img;
  const total = Math.max(1, width * height);

  let transparentCount = 0;
  let semitransparentCount = 0;
  let opaqueCount = 0;
  for (let i = 0; i < total; i++) {
    const a = rgba[i * 4 + 3]!;
    if (a <= 8) transparentCount++;
    else if (a < 248) semitransparentCount++;
    else opaqueCount++;
  }

  const borderCoords: Array<{ x: number; y: number; edge: UiSkinEdgeName }> = [];
  for (let x = 0; x < width; x++) {
    borderCoords.push({ x, y: 0, edge: "top" });
    if (height > 1) borderCoords.push({ x, y: height - 1, edge: "bottom" });
  }
  for (let y = 1; y < height - 1; y++) {
    borderCoords.push({ x: 0, y, edge: "left" });
    if (width > 1) borderCoords.push({ x: width - 1, y, edge: "right" });
  }

  let borderTransparent = 0;
  const opaqueBorderPixels: Array<[number, number, number, UiSkinEdgeName]> = [];
  const edgeTotals: Record<UiSkinEdgeName, number> = { top: 0, right: 0, bottom: 0, left: 0 };
  const edgeOpaque: Record<UiSkinEdgeName, number> = { top: 0, right: 0, bottom: 0, left: 0 };

  for (const { x, y, edge } of borderCoords) {
    edgeTotals[edge]++;
    const o = pxOffset(width, x, y);
    const a = rgba[o + 3]!;
    if (a <= 8) {
      borderTransparent++;
    } else {
      edgeOpaque[edge]++;
      opaqueBorderPixels.push([rgba[o]!, rgba[o + 1]!, rgba[o + 2]!, edge]);
    }
  }

  const transparentBorderRatio = borderCoords.length > 0 ? borderTransparent / borderCoords.length : 0;
  const hasNativeAlpha = transparentCount > 0 || semitransparentCount > 0;
  const hasTransparentExteriorMargin = transparentBorderRatio >= 0.85;
  const checkerboardSuspected = !hasTransparentExteriorMargin && detectPaintedCheckerboard(img);

  // Estimate dominant border key color using quantized 8-step histogram buckets
  let detectedBorderKeyColor: readonly [number, number, number] | undefined;
  let borderColorUniformity = 0;
  const clippedSubjectEdges: UiSkinEdgeName[] = [];

  if (hasTransparentExteriorMargin) {
    for (const edge of ["top", "right", "bottom", "left"] as const) {
      if (edgeTotals[edge] > 0 && edgeOpaque[edge] / edgeTotals[edge] >= 0.25) {
        clippedSubjectEdges.push(edge);
      }
    }
  } else if (opaqueBorderPixels.length > 0) {
    const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
    for (const [r, g, b] of opaqueBorderPixels) {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const entry = buckets.get(key);
      if (entry) {
        entry.count++;
        entry.r += r;
        entry.g += g;
        entry.b += b;
      } else {
        buckets.set(key, { count: 1, r, g, b });
      }
    }
    let best: { count: number; r: number; g: number; b: number } | undefined;
    for (const entry of buckets.values()) {
      if (!best || entry.count > best.count) best = entry;
    }
    if (best) {
      const kr = Math.round(best.r / best.count);
      const kg = Math.round(best.g / best.count);
      const kb = Math.round(best.b / best.count);
      detectedBorderKeyColor = [kr, kg, kb];
      let matching = 0;
      const edgeNonKey: Record<UiSkinEdgeName, number> = { top: 0, right: 0, bottom: 0, left: 0 };
      for (const [r, g, b, edge] of opaqueBorderPixels) {
        if (colorDistMax(r, g, b, kr, kg, kb) <= 28) {
          matching++;
        } else {
          edgeNonKey[edge]++;
        }
      }
      borderColorUniformity = matching / Math.max(1, borderCoords.length);
      for (const edge of ["top", "right", "bottom", "left"] as const) {
        if (edgeTotals[edge] > 0 && edgeNonKey[edge] / edgeTotals[edge] >= 0.12) {
          clippedSubjectEdges.push(edge);
        }
      }
    }
  }

  return {
    width,
    height,
    hasNativeAlpha,
    hasTransparentExteriorMargin,
    transparentBorderRatio: Number(transparentBorderRatio.toFixed(4)),
    opaqueSubjectRatio: Number((opaqueCount / total).toFixed(4)),
    semitransparentRatio: Number((semitransparentCount / total).toFixed(4)),
    checkerboardSuspected,
    ...(detectedBorderKeyColor ? { detectedBorderKeyColor } : {}),
    borderColorUniformity: Number(borderColorUniformity.toFixed(4)),
    clippedSubjectEdges,
  };
}

/**
 * Fixes the alpha double-treatment bug:
 * 1. Decodes RGBA bytes and inspects native alpha BEFORE any chroma removal.
 * 2. Preserves native-alpha PNGs with clean transparent exterior margins verbatim (zero chroma keying!).
 * 3. Rejects painted checkerboards, empty/degenerate masks, non-uniform chroma backdrops, and clipped subjects.
 * 4. For valid opaque chroma backdrops, runs border-connected chroma key removal WITH conservative
 *    edge despill + speck cleanup + guard-margin trim enabled by default.
 */
export function prepareTransparentUiAsset(
  rawBytes: Uint8Array,
  opts: PrepareTransparentUiAssetOptions = {},
): PrepareTransparentUiAssetResult {
  let decoded: DecodedRgbaImage;
  try {
    decoded = decodeImageRgba(rawBytes);
  } catch (err) {
    return {
      ok: false,
      code: "DECODE_FAILED",
      reason: `Failed to decode UI image bytes: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const inspection = inspectUiAssetAlpha(decoded);
  if (inspection.checkerboardSuspected) {
    return {
      ok: false,
      code: "PAINTED_CHECKERBOARD_REJECTED",
      reason: "Image contains a painted transparency checkerboard instead of true alpha or a solid chroma backdrop.",
      inspection,
    };
  }

  const totalPixels = decoded.width * decoded.height;
  const visiblePixelsBefore = Math.round(
    totalPixels * (inspection.opaqueSubjectRatio + inspection.semitransparentRatio),
  );
  if (visiblePixelsBefore < Math.max(4, Math.floor(totalPixels * 0.002))) {
    return {
      ok: false,
      code: "DEGENERATE_EMPTY_MASK",
      reason: "Image alpha mask is empty or degenerate (no visible UI subject).",
      inspection,
    };
  }

  const guardMarginPx = Math.max(0, Math.min(32, Math.round(opts.guardMarginPx ?? 2)));

  // Native alpha path: preserve straight RGBA verbatim without running chroma keying!
  if (inspection.hasNativeAlpha && inspection.hasTransparentExteriorMargin) {
    if (opts.rejectClippedSubject !== false && inspection.clippedSubjectEdges.length > 0) {
      return {
        ok: false,
        code: "CLIPPED_SUBJECT_REJECTED",
        reason: `Native-alpha UI subject is clipped along edge(s): ${inspection.clippedSubjectEdges.join(", ")}.`,
        inspection,
      };
    }
    let outImg = decoded;
    let trimmedBox: { x: number; y: number; width: number; height: number } | undefined;
    if (opts.trimNativeAlpha) {
      const trimmed = trimTransparentRgba(decoded, guardMarginPx);
      outImg = trimmed.image;
      trimmedBox = trimmed.box;
    }
    const isInputPng =
      rawBytes.byteLength >= 8 && Buffer.from(rawBytes.subarray(0, 8)).equals(PNG_MAGIC);
    const pngBuffer =
      !opts.trimNativeAlpha && isInputPng
        ? Buffer.from(rawBytes)
        : encodePngRgba(outImg);
    return {
      ok: true,
      pngBuffer,
      image: outImg,
      sha256: sha256Hex(pngBuffer),
      alphaMode: "native-alpha",
      backgroundRemoved: false,
      preservedNativeAlpha: true,
      inspection,
      ...(trimmedBox ? { trimmedBox } : {}),
    };
  }

  // Opaque / chroma-backdrop path
  const keyColor = opts.keyColor
    ? opts.keyColor
    : inspection.detectedBorderKeyColor
      ? ([
          inspection.detectedBorderKeyColor[0],
          inspection.detectedBorderKeyColor[1],
          inspection.detectedBorderKeyColor[2],
        ] as [number, number, number])
      : undefined;

  if (
    opts.requireUniformChromaBackdrop !== false &&
    !opts.keyColor &&
    inspection.borderColorUniformity < 0.72
  ) {
    return {
      ok: false,
      code: "UNIFORM_CHROMA_REQUIRED",
      reason: `Backdrop border uniformity (${Math.round(inspection.borderColorUniformity * 100)}%) is too noisy for reliable UI chroma keying.`,
      inspection,
    };
  }

  if (opts.rejectClippedSubject !== false && inspection.clippedSubjectEdges.length > 0) {
    return {
      ok: false,
      code: "CLIPPED_SUBJECT_REJECTED",
      reason: `UI subject touches/clips across edge(s): ${inspection.clippedSubjectEdges.join(", ")}; regenerate with a clean margin.`,
      inspection,
    };
  }

  let keyed = removeBackgroundRgba(decoded, {
    tolerance: opts.tolerance ?? 28,
    feather: opts.feather ?? 6,
    ...(keyColor ? { keyColor } : {}),
    despill: opts.despill ?? true,
    removeInteriorHoles: opts.removeInteriorHoles ?? false,
  });

  if (opts.removeSpecks !== false) {
    keyed = removeIsolatedAlphaSpecksRgba(keyed, 3);
  }

  // Verify subject survived chroma removal
  let remainingVisible = 0;
  for (let i = 0; i < keyed.width * keyed.height; i++) {
    if (keyed.rgba[i * 4 + 3]! > 24) remainingVisible++;
  }
  if (remainingVisible < Math.max(4, Math.floor(totalPixels * 0.005))) {
    return {
      ok: false,
      code: "DEGENERATE_EMPTY_MASK",
      reason: "Chroma removal erased the subject (empty or degenerate mask).",
      inspection,
    };
  }

  let finalImg = keyed;
  let trimmedBox: { x: number; y: number; width: number; height: number } | undefined;
  if (opts.trimChroma !== false) {
    const trimmed = trimTransparentRgba(keyed, guardMarginPx);
    finalImg = trimmed.image;
    trimmedBox = trimmed.box;
  }

  const pngBuffer = encodePngRgba(finalImg);
  return {
    ok: true,
    pngBuffer,
    image: finalImg,
    sha256: sha256Hex(pngBuffer),
    alphaMode: "chroma-keyed",
    backgroundRemoved: true,
    preservedNativeAlpha: false,
    inspection,
    ...(trimmedBox ? { trimmedBox } : {}),
  };
}

/**
 * Computes the 9 source/destination draw rectangles for Canvas / Phaser / WebGL 9-slice rendering.
 */
export function computeNineSliceDrawRects(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  insets: UiSkinInsets,
  dpr = 1,
): NineSliceDrawRect[] {
  const safeDpr = Math.max(0.25, Number.isFinite(dpr) ? dpr : 1);
  const sL = Math.max(0, Math.min(srcW, Math.round(insets.left)));
  const sR = Math.max(0, Math.min(srcW - sL, Math.round(insets.right)));
  const sT = Math.max(0, Math.min(srcH, Math.round(insets.top)));
  const sB = Math.max(0, Math.min(srcH - sT, Math.round(insets.bottom)));
  const sCW = Math.max(0, srcW - sL - sR);
  const sCH = Math.max(0, srcH - sT - sB);

  const rawDL = sL / safeDpr;
  const rawDR = sR / safeDpr;
  const rawDT = sT / safeDpr;
  const rawDB = sB / safeDpr;

  const hScale = rawDL + rawDR > dstW && rawDL + rawDR > 0 ? dstW / (rawDL + rawDR) : 1;
  const vScale = rawDT + rawDB > dstH && rawDT + rawDB > 0 ? dstH / (rawDT + rawDB) : 1;

  const dL = rawDL * hScale;
  const dR = rawDR * hScale;
  const dT = rawDT * vScale;
  const dB = rawDB * vScale;
  const dCW = Math.max(0, dstW - dL - dR);
  const dCH = Math.max(0, dstH - dT - dB);

  const rects: NineSliceDrawRect[] = [
    { region: "top-left", sx: 0, sy: 0, sw: sL, sh: sT, dx: 0, dy: 0, dw: dL, dh: dT },
    { region: "top", sx: sL, sy: 0, sw: sCW, sh: sT, dx: dL, dy: 0, dw: dCW, dh: dT },
    { region: "top-right", sx: srcW - sR, sy: 0, sw: sR, sh: sT, dx: dstW - dR, dy: 0, dw: dR, dh: dT },
    { region: "left", sx: 0, sy: sT, sw: sL, sh: sCH, dx: 0, dy: dT, dw: dL, dh: dCH },
    { region: "center", sx: sL, sy: sT, sw: sCW, sh: sCH, dx: dL, dy: dT, dw: dCW, dh: dCH },
    { region: "right", sx: srcW - sR, sy: sT, sw: sR, sh: sCH, dx: dstW - dR, dy: dT, dw: dR, dh: dCH },
    { region: "bottom-left", sx: 0, sy: srcH - sB, sw: sL, sh: sB, dx: 0, dy: dstH - dB, dw: dL, dh: dB },
    { region: "bottom", sx: sL, sy: srcH - sB, sw: sCW, sh: sB, dx: dL, dy: dstH - dB, dw: dCW, dh: dB },
    { region: "bottom-right", sx: srcW - sR, sy: srcH - sB, sw: sR, sh: sB, dx: dstW - dR, dy: dstH - dB, dw: dR, dh: dB },
  ];
  return rects.filter((r) => r.sw > 0 && r.sh > 0 && r.dw > 0 && r.dh > 0);
}

/**
 * Renders a synthetic 9-slice resample into a new DecodedRgbaImage to verify stretch uniformity.
 */
function renderNineSliceSample(
  src: DecodedRgbaImage,
  dstW: number,
  dstH: number,
  insets: UiSkinInsets,
  edgeMode: UiSkinEdgeMode,
): DecodedRgbaImage {
  const out = new Uint8Array(dstW * dstH * 4);
  const rects = computeNineSliceDrawRects(src.width, src.height, dstW, dstH, insets, 1);

  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.dx));
    const y0 = Math.max(0, Math.floor(r.dy));
    const x1 = Math.min(dstW, Math.ceil(r.dx + r.dw));
    const y1 = Math.min(dstH, Math.ceil(r.dy + r.dh));
    const repeatX = (edgeMode === "repeat" || edgeMode === "round") && (r.region === "top" || r.region === "bottom");
    const repeatY = (edgeMode === "repeat" || edgeMode === "round") && (r.region === "left" || r.region === "right");

    for (let y = y0; y < y1; y++) {
      const ly = y - r.dy;
      const sy = repeatY
        ? r.sy + (Math.floor(ly) % Math.max(1, r.sh))
        : r.sy + Math.min(r.sh - 1, Math.max(0, Math.floor((ly / Math.max(1, r.dh)) * r.sh)));
      for (let x = x0; x < x1; x++) {
        const lx = x - r.dx;
        const sx = repeatX
          ? r.sx + (Math.floor(lx) % Math.max(1, r.sw))
          : r.sx + Math.min(r.sw - 1, Math.max(0, Math.floor((lx / Math.max(1, r.dw)) * r.sw)));
        const si = pxOffset(src.width, sx, sy);
        const di = pxOffset(dstW, x, y);
        out[di] = src.rgba[si]!;
        out[di + 1] = src.rgba[si + 1]!;
        out[di + 2] = src.rgba[si + 2]!;
        out[di + 3] = src.rgba[si + 3]!;
      }
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

function proposeNineSliceInsets(img: DecodedRgbaImage): UiSkinInsets {
  const { width, height, rgba } = img;
  const maxXInset = Math.max(4, Math.floor(width * 0.42));
  const maxYInset = Math.max(4, Math.floor(height * 0.42));
  const minInset = Math.max(3, Math.min(8, Math.floor(Math.min(width, height) * 0.08)));

  // Reference column in horizontal center & reference row in vertical center
  const midX = Math.floor(width / 2);
  const midY = Math.floor(height / 2);

  // Measure column stability along full height against central column
  const colDiffFromMid = new Float64Array(width);
  for (let x = 0; x < width; x++) {
    let diff = 0;
    for (let y = 0; y < height; y++) {
      diff += rgbaDist(rgba, pxOffset(width, x, y), pxOffset(width, midX, y));
    }
    colDiffFromMid[x] = diff / height;
  }

  // Measure row stability along full width against central row
  const rowDiffFromMid = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    let diff = 0;
    for (let x = 0; x < width; x++) {
      diff += rgbaDist(rgba, pxOffset(width, x, y), pxOffset(width, x, midY));
    }
    rowDiffFromMid[y] = diff / width;
  }

  // Also detect structural border thickness by scanning from outer edge until the quiet center begins
  const centerRefIdx = pxOffset(width, midX, midY);
  const scanEdgeBorderThickness = (
    steps: number,
    sampleIdx: (step: number) => number,
  ): number => {
    let enteredVisible = false;
    for (let s = 0; s < steps; s++) {
      const idx = sampleIdx(s);
      const a = rgba[idx + 3]!;
      if (a > 16) enteredVisible = true;
      if (enteredVisible && s >= 2 && rgbaDist(rgba, idx, centerRefIdx) <= 8) {
        return Math.max(minInset, s);
      }
    }
    return minInset;
  };

  const topBorderPx = scanEdgeBorderThickness(maxYInset, (y) => pxOffset(width, midX, y));
  const bottomBorderPx = scanEdgeBorderThickness(maxYInset, (d) => pxOffset(width, midX, height - 1 - d));
  const leftBorderPx = scanEdgeBorderThickness(maxXInset, (x) => pxOffset(width, x, midY));
  const rightBorderPx = scanEdgeBorderThickness(maxXInset, (d) => pxOffset(width, width - 1 - d, midY));

  const STABLE_TOL = 10;
  let left = Math.max(minInset, leftBorderPx);
  for (let x = left; x <= maxXInset; x++) {
    if (colDiffFromMid[x]! <= STABLE_TOL && colDiffFromMid[Math.min(width - 1, x + 1)]! <= STABLE_TOL) {
      left = x;
      break;
    }
    left = x;
  }

  let right = Math.max(minInset, rightBorderPx);
  for (let d = right; d <= maxXInset; d++) {
    const x = width - 1 - d;
    if (colDiffFromMid[x]! <= STABLE_TOL && colDiffFromMid[Math.max(0, x - 1)]! <= STABLE_TOL) {
      right = d;
      break;
    }
    right = d;
  }

  let top = Math.max(minInset, topBorderPx);
  for (let y = top; y <= maxYInset; y++) {
    if (rowDiffFromMid[y]! <= STABLE_TOL && rowDiffFromMid[Math.min(height - 1, y + 1)]! <= STABLE_TOL) {
      top = y;
      break;
    }
    top = y;
  }

  let bottom = Math.max(minInset, bottomBorderPx);
  for (let d = bottom; d <= maxYInset; d++) {
    const y = height - 1 - d;
    if (rowDiffFromMid[y]! <= STABLE_TOL && rowDiffFromMid[Math.max(0, y - 1)]! <= STABLE_TOL) {
      bottom = d;
      break;
    }
    bottom = d;
  }

  return {
    top: Math.min(maxYInset, Math.max(1, top)),
    right: Math.min(maxXInset, Math.max(1, right)),
    bottom: Math.min(maxYInset, Math.max(1, bottom)),
    left: Math.min(maxXInset, Math.max(1, left)),
  };
}

function measureHorizontalBandUniformity(
  img: DecodedRgbaImage,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): { meanStepDiff: number; maxSkewPx: number; periodicMatch: number } {
  const { width, rgba } = img;
  const spanW = x1 - x0;
  const spanH = y1 - y0;
  if (spanW < 3 || spanH < 1) return { meanStepDiff: 0, maxSkewPx: 0, periodicMatch: 0 };

  let stepSum = 0;
  let stepCount = 0;
  let minCentroid = Infinity;
  let maxCentroid = -Infinity;

  for (let x = x0; x < x1; x++) {
    let wSum = 0;
    let wySum = 0;
    for (let y = y0; y < y1; y++) {
      const idx = pxOffset(width, x, y);
      const weight = rgba[idx + 3]! / 255;
      if (weight > 0.05) {
        wSum += weight;
        wySum += weight * (y - y0);
      }
      if (x + 1 < x1) {
        stepSum += rgbaDist(rgba, idx, pxOffset(width, x + 1, y));
        stepCount++;
      }
    }
    if (wSum > 0.25) {
      const cy = wySum / wSum;
      if (cy < minCentroid) minCentroid = cy;
      if (cy > maxCentroid) maxCentroid = cy;
    }
  }

  const meanStepDiff = stepCount > 0 ? stepSum / stepCount : 0;
  const maxSkewPx = Number.isFinite(minCentroid) && Number.isFinite(maxCentroid) ? maxCentroid - minCentroid : 0;

  // Check if a clean repeating tile period exists (for repeat/round edge mode)
  let bestPeriodicMatch = 0;
  const maxPeriod = Math.min(20, Math.floor(spanW / 3));
  if (meanStepDiff > 8 && maxPeriod >= 2) {
    for (let p = 2; p <= maxPeriod; p++) {
      let diff = 0;
      let cnt = 0;
      for (let x = x0; x + p < x1; x++) {
        for (let y = y0; y < y1; y++) {
          diff += rgbaDist(rgba, pxOffset(width, x, y), pxOffset(width, x + p, y));
          cnt++;
        }
      }
      if (cnt > 0) {
        const score = Math.max(0, 1 - diff / cnt / 32);
        if (score > bestPeriodicMatch) bestPeriodicMatch = score;
      }
    }
  }

  return { meanStepDiff, maxSkewPx, periodicMatch: bestPeriodicMatch };
}

function measureVerticalBandUniformity(
  img: DecodedRgbaImage,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): { meanStepDiff: number; maxSkewPx: number; periodicMatch: number } {
  const { width, rgba } = img;
  const spanW = x1 - x0;
  const spanH = y1 - y0;
  if (spanH < 3 || spanW < 1) return { meanStepDiff: 0, maxSkewPx: 0, periodicMatch: 0 };

  let stepSum = 0;
  let stepCount = 0;
  let minCentroid = Infinity;
  let maxCentroid = -Infinity;

  for (let y = y0; y < y1; y++) {
    let wSum = 0;
    let wxSum = 0;
    for (let x = x0; x < x1; x++) {
      const idx = pxOffset(width, x, y);
      const weight = rgba[idx + 3]! / 255;
      if (weight > 0.05) {
        wSum += weight;
        wxSum += weight * (x - x0);
      }
      if (y + 1 < y1) {
        stepSum += rgbaDist(rgba, idx, pxOffset(width, x, y + 1));
        stepCount++;
      }
    }
    if (wSum > 0.25) {
      const cx = wxSum / wSum;
      if (cx < minCentroid) minCentroid = cx;
      if (cx > maxCentroid) maxCentroid = cx;
    }
  }

  const meanStepDiff = stepCount > 0 ? stepSum / stepCount : 0;
  const maxSkewPx = Number.isFinite(minCentroid) && Number.isFinite(maxCentroid) ? maxCentroid - minCentroid : 0;

  let bestPeriodicMatch = 0;
  const maxPeriod = Math.min(20, Math.floor(spanH / 3));
  if (meanStepDiff > 8 && maxPeriod >= 2) {
    for (let p = 2; p <= maxPeriod; p++) {
      let diff = 0;
      let cnt = 0;
      for (let y = y0; y + p < y1; y++) {
        for (let x = x0; x < x1; x++) {
          diff += rgbaDist(rgba, pxOffset(width, x, y), pxOffset(width, x, y + p));
          cnt++;
        }
      }
      if (cnt > 0) {
        const score = Math.max(0, 1 - diff / cnt / 32);
        if (score > bestPeriodicMatch) bestPeriodicMatch = score;
      }
    }
  }

  return { meanStepDiff, maxSkewPx, periodicMatch: bestPeriodicMatch };
}

/**
 * Automated 9-slice inset scanner and validator:
 * - Accepts explicit source-pixel insets or automatically proposes cuts beyond corner ornament.
 * - Rejects center crests/ornamental centers, skewed/perspective frames, poor corner joins, and
 *   stretch-axis distortion across narrow / nominal / 2x-wide / tall test renders.
 */
export function analyzeNineSliceFrame(
  img: DecodedRgbaImage,
  opts: AnalyzeNineSliceOptions = {},
): NineSliceAnalysisResult {
  const { width, height, rgba } = img;
  const reasons: UiNineSliceRejectReason[] = [];

  if (width < 16 || height < 16) {
    return {
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      contentPadding: { top: 0, right: 0, bottom: 0, left: 0 },
      edgeMode: "stretch",
      confidence: "ornament-only",
      reasons: ["IMAGE_TOO_SMALL"],
      stretchSamples: [],
      metrics: {
        centerWidth: 0,
        centerHeight: 0,
        centerVariance: 0,
        maxEdgeSkewPx: 0,
        maxCornerJoinDelta: 0,
        edgeStretchVariance: 0,
      },
    };
  }

  const proposed = opts.insets
    ? {
        top: Math.max(0, Math.round(opts.insets.top)),
        right: Math.max(0, Math.round(opts.insets.right)),
        bottom: Math.max(0, Math.round(opts.insets.bottom)),
        left: Math.max(0, Math.round(opts.insets.left)),
      }
    : proposeNineSliceInsets(img);

  const centerWidth = width - proposed.left - proposed.right;
  const centerHeight = height - proposed.top - proposed.bottom;
  const minCenterW = Math.max(4, Math.floor(width * 0.12));
  const minCenterH = Math.max(4, Math.floor(height * 0.12));

  if (centerWidth < minCenterW || centerHeight < minCenterH) {
    reasons.push("NON_POSITIVE_CENTER");
  }

  // Content padding clears border stroke plus subtle inner gutter
  const contentPadding: UiSkinContentPadding = {
    top: Math.max(4, Math.min(proposed.top, Math.round(proposed.top * 0.75) + 2)),
    right: Math.max(4, Math.min(proposed.right, Math.round(proposed.right * 0.75) + 2)),
    bottom: Math.max(4, Math.min(proposed.bottom, Math.round(proposed.bottom * 0.75) + 2)),
    left: Math.max(4, Math.min(proposed.left, Math.round(proposed.left * 0.75) + 2)),
  };

  if (
    width - contentPadding.left - contentPadding.right < 4 ||
    height - contentPadding.top - contentPadding.bottom < 4
  ) {
    reasons.push("INSUFFICIENT_CONTENT_PADDING");
  }

  // 1. Center quietness check (reject center crests, baked logos, or ornamental medallions)
  let centerVariance = 0;
  let outlierCount = 0;
  let centerPixels = 0;
  if (centerWidth > 0 && centerHeight > 0) {
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumA = 0;
    const x0 = proposed.left;
    const x1 = width - proposed.right;
    const y0 = proposed.top;
    const y1 = height - proposed.bottom;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = pxOffset(width, x, y);
        sumR += rgba[o]!;
        sumG += rgba[o + 1]!;
        sumB += rgba[o + 2]!;
        sumA += rgba[o + 3]!;
        centerPixels++;
      }
    }
    const meanR = sumR / Math.max(1, centerPixels);
    const meanG = sumG / Math.max(1, centerPixels);
    const meanB = sumB / Math.max(1, centerPixels);
    const meanA = sumA / Math.max(1, centerPixels);
    let sqDistSum = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = pxOffset(width, x, y);
        const dr = rgba[o]! - meanR;
        const dg = rgba[o + 1]! - meanG;
        const db = rgba[o + 2]! - meanB;
        const da = rgba[o + 3]! - meanA;
        const dist = (Math.abs(dr) + Math.abs(dg) + Math.abs(db) + Math.abs(da)) / 4;
        sqDistSum += dist * dist;
        if (dist > 34) outlierCount++;
      }
    }
    centerVariance = Math.sqrt(sqDistSum / Math.max(1, centerPixels));
    const outlierRatio = outlierCount / Math.max(1, centerPixels);
    if (centerVariance > 22 || outlierRatio > 0.08) {
      reasons.push("CENTER_ORNAMENT_DETECTED");
    }
  }

  // 2. Edge band uniformity, skew & periodicity
  const topBand = measureHorizontalBandUniformity(img, proposed.left, width - proposed.right, 0, proposed.top);
  const bottomBand = measureHorizontalBandUniformity(
    img,
    proposed.left,
    width - proposed.right,
    height - proposed.bottom,
    height,
  );
  const leftBand = measureVerticalBandUniformity(img, 0, proposed.left, proposed.top, height - proposed.bottom);
  const rightBand = measureVerticalBandUniformity(
    img,
    width - proposed.right,
    width,
    proposed.top,
    height - proposed.bottom,
  );

  const maxEdgeSkewPx = Math.max(topBand.maxSkewPx, bottomBand.maxSkewPx, leftBand.maxSkewPx, rightBand.maxSkewPx);
  const skewLimit = Math.max(2.2, Math.min(proposed.top, proposed.bottom, proposed.left, proposed.right) * 0.14);
  if (maxEdgeSkewPx > skewLimit) {
    reasons.push("SKEWED_FRAME_DETECTED");
  }

  const edgeStretchVariance = Math.max(
    topBand.meanStepDiff,
    bottomBand.meanStepDiff,
    leftBand.meanStepDiff,
    rightBand.meanStepDiff,
  );
  const bestPeriodic = Math.min(
    topBand.periodicMatch > 0 ? topBand.periodicMatch : 1,
    bottomBand.periodicMatch > 0 ? bottomBand.periodicMatch : 1,
    leftBand.periodicMatch > 0 ? leftBand.periodicMatch : 1,
    rightBand.periodicMatch > 0 ? rightBand.periodicMatch : 1,
  );
  const hasPeriodicEdges =
    edgeStretchVariance > 10 &&
    Math.max(topBand.periodicMatch, bottomBand.periodicMatch, leftBand.periodicMatch, rightBand.periodicMatch) >= 0.82 &&
    bestPeriodic >= 0.72;

  const edgeMode: UiSkinEdgeMode = opts.edgeMode ?? (hasPeriodicEdges ? "round" : "stretch");

  if (edgeStretchVariance > 12 && !hasPeriodicEdges) {
    reasons.push("STRETCH_DISTORTION_DETECTED");
  }

  // 3. Corner-to-edge join continuity check
  const joinDeltas: number[] = [];
  if (proposed.left > 0 && proposed.left < width && proposed.top > 0) {
    let sum = 0;
    for (let y = 0; y < proposed.top; y++) {
      sum += rgbaDist(rgba, pxOffset(width, proposed.left - 1, y), pxOffset(width, proposed.left, y));
    }
    joinDeltas.push(sum / proposed.top);
  }
  if (proposed.right > 0 && width - proposed.right - 1 >= 0 && proposed.top > 0) {
    let sum = 0;
    for (let y = 0; y < proposed.top; y++) {
      sum += rgbaDist(
        rgba,
        pxOffset(width, width - proposed.right - 1, y),
        pxOffset(width, width - proposed.right, y),
      );
    }
    joinDeltas.push(sum / proposed.top);
  }
  if (proposed.top > 0 && proposed.top < height && proposed.left > 0) {
    let sum = 0;
    for (let x = 0; x < proposed.left; x++) {
      sum += rgbaDist(rgba, pxOffset(width, x, proposed.top - 1), pxOffset(width, x, proposed.top));
    }
    joinDeltas.push(sum / proposed.left);
  }
  if (proposed.bottom > 0 && height - proposed.bottom - 1 >= 0 && proposed.left > 0) {
    let sum = 0;
    for (let x = 0; x < proposed.left; x++) {
      sum += rgbaDist(
        rgba,
        pxOffset(width, x, height - proposed.bottom - 1),
        pxOffset(width, x, height - proposed.bottom),
      );
    }
    joinDeltas.push(sum / proposed.left);
  }
  const maxCornerJoinDelta = joinDeltas.length > 0 ? Math.max(...joinDeltas) : 0;
  if (maxCornerJoinDelta > 72) {
    reasons.push("CORNER_EDGE_JOIN_MISMATCH");
  }

  // 4. Simulated stretch checks at narrow, nominal, 2x-wide, and tall dimensions
  const stretchSamples: NineSliceStretchSampleMetric[] = [];
  if (centerWidth > 0 && centerHeight > 0) {
    const targets: Array<{ variant: NineSliceStretchSampleMetric["variant"]; w: number; h: number }> = [
      { variant: "narrow", w: Math.max(proposed.left + proposed.right + 4, Math.round(width * 0.65)), h: height },
      { variant: "nominal", w: width, h: height },
      { variant: "wide2x", w: Math.min(2048, width * 2), h: height },
      { variant: "tall", w: width, h: Math.min(2048, Math.round(height * 1.8)) },
    ];
    for (const t of targets) {
      const rendered = renderNineSliceSample(img, t.w, t.h, proposed, edgeMode);
      const tTop = measureHorizontalBandUniformity(rendered, proposed.left, t.w - proposed.right, 0, proposed.top);
      const tLeft = measureVerticalBandUniformity(rendered, 0, proposed.left, proposed.top, t.h - proposed.bottom);
      const worstStep = Math.max(tTop.meanStepDiff, tLeft.meanStepDiff);
      const worstSkew = Math.max(tTop.maxSkewPx, tLeft.maxSkewPx);
      const uniformityScore = Number(Math.max(0, Math.min(1, 1 - worstStep / 48)).toFixed(3));
      const samplePassed =
        (worstStep <= 12 || (edgeMode !== "stretch" && Math.max(tTop.periodicMatch, tLeft.periodicMatch) >= 0.72)) &&
        worstSkew <= skewLimit + 0.5;
      stretchSamples.push({
        variant: t.variant,
        targetWidth: t.w,
        targetHeight: t.h,
        edgeUniformityScore: uniformityScore,
        passed: samplePassed,
      });
    }
    if (stretchSamples.some((s) => !s.passed) && !reasons.includes("STRETCH_DISTORTION_DETECTED")) {
      reasons.push("STRETCH_DISTORTION_DETECTED");
    }
  }

  const confidence: UiSkinConfidence = reasons.length === 0 ? "validated" : "ornament-only";
  return {
    insets: proposed,
    contentPadding,
    edgeMode,
    confidence,
    reasons,
    stretchSamples,
    metrics: {
      centerWidth,
      centerHeight,
      centerVariance: Number(centerVariance.toFixed(2)),
      maxEdgeSkewPx: Number(maxEdgeSkewPx.toFixed(2)),
      maxCornerJoinDelta: Number(maxCornerJoinDelta.toFixed(2)),
      edgeStretchVariance: Number(edgeStretchVariance.toFixed(2)),
    },
  };
}

export interface BuildUiSkinDescriptorOptions extends AnalyzeNineSliceOptions {
  readonly role: UiSkinAssetRole;
  readonly path: string;
  readonly dpr?: number;
  readonly alphaMode?: UiSkinAlphaMode;
  readonly sha256?: string;
}

/**
 * Produces a validated `UiSkinDescriptor` manifest entry for a decoded UI art asset.
 * For `frame` and `button` roles, runs full automated 9-slice scanning and stretch validation;
 * for `emblem` and `icon` roles, records fixed ornament bounds cleanly.
 */
export function buildUiSkinDescriptor(
  img: DecodedRgbaImage,
  opts: BuildUiSkinDescriptorOptions,
): { readonly descriptor: UiSkinDescriptor; readonly analysis?: NineSliceAnalysisResult } {
  const sha = opts.sha256 ?? sha256Hex(encodePngRgba(img));
  const dpr = Math.max(1, Math.min(4, Number.isFinite(opts.dpr) ? Number(opts.dpr) : 1));
  const alphaMode: UiSkinAlphaMode = opts.alphaMode ?? "native-alpha";

  if (opts.role === "emblem" || opts.role === "icon") {
    return {
      descriptor: {
        schemaVersion: 1,
        role: opts.role,
        path: opts.path,
        sha256: sha,
        width: img.width,
        height: img.height,
        dpr,
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
        contentPadding: { top: 0, right: 0, bottom: 0, left: 0 },
        edgeMode: "stretch",
        confidence: "ornament-only",
        alphaMode,
      },
    };
  }

  const analysis = analyzeNineSliceFrame(img, opts);
  const warnings =
    analysis.reasons.length > 0
      ? analysis.reasons.map((r) => `9-slice fallback (${r}): mount as fixed-size ornament or regenerate clean front-on frame.`)
      : undefined;

  return {
    descriptor: {
      schemaVersion: 1,
      role: opts.role,
      path: opts.path,
      sha256: sha,
      width: img.width,
      height: img.height,
      dpr,
      insets: analysis.insets,
      contentPadding: analysis.contentPadding,
      edgeMode: analysis.edgeMode,
      confidence: analysis.confidence,
      alphaMode,
      ...(warnings ? { warnings } : {}),
    },
    analysis,
  };
}
