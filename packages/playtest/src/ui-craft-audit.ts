import type {
  UiCraftFinding,
  UiCraftFrame,
  UiCraftProfile,
  UiCraftReport,
  UiCraftViewportReport,
  ViewportId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { decodeStandardPngRgba } from "./png.js";
import { computeRectUnionArea, type CssRectTuple } from "./ui-layout-audit.js";

/**
 * Deterministic Aesthetic & Rig Craft Redline Auditor (Item 67):
 * Evaluates 5 verifiable, non-subjective craft checks for opt-in `fighting-ui-v1`
 * (and non-blocking `advisory` mode for other HUDs):
 *   1. `GAME_CONTROL_EMOJI`
 *   2. `GENERIC_PRIMARY_CHROME`
 *   3. `TITLE_FIGHTER_OCCLUSION` (> 35% opaque overlay over visible fighter)
 *   4. `FIGHTER_HUD_RESPONSE_MISSING` (opposing HP + real contrasting delayed drain trail in DOM + pixels)
 *   5. `HUMANOID_ACTION_UNRIGGED` (moving static statue / `procedural-root` on required humanoid actor)
 */

export interface UiCraftTextSample {
  readonly target: string;
  readonly text: string;
  readonly source: "control-text" | "hud-badge" | "pseudo-content" | "svg-text";
  readonly ariaOnly?: boolean;
  readonly visuallyHidden?: boolean;
  readonly playerSuppliedName?: boolean;
  readonly hasSvgPathIcon?: boolean;
}

export interface UiCraftPrimaryControlSample {
  readonly target: string;
  readonly backgroundColor: string;
  readonly backgroundImage?: string;
  readonly borderRadius?: string;
  readonly borderWidthPx?: number;
  readonly borderColor?: string;
  readonly borderImageSource?: string;
  readonly clipPath?: string;
  readonly hasSvgPathIcon?: boolean;
  readonly solidFillRatio?: number;
  readonly hasCustomTypographyTreatment?: boolean;
  readonly hasNativeChrome?: boolean;
  readonly rectCss?: CssRectTuple;
  readonly labelRectsCss?: readonly CssRectTuple[];
}

export interface UiCraftFighterProjection {
  readonly actorId: string;
  readonly rectCss: CssRectTuple;
  readonly visible?: boolean;
}

export interface UiCraftOverlaySurface {
  readonly target: string;
  readonly rectCss: CssRectTuple;
  readonly opacity?: number;
  readonly isTransparentWrapper?: boolean;
  readonly isLetterbox?: boolean;
}

export interface UiCraftTitleOcclusionInput {
  readonly viewportId: ViewportId;
  readonly fighters: readonly UiCraftFighterProjection[];
  readonly opaqueOverlays: readonly UiCraftOverlaySurface[];
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly compositedPng?: Buffer;
  readonly worldOnlyPng?: Buffer;
  readonly cssSize?: readonly [number, number];
}

export interface UiCraftHpFrameSample {
  readonly tick: number;
  readonly currentWidthRatio: number;
  readonly trailWidthRatio: number;
  readonly pngBytes?: Buffer;
  readonly hpBarRectPx?: CssRectTuple;
  readonly measuredTrailPixelContrast?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly fillFromRight?: boolean;
}

export interface UiCraftFighterHudTrace {
  readonly viewportId: ViewportId;
  readonly hasOpposingHpBars: boolean;
  readonly hasOpposingPortraits: boolean;
  readonly beforeHit: UiCraftHpFrameSample;
  readonly holdFrame: UiCraftHpFrameSample;
  readonly settledFrame: UiCraftHpFrameSample;
  readonly isCanvasNativeHud?: boolean;
}

export interface UiCraftActorRigDiagnostic {
  readonly actorId: string;
  readonly role: "fighter" | "hero" | "humanoid" | "prop" | "vehicle";
  readonly required: boolean;
  readonly hasSkinBinding: boolean;
  readonly jointCount?: number;
  readonly activeSource: "clip" | "ik" | "procedural-root" | "static" | (string & {});
  readonly simplifiedMotion?: boolean;
  readonly maxBoneRotationDeltaDeg?: number;
  readonly wristVsRootDisplacementMeters?: number;
  readonly maxSkinnedVertexDisplacementRatio?: number;
  readonly missingOptionalClips?: readonly string[];
}

export interface UiCraftViewportInput {
  readonly viewportId: ViewportId;
  readonly phase?: string;
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly textSamples?: readonly UiCraftTextSample[];
  readonly primaryControls?: readonly UiCraftPrimaryControlSample[];
  readonly titleOcclusion?: UiCraftTitleOcclusionInput;
  readonly fighterHudTrace?: UiCraftFighterHudTrace;
  readonly actorRigDiagnostics?: readonly UiCraftActorRigDiagnostic[];
  readonly rigRequired?: boolean;
  readonly frames?: readonly UiCraftFrame[];
}

export interface EvaluateUiCraftAuditInput {
  readonly profile: UiCraftProfile;
  readonly viewports: readonly UiCraftViewportInput[];
  readonly requiredViewports?: readonly ViewportId[];
  readonly artifactDigestHex?: string;
}

const DEFAULT_BLUES: ReadonlyArray<readonly [number, number, number]> = [
  [37, 99, 235],
  [59, 130, 246],
];

const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const REGIONAL_INDICATOR_PAIR_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const KEYCAP_RE = /[0-9#*]\uFE0F?\u20E3/u;
const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(text)].map((s) => s.segment);
  }
  return [...text];
}

export function isEmojiPresentationGrapheme(grapheme: string): boolean {
  if (!grapheme) return false;
  if (grapheme.includes("\uFE0E")) return false;
  if (EMOJI_PRESENTATION_RE.test(grapheme)) return true;
  if (REGIONAL_INDICATOR_PAIR_RE.test(grapheme)) return true;
  if (KEYCAP_RE.test(grapheme)) return true;
  if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) && (grapheme.includes("\uFE0F") || grapheme.includes("\u200D"))) {
    return true;
  }
  return false;
}

export function extractEmojiGraphemes(text: string): string[] {
  const found: string[] = [];
  for (const g of splitGraphemes(text)) {
    if (isEmojiPresentationGrapheme(g)) found.push(g);
  }
  return found;
}

export function parseCssRgbColor(raw: string): readonly [number, number, number, number] | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent" || trimmed === "none") return null;

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3) {
      return [
        parseInt(h[0]! + h[0]!, 16),
        parseInt(h[1]! + h[1]!, 16),
        parseInt(h[2]! + h[2]!, 16),
        1,
      ];
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a];
  }

  const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(trimmed);
  if (rgb) {
    const r = Math.max(0, Math.min(255, Number(rgb[1])));
    const g = Math.max(0, Math.min(255, Number(rgb[2])));
    const b = Math.max(0, Math.min(255, Number(rgb[3])));
    let a = 1;
    if (rgb[4]) {
      a = rgb[4].endsWith("%") ? Number(rgb[4].slice(0, -1)) / 100 : Number(rgb[4]);
    }
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return [r, g, b, Math.max(0, Math.min(1, a))];
  }
  return null;
}

function extractGradientRgbColors(bgImage: string | undefined): Array<readonly [number, number, number, number]> {
  if (!bgImage || bgImage === "none") return [];
  const matches = bgImage.match(/rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}/g) ?? [];
  const out: Array<readonly [number, number, number, number]> = [];
  for (const m of matches) {
    const parsed = parseCssRgbColor(m);
    if (parsed && parsed[3] > 0.05) out.push(parsed);
  }
  return out;
}

function minDistanceToDefaultBlue(rgb: readonly [number, number, number]): number {
  let best = Infinity;
  for (const [br, bg, bb] of DEFAULT_BLUES) {
    const d = Math.max(Math.abs(rgb[0] - br), Math.abs(rgb[1] - bg), Math.abs(rgb[2] - bb));
    if (d < best) best = d;
  }
  return best;
}

export function evaluateGameControlEmojis(
  viewportId: ViewportId,
  phase: string,
  samples: readonly UiCraftTextSample[],
  severity: "blocking" | "advisory",
  meta?: { tick?: number; screenshotRef?: string; screenshotSha256Hex?: string },
): UiCraftFinding[] {
  const findings: UiCraftFinding[] = [];
  for (const sample of samples) {
    if (sample.ariaOnly || sample.visuallyHidden || sample.playerSuppliedName) continue;
    const emojis = extractEmojiGraphemes(sample.text);
    if (emojis.length === 0) continue;
    findings.push({
      code: "GAME_CONTROL_EMOJI",
      severity,
      confidence: "confirmed",
      viewportId,
      phase,
      target: sample.target.slice(0, 80),
      message: `Control/HUD "${sample.target}" renders emoji presentation glyph(s) [${emojis.slice(0, 4).join(" ")}] in ${sample.source}; replace with original inline SVG path icons.`,
      measuredValue: emojis.length,
      threshold: 0,
      ...(meta?.tick !== undefined ? { tick: meta.tick } : {}),
      ...(meta?.screenshotRef ? { screenshotRef: meta.screenshotRef } : {}),
      ...(meta?.screenshotSha256Hex ? { screenshotSha256Hex: meta.screenshotSha256Hex } : {}),
    });
  }
  return findings;
}

export function evaluateGenericPrimaryChrome(
  viewportId: ViewportId,
  phase: string,
  controls: readonly UiCraftPrimaryControlSample[],
  severity: "blocking" | "advisory",
  meta?: { tick?: number; screenshotRef?: string; screenshotSha256Hex?: string },
): UiCraftFinding[] {
  const findings: UiCraftFinding[] = [];
  for (const ctrl of controls) {
    const bg = parseCssRgbColor(ctrl.backgroundColor);
    const gradientColors = extractGradientRgbColors(ctrl.backgroundImage);
    const candidateColors: Array<readonly [number, number, number]> = [];
    if (bg && bg[3] > 0.1) candidateColors.push([bg[0], bg[1], bg[2]]);
    for (const gc of gradientColors) candidateColors.push([gc[0], gc[1], gc[2]]);
    if (candidateColors.length === 0 && !ctrl.hasNativeChrome) continue;

    const minBlueDist = Math.min(...candidateColors.map((c) => minDistanceToDefaultBlue(c)));
    const nearDefaultBlue = minBlueDist <= 12;
    const solidFillRatio = ctrl.solidFillRatio ?? 1;

    const hasClipCraft = Boolean(ctrl.clipPath && ctrl.clipPath !== "none");
    const hasSkinBorder = Boolean(ctrl.borderImageSource && ctrl.borderImageSource !== "none");
    const borderRgb = ctrl.borderColor ? parseCssRgbColor(ctrl.borderColor) : null;
    const hasDistinctEdge =
      !ctrl.hasNativeChrome && (ctrl.borderWidthPx ?? 0) >= 2 &&
      Boolean(borderRgb && borderRgb[3] >= 0.45 && minDistanceToDefaultBlue([borderRgb[0], borderRgb[1], borderRgb[2]]) > 24);
    const hasAuthoredTreatment =
      hasClipCraft ||
      hasSkinBorder ||
      hasDistinctEdge ||
      ctrl.hasSvgPathIcon === true ||
      ctrl.hasCustomTypographyTreatment === true;

    if ((ctrl.hasNativeChrome || (nearDefaultBlue && solidFillRatio >= 0.9)) && !hasAuthoredTreatment) {
      findings.push({
        code: "GENERIC_PRIMARY_CHROME",
        severity,
        confidence: "confirmed",
        viewportId,
        phase,
        target: ctrl.target.slice(0, 80),
        message: `Primary action "${ctrl.target.slice(0, 80)}" uses ${ctrl.hasNativeChrome ? "native default" : "generic baseline blue"} chrome without visible shape, edge, skin, or icon treatment.`,
        ...(Number.isFinite(minBlueDist) ? { measuredValue: minBlueDist } : {}),
        threshold: 12,
        ...(meta?.tick !== undefined ? { tick: meta.tick } : {}),
        ...(meta?.screenshotRef ? { screenshotRef: meta.screenshotRef } : {}),
        ...(meta?.screenshotSha256Hex ? { screenshotSha256Hex: meta.screenshotSha256Hex } : {}),
      });
    }
  }
  return findings;
}

function intersectRects(a: CssRectTuple, b: CssRectTuple): CssRectTuple | null {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  if (x1 <= x0 || y1 <= y0) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

export function evaluateTitleFighterOcclusion(
  input: UiCraftTitleOcclusionInput,
  severity: "blocking" | "advisory",
): { readonly status: "measured" | "missing"; readonly findings: UiCraftFinding[]; readonly worstCoverageRatio: number } {
  const visibleFighters = input.fighters.filter(
    (f) => f.visible !== false && f.rectCss[2] >= 4 && f.rectCss[3] >= 4,
  );
  if (visibleFighters.length === 0) {
    return { status: "missing", findings: [], worstCoverageRatio: 0 };
  }

  const opaqueOverlays = input.opaqueOverlays.filter(
    (o) =>
      o.isTransparentWrapper !== true &&
      o.isLetterbox !== true &&
      (o.opacity ?? 1) >= 0.8 &&
      o.rectCss[2] >= 2 &&
      o.rectCss[3] >= 2,
  );

  let worstFighter: UiCraftFighterProjection | null = null;
  let worstCoverage = 0;
  const titlePair = input.compositedPng && input.worldOnlyPng && input.cssSize
    ? matchingPngPair(input.compositedPng, input.worldOnlyPng)
    : undefined;
  if ((input.compositedPng || input.worldOnlyPng) && !titlePair) return { status: "missing", findings: [], worstCoverageRatio: 0 };

  for (const fighter of visibleFighters) {
    const fighterArea = fighter.rectCss[2] * fighter.rectCss[3];
    if (fighterArea <= 0) continue;
    const clipped: CssRectTuple[] = [];
    for (const ov of opaqueOverlays) {
      const inter = intersectRects(fighter.rectCss, ov.rectCss);
      if (inter) clipped.push(inter);
    }
    const unionArea = computeRectUnionArea(clipped);
    const ratio = titlePair && input.cssSize
      ? paintedFighterCoverage(titlePair, input.cssSize, fighter.rectCss, clipped)
      : Math.min(1, unionArea / fighterArea);
    if (ratio > worstCoverage) {
      worstCoverage = ratio;
      worstFighter = fighter;
    }
  }

  const findings: UiCraftFinding[] = [];
  if (worstFighter && worstCoverage > 0.35) {
    findings.push({
      code: "TITLE_FIGHTER_OCCLUSION",
      severity,
      confidence: "confirmed",
      viewportId: input.viewportId,
      phase: "menu",
      target: worstFighter.actorId.slice(0, 80),
      message: `Title overlay occludes ${(worstCoverage * 100).toFixed(1)}% of visible fighter "${worstFighter.actorId}" (limit 35%). Move title/Start off the fighter silhouette.`,
      measuredValue: Number(worstCoverage.toFixed(4)),
      threshold: 0.35,
      ...(input.tick !== undefined ? { tick: input.tick } : {}),
      ...(input.screenshotRef ? { screenshotRef: input.screenshotRef } : {}),
      ...(input.screenshotSha256Hex ? { screenshotSha256Hex: input.screenshotSha256Hex } : {}),
    });
  }

  return {
    status: "measured",
    findings,
    worstCoverageRatio: Number(worstCoverage.toFixed(4)),
  };
}

function matchingPngPair(a: Buffer, b: Buffer) {
  try {
    const first = decodeStandardPngRgba(a);
    const second = decodeStandardPngRgba(b);
    if (first.width === second.width && first.height === second.height) return [first, second] as const;
  } catch {
    // Malformed screenshot evidence cannot confirm a finding or a pass.
  }
  return undefined;
}

function paintedFighterCoverage(
  [composed, world]: NonNullable<ReturnType<typeof matchingPngPair>>,
  cssSize: readonly [number, number],
  rect: CssRectTuple,
  masks: readonly CssRectTuple[],
): number {
  const stride = Math.max(1, Math.floor(Math.max(rect[2], rect[3]) / 72));
  let changed = 0;
  let total = 0;
  for (let y = rect[1] + stride / 2; y < rect[1] + rect[3]; y += stride) {
    for (let x = rect[0] + stride / 2; x < rect[0] + rect[2]; x += stride) {
      const px = Math.floor(x * composed.width / cssSize[0]);
      const py = Math.floor(y * composed.height / cssSize[1]);
      if (px < 0 || py < 0 || px >= composed.width || py >= composed.height) continue;
      total++;
      if (!masks.some(([mx, my, mw, mh]) => x >= mx && x < mx + mw && y >= my && y < my + mh)) continue;
      const i = py * composed.width + px;
      const offset = i * composed.channels;
      const rawOffset = i * world.channels;
      const delta = Math.max(...[0, 1, 2].map((c) => Math.abs(composed.pixels[offset + c]! - world.pixels[rawOffset + c]!)));
      if (delta >= 12) changed++;
    }
  }
  return total ? changed / total : 0;
}

function hasPaintedDamageTrail(trace: UiCraftFighterHudTrace): boolean {
  const { beforeHit, holdFrame, settledFrame } = trace;
  const samples = [beforeHit, holdFrame, settledFrame];
  const roi = holdFrame.hpBarRectPx;
  if (!roi || !samples.every((sample) => sample.pngBytes &&
    (!sample.screenshotSha256Hex || sha256Hex(sample.pngBytes) === sample.screenshotSha256Hex) &&
    sample.hpBarRectPx?.every((value, index) => Math.abs(value - roi[index]!) <= 1))) return false;
  const pair = matchingPngPair(beforeHit.pngBytes!, holdFrame.pngBytes!);
  const lastPair = matchingPngPair(holdFrame.pngBytes!, settledFrame.pngBytes!);
  if (!pair || !lastPair) return false;
  const [first, hold] = pair;
  const settled = lastPair[1];
  const [x, y, width, height] = roi;
  if (width < 12 || height < 3 || x < 0 || y < 0 || x + width > first.width || y + height > first.height) return false;
  const trailStart = holdFrame.currentWidthRatio;
  const trailEnd = Math.min(holdFrame.trailWidthRatio, beforeHit.currentWidthRatio);
  if ((trailEnd - trailStart) * width < 2 || Math.abs(settledFrame.currentWidthRatio - trailStart) > 0.03) return false;

  function colorAt(png: typeof first, ratio: number, row: number) {
    const column = holdFrame.fillFromRight ? 1 - ratio : ratio;
    const offset = (Math.floor(y + row * height) * png.width + Math.floor(x + column * width)) * png.channels;
    return [png.pixels[offset]!, png.pixels[offset + 1]!, png.pixels[offset + 2]!];
  }
  const distance = (a: number[], b: number[]) => Math.max(...a.map((value, c) => Math.abs(value - b[c]!)));
  let confirmed = 0;
  for (const row of [0.35, 0.5, 0.65]) {
    for (const part of [0.25, 0.5, 0.75]) {
      const ratio = trailStart + (trailEnd - trailStart) * part;
      const trail = colorAt(hold, ratio, row);
      const changesAtHit = distance(colorAt(first, ratio, row), trail) >= 18;
      const drainsAfterHold = distance(colorAt(settled, ratio, row), trail) >= 18;
      const fillRatio = trailStart * 0.5;
      const liveFill = colorAt(hold, fillRatio, row);
      const stableFill = trailStart < 0.04 || (distance(liveFill, colorAt(settled, fillRatio, row)) < 18 &&
        distance(liveFill, trail) >= 18);
      if (changesAtHit && drainsAfterHold && stableFill) confirmed++;
    }
  }
  return confirmed >= 6;
}

export function evaluateFighterHudResponse(
  trace: UiCraftFighterHudTrace,
  severity: "blocking" | "advisory",
): UiCraftFinding[] {
  const findings: UiCraftFinding[] = [];
  const push = (reason: string, measuredValue?: number, threshold?: number) => {
    findings.push({
      code: "FIGHTER_HUD_RESPONSE_MISSING",
      severity,
      confidence: "confirmed",
      viewportId: trace.viewportId,
      phase: "playing",
      target: "fighter-hud-vitality",
      message: reason,
      ...(measuredValue !== undefined ? { measuredValue } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      tick: trace.holdFrame.tick,
      ...(trace.holdFrame.screenshotRef ? { screenshotRef: trace.holdFrame.screenshotRef } : {}),
      ...(trace.holdFrame.screenshotSha256Hex ? { screenshotSha256Hex: trace.holdFrame.screenshotSha256Hex } : {}),
    });
  };

  if (!trace.hasOpposingHpBars || !trace.hasOpposingPortraits) {
    push(
      `Fighting HUD missing required opposing roles (hpBars=${trace.hasOpposingHpBars}, portraits=${trace.hasOpposingPortraits}).`,
    );
    return findings;
  }

  const { beforeHit, holdFrame, settledFrame } = trace;
  if (!(holdFrame.tick > beforeHit.tick && settledFrame.tick > holdFrame.tick)) {
    push("Fighter HUD damage trace ticks are not strictly increasing (beforeHit < holdFrame < settledFrame).");
    return findings;
  }

  const hpDrop = beforeHit.currentWidthRatio - holdFrame.currentWidthRatio;
  if (hpDrop < 0.02) {
    push(
      `Live HP fill failed to drop visibly on confirmed hit (delta=${(hpDrop * 100).toFixed(1)}%).`,
      Number(hpDrop.toFixed(4)),
      0.02,
    );
    return findings;
  }

  const trailLag = holdFrame.trailWidthRatio - holdFrame.currentWidthRatio;
  if (trailLag < 0.02) {
    push(
      `Delayed damage drain trail did not hold behind live HP during hold frame (trailLag=${(trailLag * 100).toFixed(1)}%).`,
      Number(trailLag.toFixed(4)),
      0.02,
    );
    return findings;
  }

  const trailDrainProgress = holdFrame.trailWidthRatio - settledFrame.trailWidthRatio;
  const residualGap = Math.abs(settledFrame.trailWidthRatio - settledFrame.currentWidthRatio);
  if (trailDrainProgress < 0.02 || residualGap > 0.04) {
    push(
      `Delayed damage trail failed to converge cleanly after ease window (drained=${(trailDrainProgress * 100).toFixed(1)}%, residual=${(residualGap * 100).toFixed(1)}%).`,
      Number(residualGap.toFixed(4)),
      0.04,
    );
    return findings;
  }

  if (!hasPaintedDamageTrail(trace)) {
    push("The damage trail must change the exposed HP track pixels on hit and settle while the live fill remains visible.");
  }

  return findings;
}

export function evaluateHumanoidActionRig(
  viewportId: ViewportId,
  phase: string,
  actors: readonly UiCraftActorRigDiagnostic[],
  severity: "blocking" | "advisory",
  meta?: { tick?: number },
): UiCraftFinding[] {
  const findings: UiCraftFinding[] = [];
  for (const actor of actors) {
    if (!actor.required) continue;
    if (actor.role !== "fighter" && actor.role !== "hero" && actor.role !== "humanoid") continue;

    const isProceduralRoot = actor.activeSource === "procedural-root" || actor.activeSource === "static";
    const missingSkin = !actor.hasSkinBinding || (actor.jointCount !== undefined && actor.jointCount < 12);
    const boneDelta = actor.maxBoneRotationDeltaDeg ?? 0;
    const wristDelta = actor.wristVsRootDisplacementMeters ?? 0;
    const vertexDelta = actor.maxSkinnedVertexDisplacementRatio;
    const noDrivenDeformation = vertexDelta === undefined ? boneDelta < 2 && wristDelta < 0.02 : vertexDelta < 0.01;

    if (isProceduralRoot || missingSkin || noDrivenDeformation) {
      findings.push({
        code: "HUMANOID_ACTION_UNRIGGED",
        severity,
        confidence: "confirmed",
        viewportId,
        phase,
        target: actor.actorId.slice(0, 80),
        message: `Required humanoid actor "${actor.actorId.slice(0, 80)}" is unrigged or rigid (source=${actor.activeSource}, skin=${actor.hasSkinBinding}, deformation=${vertexDelta?.toFixed(4) ?? boneDelta.toFixed(1)}).`,
        measuredValue: vertexDelta ?? Number(boneDelta.toFixed(2)),
        threshold: vertexDelta === undefined ? 2 : 0.01,
        ...(meta?.tick !== undefined ? { tick: meta.tick } : {}),
      });
    }
  }
  return findings;
}

export function evaluateUiCraftAudit(input: EvaluateUiCraftAuditInput): UiCraftReport {
  const isStrictFighting = input.profile === "fighting-ui-v1";
  const findingSeverity: "blocking" | "advisory" = isStrictFighting ? "blocking" : "advisory";

  const viewportReports: UiCraftViewportReport[] = [];
  const allFindings: UiCraftFinding[] = [];
  let anyMissingRequired = false;

  const seenPhases = new Set<string>();
  for (const vp of input.viewports) {
    const phase = vp.phase ?? "playing";
    seenPhases.add(vp.viewportId + ":" + phase);
    const vpFindings: UiCraftFinding[] = [];
    const meta = {
      ...(vp.tick !== undefined ? { tick: vp.tick } : {}),
      ...(vp.screenshotRef ? { screenshotRef: vp.screenshotRef } : {}),
      ...(vp.screenshotSha256Hex ? { screenshotSha256Hex: vp.screenshotSha256Hex } : {}),
    };
    if (vp.textSamples) vpFindings.push(...evaluateGameControlEmojis(vp.viewportId, phase, vp.textSamples, findingSeverity, meta));
    if (vp.primaryControls) vpFindings.push(...evaluateGenericPrimaryChrome(vp.viewportId, phase, vp.primaryControls, findingSeverity, meta));
    let phaseMeasured = Boolean(vp.textSamples && vp.primaryControls && vp.frames?.length);
    if (vp.titleOcclusion) {
      const occlusion = evaluateTitleFighterOcclusion(vp.titleOcclusion, findingSeverity);
      vpFindings.push(...occlusion.findings);
      phaseMeasured &&= occlusion.status === "measured" && Boolean(vp.primaryControls?.length && vp.titleOcclusion.compositedPng && vp.titleOcclusion.worldOnlyPng);
    } else if (phase === "menu") {
      phaseMeasured = false;
    }
    if (vp.fighterHudTrace) {
      vpFindings.push(...evaluateFighterHudResponse(vp.fighterHudTrace, findingSeverity));
    } else if (phase === "playing") {
      phaseMeasured = false;
    }
    if (vp.actorRigDiagnostics) vpFindings.push(...evaluateHumanoidActionRig(vp.viewportId, phase, vp.actorRigDiagnostics, findingSeverity, meta));
    if (vp.rigRequired && !vp.actorRigDiagnostics?.length) phaseMeasured = false;

    if (isStrictFighting && !phaseMeasured) anyMissingRequired = true;
    viewportReports.push({
      viewportId: vp.viewportId, phase,
      status: isStrictFighting && !phaseMeasured ? "missing" : "measured",
      findings: vpFindings.slice(0, 16),
      ...(vp.frames?.length ? { frames: [...vp.frames] } : {}),
    });
    allFindings.push(...vpFindings);
  }
  for (const viewportId of input.requiredViewports ?? new Set(input.viewports.map(vp => vp.viewportId))) {
    for (const phase of isStrictFighting ? ["menu", "playing"] : []) {
      if (seenPhases.has(viewportId + ":" + phase)) continue;
      anyMissingRequired = true;
      viewportReports.push({ viewportId, phase, status: "missing", findings: [] });
    }
  }
  const artifact = input.artifactDigestHex ? { artifactDigestHex: input.artifactDigestHex } : {};

  const hasConfirmedBlocking = allFindings.some((f) => f.severity === "blocking" && f.confidence === "confirmed");
  const overallStatus: "measured" | "missing" | "unsupported" =
    viewportReports.length === 0 || anyMissingRequired ? "missing" : "measured";

  if (!isStrictFighting) {
    return {
      policyVersion: "ui-craft-v1",
      ...artifact,
      profile: input.profile,
      status: overallStatus,
      verdict: "advisory",
      viewports: viewportReports.slice(0, 6),
      findings: allFindings.slice(0, 24),
    };
  }

  if (hasConfirmedBlocking) {
    return {
      policyVersion: "ui-craft-v1",
      ...artifact,
      profile: input.profile,
      status: "measured",
      verdict: "fix_first",
      noticeZh: "游戏界面待调整",
      viewports: viewportReports.slice(0, 6),
      findings: allFindings.slice(0, 24),
    };
  }

  if (overallStatus !== "measured") {
    return {
      policyVersion: "ui-craft-v1",
      ...artifact,
      profile: input.profile,
      status: "missing",
      verdict: "fix_first",
      noticeZh: "游戏界面未核验",
      viewports: viewportReports.slice(0, 6),
      findings: allFindings.slice(0, 24),
    };
  }

  return {
    policyVersion: "ui-craft-v1",
      ...artifact,
    profile: input.profile,
    status: "measured",
    verdict: "pass",
    viewports: viewportReports.slice(0, 6),
    findings: allFindings.slice(0, 24),
  };
}

/** DOM candidates are measured by the host. Attribute names identify roles, never their visibility or paint. */
export const IN_PAGE_COLLECT_UI_CRAFT_FN = String.raw`(() => {
  const textSamples = [];
  const primaryControls = [];
  const opaqueOverlays = [];
  const getStyle = (element, pseudo) => getComputedStyle(element, pseudo);
  const cssSize = [document.documentElement.clientWidth, document.documentElement.clientHeight];
  const opacityOf = (element) => {
    let opacity = 1;
    for (let node = element; node; node = node.parentElement) {
      const st = getStyle(node);
      if (node.hidden || st.display === "none" || st.visibility !== "visible" || st.contentVisibility === "hidden") return 0;
      if (st.clipPath === "inset(50%)" || st.clip === "rect(0px, 0px, 0px, 0px)") return 0;
      opacity *= Number(st.opacity);
    }
    return opacity;
  };
  const clippedRect = (element, r = element.getBoundingClientRect()) => {
    let left = Math.max(0, r.left), top = Math.max(0, r.top);
    let right = Math.min(cssSize[0], r.right), bottom = Math.min(cssSize[1], r.bottom);
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const st = getStyle(parent);
      if (st.overflowX === "visible" && st.overflowY === "visible") continue;
      const p = parent.getBoundingClientRect();
      if (st.overflowX !== "visible") { left = Math.max(left, p.left); right = Math.min(right, p.right); }
      if (st.overflowY !== "visible") { top = Math.max(top, p.top); bottom = Math.min(bottom, p.bottom); }
    }
    return [left, top, Math.max(0, right - left), Math.max(0, bottom - top)];
  };
  const visible = (el) => {
    const rect = clippedRect(el);
    return rect[2] >= 2 && rect[3] >= 2 && opacityOf(el) > 0.05;
  };
  const alpha = (color) => {
    if (!color || color === "transparent") return 0;
    const component = color.match(/\/\s*([\d.]+%?)\s*\)$/)?.[1] ?? color.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+%?)\)$/)?.[1];
    if (component === undefined) return 1;
    return parseFloat(component) / (component.endsWith("%") ? 100 : 1);
  };
  const marker = "button, [role=button], [data-pm-control], [data-pm-action], [data-pressmake-start], [data-pressmake-restart], [data-pm-hud], svg text";
  const nodes = Array.from(document.querySelectorAll(marker)).slice(0, 200);
  for (const element of nodes) {
    if (!visible(element) || element.closest("[data-pm-player-name]")) continue;
    const target = (element.getAttribute("data-pm-control") || element.getAttribute("data-pm-hud") ||
      element.id || element.localName).slice(0, 80);
    const isSvgText = element.localName === "text";
    const labelRectsCss = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let parts = 0;
    let node;
    while ((node = walker.nextNode()) && parts++ < 40 && textSamples.length < 64) {
      const parent = node.parentElement;
      const text = node.textContent?.trim();
      if (!text || !parent || parent.closest(marker) !== element || parent.closest("[data-pm-player-name]") || opacityOf(parent) <= 0.05) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const bounds = clippedRect(parent, range.getBoundingClientRect());
      if (bounds[2] < 2 || bounds[3] < 2 || alpha(getStyle(parent).color) <= 0.05) continue;
      labelRectsCss.push(bounds);
      textSamples.push({ target, text: text.slice(0, 120),
        source: isSvgText ? "svg-text" : element.hasAttribute("data-pm-hud") ? "hud-badge" : "control-text" });
    }
    for (const pseudoElement of [element, ...Array.from(element.children).slice(0, 6)]) {
      if (pseudoElement !== element && (!visible(pseudoElement) || pseudoElement.matches(marker) || pseudoElement.closest("[data-pm-player-name]"))) continue;
      for (const pseudo of ["::before", "::after"]) {
        const style = getStyle(pseudoElement, pseudo);
        if (style.display === "none" || style.visibility !== "visible" || Number(style.opacity) <= 0.05 || alpha(style.color) <= 0.05) continue;
        const quoted = style.content.match(/^["'](.*)["']$/)?.[1];
        if (quoted && textSamples.length < 64) textSamples.push({ target: (target + pseudo).slice(0, 80), text: quoted.slice(0, 80), source: "pseudo-content" });
      }
    }
    const isPrimary = element.matches("[data-pressmake-start], [data-pressmake-restart], #btn-start, #btn-restart, [data-pm-control=start], [data-pm-primary], .btn-primary, .pm-ui-btn-primary");
    if (!isPrimary || primaryControls.length >= 16) continue;
    const own = getStyle(element);
    const backgrounds = [own, getStyle(element, "::before"), getStyle(element, "::after"), ...(element.parentElement ? [getStyle(element.parentElement)] : [])];
    const paint = backgrounds.find((st, index) => (index !== 1 && index !== 2 || (st.content !== "none" && st.display !== "none" && Number(st.opacity) > 0.05)) &&
      (alpha(st.backgroundColor) > 0.1 || st.backgroundImage !== "none")) ?? own;
    const hasSvgPathIcon = Array.from(element.querySelectorAll("svg path, svg polygon, svg circle, svg rect")).slice(0, 12).some((icon) => {
      if (!visible(icon)) return false;
      const style = getStyle(icon);
      return (style.fill !== "none" && Number(style.fillOpacity) > 0.05 && alpha(style.fill) > 0.05) ||
        (style.stroke !== "none" && Number(style.strokeOpacity) > 0.05 && alpha(style.stroke) > 0.05);
    });
    const nativeAppearance = own.appearance !== "none" && element.localName === "button" &&
      own.borderTopStyle === "outset" && own.backgroundImage === "none";
    primaryControls.push({
      target, backgroundColor: paint.backgroundColor, backgroundImage: paint.backgroundImage,
      borderRadius: own.borderRadius, borderWidthPx: parseFloat(own.borderTopWidth) || 0,
      borderColor: own.borderTopColor, borderImageSource: own.borderImageSource,
      clipPath: own.clipPath, hasSvgPathIcon, hasNativeChrome: nativeAppearance, rectCss: clippedRect(element), labelRectsCss,
    });
  }
  for (const element of Array.from(document.querySelectorAll("body *")).slice(0, 500)) {
    if (opaqueOverlays.length >= 64 || element.localName === "canvas" || !visible(element)) continue;
    const st = getStyle(element);
    let imageOpacity = st.backgroundImage === "none" ? 0 : 1;
    if (st.backgroundImage.includes("gradient(") && !st.backgroundImage.includes("url(")) {
      const stops = st.backgroundImage.match(/(?:rgba?|hsla?|color|lab|oklab|lch|oklch)\([^()]*\)|\btransparent\b/g) || [];
      if (stops.length) imageOpacity = Math.max(...stops.map(alpha));
    }
    if (element.localName === "img" && element.complete && element.naturalWidth > 0) imageOpacity = 1;
    const opacity = opacityOf(element) * (1 - (1 - imageOpacity) * (1 - alpha(st.backgroundColor)));
    if (opacity < 0.8) continue;
    opaqueOverlays.push({ target: (element.id || element.getAttribute("data-pm-hud") || element.localName).slice(0, 80),
      rectCss: clippedRect(element), opacity });
  }
  return { probeDetected: true, textSamples, primaryControls, opaqueOverlays, cssSize };
})()`;

export function measurePrimaryControlPaint(
  samples: readonly UiCraftPrimaryControlSample[], png: Buffer, cssSize: readonly [number, number],
): UiCraftPrimaryControlSample[] {
  const decoded = decodeStandardPngRgba(png);
  const { width, height, channels, pixels } = decoded;
  return samples.map((sample) => {
    if (!sample.rectCss) return { ...sample, solidFillRatio: 0 };
    const [x, y, w, h] = sample.rectCss;
    let blue = 0;
    let total = 0;
    for (let row = 0.14; row <= 0.86; row += 0.08) {
      for (let col = 0.08; col <= 0.92; col += 0.045) {
        const cssX = x + w * col;
        const cssY = y + h * row;
        if (sample.labelRectsCss?.some(([lx, ly, lw, lh]) => cssX >= lx && cssX < lx + lw && cssY >= ly && cssY < ly + lh)) continue;
        const px = Math.floor(cssX * width / cssSize[0]);
        const py = Math.floor(cssY * height / cssSize[1]);
        if (px < 0 || px >= width || py < 0 || py >= height) continue;
        const i = (py * width + px) * channels;
        total++;
        if (minDistanceToDefaultBlue([pixels[i]!, pixels[i + 1]!, pixels[i + 2]!]) <= 12) blue++;
      }
    }
    return { ...sample, solidFillRatio: total >= 30 ? blue / total : 0 };
  });
}
