import * as THREE from "three";
import { isSoftwareWebGlContext } from "../half-float-targets.js";
import {
  RUNTIME_ART_RECIPE_BINDINGS,
  coerceBoundArtRecipe,
  getBoundArtRecipeCraftSurfacePreset,
  type BoundArtRecipe,
  type BoundArtRecipeFamilyId,
  type BoundArtRecipeHudTypography,
} from "../look-spec-adapter.js";
import {
  createCraftCameraStager,
  type CraftCameraShotId,
  type CraftCameraStagerHandle,
  type CraftViewportSpec,
} from "./camera-staging.js";
import {
  createCraftAudioSynth,
  resolveJuiceCueFromEvent,
  type CraftAudioContextLike,
  type CraftAudioSynthHandle,
  type CraftAudioSynthStats,
  type CraftJuiceCueId,
} from "./juice-synth.js";
import {
  applyCraftFinishToObject,
  createCraftMaterial,
  type CraftMaterialHandle,
  type CraftObjectFinishHandle,
  type CraftRenderQuality,
} from "./procedural-materials.js";

export type StarterAudioEventKind = "action" | "first_action" | "success" | "failure";

export interface StarterHudContrastReport {
  readonly inkOnSurface: number;
  readonly mutedOnSurface: number;
  readonly accentOnSurface: number;
  readonly accentInkOnButton: number;
  readonly dangerInkOnDanger: number;
  readonly successInkOnSuccess: number;
}

export interface StarterHudStyleProjection {
  readonly family: BoundArtRecipeFamilyId;
  readonly recipeId: string;
  readonly frameStyle: BoundArtRecipeHudTypography["frameStyle"];
  readonly tone: "light" | "dark";
  readonly cornerRadiusPx: number;
  readonly cardRadiusPx: number;
  readonly controlRadiusPx: number;
  readonly pillRadiusPx: number;
  readonly minTouchTargetPx: number;
  readonly displayFont: string;
  readonly bodyFont: string;
  readonly numericFont: string;
  readonly pageBackgroundHex: string;
  readonly surfaceHex: string;
  readonly surfaceAlpha: number;
  readonly surfaceCss: string;
  readonly surfaceElevatedCss: string;
  readonly surfaceBorderCss: string;
  readonly surfaceDividerCss: string;
  readonly inkHex: string;
  readonly inkMutedHex: string;
  readonly accentHex: string;
  readonly accentSoftBgCss: string;
  readonly accentSurfaceHex: string;
  readonly accentSurfaceEndHex: string;
  readonly accentInkHex: string;
  readonly focusRingHex: string;
  readonly statusSuccessBgCss: string;
  readonly statusSuccessBorderCss: string;
  readonly statusSuccessInkHex: string;
  readonly statusDangerBgCss: string;
  readonly statusDangerBorderCss: string;
  readonly statusDangerInkHex: string;
  readonly shadowCss: string;
  readonly contrastReport: StarterHudContrastReport;
}

export interface StarterAudioTelemetry {
  readonly audioMuted: boolean;
  readonly audioUnlocked: boolean;
  readonly audioContextState: AudioContextState | "unavailable" | (string & {});
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
}

export interface StarterEventAudioOptions {
  readonly recipe?: BoundArtRecipe | BoundArtRecipeFamilyId | null;
  readonly seed?: number;
  readonly masterVolume?: number;
  readonly muted?: boolean;
  readonly configuredTracks?:
    | readonly string[]
    | ReadonlySet<string>
    | Readonly<Record<string, string | boolean | null | undefined>>
    | null;
  readonly hasExternalTrack?: (eventKind: string) => boolean;
  readonly audioContext?: AudioContext | CraftAudioContextLike | null;
  readonly audioContextFactory?: () => AudioContext | CraftAudioContextLike | null;
}

export interface StarterEventAudioHandle {
  attachAudioContext(ctx: AudioContext | CraftAudioContextLike | null): void;
  unlock(externalCtx?: AudioContext | CraftAudioContextLike | null): void;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  setVolume(volume: number): void;
  setRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  hasExternalTrack(eventKind: string): boolean;
  triggerEvent(
    eventKind: StarterAudioEventKind | CraftJuiceCueId | string,
    opts?: { readonly intensity?: number; readonly pitchScale?: number; readonly force?: boolean },
  ): boolean;
  reset(seed?: number): void;
  getAudioTelemetry(): StarterAudioTelemetry;
  getStats(): CraftAudioSynthStats;
  dispose(): void;
}

export interface StarterCraftStageMaterialsOptions {
  readonly quality?: CraftRenderQuality;
  readonly seed?: number;
  readonly groundRepeat?: readonly [number, number];
}

export interface StarterCraftStageMaterialsHandle {
  readonly family: BoundArtRecipeFamilyId;
  readonly quality: CraftRenderQuality;
  readonly ground: CraftMaterialHandle;
  readonly heroPrimary: CraftMaterialHandle;
  readonly heroAccent: CraftMaterialHandle;
  applyRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  dispose(): void;
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

interface StarterAudioContextTapLike extends CraftAudioContextLike {
  createAnalyser?(): {
    fftSize: number;
    getFloatTimeDomainData(target: Float32Array): void;
    disconnect(): void;
  };
}

interface StarterTapGainLike {
  gain: {
    value: number;
    cancelScheduledValues?(time: number): unknown;
    setValueAtTime(value: number, time: number): unknown;
  };
  connect(dest: unknown): unknown;
  disconnect(): void;
}

const DEFAULT_RECIPE_FAMILY: BoundArtRecipeFamilyId = "kinetic-arcade-coastal";
const STARTER_AUDIO_ANALYSER_FFT_SIZE = 2048;
const STARTER_HUD_MIN_TOUCH_PX = 44;
const STARTER_HUD_SURFACE_ALPHA = 0.94;
const WHITE_RGB: Rgb = { r: 255, g: 255, b: 255 };
const BLACK_RGB: Rgb = { r: 0, g: 0, b: 0 };
const DARK_INK_FALLBACK: Rgb = { r: 17, g: 20, b: 24 };
const LIGHT_INK_FALLBACK: Rgb = { r: 250, g: 252, b: 255 };

const SUCCESS_EVENT_RE = /(?:^|[_-])(success|clear(?:ed)?|win|won|solve(?:d)?|victory|complete(?:d)?|goal|reward|fired)(?:$|[_-])/i;
const FAILURE_EVENT_RE = /(?:^|[_-])(fail(?:ed|ure)?|lose|lost|jam(?:med)?|error|deadlock|exhausted|hazard|damage|hit|crash|overthin)(?:$|[_-])/i;
const ACTION_EVENT_RE = /(?:^|[_-])(action|first[_-]?action|interact|pulse|activate|turn|move|jump|dash|shoot|fire|cast|sculpt|glaze|rotate|undo|select|boost|drift|collect|pickup|score)(?:$|[_-])/i;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function resolveRecipe(
  recipeOrFamily?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null,
  fallbackFamily: BoundArtRecipeFamilyId = DEFAULT_RECIPE_FAMILY,
): BoundArtRecipe {
  const coerced = coerceBoundArtRecipe(recipeOrFamily);
  return coerced ?? RUNTIME_ART_RECIPE_BINDINGS[fallbackFamily];
}

function parseHexRgb(hex: string, fallback: Rgb = DARK_INK_FALLBACK): Rgb {
  const clean = typeof hex === "string" ? hex.trim().replace(/^#/, "") : "";
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return {
      r: Number.parseInt(clean[0]! + clean[0]!, 16),
      g: Number.parseInt(clean[1]! + clean[1]!, 16),
      b: Number.parseInt(clean[2]! + clean[2]!, 16),
    };
  }
  if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(clean)) {
    return {
      r: Number.parseInt(clean.slice(0, 2), 16),
      g: Number.parseInt(clean.slice(2, 4), 16),
      b: Number.parseInt(clean.slice(4, 6), 16),
    };
  }
  return fallback;
}

function rgbToHex(rgb: Rgb): string {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, "0");
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

function rgbToRgbaCss(rgb: Rgb, alpha: number): string {
  const a = Number(clamp(alpha, 0, 1).toFixed(3));
  return `rgba(${clampByte(rgb.r)}, ${clampByte(rgb.g)}, ${clampByte(rgb.b)}, ${a})`;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp(t, 0, 1);
  return {
    r: clampByte(a.r + (b.r - a.r) * k),
    g: clampByte(a.g + (b.g - a.g) * k),
    b: clampByte(a.b + (b.b - a.b) * k),
  };
}

function compositeOver(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  const a = clamp(alpha, 0, 1);
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
  };
}

function relativeLuminance(rgb: Rgb): number {
  const channel = (byte: number): number => {
    const s = clamp(byte / 255, 0, 1);
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

function contrastRatioRgb(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/** Computes WCAG 2.1 contrast ratio between two hex colors (1.0 .. 21.0). */
export function computeWcagContrastRatio(
  foregroundHex: string,
  backgroundHex: string,
  backgroundAlpha = 1,
): number {
  const fg = parseHexRgb(foregroundHex, DARK_INK_FALLBACK);
  const bg = parseHexRgb(backgroundHex, WHITE_RGB);
  if (backgroundAlpha >= 0.999) {
    return Number(contrastRatioRgb(fg, bg).toFixed(2));
  }
  const overBlack = contrastRatioRgb(fg, compositeOver(bg, BLACK_RGB, backgroundAlpha));
  const overWhite = contrastRatioRgb(fg, compositeOver(bg, WHITE_RGB, backgroundAlpha));
  return Number(Math.min(overBlack, overWhite).toFixed(2));
}

function ensureContrastRgb(
  preferred: Rgb,
  surface: Rgb,
  minRatio: number,
  surfaceAlpha = 1,
): { readonly rgb: Rgb; readonly hex: string; readonly ratio: number } {
  const evalRatio = (candidate: Rgb): number => {
    if (surfaceAlpha >= 0.999) return contrastRatioRgb(candidate, surface);
    return Math.min(
      contrastRatioRgb(candidate, compositeOver(surface, BLACK_RGB, surfaceAlpha)),
      contrastRatioRgb(candidate, compositeOver(surface, WHITE_RGB, surfaceAlpha)),
    );
  };

  // Add a small headroom margin so 8-bit sRGB rounding and compositor blending never dip below minRatio.
  const targetRatio = Math.min(18, minRatio + 0.25);
  const initial = evalRatio(preferred);
  if (initial >= targetRatio) {
    return { rgb: preferred, hex: rgbToHex(preferred), ratio: Number(initial.toFixed(2)) };
  }

  const lightRatio = evalRatio(LIGHT_INK_FALLBACK);
  const darkRatio = evalRatio(DARK_INK_FALLBACK);
  const endpoint = lightRatio >= darkRatio ? LIGHT_INK_FALLBACK : DARK_INK_FALLBACK;

  let lo = 0;
  let hi = 1;
  let best = endpoint;
  for (let i = 0; i < 12; i += 1) {
    const mid = (lo + hi) * 0.5;
    const candidate = mixRgb(preferred, endpoint, mid);
    if (evalRatio(candidate) >= targetRatio) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return { rgb: best, hex: rgbToHex(best), ratio: Number(evalRatio(best).toFixed(2)) };
}

/** Ensures a hex foreground color satisfies WCAG contrast >= minRatio against a (possibly translucent) background. */
export function ensureWcagContrastColor(
  preferredHex: string,
  backgroundHex: string,
  minRatio = 4.5,
  backgroundAlpha = 1,
): string {
  return ensureContrastRgb(
    parseHexRgb(preferredHex, DARK_INK_FALLBACK),
    parseHexRgb(backgroundHex, WHITE_RGB),
    minRatio,
    backgroundAlpha,
  ).hex;
}

/** Resolves lightweight software/low-core vs balanced procedural craft quality cleanly. */
export function resolveStarterCraftQuality(renderer?: THREE.WebGLRenderer | null): CraftRenderQuality {
  const lowCore =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;
  let software = false;
  try {
    software = isSoftwareWebGlContext(renderer?.getContext?.());
  } catch {
    software = false;
  }
  return lowCore || software ? "low-capability" : "balanced";
}

function ensureSurfaceOutOfDeadZone(
  surface: Rgb,
  tone: "light" | "dark",
  minPeakContrast: number,
  surfaceAlpha: number,
): Rgb {
  const bestInk = tone === "light" ? DARK_INK_FALLBACK : LIGHT_INK_FALLBACK;
  const target = tone === "light" ? WHITE_RGB : { r: 10, g: 14, b: 22 };
  const worstBg = tone === "light" ? BLACK_RGB : WHITE_RGB;
  const evalSurface = (candidate: Rgb): number => {
    const comp = surfaceAlpha >= 0.999 ? candidate : compositeOver(candidate, worstBg, surfaceAlpha);
    return contrastRatioRgb(bestInk, comp);
  };
  if (evalSurface(surface) >= minPeakContrast) return surface;
  let lo = 0;
  let hi = 1;
  let best = target;
  for (let i = 0; i < 12; i += 1) {
    const mid = (lo + hi) * 0.5;
    const candidate = mixRgb(surface, target, mid);
    if (evalSurface(candidate) >= minPeakContrast) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

/**
 * Projects any `BoundArtRecipe` (or family ID) into a cohesive, WCAG AA (>= 4.5:1 worst-case over any
 * rendered 3D pixel) HUD style contract consumable by BOTH `clockwork-puzzle-pilot` and `createOriginalThreeGame`.
 */
export function resolveStarterHudStyle(
  recipeOrFamily?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null,
): StarterHudStyleProjection {
  const recipe = resolveRecipe(recipeOrFamily);
  const rawSurfaceRgb = parseHexRgb(recipe.palette.hudSurface, { r: 248, g: 250, b: 252 });
  const surfaceLum = relativeLuminance(rawSurfaceRgb);
  const tone: "light" | "dark" = surfaceLum >= 0.34 ? "light" : "dark";
  const surfaceAlpha = STARTER_HUD_SURFACE_ALPHA;
  // Nudge adversarial mid-gray surfaces out of the WCAG dead zone so ink always clears >= 4.5:1.
  const surfaceRgb = ensureSurfaceOutOfDeadZone(rawSurfaceRgb, tone, 7.5, surfaceAlpha);
  const surfaceHex = rgbToHex(surfaceRgb);

  const primaryRgb = parseHexRgb(recipe.palette.primary, { r: 56, g: 189, b: 248 });
  const secondaryRgb = parseHexRgb(recipe.palette.secondary, { r: 30, g: 41, b: 59 });
  const accentPaletteRgb = parseHexRgb(recipe.palette.accent, { r: 42, g: 157, b: 143 });
  const shadowRgb = parseHexRgb(recipe.palette.shadowTint, DARK_INK_FALLBACK);
  const preferredInkRgb = parseHexRgb(recipe.palette.hudInk, tone === "light" ? DARK_INK_FALLBACK : LIGHT_INK_FALLBACK);

  const ink = ensureContrastRgb(preferredInkRgb, surfaceRgb, 7.0, surfaceAlpha);
  const mutedSeed = mixRgb(ink.rgb, tone === "light" ? shadowRgb : { r: 165, g: 180, b: 200 }, 0.34);
  const inkMuted = ensureContrastRgb(mutedSeed, surfaceRgb, 4.9, surfaceAlpha);
  const accentText = ensureContrastRgb(primaryRgb, surfaceRgb, 4.8, surfaceAlpha);

  const buttonTone: "light" | "dark" = relativeLuminance(primaryRgb) >= 0.34 ? "light" : "dark";
  const buttonSurfaceRgb = ensureSurfaceOutOfDeadZone(primaryRgb, buttonTone, 5.2, 1);
  const rawButtonEndRgb = mixRgb(buttonSurfaceRgb, buttonTone === "light" ? WHITE_RGB : shadowRgb, 0.18);
  const buttonSurfaceEndRgb = ensureSurfaceOutOfDeadZone(rawButtonEndRgb, buttonTone, 5.2, 1);
  const buttonSurfaceHex = rgbToHex(buttonSurfaceRgb);
  const buttonSurfaceEndHex = rgbToHex(buttonSurfaceEndRgb);

  const preferredButtonInk = buttonTone === "light" ? DARK_INK_FALLBACK : LIGHT_INK_FALLBACK;
  const buttonInkOnStart = ensureContrastRgb(preferredButtonInk, buttonSurfaceRgb, 4.9, 1);
  const buttonInkRatio = Math.min(
    contrastRatioRgb(buttonInkOnStart.rgb, buttonSurfaceRgb),
    contrastRatioRgb(buttonInkOnStart.rgb, buttonSurfaceEndRgb),
  );
  const buttonInk =
    buttonInkRatio >= 4.75
      ? buttonInkOnStart
      : ensureContrastRgb(preferredButtonInk, mixRgb(buttonSurfaceRgb, buttonSurfaceEndRgb, 0.5), 5.2, 1);

  const elevatedTop = mixRgb(surfaceRgb, tone === "light" ? WHITE_RGB : secondaryRgb, tone === "light" ? 0.24 : 0.22);
  const elevatedBottom = mixRgb(surfaceRgb, shadowRgb, tone === "light" ? 0.06 : 0.26);
  const borderBase = tone === "light" ? mixRgb(secondaryRgb, primaryRgb, 0.38) : mixRgb(primaryRgb, WHITE_RGB, 0.25);

  const dangerBgRgb: Rgb = tone === "light" ? { r: 153, g: 27, b: 27 } : { r: 127, g: 29, b: 29 };
  const dangerInk = ensureContrastRgb({ r: 255, g: 245, b: 245 }, dangerBgRgb, 5.5, 0.96);

  const successBgSeed = mixRgb(accentPaletteRgb, { r: 16, g: 78, b: 70 }, 0.68);
  const successBgRgb = relativeLuminance(successBgSeed) > 0.14 ? { r: 17, g: 88, b: 79 } : successBgSeed;
  const successInk = ensureContrastRgb({ r: 240, g: 253, b: 250 }, successBgRgb, 5.5, 0.96);

  const focusSeed = mixRgb(accentPaletteRgb, primaryRgb, 0.5);
  const focusRingHex = ensureContrastRgb(focusSeed, surfaceRgb, 3.2, surfaceAlpha).hex;

  const baseRadius = clamp(Math.round(recipe.hudTypography.cornerRadiusPx), 2, 24);
  const frameStyle = recipe.hudTypography.frameStyle;
  const cardRadiusPx =
    frameStyle === "noir-hairline"
      ? Math.max(4, baseRadius)
      : frameStyle === "brass-plaque"
        ? Math.max(8, baseRadius + 4)
        : Math.max(12, baseRadius + 2);
  const controlRadiusPx =
    frameStyle === "noir-hairline"
      ? Math.max(4, baseRadius)
      : frameStyle === "brass-plaque"
        ? Math.max(6, baseRadius + 2)
        : Math.max(10, baseRadius);
  const pillRadiusPx =
    frameStyle === "editorial-pill"
      ? 999
      : frameStyle === "noir-hairline"
        ? Math.max(4, baseRadius)
        : Math.max(8, baseRadius + 2);

  return {
    family: recipe.family,
    recipeId: recipe.id,
    frameStyle,
    tone,
    cornerRadiusPx: baseRadius,
    cardRadiusPx,
    controlRadiusPx,
    pillRadiusPx,
    minTouchTargetPx: STARTER_HUD_MIN_TOUCH_PX,
    displayFont: recipe.hudTypography.displayFont,
    bodyFont: recipe.hudTypography.bodyFont,
    numericFont: recipe.hudTypography.numericFont,
    pageBackgroundHex: rgbToHex(parseHexRgb(recipe.palette.skyZenith, surfaceRgb)),
    surfaceHex,
    surfaceAlpha,
    surfaceCss: rgbToRgbaCss(surfaceRgb, surfaceAlpha),
    surfaceElevatedCss: `linear-gradient(155deg, ${rgbToRgbaCss(elevatedTop, 0.97)}, ${rgbToRgbaCss(elevatedBottom, 0.95)})`,
    surfaceBorderCss: rgbToRgbaCss(borderBase, tone === "light" ? 0.56 : 0.44),
    surfaceDividerCss: rgbToRgbaCss(borderBase, tone === "light" ? 0.24 : 0.28),
    inkHex: ink.hex,
    inkMutedHex: inkMuted.hex,
    accentHex: accentText.hex,
    accentSoftBgCss: rgbToRgbaCss(primaryRgb, tone === "light" ? 0.14 : 0.18),
    accentSurfaceHex: buttonSurfaceHex,
    accentSurfaceEndHex: buttonSurfaceEndHex,
    accentInkHex: buttonInk.hex,
    focusRingHex,
    statusSuccessBgCss: rgbToRgbaCss(successBgRgb, 0.96),
    statusSuccessBorderCss: rgbToRgbaCss(mixRgb(successBgRgb, WHITE_RGB, 0.35), 0.85),
    statusSuccessInkHex: successInk.hex,
    statusDangerBgCss: rgbToRgbaCss(dangerBgRgb, 0.96),
    statusDangerBorderCss: rgbToRgbaCss({ r: 239, g: 68, b: 68 }, 0.88),
    statusDangerInkHex: dangerInk.hex,
    shadowCss:
      tone === "light"
        ? "0 12px 32px rgba(24, 20, 16, 0.22)"
        : "0 16px 40px rgba(2, 6, 16, 0.52)",
    contrastReport: {
      inkOnSurface: ink.ratio,
      mutedOnSurface: inkMuted.ratio,
      accentOnSurface: accentText.ratio,
      accentInkOnButton: Number(
        Math.min(
          contrastRatioRgb(buttonInk.rgb, buttonSurfaceRgb),
          contrastRatioRgb(buttonInk.rgb, buttonSurfaceEndRgb),
        ).toFixed(2),
      ),
      dangerInkOnDanger: dangerInk.ratio,
      successInkOnSuccess: successInk.ratio,
    },
  };
}

/** Applies `StarterHudStyleProjection` CSS custom properties and data attributes onto any HUD container. */
export function applyStarterHudTheme(
  target: HTMLElement | null | undefined,
  style: StarterHudStyleProjection,
): void {
  if (!target) return;
  target.setAttribute("data-pm-art-recipe", style.family);
  target.setAttribute("data-pm-hud-frame", style.frameStyle);
  target.setAttribute("data-pm-hud-tone", style.tone);

  const setVar = (name: string, value: string): void => {
    if (typeof target.style?.setProperty === "function") {
      target.style.setProperty(name, value);
    } else if (target.style) {
      (target.style as unknown as Record<string, string>)[name] = value;
    }
  };

  setVar("--pm-hud-font-display", style.displayFont);
  setVar("--pm-hud-font-body", style.bodyFont);
  setVar("--pm-hud-font-numeric", style.numericFont);
  setVar("--pm-hud-radius", `${style.cornerRadiusPx}px`);
  setVar("--pm-hud-radius-card", `${style.cardRadiusPx}px`);
  setVar("--pm-hud-radius-control", `${style.controlRadiusPx}px`);
  setVar("--pm-hud-radius-pill", `${style.pillRadiusPx}px`);
  setVar("--pm-hud-min-touch", `${style.minTouchTargetPx}px`);
  setVar("--pm-hud-page-bg", style.pageBackgroundHex);
  setVar("--pm-hud-surface", style.surfaceCss);
  setVar("--pm-hud-surface-elevated", style.surfaceElevatedCss);
  setVar("--pm-hud-border", style.surfaceBorderCss);
  setVar("--pm-hud-divider", style.surfaceDividerCss);
  setVar("--pm-hud-ink", style.inkHex);
  setVar("--pm-hud-ink-muted", style.inkMutedHex);
  setVar("--pm-hud-accent", style.accentHex);
  setVar("--pm-hud-accent-soft", style.accentSoftBgCss);
  setVar("--pm-hud-cta-bg", style.accentSurfaceHex);
  setVar("--pm-hud-cta-bg-end", style.accentSurfaceEndHex);
  setVar("--pm-hud-cta-ink", style.accentInkHex);
  setVar("--pm-hud-focus", style.focusRingHex);
  setVar("--pm-hud-success-bg", style.statusSuccessBgCss);
  setVar("--pm-hud-success-border", style.statusSuccessBorderCss);
  setVar("--pm-hud-success-ink", style.statusSuccessInkHex);
  setVar("--pm-hud-danger-bg", style.statusDangerBgCss);
  setVar("--pm-hud-danger-border", style.statusDangerBorderCss);
  setVar("--pm-hud-danger-ink", style.statusDangerInkHex);
  setVar("--pm-hud-shadow", style.shadowCss);
}

/**
 * Builds a cohesive set of zero-network procedural PBR craft materials (`ground`, `heroPrimary`, `heroAccent`)
 * driven directly from an `ArtRecipe` binding with clean `applyRecipe()` & `dispose()`.
 */
export function createStarterCraftStageMaterials(
  recipeOrFamily?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null,
  opts: StarterCraftStageMaterialsOptions = {},
): StarterCraftStageMaterialsHandle {
  let activeRecipe = resolveRecipe(recipeOrFamily);
  const quality: CraftRenderQuality = opts.quality ?? "balanced";
  const seed = Math.floor(opts.seed ?? 1337) >>> 0;

  const ground = createCraftMaterial({
    recipe: activeRecipe,
    role: "ground",
    quality,
    seed: seed ^ 0x111,
    repeat: opts.groundRepeat ?? [2, 2],
  });
  const heroPrimary = createCraftMaterial({
    recipe: activeRecipe,
    role: "hero",
    quality,
    seed: seed ^ 0x222,
  });
  const heroAccent = createCraftMaterial({
    recipe: activeRecipe,
    role: "accent",
    quality,
    seed: seed ^ 0x333,
  });

  let disposed = false;
  return {
    get family() {
      return activeRecipe.family;
    },
    quality,
    ground,
    heroPrimary,
    heroAccent,
    applyRecipe(next) {
      if (disposed) return;
      activeRecipe = resolveRecipe(next, activeRecipe.family);
      ground.applyRecipe(activeRecipe);
      heroPrimary.applyRecipe(activeRecipe);
      heroAccent.applyRecipe(activeRecipe);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ground.dispose();
      heroPrimary.dispose();
      heroAccent.dispose();
    },
  };
}

function hasAnyCraftOrTexturedMaterial(object: THREE.Object3D): boolean {
  let foundUntexturedPlain = false;
  object.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    if (mesh.userData?.pmIgnoreArtRecipe === true) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const alreadyCraftedOrTextured = mats.some((mat) => {
      if (!mat) return true;
      if (mat.userData?.pmIgnoreArtRecipe === true || mat.userData?.pressmakeCraftFamily) return true;
      return Object.values(mat).some((val) => val instanceof THREE.Texture);
    });
    if (!alreadyCraftedOrTextured) {
      foundUntexturedPlain = true;
    }
  });
  return !foundUntexturedPlain;
}

/**
 * Applies recipe-matched procedural finish to untextured placeholder focal objects while leaving
 * already-textured GLBs, explicit craft materials, and opt-out meshes completely untouched.
 */
export function applyStarterFocusMaterialTuning(
  object: THREE.Object3D,
  recipeOrFamily?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null,
  opts?: {
    readonly scene?: THREE.Scene;
    readonly quality?: CraftRenderQuality;
    readonly seed?: number;
  },
): CraftObjectFinishHandle | null {
  if (hasAnyCraftOrTexturedMaterial(object)) return null;
  const recipe = resolveRecipe(recipeOrFamily);
  return applyCraftFinishToObject(object, recipe, {
    role: "hero",
    quality: opts?.quality ?? "balanced",
    seed: opts?.seed ?? 707,
    ...(opts?.scene ? { scene: opts.scene } : {}),
    preserveTexturedMaterials: true,
  });
}

/** Creates a deterministic 3-shot safe-frame camera stager bound to an `ArtRecipe`. */
export function createStarterCameraStager(
  recipeOrFamily?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null,
  opts?: {
    readonly initialShot?: CraftCameraShotId;
    readonly viewport?: CraftViewportSpec;
    readonly anchorPosition?: readonly [number, number, number];
    readonly subjectRadius?: number;
    readonly reducedMotion?: boolean;
  },
): CraftCameraStagerHandle {
  const recipe = resolveRecipe(recipeOrFamily);
  return createCraftCameraStager({
    recipe,
    initialShot: opts?.initialShot ?? "opening",
    ...(opts?.viewport ? { viewport: opts.viewport } : {}),
    anchor: {
      position: opts?.anchorPosition ?? [0, 0.9, 0],
      subjectRadius: opts?.subjectRadius ?? 1.05,
    },
    ...(opts?.reducedMotion !== undefined ? { reducedMotion: opts.reducedMotion } : {}),
  });
}

function buildConfiguredTrackSet(
  input: StarterEventAudioOptions["configuredTracks"],
): ReadonlySet<string> {
  const set = new Set<string>();
  if (!input) return set;
  if (input instanceof Set || Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string" && item.trim()) {
        set.add(item.trim().toLowerCase());
      }
    }
    return set;
  }
  for (const [key, val] of Object.entries(input)) {
    const cleanKey = key.trim().toLowerCase();
    if (!cleanKey) continue;
    if (val === true || (typeof val === "string" && val.trim().length > 0)) {
      set.add(cleanKey);
    }
  }
  return set;
}

function classifyStarterEventCategory(eventKind: string): "action" | "success" | "failure" | null {
  const normalized = eventKind.trim().toLowerCase();
  if (!normalized) return null;
  if (SUCCESS_EVENT_RE.test(normalized)) return "success";
  if (FAILURE_EVENT_RE.test(normalized)) return "failure";
  if (ACTION_EVENT_RE.test(normalized)) return "action";
  return null;
}

/** Maps a gameplay event + ArtRecipe into a resonant procedural cue & pitch tuning. */
export function resolveStarterAudioCue(
  eventKind: string,
  recipeOrFamily?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null,
): { readonly cue: CraftJuiceCueId; readonly pitchScale: number; readonly category: "action" | "success" | "failure" } | null {
  const recipe = resolveRecipe(recipeOrFamily);
  const direct = resolveJuiceCueFromEvent(eventKind);
  const category = classifyStarterEventCategory(eventKind);

  if (category === "success") {
    return { cue: direct ?? "puzzle_solve_chime", pitchScale: 1.0, category: "success" };
  }
  if (category === "failure") {
    return { cue: direct ?? "error_jam_buzz", pitchScale: 1.0, category: "failure" };
  }
  if (direct) {
    const resolvedCategory =
      direct === "puzzle_solve_chime" ? "success" : direct === "error_jam_buzz" ? "failure" : "action";
    return { cue: direct, pitchScale: 1.0, category: resolvedCategory };
  }
  if (category === "action") {
    switch (recipe.family) {
      case "sunlit-craft-ceramic":
        // Sustained warm kiln ceramic chime (~355ms) so slow software WebGL frames hear it cleanly.
        return { cue: "gear_lock_click", pitchScale: 0.76, category: "action" };
      case "kinetic-arcade-coastal":
        return { cue: "boost_burst", pitchScale: 1.04, category: "action" };
      case "atmospheric-twilight-noir":
        return { cue: "collision_thud", pitchScale: 0.92, category: "action" };
      case "tactile-clockwork-diorama":
      default:
        return {
          cue: getBoundArtRecipeCraftSurfacePreset(recipe).defaultJuiceCue,
          pitchScale: 1.0,
          category: "action",
        };
    }
  }
  return null;
}

function isSynthesizableAudioContext(
  ctx: AudioContext | CraftAudioContextLike | null | undefined,
): ctx is StarterAudioContextTapLike {
  if (!ctx || typeof ctx !== "object") return false;
  const c = ctx as Partial<CraftAudioContextLike>;
  return (
    typeof c.createGain === "function" &&
    typeof c.createOscillator === "function" &&
    typeof c.createBiquadFilter === "function" &&
    typeof c.createBuffer === "function" &&
    typeof c.createBufferSource === "function" &&
    Boolean(c.destination)
  );
}

/**
 * Shared event-driven synthesized audio controller for starter & `createOriginalThreeGame` projects:
 * - Routes through a single clean `tapGain -> destination` + 2048-sample `AnalyserNode` output
 * - Reuses caller's trusted-gesture `AudioContext` (never double-closes externally owned contexts)
 * - Triggers ONLY on real gameplay events (`action`, `success`, `failure`) when no external track is configured
 * - Guarantees strict mute silence (`audioOutputPeak === 0`, zero scheduled voices) & leak-free `reset()` / `dispose()`
 */
export function createStarterEventAudio(options: StarterEventAudioOptions = {}): StarterEventAudioHandle {
  let activeRecipe = resolveRecipe(options.recipe);
  const initialSeed = options.seed ?? 4201;
  let masterVolume = clamp(
    typeof options.masterVolume === "number" && Number.isFinite(options.masterVolume) ? options.masterVolume : 0.62,
    0,
    1.5,
  );
  let muted = Boolean(options.muted);
  let disposed = false;

  const configuredTrackSet = buildConfiguredTrackSet(options.configuredTracks);

  let rawCtx: (AudioContext | CraftAudioContextLike) | null = options.audioContext ?? null;
  let ownsRawCtx = false;
  let tapGain: StarterTapGainLike | null = null;
  let analyser: {
    fftSize: number;
    getFloatTimeDomainData(target: Float32Array): void;
    disconnect(): void;
  } | null = null;
  const sampleBuffer = new Float32Array(STARTER_AUDIO_ANALYSER_FFT_SIZE);

  let previousPeak = 0;
  let maxPeakDelta = 0;

  const syncTapGain = (): void => {
    if (!tapGain) return;
    const target = muted ? 0 : 1;
    const t = rawCtx && Number.isFinite(rawCtx.currentTime) ? rawCtx.currentTime : 0;
    try {
      tapGain.gain.cancelScheduledValues?.(t);
      tapGain.gain.setValueAtTime(target, t);
    } catch {
      // Fall back to direct value assignment on minimal mocks
    }
    tapGain.gain.value = target;
  };

  const ensureTapForContext = (candidate: AudioContext | CraftAudioContextLike | null): CraftAudioContextLike | null => {
    if (!isSynthesizableAudioContext(candidate) || candidate.state === "closed") return null;
    if (!tapGain || rawCtx !== candidate) {
      if (tapGain) {
        try {
          tapGain.disconnect();
        } catch {
          // Ignore disconnect error on swapped context
        }
      }
      if (analyser) {
        try {
          analyser.disconnect();
        } catch {
          // Ignore disconnect error on swapped context
        }
      }
      tapGain = null;
      analyser = null;

      try {
        const gain = candidate.createGain() as unknown as StarterTapGainLike;
        gain.gain.value = muted ? 0 : 1;
        gain.connect(candidate.destination);
        tapGain = gain;
        if (typeof candidate.createAnalyser === "function") {
          const meter = candidate.createAnalyser();
          meter.fftSize = STARTER_AUDIO_ANALYSER_FFT_SIZE;
          gain.connect(meter);
          analyser = meter;
        }
      } catch {
        tapGain = null;
        analyser = null;
        return null;
      }
    }

    const activeTap = tapGain;
    if (!activeTap) return null;
    return {
      get currentTime() {
        return candidate.currentTime;
      },
      get sampleRate() {
        return candidate.sampleRate;
      },
      get state() {
        return candidate.state;
      },
      get destination() {
        return activeTap as unknown as CraftAudioContextLike["destination"];
      },
      resume: () => Promise.resolve(candidate.resume()),
      // Close is managed by StarterEventAudioHandle (never double-close caller-owned contexts).
      close: async () => {},
      createOscillator: () => candidate.createOscillator(),
      createGain: () => candidate.createGain(),
      createBiquadFilter: () => candidate.createBiquadFilter(),
      createBuffer: (channels: number, length: number, sampleRate: number) =>
        candidate.createBuffer(channels, length, sampleRate),
      createBufferSource: () => candidate.createBufferSource(),
      ...(typeof candidate.createDynamicsCompressor === "function"
        ? { createDynamicsCompressor: () => candidate.createDynamicsCompressor!() }
        : {}),
    };
  };

  const createOwnedContext = (): AudioContext | CraftAudioContextLike | null => {
    if (options.audioContextFactory) {
      const created = options.audioContextFactory();
      if (created) ownsRawCtx = true;
      return created;
    }
    const g = globalThis as unknown as {
      AudioContext?: new () => AudioContext;
      webkitAudioContext?: new () => AudioContext;
    };
    const Ctor = g.AudioContext ?? g.webkitAudioContext;
    if (typeof Ctor !== "function") return null;
    try {
      const created = new Ctor();
      ownsRawCtx = true;
      return created;
    } catch {
      return null;
    }
  };

  const synth: CraftAudioSynthHandle = createCraftAudioSynth({
    seed: initialSeed,
    masterVolume,
    audioContextFactory: () => {
      if (!rawCtx || rawCtx.state === "closed") {
        rawCtx = createOwnedContext();
      }
      return ensureTapForContext(rawCtx);
    },
  });
  synth.setMuted(muted);

  const attachAudioContext = (ctx: AudioContext | CraftAudioContextLike | null): void => {
    if (disposed || !ctx) return;
    if (rawCtx === ctx && tapGain) return;
    rawCtx = ctx;
    ownsRawCtx = false;
    if (isSynthesizableAudioContext(ctx)) {
      synth.unlock();
      syncTapGain();
    }
  };

  const unlock = (externalCtx?: AudioContext | CraftAudioContextLike | null): void => {
    if (disposed) return;
    if (externalCtx) {
      attachAudioContext(externalCtx);
    }
    synth.unlock();
    if (!tapGain && rawCtx && rawCtx.state === "suspended" && typeof rawCtx.resume === "function") {
      try {
        void Promise.resolve(rawCtx.resume()).catch(() => {});
      } catch {
        // Ignore resume rejection in restricted contexts
      }
    }
    syncTapGain();
  };

  const hasExternalTrack = (eventKind: string): boolean => {
    const clean = eventKind.trim().toLowerCase();
    if (!clean) return false;
    if (configuredTrackSet.has("*") || configuredTrackSet.has("all") || configuredTrackSet.has(clean)) {
      return true;
    }
    const category = classifyStarterEventCategory(clean);
    if (category && configuredTrackSet.has(category)) return true;
    if (options.hasExternalTrack) {
      try {
        if (options.hasExternalTrack(eventKind) || (category && options.hasExternalTrack(category))) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  };

  const triggerEvent: StarterEventAudioHandle["triggerEvent"] = (eventKind, opts) => {
    if (disposed || muted) return false;
    if (!opts?.force && hasExternalTrack(eventKind)) return false;
    const resolved = resolveStarterAudioCue(eventKind, activeRecipe);
    if (!resolved) return false;
    return synth.playCue(resolved.cue, {
      intensity: opts?.intensity ?? 1.0,
      pitchScale: opts?.pitchScale ?? resolved.pitchScale,
    });
  };

  const getAudioTelemetry = (): StarterAudioTelemetry => {
    const stats = synth.getStats();
    const state: AudioContextState | "unavailable" = disposed
      ? "closed"
      : (rawCtx?.state ?? "unavailable");
    const unlocked = !disposed && state === "running";

    if (muted || !unlocked || !analyser) {
      previousPeak = 0;
      if (muted) maxPeakDelta = 0;
      return {
        audioMuted: muted,
        audioUnlocked: unlocked,
        audioContextState: state,
        audioCueCount: stats.cueCount,
        audioPeakDelta: 0,
        audioOutputPeak: 0,
      };
    }

    let peak = 0;
    try {
      analyser.getFloatTimeDomainData(sampleBuffer);
      for (let i = 0; i < sampleBuffer.length; i += 1) {
        const sample = sampleBuffer[i]!;
        if (!Number.isFinite(sample)) continue;
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
      }
    } catch {
      peak = 0;
    }

    const clampedPeak = clamp(peak, 0, 2);
    const delta = Math.max(0, clampedPeak - previousPeak);
    if (delta > maxPeakDelta) maxPeakDelta = delta;
    previousPeak = clampedPeak;

    return {
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: state,
      audioCueCount: stats.cueCount,
      audioPeakDelta: Number(clamp(maxPeakDelta, 0, 2).toFixed(6)),
      audioOutputPeak: Number(clampedPeak.toFixed(6)),
    };
  };

  return {
    attachAudioContext,
    unlock,
    setMuted(nextMuted: boolean) {
      if (disposed) return;
      muted = Boolean(nextMuted);
      synth.setMuted(muted);
      if (muted) {
        previousPeak = 0;
        maxPeakDelta = 0;
      }
      syncTapGain();
    },
    isMuted: () => muted,
    setVolume(volume: number) {
      if (disposed || !Number.isFinite(volume)) return;
      masterVolume = clamp(volume, 0, 1.5);
      synth.setVolume(masterVolume);
    },
    setRecipe(next) {
      if (disposed) return;
      activeRecipe = resolveRecipe(next, activeRecipe.family);
    },
    hasExternalTrack,
    triggerEvent,
    reset(seed?: number) {
      if (disposed) return;
      synth.reset(seed);
      synth.setVolume(masterVolume);
      synth.setMuted(muted);
      previousPeak = 0;
      maxPeakDelta = 0;
      syncTapGain();
    },
    getAudioTelemetry,
    getStats: () => synth.getStats(),
    dispose() {
      if (disposed) return;
      disposed = true;
      synth.dispose();
      try {
        tapGain?.disconnect();
        analyser?.disconnect();
      } catch {
        // Ignore teardown disconnect errors
      }
      tapGain = null;
      analyser = null;
      if (rawCtx && ownsRawCtx && typeof rawCtx.close === "function") {
        try {
          void Promise.resolve(rawCtx.close()).catch(() => {});
        } catch {
          // Ignore teardown close errors
        }
      }
      rawCtx = null;
      ownsRawCtx = false;
    },
  };
}
