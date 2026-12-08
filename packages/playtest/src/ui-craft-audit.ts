import type {
  UiCraftFinding,
  UiCraftProfile,
  UiCraftReport,
  UiCraftViewportReport,
  ViewportId,
} from "@pressmake/protocol";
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
  readonly rectCss?: CssRectTuple;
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
}

export interface EvaluateUiCraftAuditInput {
  readonly profile: UiCraftProfile;
  readonly viewports: readonly UiCraftViewportInput[];
  readonly requiredViewports?: readonly ViewportId[];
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
    if (candidateColors.length === 0) continue;

    const minBlueDist = Math.min(...candidateColors.map((c) => minDistanceToDefaultBlue(c)));
    const nearDefaultBlue = minBlueDist <= 12;
    const solidFillRatio = ctrl.solidFillRatio ?? 1;

    const hasClipCraft = Boolean(ctrl.clipPath && ctrl.clipPath !== "none");
    const hasSkinBorder = Boolean(ctrl.borderImageSource && ctrl.borderImageSource !== "none");
    const borderRgb = ctrl.borderColor ? parseCssRgbColor(ctrl.borderColor) : null;
    const hasDistinctEdge =
      (ctrl.borderWidthPx ?? 0) >= 2 &&
      Boolean(borderRgb && borderRgb[3] >= 0.45 && minDistanceToDefaultBlue([borderRgb[0], borderRgb[1], borderRgb[2]]) > 24);
    const hasAuthoredTreatment =
      hasClipCraft ||
      hasSkinBorder ||
      hasDistinctEdge ||
      ctrl.hasSvgPathIcon === true ||
      ctrl.hasCustomTypographyTreatment === true;

    if (nearDefaultBlue && solidFillRatio >= 0.9 && !hasAuthoredTreatment) {
      findings.push({
        code: "GENERIC_PRIMARY_CHROME",
        severity,
        confidence: "confirmed",
        viewportId,
        phase,
        target: ctrl.target.slice(0, 80),
        message: `Primary action "${ctrl.target}" uses generic baseline blue chrome (RGB dist=${minBlueDist} <= 12) without authored shape, edge, skin, or SVG icon craft.`,
        measuredValue: minBlueDist,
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
      (o.opacity ?? 1) > 0.12 &&
      o.rectCss[2] >= 2 &&
      o.rectCss[3] >= 2,
  );

  let worstFighter: UiCraftFighterProjection | null = null;
  let worstCoverage = 0;

  for (const fighter of visibleFighters) {
    const fighterArea = fighter.rectCss[2] * fighter.rectCss[3];
    if (fighterArea <= 0) continue;
    const clipped: CssRectTuple[] = [];
    for (const ov of opaqueOverlays) {
      const inter = intersectRects(fighter.rectCss, ov.rectCss);
      if (inter) clipped.push(inter);
    }
    const unionArea = computeRectUnionArea(clipped);
    const ratio = Math.min(1, unionArea / fighterArea);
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

function measureRoiMeanPixelDelta(
  pngA: Buffer,
  pngB: Buffer,
  roi?: CssRectTuple,
): number | null {
  try {
    const a = decodeStandardPngRgba(pngA);
    const b = decodeStandardPngRgba(pngB);
    if (!a || !b || a.width !== b.width || a.height !== b.height) return null;
    const x0 = roi ? Math.max(0, Math.min(a.width - 1, Math.floor(roi[0]))) : 0;
    const y0 = roi ? Math.max(0, Math.min(a.height - 1, Math.floor(roi[1]))) : 0;
    const x1 = roi ? Math.max(x0 + 1, Math.min(a.width, Math.ceil(roi[0] + roi[2]))) : a.width;
    const y1 = roi ? Math.max(y0 + 1, Math.min(a.height, Math.ceil(roi[1] + roi[3]))) : a.height;
    let sum = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const ia = (y * a.width + x) * a.channels;
        const ib = (y * b.width + x) * b.channels;
        sum +=
          (Math.abs(a.pixels[ia]! - b.pixels[ib]!) +
            Math.abs(a.pixels[ia + 1]! - b.pixels[ib + 1]!) +
            Math.abs(a.pixels[ia + 2]! - b.pixels[ib + 2]!)) /
          3;
        count++;
      }
    }
    return count > 0 ? sum / count : 0;
  } catch {
    return null;
  }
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

  if (beforeHit.pngBytes && holdFrame.pngBytes && settledFrame.pngBytes) {
    const roi = holdFrame.hpBarRectPx ?? beforeHit.hpBarRectPx;
    const hitDelta = measureRoiMeanPixelDelta(beforeHit.pngBytes, holdFrame.pngBytes, roi);
    const settleDelta = measureRoiMeanPixelDelta(holdFrame.pngBytes, settledFrame.pngBytes, roi);
    if (hitDelta === null || settleDelta === null || hitDelta < 1.5 || settleDelta < 1.0) {
      push(
        `HUD HP/trail screenshot ROI pixels did not visibly update across hit/settle frames (hitDelta=${hitDelta?.toFixed(2) ?? "err"}, settleDelta=${settleDelta?.toFixed(2) ?? "err"}); spoofed or hidden marker rejected.`,
        hitDelta ?? 0,
        1.5,
      );
      return findings;
    }
  } else if (
    holdFrame.measuredTrailPixelContrast !== undefined &&
    holdFrame.measuredTrailPixelContrast < 18
  ) {
    push(
      `Delayed damage trail contrast (${holdFrame.measuredTrailPixelContrast.toFixed(1)}) is too faint to read over the HP track (min 18).`,
      holdFrame.measuredTrailPixelContrast,
      18,
    );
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
    const noDrivenDeformation = boneDelta < 2 && wristDelta < 0.02;

    if (isProceduralRoot || missingSkin || noDrivenDeformation) {
      findings.push({
        code: "HUMANOID_ACTION_UNRIGGED",
        severity,
        confidence: "confirmed",
        viewportId,
        phase,
        target: actor.actorId.slice(0, 80),
        message: `Required humanoid actor "${actor.actorId}" is unrigged or rigid (source=${actor.activeSource}, skin=${actor.hasSkinBinding}, boneDelta=${boneDelta.toFixed(1)}deg, wristDelta=${wristDelta.toFixed(3)}m).`,
        measuredValue: Number(boneDelta.toFixed(2)),
        threshold: 2,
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

  const seenViewports = new Set<ViewportId>();
  for (const vp of input.viewports) {
    seenViewports.add(vp.viewportId);
    const phase = vp.phase ?? "playing";
    const vpFindings: UiCraftFinding[] = [];
    const meta = {
      ...(vp.tick !== undefined ? { tick: vp.tick } : {}),
      ...(vp.screenshotRef ? { screenshotRef: vp.screenshotRef } : {}),
      ...(vp.screenshotSha256Hex ? { screenshotSha256Hex: vp.screenshotSha256Hex } : {}),
    };

    if (vp.textSamples) {
      vpFindings.push(...evaluateGameControlEmojis(vp.viewportId, phase, vp.textSamples, findingSeverity, meta));
    }
    if (vp.primaryControls) {
      vpFindings.push(...evaluateGenericPrimaryChrome(vp.viewportId, phase, vp.primaryControls, findingSeverity, meta));
    }
    let vpStatus: "measured" | "missing" | "unsupported" = "measured";

    if (vp.titleOcclusion) {
      const occ = evaluateTitleFighterOcclusion(vp.titleOcclusion, findingSeverity);
      if (occ.status === "missing") {
        vpStatus = "missing";
        if (isStrictFighting) anyMissingRequired = true;
      }
      vpFindings.push(...occ.findings);
    } else if (isStrictFighting && phase === "menu") {
      vpStatus = "missing";
      anyMissingRequired = true;
    }

    if (vp.fighterHudTrace) {
      vpFindings.push(...evaluateFighterHudResponse(vp.fighterHudTrace, findingSeverity));
    } else if (isStrictFighting && phase === "playing" && !vp.titleOcclusion) {
      if (vp.textSamples === undefined && vp.primaryControls === undefined && vp.actorRigDiagnostics === undefined) {
        vpStatus = "missing";
        anyMissingRequired = true;
      }
    }

    if (vp.actorRigDiagnostics) {
      vpFindings.push(...evaluateHumanoidActionRig(vp.viewportId, phase, vp.actorRigDiagnostics, findingSeverity, meta));
    }

    viewportReports.push({
      viewportId: vp.viewportId,
      phase,
      status: vpStatus,
      findings: vpFindings.slice(0, 16),
    });
    allFindings.push(...vpFindings);
  }

  for (const reqVp of input.requiredViewports ?? []) {
    if (!seenViewports.has(reqVp)) {
      anyMissingRequired = true;
      viewportReports.push({
        viewportId: reqVp,
        phase: "unknown",
        status: "missing",
        findings: [],
      });
    }
  }

  const hasConfirmedBlocking = allFindings.some((f) => f.severity === "blocking" && f.confidence === "confirmed");
  const overallStatus: "measured" | "missing" | "unsupported" =
    viewportReports.length === 0 || anyMissingRequired ? "missing" : "measured";

  if (!isStrictFighting) {
    return {
      policyVersion: "ui-craft-v1",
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
    profile: input.profile,
    status: "measured",
    verdict: "pass",
    viewports: viewportReports.slice(0, 6),
    findings: allFindings.slice(0, 24),
  };
}

export const IN_PAGE_COLLECT_UI_CRAFT_FN = String.raw`(() => {
  try {
    const doc = document;
    const win = window;
    const textSamples = [];
    const primaryControls = [];
    const opaqueOverlays = [];
    const isVisible = (el) => {
      if (!el || el.hidden) return false;
      const st = win.getComputedStyle?.(el);
      if (!st) return true;
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
      const r = el.getBoundingClientRect?.();
      return Boolean(r && r.width >= 2 && r.height >= 2);
    };
    const isSrOnly = (el) => {
      const r = el.getBoundingClientRect?.();
      const st = win.getComputedStyle?.(el);
      return Boolean(r && r.width <= 2 && r.height <= 2 && st && (st.overflow === "hidden" || st.overflowX === "hidden"));
    };
    const nodes = doc.querySelectorAll("button, [data-pm-control], [data-pressmake-start], [data-pm-hud], svg text");
    const limit = Math.min(nodes.length || 0, 200);
    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (!isVisible(el) || isSrOnly(el)) continue;
      if (el.hasAttribute?.("data-pm-player-name") || el.closest?.("[data-pm-player-name]")) continue;
      const target = el.getAttribute?.("data-pm-control") || el.getAttribute?.("data-pm-hud") || el.id || String(el.tagName || "el").toLowerCase();
      const tag = String(el.tagName || "").toUpperCase();
      const st = win.getComputedStyle?.(el);
      const hasSvgPathIcon = Boolean(el.querySelector?.("svg path, svg polygon, svg circle, svg rect"));
      const text = String(el.textContent || "").trim();
      if (text) {
        textSamples.push({
          target,
          text: text.slice(0, 120),
          source: tag === "TEXT" ? "svg-text" : el.hasAttribute?.("data-pm-hud") ? "hud-badge" : "control-text",
          hasSvgPathIcon,
        });
      }
      for (const pseudo of ["::before", "::after"]) {
        try {
          const pst = win.getComputedStyle?.(el, pseudo);
          const content = pst?.content;
          if (content && content !== "none" && content !== "normal" && content !== '""' && content !== "''") {
            textSamples.push({
              target: target + pseudo,
              text: String(content).replace(/^["']|["']$/g, "").slice(0, 80),
              source: "pseudo-content",
              hasSvgPathIcon,
            });
          }
        } catch {}
      }
      const isPrimary =
        el.hasAttribute?.("data-pressmake-start") ||
        el.id === "btn-start" ||
        el.id === "btn-restart" ||
        el.getAttribute?.("data-pm-control") === "start" ||
        String(el.className || "").includes("btn-primary");
      if (isPrimary && st) {
        const r = el.getBoundingClientRect();
        primaryControls.push({
          target,
          backgroundColor: st.backgroundColor || "",
          backgroundImage: st.backgroundImage || "none",
          borderRadius: st.borderRadius || "0px",
          borderWidthPx: parseFloat(st.borderTopWidth || "0") || 0,
          borderColor: st.borderTopColor || "",
          borderImageSource: st.borderImageSource || "none",
          clipPath: st.clipPath || "none",
          hasSvgPathIcon,
          rectCss: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        });
      }
    }
    const overlayNodes = doc.querySelectorAll("body *");
    const ovLimit = Math.min(overlayNodes.length || 0, 300);
    for (let i = 0; i < ovLimit; i++) {
      const el = overlayNodes[i];
      if (!isVisible(el)) continue;
      const tag = String(el.tagName || "").toUpperCase();
      if (tag === "CANVAS" || tag === "SCRIPT" || tag === "STYLE") continue;
      const st = win.getComputedStyle?.(el);
      if (!st) continue;
      const bg = st.backgroundColor || "";
      const hasBg = bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)";
      const hasImg = st.backgroundImage && st.backgroundImage !== "none";
      const hasText = String(el.textContent || "").trim().length > 0 && el.children.length === 0;
      if (!hasBg && !hasImg && !hasText) continue;
      const r = el.getBoundingClientRect();
      opaqueOverlays.push({
        target: el.id || el.getAttribute?.("data-pm-control") || el.getAttribute?.("data-pm-hud") || tag.toLowerCase(),
        rectCss: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        opacity: Number(st.opacity || "1"),
      });
    }
    return { probeDetected: true, textSamples: textSamples.slice(0, 64), primaryControls: primaryControls.slice(0, 16), opaqueOverlays: opaqueOverlays.slice(0, 64) };
  } catch {
    return { probeDetected: false, textSamples: [], primaryControls: [], opaqueOverlays: [] };
  }
})()`;
