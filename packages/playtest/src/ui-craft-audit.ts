import {
  MIN_PORTRAIT_FIGHTER_HEIGHT_RATIO,
  UI_CRAFT_REPORT_VERSION,
  desktopRoundTimerToleranceCss,
  type UiCraftFinding,
  type UiCraftFrame,
  type UiCraftMeasurement,
  type UiCraftProfile,
  type UiCraftReport,
  type UiCraftViewportReport,
  type ViewportId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { decodeStandardPngRgba } from "./png.js";
import { computeRectUnionArea, type CssRectTuple } from "./ui-layout-audit.js";

/**
 * Deterministic Aesthetic & Rig Craft Redline Auditor (Item 67):
 * Evaluates deterministic craft checks for opt-in `fighting-ui-v1`
 * (and non-blocking `advisory` mode for other HUDs):
 *   1. `GAME_CONTROL_EMOJI`
 *   2. `GENERIC_PRIMARY_CHROME`
 *   3. `IN_GAME_SAAS_CARD_SLOP` (generic dark rounded Web SaaS cards + monochrome wireframe SVGs lacking art frames/badges)
 *   4. `TITLE_FIGHTER_OCCLUSION` (> 35% opaque overlay over visible fighter)
 *   5. `FIGHTER_HUD_RESPONSE_MISSING` (opposing HP + real contrasting delayed drain trail in DOM + pixels)
 *   6. `HUMANOID_ACTION_UNRIGGED` (moving static statue / `procedural-root` on required humanoid actor)
 *   7. `ROUND_TIMER_OFF_CENTER` (painted desktop timer centered over gameplay content)
 *   8. `PORTRAIT_FIGHTER_TOO_SMALL` (visible bound fighter bodies are at least 20% of portrait content height)
 *   9. `FIRST_ACTION_HINT_OVERLAPS_FOCUS` (early touch hint clears fighter bodies)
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

export interface UiCraftCardSurfaceSample {
  readonly target: string;
  readonly kind?: "upgrade" | "choice" | "shop" | "reward" | "card" | "dialog" | "settlement" | "panel";
  readonly rectCss: CssRectTuple;
  readonly backgroundColor: string;
  readonly backgroundImage?: string;
  readonly borderImageSource?: string;
  readonly backdropFilter?: string;
  readonly borderRadiusPx?: number;
  readonly borderWidthPx?: number;
  readonly borderColor?: string;
  readonly clipPath?: string;
  /** True when the card or a visible decorative skin layer uses a raster/9-slice url(...) image. */
  readonly hasArtFrameTexture?: boolean;
  /** True when the card renders a loaded painted raster <img> or <canvas> badge/artwork (>= 20x20px). */
  readonly hasPaintedBadgeImage?: boolean;
  /** Count of visible monochrome stroke-only small <svg> icons (12..48px) inside the card. */
  readonly monochromeWireframeSvgCount?: number;
  /** True when a monochrome wireframe SVG sits inside a 24..60px tinted/gray rounded icon box. */
  readonly hasWireframeIconBox?: boolean;
  /** True when the card pairs a bright/white heading with a muted cool-gray subtitle. */
  readonly hasWhiteTitleMutedSubtitle?: boolean;
  /** True for frameless/minimal top HUD readouts or shell utility buttons (exempt from card slop). */
  readonly isFramelessHud?: boolean;
  /** Count of sibling cards in the same choice/upgrade/shop group. */
  readonly siblingCardCount?: number;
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
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
}

export interface UiCraftRoundTimerElementSample {
  readonly rectCss: CssRectTuple;
  readonly clippedRectCss: CssRectTuple;
  readonly visible: boolean;
  readonly clipped: boolean;
  readonly hasVisibleContent: boolean;
  readonly text?: string;
  readonly opacity?: number;
}

export interface UiCraftRoundTimerInput {
  readonly viewportId: ViewportId;
  readonly contentRectCss: CssRectTuple;
  readonly elements: readonly UiCraftRoundTimerElementSample[];
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly pngBytes?: Buffer;
  readonly timerContentHiddenPng?: Buffer;
  readonly cssSize?: readonly [number, number];
}

export interface UiCraftFighterBodySample {
  readonly actorId: string;
  readonly clippedBodyRectCss: CssRectTuple | null;
  readonly source: "skinned-body" | "missing";
  readonly visible: boolean;
  readonly paintedRowsCss?: readonly CssRectTuple[];
  readonly excludedMeshCount?: number;
}

export interface UiCraftPortraitFighterHeightInput {
  readonly viewportId: ViewportId;
  readonly contentRectCss: CssRectTuple;
  readonly fighters: readonly UiCraftFighterBodySample[];
  readonly opaqueOverlays?: readonly UiCraftOverlaySurface[];
  readonly minHeightRatio?: number;
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly pngBytes?: Buffer;
  readonly cssSize?: readonly [number, number];
}

export interface UiCraftHintPaintShape {
  readonly kind: "text" | "icon" | "background";
  readonly target: string;
  readonly rectCss: CssRectTuple;
  readonly opacity?: number;
  readonly isTransparentWrapper?: boolean;
}

export interface UiCraftFirstActionHintInput {
  readonly viewportId: ViewportId;
  readonly contentRectCss: CssRectTuple;
  readonly hintFound: boolean;
  readonly hintVisible: boolean;
  readonly hintShapes: readonly UiCraftHintPaintShape[];
  readonly focusRects: readonly UiCraftFighterProjection[];
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly compositedPng?: Buffer;
  readonly hintHiddenPng?: Buffer;
  readonly cssSize?: readonly [number, number];
}

export interface UiCraftViewportInput {
  readonly viewportId: ViewportId;
  readonly phase?: string;
  readonly tick?: number;
  readonly screenshotRef?: string;
  readonly screenshotSha256Hex?: string;
  readonly textSamples?: readonly UiCraftTextSample[];
  readonly primaryControls?: readonly UiCraftPrimaryControlSample[];
  readonly cardSurfaces?: readonly UiCraftCardSurfaceSample[];
  readonly titleOcclusion?: UiCraftTitleOcclusionInput;
  readonly fighterHudTrace?: UiCraftFighterHudTrace;
  readonly actorRigDiagnostics?: readonly UiCraftActorRigDiagnostic[];
  readonly roundTimer?: UiCraftRoundTimerInput;
  readonly portraitFighterHeight?: UiCraftPortraitFighterHeightInput;
  readonly firstActionHint?: UiCraftFirstActionHintInput;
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

function rgbLuma01(rgb: readonly [number, number, number]): number {
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}

function rgbChroma(rgb: readonly [number, number, number]): number {
  return Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
}

function isDarkSlateOrGlassRgb(
  rgba: readonly [number, number, number, number],
  hasBackdropBlur: boolean,
): boolean {
  const [r, g, b, a] = rgba;
  const minAlpha = hasBackdropBlur ? 0.22 : 0.45;
  if (a < minAlpha) return false;
  const luma = rgbLuma01([r, g, b]);
  const chroma = rgbChroma([r, g, b]);
  return luma <= 0.28 && chroma <= 68;
}

function isHairlineTranslucentSaasBorder(
  borderWidthPx: number,
  borderColor: string | undefined,
): boolean {
  if (!Number.isFinite(borderWidthPx) || borderWidthPx <= 0 || borderWidthPx > 1.5) return false;
  const parsed = borderColor ? parseCssRgbColor(borderColor) : null;
  if (!parsed) return false;
  const [r, g, b, a] = parsed;
  const luma = rgbLuma01([r, g, b]);
  const chroma = rgbChroma([r, g, b]);
  // Classic `1px solid rgba(255,255,255,0.08..0.28)` or muted slate hairline `rgba(148,163,184,0.18)`
  if (a >= 0.04 && a <= 0.32 && luma >= 0.5 && chroma <= 52) return true;
  // Opaque/semi-opaque low-contrast dark slate hairline `#1e293b` / `#334155` / `#3f3f46`
  if (a >= 0.3 && luma >= 0.12 && luma <= 0.42 && chroma <= 36) return true;
  return false;
}

/**
 * Detects generic Web SaaS admin/feature cards masquerading as in-game choice, upgrade, shop,
 * reward, or settlement cards (dark slate/glass rounded box + no 9-slice/art frame + no painted
 * badge artwork + monochrome stroke-only wireframe SVG icon or translucent hairline SaaS stack).
 * Explicitly exempts frameless top HUDs and art-backed (`border-image` / `background-image: url()`
 * / painted `<img>` badge) game UI surfaces so legitimate game UI earns zero false positives.
 */
export function evaluateInGameSaasCardSlop(
  viewportId: ViewportId,
  phase: string,
  cards: readonly UiCraftCardSurfaceSample[],
  severity: "blocking" | "advisory",
  meta?: { tick?: number; screenshotRef?: string; screenshotSha256Hex?: string },
): UiCraftFinding[] {
  const findings: UiCraftFinding[] = [];
  for (const card of cards) {
    if (card.isFramelessHud) continue;
    const [, , w, h] = card.rectCss;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 96 || h < 56) continue;

    const hasUrlBg = Boolean(card.backgroundImage && /url\(/i.test(card.backgroundImage));
    const hasUrlBorderImage = Boolean(
      card.borderImageSource && card.borderImageSource !== "none" && /url\(/i.test(card.borderImageSource),
    );
    const hasArtFrame = Boolean(card.hasArtFrameTexture || hasUrlBg || hasUrlBorderImage);
    const hasPaintedBadge = Boolean(card.hasPaintedBadgeImage);
    if (hasArtFrame || hasPaintedBadge) continue;

    const hasBackdropBlur = Boolean(card.backdropFilter && /blur\(/i.test(card.backdropFilter));
    const bgParsed = parseCssRgbColor(card.backgroundColor);
    const gradColors = hasUrlBg ? [] : extractGradientRgbColors(card.backgroundImage);
    const bgCandidates = [
      ...(bgParsed ? [bgParsed] : []),
      ...gradColors,
    ];
    const darkSlateOrGlassBg =
      bgCandidates.length > 0 && bgCandidates.some((c) => isDarkSlateOrGlassRgb(c, hasBackdropBlur));

    const hasCustomClipPath = Boolean(card.clipPath && card.clipPath !== "none");
    const radiusPx = Number.isFinite(card.borderRadiusPx) ? Number(card.borderRadiusPx) : 0;
    const genericRoundedBox = !hasCustomClipPath && radiusPx >= 8 && radiusPx <= 28;

    const hairlineBorder =
      isHairlineTranslucentSaasBorder(card.borderWidthPx ?? 0, card.borderColor) || hasBackdropBlur;
    const wireframeSvgCount = Math.max(0, Math.floor(card.monochromeWireframeSvgCount ?? 0));
    const hasWireframeSvg = wireframeSvgCount >= 1 || card.hasWireframeIconBox === true;
    const hasWhiteTitleMutedSubtitle = card.hasWhiteTitleMutedSubtitle === true;
    const siblingCount = Math.max(1, Math.floor(card.siblingCardCount ?? 1));
    const kind = card.kind ?? "card";
    const isExplicitCardKind =
      kind === "upgrade" ||
      kind === "choice" ||
      kind === "shop" ||
      kind === "reward" ||
      kind === "card" ||
      kind === "settlement";

    const isWireframeSaasCard = darkSlateOrGlassBg && genericRoundedBox && hasWireframeSvg;
    const isStackedSaasCard =
      darkSlateOrGlassBg &&
      genericRoundedBox &&
      hairlineBorder &&
      isExplicitCardKind &&
      (hasWhiteTitleMutedSubtitle || siblingCount >= 2);

    if (!isWireframeSaasCard && !isStackedSaasCard) continue;

    const signals: string[] = ["dark rounded box", "no 9-slice/art texture"];
    if (hairlineBorder) signals.push(hasBackdropBlur ? "frosted glass" : "hairline translucent border");
    if (card.hasWireframeIconBox) signals.push("gray wireframe SVG icon box");
    else if (wireframeSvgCount >= 1) signals.push("monochrome stroke-only SVG");
    if (hasWhiteTitleMutedSubtitle) signals.push("white-title/gray-subtitle stack");

    const target = card.target.slice(0, 80);
    findings.push({
      code: "IN_GAME_SAAS_CARD_SLOP",
      severity,
      confidence: "confirmed",
      viewportId,
      phase,
      target,
      message: `In-game ${kind} "${target}" uses generic Web SaaS card chrome (${signals.join(", ")}); replace with a world-matched 9-slice frame (pressmake_asset generate_ui_skin / border-image) and painted <img> skill art.`.slice(0, 320),
      measuredValue: signals.length,
      threshold: 0,
      ...(meta?.tick !== undefined ? { tick: meta.tick } : {}),
      ...(meta?.screenshotRef ? { screenshotRef: meta.screenshotRef } : {}),
      ...(meta?.screenshotSha256Hex ? { screenshotSha256Hex: meta.screenshotSha256Hex } : {}),
    });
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
  meta?: { tick?: number; screenshotRef?: string; screenshotSha256Hex?: string },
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
      const tick = actor.tick ?? meta?.tick;
      const screenshotRef = actor.screenshotRef ?? meta?.screenshotRef;
      const screenshotSha256Hex = actor.screenshotSha256Hex ?? meta?.screenshotSha256Hex;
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
        ...(tick !== undefined ? { tick } : {}),
        ...(screenshotRef ? { screenshotRef } : {}),
        ...(screenshotSha256Hex ? { screenshotSha256Hex } : {}),
      });
    }
  }
  return findings;
}

type DecodedPng = ReturnType<typeof decodeStandardPngRgba>;

function decodeVerifiedPng(pngBytes: Buffer, expectedSha256Hex?: string): DecodedPng | undefined {
  if (expectedSha256Hex && sha256Hex(pngBytes) !== expectedSha256Hex) return undefined;
  try {
    return decodeStandardPngRgba(pngBytes);
  } catch {
    return undefined;
  }
}

function readRgbAtCss(
  png: DecodedPng,
  cssSize: readonly [number, number],
  cssX: number,
  cssY: number,
): readonly [number, number, number] | null {
  if (cssSize[0] <= 0 || cssSize[1] <= 0) return null;
  const px = Math.floor((cssX * png.width) / cssSize[0]);
  const py = Math.floor((cssY * png.height) / cssSize[1]);
  if (px < 0 || py < 0 || px >= png.width || py >= png.height) return null;
  const i = (py * png.width + px) * png.channels;
  return [png.pixels[i]!, png.pixels[i + 1]!, png.pixels[i + 2]!];
}

function rgbMaxDelta(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function isRectVisiblyPainted(
  png: DecodedPng,
  cssSize: readonly [number, number],
  rectCss: CssRectTuple,
): boolean {
  const [x, y, w, h] = rectCss;
  if (w < 2 || h < 2) return false;
  const cols = Math.min(24, Math.max(6, Math.round(w / 2)));
  const rows = Math.min(16, Math.max(6, Math.round(h / 2)));
  let first: readonly [number, number, number] | null = null;
  let maxInternalDelta = 0;
  for (let r = 0; r < rows; r++) {
    const sy = y + ((r + 0.5) * h) / rows;
    for (let c = 0; c < cols; c++) {
      const sx = x + ((c + 0.5) * w) / cols;
      const rgb = readRgbAtCss(png, cssSize, sx, sy);
      if (!rgb) continue;
      if (!first) first = rgb;
      else maxInternalDelta = Math.max(maxInternalDelta, rgbMaxDelta(first, rgb));
    }
  }
  if (!first) return false;
  if (maxInternalDelta >= 12) return true;
  // Also compare interior fill against immediate surrounding ring (handles solid badge with subtle glyph)
  const borderSamples = [
    readRgbAtCss(png, cssSize, x - 2, y + h / 2),
    readRgbAtCss(png, cssSize, x + w + 2, y + h / 2),
    readRgbAtCss(png, cssSize, x + w / 2, y - 2),
    readRgbAtCss(png, cssSize, x + w / 2, y + h + 2),
  ].filter((c): c is readonly [number, number, number] => c !== null);
  return borderSamples.some((bg) => rgbMaxDelta(first!, bg) >= 12);
}

function isCanvasRegionFlat(
  png: DecodedPng,
  cssSize: readonly [number, number],
  contentRectCss: CssRectTuple,
): boolean {
  const [x, y, w, h] = contentRectCss;
  let first: readonly [number, number, number] | null = null;
  for (let r = 0; r < 16; r++) {
    const sy = y + ((r + 0.5) * h) / 16;
    for (let c = 0; c < 16; c++) {
      const sx = x + ((c + 0.5) * w) / 16;
      const rgb = readRgbAtCss(png, cssSize, sx, sy);
      if (!rgb) continue;
      if (!first) first = rgb;
      else if (rgbMaxDelta(first, rgb) >= 10) return false;
    }
  }
  return true;
}

export function evaluateDesktopRoundTimer(
  input: UiCraftRoundTimerInput,
  severity: "blocking" | "advisory",
): { readonly measurement: UiCraftMeasurement; readonly findings: UiCraftFinding[] } {
  const meta = {
    ...(input.tick !== undefined ? { tick: input.tick } : {}),
    ...(input.screenshotRef ? { screenshotRef: input.screenshotRef } : {}),
    ...(input.screenshotSha256Hex ? { screenshotSha256Hex: input.screenshotSha256Hex } : {}),
  };
  const [cx, cy, cw, ch] = input.contentRectCss;
  if (![cx, cy, cw, ch].every(Number.isFinite) || cw < 32 || ch < 32) {
    return {
      measurement: {
        id: "desktop_round_timer_center",
        status: "missing",
        ...meta,
        detail: "Invalid or missing desktop gameplay content rect.",
      },
      findings: [],
    };
  }
  const contentCenterX = cx + cw / 2;
  const tolerancePx = desktopRoundTimerToleranceCss(cw);
  const roundedTol = Number(tolerancePx.toFixed(2));
  const fail = (message: string, measuredValue?: number) => ({
    measurement: {
      id: "desktop_round_timer_center" as const,
      status: "fail" as const,
      ...(measuredValue !== undefined ? { measuredValue } : {}),
      threshold: roundedTol,
      ...meta,
      detail: message.slice(0, 320),
    },
    findings: [
      {
        code: "ROUND_TIMER_OFF_CENTER" as const,
        severity,
        confidence: "confirmed" as const,
        viewportId: input.viewportId,
        phase: "playing",
        target: "round-timer",
        message: message.slice(0, 320),
        ...(measuredValue !== undefined ? { measuredValue } : {}),
        threshold: roundedTol,
        ...meta,
      },
    ],
  });

  if (input.elements.length > 1) {
    return fail(
      `Desktop playing has ${input.elements.length} [data-pm-hud="round-timer"] elements; expected a unique timer.`,
      input.elements.length,
    );
  }
  const timer = input.elements[0];
  if (!timer?.visible || (timer.opacity ?? 1) <= 0.05) {
    return fail('Desktop playing round timer [data-pm-hud="round-timer"] is hidden or absent.');
  }
  if (!timer.hasVisibleContent) {
    return fail('Desktop round timer [data-pm-hud="round-timer"] is blank without visible text or graphic content.');
  }
  const [tx, ty, tw, th] = timer.rectCss;
  const outsideContent =
    tx < cx - 1 || ty < cy - 1 || tx + tw > cx + cw + 1 || ty + th > cy + ch + 1;
  if (timer.clipped || outsideContent || tw < 4 || th < 4) {
    return fail('Desktop round timer [data-pm-hud="round-timer"] is clipped or extends outside the content rect.');
  }
  const centerX = tx + tw / 2;
  const driftPx = Math.abs(centerX - contentCenterX);
  const roundedDrift = Number(driftPx.toFixed(2));
  const pct = (((centerX - cx) / cw) * 100).toFixed(1);
  if (driftPx > tolerancePx) {
    return fail(
      `Desktop round timer center X=${centerX.toFixed(1)}px (${pct}% of content width) drifts ${roundedDrift}px from center ${contentCenterX.toFixed(1)}px (limit ${roundedTol}px).`,
      roundedDrift,
    );
  }
  const pair = input.pngBytes && input.timerContentHiddenPng && input.cssSize &&
    (!input.screenshotSha256Hex || sha256Hex(input.pngBytes) === input.screenshotSha256Hex)
    ? matchingPngPair(input.pngBytes, input.timerContentHiddenPng)
    : undefined;
  if (!pair || !input.cssSize) {
    return {
      measurement: {
        id: "desktop_round_timer_center",
        status: "missing",
        ...meta,
        detail: "Missing same-tick screenshot pair for the desktop round timer paint check.",
      },
      findings: [],
    };
  }
  if (countPaintedDiffPixelsInRect(pair, input.cssSize, timer.clippedRectCss) < 4) {
    return fail('Desktop round timer [data-pm-hud="round-timer"] did not paint visible text or graphic pixels in the captured frame.');
  }
  return {
    measurement: {
      id: "desktop_round_timer_center",
      status: "pass",
      measuredValue: roundedDrift,
      threshold: roundedTol,
      contentWidthCss: cw,
      ...meta,
      detail: `Round timer centered at ${pct}% of content width (drift ${roundedDrift}px <= ${roundedTol}px).`,
    },
    findings: [],
  };
}

function measureUnoccludedVerticalSpan(
  rectCss: CssRectTuple,
  opaqueOverlays: readonly UiCraftOverlaySurface[],
  paintedRows?: readonly CssRectTuple[],
): number {
  const [fx, fy, fw, fh] = rectCss;
  if (fw < 2 || fh < 2) return 0;
  const steps = Math.max(24, Math.min(120, Math.round(fh)));
  const stepH = fh / steps;
  const rows = paintedRows ?? Array.from({ length: steps }, (_, i): CssRectTuple => [fx, fy + i * stepH, fw, stepH]);
  let visibleHeight = 0;
  for (const row of rows) {
    const clipped = intersectRects(row, rectCss);
    if (!clipped) continue;
    const covered = opaqueOverlays.flatMap((overlay) => {
      const intersection = intersectRects(overlay.rectCss, clipped);
      return intersection ? [intersection] : [];
    });
    if (computeRectUnionArea(covered) < clipped[2] * clipped[3] * 0.7) {
      visibleHeight += clipped[3];
    }
  }
  return visibleHeight;
}

export function evaluateMobilePortraitFighterHeight(
  input: UiCraftPortraitFighterHeightInput,
  severity: "blocking" | "advisory",
): { readonly measurement: UiCraftMeasurement; readonly findings: UiCraftFinding[] } {
  const threshold = input.minHeightRatio ?? MIN_PORTRAIT_FIGHTER_HEIGHT_RATIO;
  const meta = {
    ...(input.tick !== undefined ? { tick: input.tick } : {}),
    ...(input.screenshotRef ? { screenshotRef: input.screenshotRef } : {}),
    ...(input.screenshotSha256Hex ? { screenshotSha256Hex: input.screenshotSha256Hex } : {}),
  };
  const [cx, cy, cw, ch] = input.contentRectCss;
  if (![cx, cy, cw, ch].every(Number.isFinite) || cw < 32 || ch < 32 || input.fighters.length === 0) {
    return {
      measurement: {
        id: "mobile_portrait_fighter_height",
        status: "missing",
        threshold,
        ...meta,
        detail: "Missing mobile portrait content rect or bound fighter samples.",
      },
      findings: [],
    };
  }
  let decoded: DecodedPng | undefined;
  let blankCanvas = false;
  if (input.pngBytes && input.cssSize) {
    decoded = decodeVerifiedPng(input.pngBytes, input.screenshotSha256Hex);
    if (!decoded) {
      return {
        measurement: {
          id: "mobile_portrait_fighter_height",
          status: "missing",
          threshold,
          ...meta,
          detail: "Mobile portrait fighter height screenshot failed PNG or SHA-256 verification.",
        },
        findings: [],
      };
    }
    blankCanvas = isCanvasRegionFlat(decoded, input.cssSize, input.contentRectCss);
  }
  const opaqueOverlays = (input.opaqueOverlays ?? []).filter(
    (o) =>
      o.isTransparentWrapper !== true &&
      o.isLetterbox !== true &&
      (o.opacity ?? 1) >= 0.8 &&
      o.rectCss[2] >= 2 &&
      o.rectCss[3] >= 2,
  );
  const findings: UiCraftFinding[] = [];
  const evaluations: Array<{ actorId: string; ratio: number; reason: string }> = [];
  for (const fighter of input.fighters) {
    let ratio = 0;
    let reason = "ok";
    if (blankCanvas) {
      reason = "blank or flat canvas";
    } else if (!fighter.visible || !fighter.clippedBodyRectCss || fighter.source === "missing") {
      reason = "fighter body mesh hidden, unskinned, or not rendered";
    } else {
      const clipped = intersectRects(fighter.clippedBodyRectCss, input.contentRectCss);
      if (!clipped || clipped[2] < 2 || clipped[3] < 2) {
        reason = "fighter body clipped outside content rect";
      } else {
        const unoccludedHeight = measureUnoccludedVerticalSpan(clipped, opaqueOverlays, fighter.paintedRowsCss);
        const paintedOk =
          fighter.paintedRowsCss !== undefined || !decoded || !input.cssSize ||
          isRectVisiblyPainted(decoded, input.cssSize, clipped);
        if (!paintedOk) {
          reason = "projected fighter body has no rendered contrast in frame";
        } else {
          ratio = Math.min(1, unoccludedHeight / ch);
          if (ratio < threshold) {
            reason = unoccludedHeight < clipped[3] - 2
              ? `occluded visible height ${(ratio * 100).toFixed(1)}% < ${(threshold * 100).toFixed(0)}%`
              : `visible body height ${(ratio * 100).toFixed(1)}% < ${(threshold * 100).toFixed(0)}%`;
          }
        }
      }
    }
    const roundedRatio = Number(ratio.toFixed(4));
    evaluations.push({ actorId: fighter.actorId, ratio: roundedRatio, reason });
    if (ratio < threshold) {
      findings.push({
        code: "PORTRAIT_FIGHTER_TOO_SMALL",
        severity,
        confidence: "confirmed",
        viewportId: input.viewportId,
        phase: "playing",
        target: fighter.actorId.slice(0, 80),
        message: `Mobile portrait fighter "${fighter.actorId}" visible body height is ${(roundedRatio * 100).toFixed(1)}% of content height (min ${(threshold * 100).toFixed(0)}%; ${reason}).`,
        measuredValue: roundedRatio,
        threshold,
        ...meta,
      });
    }
  }
  const worst = evaluations.reduce((a, b) => (b.ratio < a.ratio ? b : a), evaluations[0]!);
  const summary = evaluations
    .map((e) => `${e.actorId}=${(e.ratio * 100).toFixed(1)}%`)
    .join(", ");
  return {
    measurement: {
      id: "mobile_portrait_fighter_height",
      status: findings.length === 0 ? "pass" : "fail",
      actorId: worst.actorId,
      measuredValue: worst.ratio,
      threshold,
      ...meta,
      detail: `Visible portrait body height: ${summary} (min ${(threshold * 100).toFixed(0)}%).`.slice(0, 320),
    },
    findings,
  };
}

function countPaintedDiffPixelsInRect(
  [composed, hidden]: NonNullable<ReturnType<typeof matchingPngPair>>,
  cssSize: readonly [number, number],
  rectCss: CssRectTuple,
): number {
  const [x, y, w, h] = rectCss;
  const x0 = Math.max(0, Math.floor((x * composed.width) / cssSize[0]));
  const y0 = Math.max(0, Math.floor((y * composed.height) / cssSize[1]));
  const x1 = Math.min(composed.width, Math.ceil(((x + w) * composed.width) / cssSize[0]));
  const y1 = Math.min(composed.height, Math.ceil(((y + h) * composed.height) / cssSize[1]));
  if (x1 <= x0 || y1 <= y0) return 0;
  const strideX = Math.max(1, Math.floor((x1 - x0) / 96));
  const strideY = Math.max(1, Math.floor((y1 - y0) / 96));
  let changed = 0;
  for (let py = y0; py < y1; py += strideY) {
    for (let px = x0; px < x1; px += strideX) {
      const idx = py * composed.width + px;
      const a = idx * composed.channels;
      const b = idx * hidden.channels;
      const delta = Math.max(
        Math.abs(composed.pixels[a]! - hidden.pixels[b]!),
        Math.abs(composed.pixels[a + 1]! - hidden.pixels[b + 1]!),
        Math.abs(composed.pixels[a + 2]! - hidden.pixels[b + 2]!),
      );
      if (delta >= 12) changed++;
    }
  }
  return changed;
}

export function hasNonTrivialHintFocusOverlap(
  hintShapes: readonly UiCraftHintPaintShape[],
  focusRects: readonly UiCraftFighterProjection[],
  contentRectCss: CssRectTuple,
): boolean {
  const validFocus = focusRects
    .filter((f) => f.visible !== false)
    .map((f) => intersectRects(f.rectCss, contentRectCss))
    .filter((r): r is CssRectTuple => Boolean(r && r[2] >= 4 && r[3] >= 4));
  const validShapes = hintShapes
    .filter((s) => s.isTransparentWrapper !== true && (s.opacity ?? 1) > 0.05)
    .map((s) => intersectRects(s.rectCss, contentRectCss))
    .filter((r): r is CssRectTuple => Boolean(r && r[2] >= 2 && r[3] >= 2));
  for (const s of validShapes) {
    for (const f of validFocus) {
      const inter = intersectRects(s, f);
      if (inter && inter[2] > 1 && inter[3] > 1) return true;
    }
  }
  return false;
}

export function evaluateFirstActionHintOverlap(
  input: UiCraftFirstActionHintInput,
  severity: "blocking" | "advisory",
): { readonly measurement: UiCraftMeasurement; readonly findings: UiCraftFinding[] } {
  const meta = {
    ...(input.tick !== undefined ? { tick: input.tick } : {}),
    ...(input.screenshotRef ? { screenshotRef: input.screenshotRef } : {}),
    ...(input.screenshotSha256Hex ? { screenshotSha256Hex: input.screenshotSha256Hex } : {}),
  };
  const [cx, cy, cw, ch] = input.contentRectCss;
  if (![cx, cy, cw, ch].every(Number.isFinite) || cw < 32 || ch < 32) {
    return {
      measurement: {
        id: "first_action_hint_non_overlap",
        status: "missing",
        ...meta,
        detail: "Invalid or missing content rect for first-action hint check.",
      },
      findings: [],
    };
  }
  const paintedShapes = input.hintShapes
    .filter((s) => s.isTransparentWrapper !== true && (s.opacity ?? 1) > 0.05)
    .map((s) => ({ shape: s, rect: intersectRects(s.rectCss, input.contentRectCss) }))
    .filter((entry): entry is { shape: UiCraftHintPaintShape; rect: CssRectTuple } =>
      Boolean(entry.rect && entry.rect[2] >= 2 && entry.rect[3] >= 2),
    );
  const validFocus = input.focusRects
    .filter((f) => f.visible !== false)
    .map((f) => ({ focus: f, rect: intersectRects(f.rectCss, input.contentRectCss) }))
    .filter((entry): entry is { focus: UiCraftFighterProjection; rect: CssRectTuple } =>
      Boolean(entry.rect && entry.rect[2] >= 4 && entry.rect[3] >= 4),
    );

  if (!input.hintFound || !input.hintVisible || paintedShapes.length === 0) {
    return {
      measurement: {
        id: "first_action_hint_non_overlap",
        status: "missing",
        ...meta,
        detail: "Required early [data-pm-first-action-hint] is absent or has no visible painted content at pre-hit tick.",
      },
      findings: [],
    };
  }
  if (validFocus.length === 0) {
    return {
      measurement: {
        id: "first_action_hint_non_overlap",
        status: "missing",
        ...meta,
        detail: "Missing same-frame active fighter/focus bounds for first-action hint non-overlap check.",
      },
      findings: [],
    };
  }

  const overlaps: Array<{
    shape: UiCraftHintPaintShape;
    focus: UiCraftFighterProjection;
    inter: CssRectTuple;
    area: number;
  }> = [];
  for (const { shape, rect: sRect } of paintedShapes) {
    for (const { focus, rect: fRect } of validFocus) {
      const inter = intersectRects(sRect, fRect);
      // Ignore 1px CSS rounding touches
      if (inter && inter[2] > 1 && inter[3] > 1) {
        overlaps.push({ shape, focus, inter, area: inter[2] * inter[3] });
      }
    }
  }

  if (overlaps.length === 0 && !input.compositedPng && !input.hintHiddenPng) {
    return {
      measurement: {
        id: "first_action_hint_non_overlap",
        status: "pass",
        measuredValue: 0,
        threshold: 0,
        ...meta,
        detail: "First-action hint clears all same-frame active fighter/focus bounds.",
      },
      findings: [],
    };
  }

  // If paired with a same-tick "hide hint only" PNG, verify painted pixels in the cropped overlap ROI.
  let confirmedOverlaps = overlaps;
  let confirmedPixelCount: number | undefined;
  if (input.compositedPng || input.hintHiddenPng) {
    if (
      !input.compositedPng ||
      !input.hintHiddenPng ||
      !input.cssSize ||
      (input.screenshotSha256Hex && sha256Hex(input.compositedPng) !== input.screenshotSha256Hex)
    ) {
      return {
        measurement: {
          id: "first_action_hint_non_overlap",
          status: "missing",
          ...meta,
          detail: "First-action hint hide-hint pixel diff evidence is incomplete or failed SHA verification.",
        },
        findings: [],
      };
    }
    const pair = matchingPngPair(input.compositedPng, input.hintHiddenPng);
    if (!pair) {
      return {
        measurement: {
          id: "first_action_hint_non_overlap",
          status: "missing",
          ...meta,
          detail: "First-action hint hide-hint PNG pair dimensions do not match.",
        },
        findings: [],
      };
    }
    let totalChanged = 0;
    const paintedOverlaps: typeof overlaps = [];
    for (const ov of overlaps) {
      const changed = countPaintedDiffPixelsInRect(pair, input.cssSize, ov.inter);
      if (changed >= 4) {
        totalChanged += changed;
        paintedOverlaps.push(ov);
      }
    }
    if (paintedOverlaps.length === 0) {
      if (!paintedShapes.some(({ rect }) => countPaintedDiffPixelsInRect(pair, input.cssSize!, rect) >= 4)) {
        return {
          measurement: {
            id: "first_action_hint_non_overlap",
            status: "missing",
            ...meta,
            detail: "The early hint did not paint any visible pixels in its sampled bounds.",
          },
          findings: [],
        };
      }
      return {
        measurement: {
          id: "first_action_hint_non_overlap",
          status: "pass",
          measuredValue: 0,
          threshold: 0,
          ...meta,
          detail: "Cropped same-tick hide-hint pixel diff confirmed zero painted overlap over fighter/focus bounds.",
        },
        findings: [],
      };
    }
    confirmedOverlaps = paintedOverlaps;
    confirmedPixelCount = totalChanged;
  }

  const worst = confirmedOverlaps.reduce((a, b) => (b.area > a.area ? b : a), confirmedOverlaps[0]!);
  const measuredOverlap = Number(worst.area.toFixed(1));
  const detailMsg = `First-action hint (${worst.shape.kind}) overlaps active fighter/focus "${worst.focus.actorId}" by ${Math.round(worst.inter[2])}x${Math.round(worst.inter[3])} CSS px${confirmedPixelCount !== undefined ? ` (${confirmedPixelCount} painted diff px)` : ""}.`;
  return {
    measurement: {
      id: "first_action_hint_non_overlap",
      status: "fail",
      actorId: worst.focus.actorId.slice(0, 80),
      measuredValue: measuredOverlap,
      threshold: 0,
      ...meta,
      detail: detailMsg.slice(0, 320),
    },
    findings: [
      {
        code: "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
        severity,
        confidence: "confirmed",
        viewportId: input.viewportId,
        phase: "playing",
        target: worst.focus.actorId.slice(0, 80),
        message: detailMsg.slice(0, 320),
        measuredValue: measuredOverlap,
        threshold: 0,
        ...meta,
      },
    ],
  };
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
    if (vp.cardSurfaces) vpFindings.push(...evaluateInGameSaasCardSlop(vp.viewportId, phase, vp.cardSurfaces, findingSeverity, meta));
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

    const vpMeasurements: UiCraftMeasurement[] = [];
    if (phase === "playing") {
      if (vp.viewportId === "desktop") {
        if (vp.roundTimer) {
          const timerRes = evaluateDesktopRoundTimer(vp.roundTimer, findingSeverity);
          vpMeasurements.push(timerRes.measurement);
          vpFindings.push(...timerRes.findings);
          if (timerRes.measurement.status === "missing") phaseMeasured = false;
        } else if (isStrictFighting) {
          vpMeasurements.push({
            id: "desktop_round_timer_center",
            status: "missing",
            ...meta,
            detail: "Missing desktop playing round timer measurement.",
          });
          phaseMeasured = false;
        }
      }
      if (vp.viewportId === "mobile") {
        if (vp.portraitFighterHeight) {
          const heightRes = evaluateMobilePortraitFighterHeight(vp.portraitFighterHeight, findingSeverity);
          vpMeasurements.push(heightRes.measurement);
          vpFindings.push(...heightRes.findings);
          if (heightRes.measurement.status === "missing") phaseMeasured = false;
        } else if (isStrictFighting) {
          vpMeasurements.push({
            id: "mobile_portrait_fighter_height",
            status: "missing",
            ...meta,
            detail: "Missing mobile portrait playing fighter height measurement.",
          });
          phaseMeasured = false;
        }
      }
      if (vp.viewportId === "mobile" || vp.viewportId === "mobile-landscape") {
        if (vp.firstActionHint) {
          const hintRes = evaluateFirstActionHintOverlap(vp.firstActionHint, findingSeverity);
          vpMeasurements.push(hintRes.measurement);
          vpFindings.push(...hintRes.findings);
          if (hintRes.measurement.status === "missing") phaseMeasured = false;
        } else if (isStrictFighting) {
          vpMeasurements.push({
            id: "first_action_hint_non_overlap",
            status: "missing",
            ...meta,
            detail: "Missing pre-hit first-action hint non-overlap measurement.",
          });
          phaseMeasured = false;
        }
      }
    }

    if (isStrictFighting && !phaseMeasured) anyMissingRequired = true;
    viewportReports.push({
      viewportId: vp.viewportId, phase,
      status: isStrictFighting && !phaseMeasured ? "missing" : "measured",
      findings: vpFindings.slice(0, 16),
      ...(vp.frames?.length ? { frames: [...vp.frames] } : {}),
      ...(vpMeasurements.length ? { measurements: vpMeasurements } : {}),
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
      policyVersion: UI_CRAFT_REPORT_VERSION,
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
      policyVersion: UI_CRAFT_REPORT_VERSION,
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
      policyVersion: UI_CRAFT_REPORT_VERSION,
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
    policyVersion: UI_CRAFT_REPORT_VERSION,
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
  const cardSurfaces = [];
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
  const sceneProbe = window.__PRESSMAKE_SCENE_PROBE__;
  const probeEntry = typeof sceneProbe === "function" ? sceneProbe() : sceneProbe?.scene ? sceneProbe : sceneProbe?.active;
  const gameplayCanvas = probeEntry?.renderer?.domElement ?? document.querySelector("canvas");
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
    if (opaqueOverlays.length >= 64 || element.localName === "canvas" ||
        (gameplayCanvas && element.contains(gameplayCanvas)) || !visible(element)) continue;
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
  const parseRgbLuma = (color) => {
    const m = color && color.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
    if (!m) return null;
    return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
  };
  const cardSelector = [
    "[data-pm-card]",
    '[data-pm-surface="card"]',
    "[data-pm-upgrade-card]",
    "[data-pm-choice]",
    "[data-pm-shop-item]",
    "[data-pm-reward]",
    '[class*="upgrade-card"]',
    '[class*="choice-card"]',
    '[class*="skill-card"]',
    '[class*="reward-card"]',
    '[class*="shop-card"]',
    '[class*="perk-card"]',
    '[class*="boon-card"]',
    '[class*="relic-card"]',
    '[class*="card-option"]',
    '[role="dialog"] button',
    '[role="dialog"] [role="button"]',
    "[data-pm-modal] button",
  ].join(", ");
  const shellExcludeSelector = [
    "[data-pressmake-start]",
    "[data-pressmake-restart]",
    "#btn-start",
    "#btn-restart",
    "#btn-hud-restart",
    "[data-pm-hud]",
    '[data-pm-control="start"]',
    '[data-pm-control="restart"]',
    '[data-pm-control="pause"]',
    '[data-pm-control="resume"]',
    '[data-pm-control="mute"]',
  ].join(", ");
  const rawCards = Array.from(document.querySelectorAll(cardSelector))
    .slice(0, 64)
    .filter((el) => {
      if (!visible(el) || el.matches(shellExcludeSelector) || el.closest("[data-pm-hud]")) return false;
      const r = clippedRect(el);
      return r[2] >= 96 && r[3] >= 56;
    });
  const cardSet = new Set(rawCards);
  const leafCards = rawCards.filter((el) => {
    for (const other of cardSet) {
      if (other !== el && el.contains(other)) return false;
    }
    return true;
  });
  const parentCounts = new Map();
  for (const el of leafCards) {
    const p = el.parentElement;
    if (p) parentCounts.set(p, (parentCounts.get(p) || 0) + 1);
  }
  for (const el of leafCards.slice(0, 24)) {
    const st = getStyle(el);
    const rectCss = clippedRect(el);
    const target = (
      el.getAttribute("data-pm-card") ||
      el.getAttribute("data-pm-choice") ||
      el.getAttribute("data-pm-upgrade-card") ||
      el.id ||
      (typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "") ||
      el.localName
    ).slice(0, 80);
    const rawKind = (
      el.getAttribute("data-pm-card") ||
      (el.hasAttribute("data-pm-upgrade-card") ? "upgrade" : "") ||
      (el.hasAttribute("data-pm-choice") ? "choice" : "") ||
      (el.hasAttribute("data-pm-shop-item") ? "shop" : "") ||
      (el.hasAttribute("data-pm-reward") ? "reward" : "") ||
      (typeof el.className === "string" ? el.className : "")
    ).toLowerCase();
    const kind = rawKind.includes("upgrade") || rawKind.includes("perk") || rawKind.includes("boon")
      ? "upgrade"
      : rawKind.includes("choice") || rawKind.includes("option")
        ? "choice"
        : rawKind.includes("shop")
          ? "shop"
          : rawKind.includes("reward") || rawKind.includes("relic")
            ? "reward"
            : rawKind.includes("settlement") || rawKind.includes("result")
              ? "settlement"
              : rawKind.includes("dialog")
                ? "dialog"
                : "card";
    const decoLayers = [
      el,
      ...Array.from(el.querySelectorAll(".pm-ui-skin-layer, [data-pm-decorative]")).slice(0, 6),
    ];
    let hasArtFrameTexture = false;
    for (const layer of decoLayers) {
      if (!visible(layer)) continue;
      for (const ls of [getStyle(layer), getStyle(layer, "::before"), getStyle(layer, "::after")]) {
        if (ls.display === "none" || Number(ls.opacity) <= 0.05) continue;
        if ((ls.backgroundImage && /url\(/i.test(ls.backgroundImage)) ||
            (ls.borderImageSource && ls.borderImageSource !== "none" && /url\(/i.test(ls.borderImageSource))) {
          hasArtFrameTexture = true;
          break;
        }
      }
      if (hasArtFrameTexture) break;
    }
    const hasPaintedBadgeImage = Array.from(el.querySelectorAll("img, canvas")).slice(0, 12).some((media) => {
      if (!visible(media)) return false;
      const mr = clippedRect(media);
      if (mr[2] < 20 || mr[3] < 20) return false;
      if (media.localName === "img") return Boolean(media.complete && media.naturalWidth > 0);
      return true;
    });
    let monochromeWireframeSvgCount = 0;
    let hasWireframeIconBox = false;
    for (const svg of Array.from(el.querySelectorAll("svg")).slice(0, 12)) {
      if (!visible(svg)) continue;
      const sr = clippedRect(svg);
      const maxDim = Math.max(sr[2], sr[3]);
      if (maxDim < 12 || maxDim > 48) continue;
      let stroked = 0;
      let filled = 0;
      const strokeColors = new Set();
      for (const shape of Array.from(svg.querySelectorAll("path, circle, rect, line, polyline, polygon, ellipse")).slice(0, 32)) {
        if (!visible(shape)) continue;
        const sst = getStyle(shape);
        const hasStroke = sst.stroke && sst.stroke !== "none" && Number(sst.strokeOpacity) > 0.05 && alpha(sst.stroke) > 0.05;
        const hasFill = sst.fill && sst.fill !== "none" && Number(sst.fillOpacity) > 0.05 && alpha(sst.fill) > 0.05;
        if (hasStroke) {
          stroked++;
          strokeColors.add(sst.stroke);
        }
        if (hasFill) filled++;
      }
      if (stroked > 0 && filled === 0 && strokeColors.size <= 2) {
        monochromeWireframeSvgCount++;
        const box = svg.parentElement;
        if (box && box !== el && el.contains(box)) {
          const br = clippedRect(box);
          const bst = getStyle(box);
          const boxRadius = parseFloat(bst.borderTopLeftRadius || bst.borderRadius) || 0;
          const hasBoxSurface = alpha(bst.backgroundColor) > 0.04 || (parseFloat(bst.borderTopWidth) || 0) >= 1;
          if (br[2] >= 24 && br[2] <= 64 && br[3] >= 24 && br[3] <= 64 && hasBoxSurface && boxRadius >= 4) {
            hasWireframeIconBox = true;
          }
        }
      }
    }
    const textLumas = [];
    const cardWalker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let tNode;
    let tCount = 0;
    while ((tNode = cardWalker.nextNode()) && tCount++ < 32) {
      const txt = tNode.textContent?.trim();
      const tParent = tNode.parentElement;
      if (!txt || !tParent || !visible(tParent)) continue;
      const luma = parseRgbLuma(getStyle(tParent).color);
      if (luma !== null) textLumas.push(luma);
    }
    const hasWhiteTitleMutedSubtitle =
      textLumas.length >= 2 &&
      Math.max(...textLumas) >= 0.72 &&
      Math.min(...textLumas) <= 0.68 &&
      Math.max(...textLumas) - Math.min(...textLumas) >= 0.14;
    cardSurfaces.push({
      target,
      kind,
      rectCss,
      backgroundColor: st.backgroundColor,
      backgroundImage: st.backgroundImage,
      borderImageSource: st.borderImageSource,
      backdropFilter: st.backdropFilter || st.webkitBackdropFilter || "none",
      borderRadiusPx: parseFloat(st.borderTopLeftRadius || st.borderRadius) || 0,
      borderWidthPx: parseFloat(st.borderTopWidth) || 0,
      borderColor: st.borderTopColor,
      clipPath: st.clipPath,
      hasArtFrameTexture,
      hasPaintedBadgeImage,
      monochromeWireframeSvgCount,
      hasWireframeIconBox,
      hasWhiteTitleMutedSubtitle,
      siblingCardCount: el.parentElement ? parentCounts.get(el.parentElement) || 1 : 1,
    });
  }
  return { probeDetected: true, textSamples, primaryControls, cardSurfaces, opaqueOverlays, cssSize };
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
