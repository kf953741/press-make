/**
 * Declarative custom 3D GPU VFX recipe contract, budget summary, and anti-white-block sanitizer.
 *
 * Pure TypeScript, zero `three` / `node:*` imports so `@pressmake/protocol`, `@pressmake/agent`,
 * `@pressmake/core`, and `@pressmake/playtest` share one canonical specification.
 */

export const VFX_RECIPE_SCHEMA_VERSION = 1 as const;

export const VFX_RECIPE_PRESET_IDS = [
  "arcane-comet",
  "crescent-slash",
  "flame-pillar",
  "thunder-strike",
  "mending-aura",
  "toon-blast",
  "rift-portal",
  "spiral-ward",
  "frost-nova",
  "nova-beam",
  "meteor-strike",
  "petal-storm",
  "holy-smite",
  "hex-barrier",
  "toxic-cloud",
  "triple-slash",
  "level-up",
  "black-hole",
  "dash-trail",
  "tidal-geyser",
  "manga-impact",
  "speed-rush",
  "menace-aura",
  "ink-slash",
  "fury-mark",
  "heart-flutter",
] as const;

export type VfxPresetId = (typeof VFX_RECIPE_PRESET_IDS)[number];
export type VfxRecipePresetId = VfxPresetId;

export const VFX_RECIPE_PALETTE_IDS = [
  "blood",
  "ember",
  "gold",
  "toxic",
  "jade",
  "frost",
  "azure",
  "arcane",
  "rose",
  "ash",
] as const;

export type VfxPaletteId = (typeof VFX_RECIPE_PALETTE_IDS)[number];
export type VfxPaletteInput = VfxPaletteId | readonly string[];

export const VFX_RECIPE_EASE_NAMES = [
  "linear",
  "in",
  "out",
  "inOut",
  "cubicIn",
  "cubicOut",
  "expoIn",
  "expoOut",
  "backOut",
] as const;

export type VfxEaseName = (typeof VFX_RECIPE_EASE_NAMES)[number];

export const VFX_RECIPE_SURFACE_MODES = ["daylight", "dark"] as const;
export type VfxSurfaceMode = (typeof VFX_RECIPE_SURFACE_MODES)[number];

export const VFX_RECIPE_DAYLIGHT_ROLES = ["standard", "core", "ink", "comic", "shell"] as const;
export type VfxDaylightRole = (typeof VFX_RECIPE_DAYLIGHT_ROLES)[number];

export const VFX_RECIPE_NOISE_TYPES = [
  "clouds",
  "flames",
  "cells",
  "sigil",
  "none",
  "streaks",
  "waves",
  "dots",
  "image",
  "hex",
] as const;

export type VfxNoiseType = (typeof VFX_RECIPE_NOISE_TYPES)[number];

export const VFX_RECIPE_GRAD_MAP_MODES = ["life", "noise", "v"] as const;
export type VfxGradMapMode = (typeof VFX_RECIPE_GRAD_MAP_MODES)[number];

export const VFX_RECIPE_SPRITE_SHAPES = [
  "glow",
  "disc",
  "ring",
  "star",
  "streak",
  "smoke",
  "flame",
  "diamond",
  "shard",
  "cross",
  "crescent",
  "square",
  "image",
  "heart",
  "drop",
  "vein",
  "bang",
  "spiral",
] as const;

export type VfxSpriteShape = (typeof VFX_RECIPE_SPRITE_SHAPES)[number];

export const VFX_RECIPE_PARTICLE_EMIT_MODES = ["stream", "burst"] as const;
export type VfxParticleEmitMode = (typeof VFX_RECIPE_PARTICLE_EMIT_MODES)[number];

export const VFX_RECIPE_PARTICLE_PATH_EMIT_MODES = ["follow", "along"] as const;
export type VfxParticlePathEmitMode = (typeof VFX_RECIPE_PARTICLE_PATH_EMIT_MODES)[number];

export const VFX_RECIPE_PARTICLE_MOTION_MODES = ["free", "path"] as const;
export type VfxParticleMotionMode = (typeof VFX_RECIPE_PARTICLE_MOTION_MODES)[number];

export const VFX_RECIPE_PARTICLE_EMITTER_SHAPES = ["point", "sphere", "ring", "box", "line"] as const;
export type VfxParticleEmitterShape = (typeof VFX_RECIPE_PARTICLE_EMITTER_SHAPES)[number];

export const VFX_RECIPE_RIBBON_MODES = ["travel", "full"] as const;
export type VfxRibbonMode = (typeof VFX_RECIPE_RIBBON_MODES)[number];

export const VFX_RECIPE_RIBBON_FACES = ["camera", "flat", "upright"] as const;
export type VfxRibbonFace = (typeof VFX_RECIPE_RIBBON_FACES)[number];

export const VFX_RECIPE_MESH_PRIMITIVES = [
  "ring",
  "disc",
  "cylinder",
  "sphere",
  "dome",
  "torus",
  "plane",
  "spikes",
  "burst",
] as const;

export type VfxMeshPrimitive = (typeof VFX_RECIPE_MESH_PRIMITIVES)[number];

export const VFX_RECIPE_MESH_FACINGS = ["none", "camera"] as const;
export type VfxMeshFacing = (typeof VFX_RECIPE_MESH_FACINGS)[number];

export const VFX_RECIPE_MANGA_MODES = ["focus", "speed", "burst", "tone", "impact"] as const;
export type VfxMangaMode = (typeof VFX_RECIPE_MANGA_MODES)[number];

export type VfxVec3Tuple = readonly [number, number, number];

export interface VfxCurvePoint {
  readonly t: number;
  readonly v: number;
}

export interface VfxGradientStop {
  t: number;
  c: string;
}

export interface VfxPathSpec {
  readonly id: string;
  readonly name: string;
  readonly points: readonly VfxVec3Tuple[];
  readonly closed?: boolean;
}

export interface VfxBaseLayerSpec {
  id: string;
  name: string;
  visible: boolean;
  start: number;
  dur: number;
  pos: [number, number, number];
  pathId: string | null;
  pathFrom: number;
  pathTo: number;
  pathEase: VfxEaseName;
  additive: number;
  intensity: number;
  alpha: number;
  grad: VfxGradientStop[];
  alphaCurve: readonly VfxCurvePoint[];
  sizeCurve: readonly VfxCurvePoint[];
  visCurve: readonly VfxCurvePoint[];
  daylightRole?: VfxDaylightRole;
}

export interface VfxSurfaceLayerProps {
  noise: VfxNoiseType;
  tile: [number, number];
  scroll: [number, number];
  contrast: number;
  distort: number;
  tile2: [number, number];
  scroll2: [number, number];
  skew: number;
  cut: number;
  fill: number;
  soft: number;
  edgeBoost: number;
  edgeW: number;
  core: number;
  coreThr: number;
  bands: number;
  gradMap: VfxGradMapMode;
  texColor: boolean;
  texLuma: boolean;
}

export interface VfxParticleLayerSpec extends VfxBaseLayerSpec {
  readonly type: "particles";
  count: number;
  emit: VfxParticleEmitMode;
  burstSpread: number;
  loop: boolean;
  life: [number, number];
  seed: number;
  emitMode: VfxParticlePathEmitMode;
  alignPath: boolean;
  motion: VfxParticleMotionMode;
  pathTravel: number;
  shape: VfxParticleEmitterShape;
  radius: number;
  thickness: number;
  shapeScale: [number, number, number];
  rot: [number, number, number];
  speed: [number, number];
  dir: [number, number, number];
  spread: number;
  radial: [number, number];
  gravity: number;
  drag: number;
  orbit: number;
  converge: number;
  turbAmp: number;
  turbFreq: number;
  turbSpeed: number;
  size: [number, number];
  stretch: number;
  rotRand: number;
  spin: number;
  sprite: VfxSpriteShape;
  soft: number;
  halo: number;
  core: number;
  dissolve: number;
  shade: number;
  hueVar: number;
  flicker: number;
  flipCols: number;
  flipRows: number;
  flipFps: number;
  texColor: boolean;
  texLuma: boolean;
}

export interface VfxRibbonLayerSpec extends VfxBaseLayerSpec, VfxSurfaceLayerProps {
  readonly type: "ribbon";
  mode: VfxRibbonMode;
  travel: number;
  tailDelay: number;
  len: number;
  width: number;
  face: VfxRibbonFace;
  strands: number;
  strandVar: number;
  helixR: number;
  helixTurns: number;
  helixSpin: number;
  jitAmp: number;
  jitFreq: number;
  jitRate: number;
  pin: number;
  anchor: boolean;
  edgePow: number;
  bias: number;
  tailErode: number;
}

export interface VfxMeshLayerSpec extends VfxBaseLayerSpec, VfxSurfaceLayerProps {
  readonly type: "mesh";
  prim: VfxMeshPrimitive;
  inner: number;
  taper: number;
  spikes: number;
  seed: number;
  size: [number, number, number];
  rot: [number, number, number];
  spin: number;
  facing: VfxMeshFacing;
  alignPath: boolean;
  twist: number;
  wobble: number;
  wobTile: number;
  wobSpeed: number;
  fadeV0: number;
  fadeV1: number;
  fresnel: number;
  fresPow: number;
  depthWrite?: boolean;
}

export interface VfxScreenLayerSpec {
  readonly type: "screen";
  id: string;
  name: string;
  visible: boolean;
  start: number;
  dur: number;
  flashColor: string;
  flashAmt: number;
  shakeAmp: number;
  shakeFreq: number;
  visCurve: readonly VfxCurvePoint[];
}

export interface VfxMangaLayerSpec {
  readonly type: "manga";
  id: string;
  name: string;
  visible: boolean;
  start: number;
  dur: number;
  mode: VfxMangaMode;
  color: string;
  color2: string;
  opacity: number;
  density: number;
  visCurve: readonly VfxCurvePoint[];
}

export type VfxLayerSpec =
  | VfxParticleLayerSpec
  | VfxRibbonLayerSpec
  | VfxMeshLayerSpec
  | VfxScreenLayerSpec
  | VfxMangaLayerSpec;

export interface VfxRecipeDocument {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly basePreset?: VfxPresetId;
  readonly replaceLayers?: boolean;
  readonly palette?: VfxPaletteInput;
  readonly scale?: number;
  readonly durationSec?: number;
  readonly durationScale?: number;
  readonly intensityScale?: number;
  readonly surfaceMode?: VfxSurfaceMode;
  readonly contrastBoost?: number;
  readonly darkRim?: number;
  readonly swatch?: readonly [string, string, string];
  readonly tags?: readonly string[];
  readonly paths: readonly VfxPathSpec[];
  readonly layers: readonly VfxLayerSpec[];
}

export interface VfxRecipeBudgetSummary {
  readonly usesBasePreset: boolean;
  readonly basePresetId: VfxPresetId | null;
  readonly replaceLayers: boolean;
  readonly pathCount: number;
  readonly totalPathPoints: number;
  readonly layerCount: number;
  readonly spatialLayerCount: number;
  readonly particleLayerCount: number;
  readonly ribbonLayerCount: number;
  readonly meshLayerCount: number;
  readonly screenLayerCount: number;
  readonly mangaLayerCount: number;
  readonly totalParticles: number;
  readonly totalRibbonStrands: number;
  readonly estimatedDrawCalls: number;
  readonly durationSec: number;
  readonly effectiveSurfaceMode: VfxSurfaceMode;
}

export interface VfxRecipeValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type VfxRecipeValidationResult =
  | {
      readonly ok: true;
      readonly recipe: VfxRecipeDocument;
      readonly warnings: readonly string[];
      readonly errors: readonly [];
      readonly issues: readonly [];
      readonly budget: VfxRecipeBudgetSummary;
    }
  | {
      readonly ok: false;
      readonly recipe?: undefined;
      readonly warnings: readonly string[];
      readonly errors: readonly string[];
      readonly issues: readonly VfxRecipeValidationIssue[];
      readonly budget?: undefined;
    };

export interface SanitizeVfxRecipeOptions {
  readonly surfaceMode?: VfxSurfaceMode;
  readonly overrideId?: string;
}

export const VFX_RECIPE_LIMITS = Object.freeze({
  maxJsonBytes: 512 * 1024,
  maxJsonDepth: 24,
  idPattern: /^[a-z0-9][a-z0-9_-]{0,63}$/,
  minNameLength: 1,
  maxNameLength: 80,
  maxDescriptionLength: 240,
  maxPaths: 8,
  minPathPoints: 2,
  maxPathPoints: 32,
  coordMin: -25,
  coordMax: 25,
  maxLayers: 12,
  minParticleCount: 1,
  maxParticleCount: 400,
  minRibbonStrands: 1,
  maxRibbonStrands: 12,
  minDurationSec: 0.15,
  maxDurationSec: 12,
  minScale: 0.1,
  maxScale: 10,
  minDurationScale: 0.2,
  maxDurationScale: 5,
  minIntensityScale: 0.2,
  maxIntensityScaleDaylight: 2.0,
  maxIntensityScaleDark: 3.0,
  maxScreenFlashDaylight: 0.25,
  maxScreenFlashDark: 0.35,
  maxScreenShakeAmp: 0.25,
  minScreenShakeFreq: 1,
  maxScreenShakeFreq: 24,
  maxDaylightCoreStandard: 0.65,
  maxDaylightCoreHighlight: 0.85,
  maxDaylightIntensitySurface: 2.6,
  maxDaylightIntensityParticleOrCore: 3.2,
  maxDarkIntensity: 5.0,
  maxMeshSpikes: 96,
  minCurvePoints: 2,
  maxCurvePoints: 16,
  maxGradientStops: 8,
  maxPaletteColors: 8,
  maxTags: 8,
} as const);

export const VFX_RECIPE_CURVE_PRESETS: Readonly<Record<string, readonly VfxCurvePoint[]>> = Object.freeze({
  flat: Object.freeze([{ t: 0, v: 1 }, { t: 1, v: 1 }]),
  up: Object.freeze([{ t: 0, v: 0 }, { t: 1, v: 1 }]),
  down: Object.freeze([{ t: 0, v: 1 }, { t: 1, v: 0 }]),
  bell: Object.freeze([{ t: 0, v: 0 }, { t: 0.3, v: 1 }, { t: 1, v: 0 }]),
  pop: Object.freeze([{ t: 0, v: 0 }, { t: 0.12, v: 1 }, { t: 1, v: 0.85 }]),
  fade: Object.freeze([{ t: 0, v: 1 }, { t: 0.55, v: 1 }, { t: 1, v: 0 }]),
  inOut: Object.freeze([{ t: 0, v: 0 }, { t: 0.15, v: 1 }, { t: 0.8, v: 1 }, { t: 1, v: 0 }]),
  grow: Object.freeze([{ t: 0, v: 0.15 }, { t: 0.35, v: 0.8 }, { t: 1, v: 1 }]),
});

const RESERVED_IDS = new Set(["__proto__", "prototype", "constructor"]);
const jsonEncoder = new TextEncoder();

/** Check the raw input before coercion, copying, or building diagnostics. */
function checkRecipeJson(input: unknown): VfxRecipeValidationIssue | null {
  let remaining = VFX_RECIPE_LIMITS.maxJsonBytes;
  const ancestors = new Set<object>();
  const tooLarge = {
    path: "$",
    code: "RECIPE_TOO_LARGE",
    message: `VFX recipe exceeds the ${VFX_RECIPE_LIMITS.maxJsonBytes}-byte JSON budget.`,
  };
  const notJson = {
    path: "$",
    code: "INVALID_DOCUMENT",
    message: "VFX recipe must contain only plain JSON objects, dense arrays and primitive values.",
  };

  function chargeString(value: string): boolean {
    // Code units are a lower bound on the UTF-8 byte count of a JSON string.
    if (value.length + 2 > remaining) return false;
    remaining -= jsonEncoder.encode(JSON.stringify(value)).byteLength;
    return remaining >= 0;
  }

  function visit(value: unknown, depth: number): VfxRecipeValidationIssue | null {
    if (depth > VFX_RECIPE_LIMITS.maxJsonDepth) {
      return { path: "$", code: "RECIPE_TOO_DEEP", message: "VFX recipe exceeds the JSON nesting limit." };
    }
    if (typeof value === "string") return chargeString(value) ? null : tooLarge;
    if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
      // Optional JS fields and non-finite numbers are handled by field sanitizers.
      remaining -= (JSON.stringify(value) ?? "null").length;
      return remaining < 0 ? tooLarge : null;
    }
    if (typeof value !== "object") return notJson;
    if (ancestors.has(value)) {
      return { path: "$", code: "CYCLIC_RECIPE", message: "VFX recipe contains a circular reference." };
    }

    const isArray = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return notJson;
    if (Object.getOwnPropertySymbols(value).length > 0) return notJson;
    remaining -= 2;
    if (remaining < 0 || (isArray && value.length > remaining)) return tooLarge;
    const keys = Object.getOwnPropertyNames(value);
    if (isArray && (keys.pop() !== "length" || keys.length !== value.length)) return notJson;
    if (keys.length > remaining) return tooLarge;
    ancestors.add(value);
    for (const [index, key] of keys.entries()) {
      if (RESERVED_IDS.has(key)) {
        return { path: "$", code: "RESERVED_KEY", message: `VFX recipe contains reserved key "${key}".` };
      }
      if (isArray && key !== String(index)) return notJson;
      remaining -= Number(index > 0) + Number(!isArray);
      if (remaining < 0 || (!isArray && !chargeString(key))) return tooLarge;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field?.enumerable || !("value" in field)) return notJson;
      const issue = visit(field.value, depth + 1);
      if (issue) return issue;
    }
    ancestors.delete(value);
    return null;
  }

  try {
    return visit(input, 0);
  } catch {
    return notJson;
  }
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return value.length <= 96 ? value : `${value.slice(0, 96)}…`;
  if (value === null || typeof value !== "object") return String(value);
  return Array.isArray(value) ? "[array]" : "[object]";
}
const PRESET_ID_SET = new Set<string>(VFX_RECIPE_PRESET_IDS);
// Kept in sync with the built-in runtime definitions by the Three.js conformance tests.
const BASE_PRESET_PATH_IDS: Readonly<Partial<Record<VfxPresetId, readonly string[]>>> = {
  "arcane-comet": ["arcane_comet_p0"],
  "crescent-slash": ["crescent_slash_p0"],
  "thunder-strike": ["thunder_strike_p0"],
  "mending-aura": ["mending_aura_p0"],
  "rift-portal": ["rift_portal_p0"],
  "spiral-ward": ["spiral_ward_p0"],
  "nova-beam": ["nova_beam_p0"],
  "meteor-strike": ["meteor_strike_p0"],
  "petal-storm": ["petal_storm_p0"],
  "holy-smite": ["holy_smite_p0"],
  "hex-barrier": ["hex_barrier_p0"],
  "triple-slash": ["triple_slash_p0", "triple_slash_p1", "triple_slash_p2"],
  "level-up": ["level_up_p0"],
  "dash-trail": ["dash_trail_p0"],
  "speed-rush": ["speed_rush_p0"],
  "ink-slash": ["ink_slash_p0"],
};
const BASE_PRESET_DURATION_SEC: Readonly<Record<VfxPresetId, number>> = {
  "arcane-comet": 2.4,
  "crescent-slash": 1.5,
  "flame-pillar": 4.8,
  "thunder-strike": 1.9,
  "mending-aura": 5.4,
  "toon-blast": 2.3,
  "rift-portal": 5.7,
  "spiral-ward": 6.2,
  "frost-nova": 2.7,
  "nova-beam": 3.25,
  "meteor-strike": 3.2,
  "petal-storm": 7.4,
  "holy-smite": 3.35,
  "hex-barrier": 5,
  "toxic-cloud": 6.2,
  "triple-slash": 1.9,
  "level-up": 2.83,
  "black-hole": 5.6,
  "dash-trail": 1.7,
  "tidal-geyser": 4,
  "manga-impact": 1.9,
  "speed-rush": 2.11,
  "menace-aura": 6.2,
  "ink-slash": 1.7,
  "fury-mark": 3.5,
  "heart-flutter": 5.5,
};
const PALETTE_ID_SET = new Set<string>(VFX_RECIPE_PALETTE_IDS);
const EASE_SET = new Set<string>(VFX_RECIPE_EASE_NAMES);
const DAYLIGHT_ROLE_SET = new Set<string>(VFX_RECIPE_DAYLIGHT_ROLES);
const NOISE_SET = new Set<string>(VFX_RECIPE_NOISE_TYPES);
const GRAD_MAP_SET = new Set<string>(VFX_RECIPE_GRAD_MAP_MODES);
const SPRITE_SET = new Set<string>(VFX_RECIPE_SPRITE_SHAPES);
const EMIT_MODE_SET = new Set<string>(VFX_RECIPE_PARTICLE_EMIT_MODES);
const PATH_EMIT_SET = new Set<string>(VFX_RECIPE_PARTICLE_PATH_EMIT_MODES);
const MOTION_SET = new Set<string>(VFX_RECIPE_PARTICLE_MOTION_MODES);
const SHAPE_SET = new Set<string>(VFX_RECIPE_PARTICLE_EMITTER_SHAPES);
const RIBBON_MODE_SET = new Set<string>(VFX_RECIPE_RIBBON_MODES);
const RIBBON_FACE_SET = new Set<string>(VFX_RECIPE_RIBBON_FACES);
const MESH_PRIM_SET = new Set<string>(VFX_RECIPE_MESH_PRIMITIVES);
const MESH_FACING_SET = new Set<string>(VFX_RECIPE_MESH_FACINGS);
const MANGA_MODE_SET = new Set<string>(VFX_RECIPE_MANGA_MODES);

const HEX_6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_3_RE = /^#[0-9a-fA-F]{3}$/;
const SAFE_FALLBACK_HEX = "#1e90ff";
const SAFE_GRAD_DEFAULTS: readonly VfxGradientStop[] = [
  { t: 0, c: "#112266" },
  { t: 0.55, c: "#2588ff" },
  { t: 1, c: "#a8ecff" },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function roundNum(n: number): number {
  const r = Math.round(n * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

function sanitizeNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  fieldPath: string,
  warnings: string[],
  integer = false,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warnings.push(`${fieldPath}: non-finite or non-numeric value replaced with default ${fallback}`);
    return fallback;
  }
  const v = integer ? Math.round(raw) : raw;
  if (v < min) {
    warnings.push(`${fieldPath}: value ${raw} clamped up to ${min}`);
    return min;
  }
  if (v > max) {
    warnings.push(`${fieldPath}: value ${raw} clamped down to ${max}`);
    return max;
  }
  return integer ? v : roundNum(v);
}

function sanitizeBoolean(raw: unknown, fallback: boolean, fieldPath: string, warnings: string[]): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") {
    warnings.push(`${fieldPath}: non-boolean value replaced with default ${String(fallback)}`);
    return fallback;
  }
  return raw;
}

function sanitizeEnum<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<string>,
  fallback: T,
  fieldPath: string,
  warnings: string[],
): T {
  if (raw === undefined) return fallback;
  if (typeof raw === "string" && allowed.has(raw)) {
    return raw as T;
  }
  warnings.push(`${fieldPath}: unsupported value "${describeValue(raw)}" replaced with "${fallback}"`);
  return fallback;
}

function sanitizeHexColor(
  raw: unknown,
  fallback: string,
  fieldPath: string,
  warnings: string[],
): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase();
    if (HEX_3_RE.test(trimmed)) {
      const r = trimmed[1]!;
      const g = trimmed[2]!;
      const b = trimmed[3]!;
      return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
  }
  warnings.push(`${fieldPath}: invalid hex color "${describeValue(raw)}" replaced with safe fallback ${fallback}`);
  return fallback;
}

function hexLuminanceAndSat(hex: string): { lum: number; sat: number } {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const sat = mx > 1e-4 ? (mx - mn) / mx : 0;
  return { lum, sat };
}

function isFlatWhiteGradient(stops: readonly VfxGradientStop[]): boolean {
  if (stops.length === 0) return false;
  return stops.every((st) => {
    const { lum, sat } = hexLuminanceAndSat(st.c);
    return lum >= 0.92 && sat <= 0.12;
  });
}

function sanitizeVec2(
  raw: unknown,
  fallback: readonly [number, number],
  min: number,
  max: number,
  fieldPath: string,
  warnings: string[],
  ordered = false,
): [number, number] {
  if (raw === undefined) return [fallback[0], fallback[1]];
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const v = sanitizeNumber(raw, fallback[0], min, max, fieldPath, warnings);
    return [v, v];
  }
  if (!Array.isArray(raw) || raw.length < 2) {
    warnings.push(`${fieldPath}: expected [number, number], replaced with default [${fallback[0]}, ${fallback[1]}]`);
    return [fallback[0], fallback[1]];
  }
  let a = sanitizeNumber(raw[0], fallback[0], min, max, `${fieldPath}[0]`, warnings);
  let b = sanitizeNumber(raw[1], fallback[1], min, max, `${fieldPath}[1]`, warnings);
  if (ordered && a > b) {
    warnings.push(`${fieldPath}: swapped inverted range [${a}, ${b}] -> [${b}, ${a}]`);
    const tmp = a;
    a = b;
    b = tmp;
  }
  return [a, b];
}

function sanitizeVec3(
  raw: unknown,
  fallback: readonly [number, number, number],
  min: number,
  max: number,
  fieldPath: string,
  warnings: string[],
): [number, number, number] {
  if (raw === undefined) return [fallback[0], fallback[1], fallback[2]];
  if (!Array.isArray(raw) || raw.length < 3) {
    warnings.push(
      `${fieldPath}: expected [x, y, z], replaced with default [${fallback[0]}, ${fallback[1]}, ${fallback[2]}]`,
    );
    return [fallback[0], fallback[1], fallback[2]];
  }
  return [
    sanitizeNumber(raw[0], fallback[0], min, max, `${fieldPath}[0]`, warnings),
    sanitizeNumber(raw[1], fallback[1], min, max, `${fieldPath}[1]`, warnings),
    sanitizeNumber(raw[2], fallback[2], min, max, `${fieldPath}[2]`, warnings),
  ];
}

function cloneCurve(pts: readonly VfxCurvePoint[]): VfxCurvePoint[] {
  return pts.map((p) => ({ t: p.t, v: p.v }));
}

function sanitizeCurve(
  raw: unknown,
  fallback: readonly VfxCurvePoint[],
  fieldPath: string,
  warnings: string[],
  maxVal = 2.0,
): VfxCurvePoint[] {
  if (raw === undefined) return cloneCurve(fallback);
  if (typeof raw === "string") {
    if (Object.hasOwn(VFX_RECIPE_CURVE_PRESETS, raw)) return cloneCurve(VFX_RECIPE_CURVE_PRESETS[raw]!);
    warnings.push(`${fieldPath}: unknown curve preset "${describeValue(raw)}", using default curve`);
    return cloneCurve(fallback);
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    warnings.push(`${fieldPath}: expected curve points array, using default curve`);
    return cloneCurve(fallback);
  }
  const capped = raw.slice(0, VFX_RECIPE_LIMITS.maxCurvePoints);
  if (raw.length > VFX_RECIPE_LIMITS.maxCurvePoints) {
    warnings.push(`${fieldPath}: truncated curve from ${raw.length} to ${VFX_RECIPE_LIMITS.maxCurvePoints} points`);
  }
  const out: VfxCurvePoint[] = [];
  for (let i = 0; i < capped.length; i += 1) {
    const item = asRecord(capped[i]);
    if (!item) {
      warnings.push(`${fieldPath}[${i}]: skipped non-object curve point`);
      continue;
    }
    const t = sanitizeNumber(item.t, i / Math.max(1, capped.length - 1), 0, 1, `${fieldPath}[${i}].t`, warnings);
    const v = sanitizeNumber(item.v, 1, 0, maxVal, `${fieldPath}[${i}].v`, warnings);
    out.push({ t, v });
  }
  if (out.length === 0) {
    warnings.push(`${fieldPath}: curve had no valid points, using default curve`);
    return cloneCurve(fallback);
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function sanitizeGradient(
  raw: unknown,
  fallback: readonly VfxGradientStop[],
  fieldPath: string,
  warnings: string[],
): VfxGradientStop[] {
  if (raw === undefined) {
    return fallback.map((s) => ({ t: s.t, c: s.c }));
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    warnings.push(`${fieldPath}: expected non-empty gradient array, replaced with safe chromatic gradient`);
    return fallback.map((s) => ({ t: s.t, c: s.c }));
  }
  const capped = raw.slice(0, VFX_RECIPE_LIMITS.maxGradientStops);
  if (raw.length > VFX_RECIPE_LIMITS.maxGradientStops) {
    warnings.push(`${fieldPath}: truncated gradient from ${raw.length} to ${VFX_RECIPE_LIMITS.maxGradientStops} stops`);
  }
  const out: VfxGradientStop[] = [];
  for (let i = 0; i < capped.length; i += 1) {
    const entry = capped[i];
    const defaultT = capped.length > 1 ? roundNum(i / (capped.length - 1)) : 0;
    const fallbackHex = fallback[Math.min(i, fallback.length - 1)]?.c ?? SAFE_FALLBACK_HEX;
    if (typeof entry === "string") {
      out.push({
        t: defaultT,
        c: sanitizeHexColor(entry, fallbackHex, `${fieldPath}[${i}]`, warnings),
      });
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) {
      warnings.push(`${fieldPath}[${i}]: invalid gradient stop replaced with safe fallback`);
      out.push({ t: defaultT, c: fallbackHex });
      continue;
    }
    const t = sanitizeNumber(rec.t, defaultT, 0, 1, `${fieldPath}[${i}].t`, warnings);
    const c = sanitizeHexColor(rec.c, fallbackHex, `${fieldPath}[${i}].c`, warnings);
    out.push({ t, c });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function sanitizePaletteInput(
  raw: unknown,
  warnings: string[],
  issues: VfxRecipeValidationIssue[],
): VfxPaletteInput | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (PALETTE_ID_SET.has(trimmed)) {
      return trimmed as VfxPaletteId;
    }
    issues.push({
      path: "palette",
      code: "INVALID_PALETTE",
      message: `Unknown palette id "${describeValue(raw)}". Allowed named palettes: ${VFX_RECIPE_PALETTE_IDS.join(", ")} (or pass an array of #rrggbb hex colors).`,
    });
    return undefined;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      issues.push({
        path: "palette",
        code: "INVALID_PALETTE",
        message: "Custom palette hex array must contain at least 1 color.",
      });
      return undefined;
    }
    const capped = raw.slice(0, VFX_RECIPE_LIMITS.maxPaletteColors);
    if (raw.length > VFX_RECIPE_LIMITS.maxPaletteColors) {
      warnings.push(`palette: truncated color array from ${raw.length} to ${VFX_RECIPE_LIMITS.maxPaletteColors} stops`);
    }
    return capped.map((item, idx) => sanitizeHexColor(item, SAFE_FALLBACK_HEX, `palette[${idx}]`, warnings));
  }
  issues.push({
    path: "palette",
    code: "INVALID_PALETTE",
    message: "palette must be a named VfxPaletteId or an array of #rrggbb hex colors.",
  });
  return undefined;
}

function sanitizeSurfaceProps(
  raw: Record<string, unknown>,
  defaults: VfxSurfaceLayerProps,
  layerPath: string,
  effectiveSurfaceMode: VfxSurfaceMode,
  daylightRole: VfxDaylightRole | undefined,
  warnings: string[],
): VfxSurfaceLayerProps {
  let noise = sanitizeEnum<VfxNoiseType>(raw.noise, NOISE_SET, defaults.noise, `${layerPath}.noise`, warnings);
  if (noise === "image") {
    warnings.push(`${layerPath}.noise: "image" noise has no bound texture in declarative recipes; replaced with "clouds" to prevent solid white blocks`);
    noise = "clouds";
  }
  const tile = sanitizeVec2(raw.tile, defaults.tile, 0.1, 32, `${layerPath}.tile`, warnings);
  const scroll = sanitizeVec2(raw.scroll, defaults.scroll, -16, 16, `${layerPath}.scroll`, warnings);
  const contrast = sanitizeNumber(raw.contrast, defaults.contrast, 0.2, 6, `${layerPath}.contrast`, warnings);
  const distort = sanitizeNumber(raw.distort, defaults.distort, 0, 3, `${layerPath}.distort`, warnings);
  const tile2 = sanitizeVec2(raw.tile2, defaults.tile2, 0.1, 32, `${layerPath}.tile2`, warnings);
  const scroll2 = sanitizeVec2(raw.scroll2, defaults.scroll2, -16, 16, `${layerPath}.scroll2`, warnings);
  const skew = sanitizeNumber(raw.skew, defaults.skew, -4, 4, `${layerPath}.skew`, warnings);
  const cut = sanitizeNumber(raw.cut, defaults.cut, 0, 0.95, `${layerPath}.cut`, warnings);
  const fill = sanitizeNumber(raw.fill, defaults.fill, 0, 1, `${layerPath}.fill`, warnings);
  const soft = sanitizeNumber(raw.soft, defaults.soft, 0.003, 0.5, `${layerPath}.soft`, warnings);
  const edgeBoost = sanitizeNumber(raw.edgeBoost, defaults.edgeBoost, 0, 3, `${layerPath}.edgeBoost`, warnings);
  const edgeW = sanitizeNumber(raw.edgeW, defaults.edgeW, 0.01, 0.6, `${layerPath}.edgeW`, warnings);
  const maxCore =
    effectiveSurfaceMode === "daylight"
      ? daylightRole === "core"
        ? VFX_RECIPE_LIMITS.maxDaylightCoreHighlight
        : VFX_RECIPE_LIMITS.maxDaylightCoreStandard
      : 1.0;
  let core = sanitizeNumber(raw.core, Math.min(defaults.core, maxCore), 0, 1, `${layerPath}.core`, warnings);
  if (effectiveSurfaceMode === "daylight" && core > maxCore) {
    warnings.push(
      `${layerPath}.core: clamped daylight core from ${core} to ${maxCore} to prevent whiteout over bright sunlit terrain`,
    );
    core = maxCore;
  }
  const coreThr = sanitizeNumber(raw.coreThr, defaults.coreThr, 0.05, 0.98, `${layerPath}.coreThr`, warnings);
  const bands = sanitizeNumber(raw.bands, defaults.bands, 0, 12, `${layerPath}.bands`, warnings, true);
  const gradMap = sanitizeEnum<VfxGradMapMode>(raw.gradMap, GRAD_MAP_SET, defaults.gradMap, `${layerPath}.gradMap`, warnings);
  const texColor = sanitizeBoolean(raw.texColor, defaults.texColor, `${layerPath}.texColor`, warnings);
  const texLuma = sanitizeBoolean(raw.texLuma, defaults.texLuma, `${layerPath}.texLuma`, warnings);
  return {
    noise,
    tile,
    scroll,
    contrast,
    distort,
    tile2,
    scroll2,
    skew,
    cut,
    fill,
    soft,
    edgeBoost,
    edgeW,
    core,
    coreThr,
    bands,
    gradMap,
    texColor,
    texLuma,
  };
}

function sanitizeSpatialIntensity(
  raw: unknown,
  fallback: number,
  layerPath: string,
  effectiveSurfaceMode: VfxSurfaceMode,
  isParticleOrCore: boolean,
  warnings: string[],
): number {
  const ceiling =
    effectiveSurfaceMode === "daylight"
      ? isParticleOrCore
        ? VFX_RECIPE_LIMITS.maxDaylightIntensityParticleOrCore
        : VFX_RECIPE_LIMITS.maxDaylightIntensitySurface
      : VFX_RECIPE_LIMITS.maxDarkIntensity;
  const safeDefault = Math.min(fallback, ceiling);
  if (raw === undefined) return safeDefault;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warnings.push(`${layerPath}.intensity: non-finite or non-numeric value replaced with default ${safeDefault}`);
    return safeDefault;
  }
  if (raw < 0.05) {
    warnings.push(`${layerPath}.intensity: value ${raw} clamped up to 0.05`);
    return 0.05;
  }
  if (raw > ceiling) {
    warnings.push(
      `${layerPath}.intensity: clamped ${effectiveSurfaceMode} intensity from ${raw} to ${ceiling} to avoid overexposure`,
    );
    return ceiling;
  }
  return roundNum(raw);
}

function deriveSwatch(
  rawSwatch: unknown,
  palette: VfxPaletteInput | undefined,
  layers: readonly VfxLayerSpec[],
  warnings: string[],
): readonly [string, string, string] | undefined {
  if (Array.isArray(rawSwatch) && rawSwatch.length >= 3) {
    return [
      sanitizeHexColor(rawSwatch[0], "#112266", "swatch[0]", warnings),
      sanitizeHexColor(rawSwatch[1], "#2588ff", "swatch[1]", warnings),
      sanitizeHexColor(rawSwatch[2], "#a8ecff", "swatch[2]", warnings),
    ];
  }
  if (Array.isArray(palette) && palette.length >= 1) {
    const a = palette[0]!;
    const b = palette[Math.floor(palette.length / 2)] ?? a;
    const c = palette[palette.length - 1] ?? b;
    return [a, b, c];
  }
  for (const l of layers) {
    if (l.type === "particles" || l.type === "ribbon" || l.type === "mesh") {
      if (l.grad.length >= 1) {
        const a = l.grad[0]!.c;
        const b = l.grad[Math.floor(l.grad.length / 2)]!.c;
        const c = l.grad[l.grad.length - 1]!.c;
        return [a, b, c];
      }
    }
  }
  return undefined;
}

const DEFAULT_PARTICLE_SURF_GRAD: readonly VfxGradientStop[] = [
  { t: 0, c: "#fff2cc" },
  { t: 0.45, c: "#ff8c24" },
  { t: 1, c: "#8c1a08" },
];

const DEFAULT_RIBBON_SURF: VfxSurfaceLayerProps = {
  noise: "flames",
  tile: [2, 1],
  scroll: [2, 0],
  contrast: 1.5,
  distort: 0.15,
  tile2: [1, 1],
  scroll2: [0.4, 0],
  skew: 0,
  cut: 0.2,
  fill: 0.3,
  soft: 0.03,
  edgeBoost: 0.8,
  edgeW: 0.1,
  core: 0.55,
  coreThr: 0.7,
  bands: 0,
  gradMap: "noise",
  texColor: true,
  texLuma: true,
};

const DEFAULT_MESH_SURF: VfxSurfaceLayerProps = {
  noise: "clouds",
  tile: [8, 1],
  scroll: [0, 0.6],
  contrast: 1.4,
  distort: 0,
  tile2: [1, 1],
  scroll2: [0.4, 0],
  skew: 0,
  cut: 0.2,
  fill: 0.4,
  soft: 0.03,
  edgeBoost: 0.85,
  edgeW: 0.1,
  core: 0.4,
  coreThr: 0.72,
  bands: 0,
  gradMap: "noise",
  texColor: true,
  texLuma: true,
};

export function sanitizeVfxRecipe(
  input: unknown,
  options?: SanitizeVfxRecipeOptions,
): VfxRecipeValidationResult {
  const warnings: string[] = [];
  const issues: VfxRecipeValidationIssue[] = [];

  const jsonIssue = checkRecipeJson(input);
  if (jsonIssue) {
    return { ok: false, warnings, issues: [jsonIssue], errors: [`${jsonIssue.path}: ${jsonIssue.message}`] };
  }

  const root = asRecord(input);
  if (!root) {
    issues.push({
      path: "$",
      code: "INVALID_DOCUMENT",
      message: "VFX recipe must be a JSON object.",
    });
    return { ok: false, warnings, issues, errors: issues.map((i) => `${i.path}: ${i.message}`) };
  }

  if (root.schemaVersion !== VFX_RECIPE_SCHEMA_VERSION) {
    issues.push({
      path: "schemaVersion",
      code: "INVALID_SCHEMA_VERSION",
      message: `schemaVersion must be ${VFX_RECIPE_SCHEMA_VERSION} (got ${describeValue(root.schemaVersion)}).`,
    });
  }

  const rawId = options?.overrideId ?? root.id;
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id || !VFX_RECIPE_LIMITS.idPattern.test(id) || RESERVED_IDS.has(id)) {
    issues.push({
      path: "id",
      code: "INVALID_ID",
      message: `id "${describeValue(rawId ?? "")}" must match /^[a-z0-9][a-z0-9_-]{0,63}$/ and cannot be a reserved name.`,
    });
  } else if (PRESET_ID_SET.has(id)) {
    issues.push({
      path: "id",
      code: "PRESET_ID_COLLISION",
      message: `Cannot register a custom recipe with built-in preset id "${id}".`,
    });
  }

  const rawName = typeof root.name === "string" ? root.name.trim() : "";
  if (rawName.length < VFX_RECIPE_LIMITS.minNameLength || rawName.length > VFX_RECIPE_LIMITS.maxNameLength) {
    issues.push({
      path: "name",
      code: "INVALID_NAME",
      message: `name must be a non-empty string between ${VFX_RECIPE_LIMITS.minNameLength} and ${VFX_RECIPE_LIMITS.maxNameLength} characters.`,
    });
  }

  let description: string | undefined;
  if (root.description !== undefined) {
    if (typeof root.description === "string") {
      const trimmed = root.description.trim();
      if (trimmed.length > VFX_RECIPE_LIMITS.maxDescriptionLength) {
        warnings.push(`description: truncated to ${VFX_RECIPE_LIMITS.maxDescriptionLength} characters`);
        description = trimmed.slice(0, VFX_RECIPE_LIMITS.maxDescriptionLength);
      } else if (trimmed.length > 0) {
        description = trimmed;
      }
    } else {
      warnings.push("description: ignored non-string description");
    }
  }

  let explicitSurfaceMode: VfxSurfaceMode | undefined;
  const candidateSurface = options?.surfaceMode ?? root.surfaceMode;
  if (candidateSurface !== undefined) {
    if (candidateSurface === "daylight" || candidateSurface === "dark") {
      explicitSurfaceMode = candidateSurface;
    } else {
      warnings.push(`surfaceMode: unsupported value "${describeValue(candidateSurface)}" replaced with "daylight"`);
      explicitSurfaceMode = "daylight";
    }
  }
  const effectiveSurfaceMode: VfxSurfaceMode = explicitSurfaceMode ?? "daylight";

  let basePreset: VfxPresetId | undefined;
  if (root.basePreset !== undefined) {
    if (typeof root.basePreset === "string" && PRESET_ID_SET.has(root.basePreset)) {
      basePreset = root.basePreset as VfxPresetId;
    } else {
      issues.push({
        path: "basePreset",
        code: "INVALID_BASE_PRESET",
        message: `Unknown basePreset "${describeValue(root.basePreset)}". Must be one of the 26 built-in VFX preset IDs.`,
      });
    }
  }

  const replaceLayers = root.replaceLayers !== undefined
    ? sanitizeBoolean(root.replaceLayers, false, "replaceLayers", warnings)
    : undefined;
  if (replaceLayers && !basePreset) {
    issues.push({
      path: "replaceLayers",
      code: "MISSING_BASE_PRESET",
      message: "replaceLayers=true requires a basePreset.",
    });
  }

  let palette = sanitizePaletteInput(root.palette, warnings, issues);
  if (effectiveSurfaceMode === "daylight" && Array.isArray(palette) && palette.length > 1 &&
    isFlatWhiteGradient(palette.map((c) => ({ t: 0, c })))) {
    warnings.push("palette: flat near-white palette in daylight mode replaced with a chromatic palette.");
    palette = SAFE_GRAD_DEFAULTS.map((stop) => stop.c);
  }

  const scale =
    root.scale !== undefined
      ? sanitizeNumber(root.scale, 1, VFX_RECIPE_LIMITS.minScale, VFX_RECIPE_LIMITS.maxScale, "scale", warnings)
      : undefined;

  const durationScale =
    root.durationScale !== undefined
      ? sanitizeNumber(
          root.durationScale,
          1,
          VFX_RECIPE_LIMITS.minDurationScale,
          VFX_RECIPE_LIMITS.maxDurationScale,
          "durationScale",
          warnings,
        )
      : undefined;

  const maxIntScale =
    effectiveSurfaceMode === "daylight"
      ? VFX_RECIPE_LIMITS.maxIntensityScaleDaylight
      : VFX_RECIPE_LIMITS.maxIntensityScaleDark;
  const intensityScale =
    root.intensityScale !== undefined
      ? sanitizeNumber(
          root.intensityScale,
          1,
          VFX_RECIPE_LIMITS.minIntensityScale,
          maxIntScale,
          "intensityScale",
          warnings,
        )
      : undefined;

  const contrastBoost =
    root.contrastBoost !== undefined
      ? sanitizeNumber(root.contrastBoost, 1, 0.5, 2.0, "contrastBoost", warnings)
      : undefined;

  const darkRim =
    root.darkRim !== undefined
      ? sanitizeNumber(root.darkRim, effectiveSurfaceMode === "daylight" ? 1 : 0, 0, 2.0, "darkRim", warnings)
      : undefined;

  const explicitDurationSec =
    root.durationSec !== undefined
      ? sanitizeNumber(
          root.durationSec,
          1.6,
          VFX_RECIPE_LIMITS.minDurationSec,
          VFX_RECIPE_LIMITS.maxDurationSec,
          "durationSec",
          warnings,
        )
      : undefined;

  // ── Paths ──
  const paths: VfxPathSpec[] = [];
  const pathIds = new Set<string>();
  let totalPathPoints = 0;

  if (root.paths !== undefined) {
    if (!Array.isArray(root.paths)) {
      issues.push({ path: "paths", code: "INVALID_PATHS", message: "paths must be an array." });
    } else if (root.paths.length > VFX_RECIPE_LIMITS.maxPaths) {
      issues.push({
        path: "paths",
        code: "TOO_MANY_PATHS",
        message: `paths count (${root.paths.length}) exceeds maximum of ${VFX_RECIPE_LIMITS.maxPaths}.`,
      });
    } else {
      for (let i = 0; i < root.paths.length; i += 1) {
        const pPath = `paths[${i}]`;
        const pObj = asRecord(root.paths[i]);
        if (!pObj) {
          issues.push({ path: pPath, code: "INVALID_PATH", message: "Each path entry must be an object." });
          continue;
        }
        const pid = typeof pObj.id === "string" && pObj.id.trim().length > 0 ? pObj.id.trim() : `path_${i}`;
        if (!VFX_RECIPE_LIMITS.idPattern.test(pid) || RESERVED_IDS.has(pid)) {
          issues.push({
            path: `${pPath}.id`,
            code: "INVALID_PATH_ID",
            message: `Path id "${describeValue(pid)}" must match /^[a-z0-9][a-z0-9_-]{0,63}$/ and cannot be a reserved name.`,
          });
          continue;
        }
        if (pathIds.has(pid)) {
          issues.push({
            path: `${pPath}.id`,
            code: "DUPLICATE_PATH_ID",
            message: `Duplicate path id "${pid}".`,
          });
          continue;
        }
        const pname =
          typeof pObj.name === "string" && pObj.name.trim().length > 0
            ? pObj.name.trim().slice(0, VFX_RECIPE_LIMITS.maxNameLength)
            : pid;
        if (!Array.isArray(pObj.points)) {
          issues.push({
            path: `${pPath}.points`,
            code: "INVALID_PATH_POINTS",
            message: "Path points must be an array of [x, y, z] tuples.",
          });
          continue;
        }
        if (
          pObj.points.length < VFX_RECIPE_LIMITS.minPathPoints ||
          pObj.points.length > VFX_RECIPE_LIMITS.maxPathPoints
        ) {
          issues.push({
            path: `${pPath}.points`,
            code: "INVALID_PATH_POINTS_COUNT",
            message: `Path "${pid}" must contain between ${VFX_RECIPE_LIMITS.minPathPoints} and ${VFX_RECIPE_LIMITS.maxPathPoints} points (got ${pObj.points.length}).`,
          });
          continue;
        }
        const pts: VfxVec3Tuple[] = [];
        for (let j = 0; j < pObj.points.length; j += 1) {
          pts.push(
            sanitizeVec3(
              pObj.points[j],
              [0, 0, 0],
              VFX_RECIPE_LIMITS.coordMin,
              VFX_RECIPE_LIMITS.coordMax,
              `${pPath}.points[${j}]`,
              warnings,
            ),
          );
        }
        const closed = pObj.closed !== undefined ? sanitizeBoolean(pObj.closed, false, `${pPath}.closed`, warnings) : false;
        pathIds.add(pid);
        totalPathPoints += pts.length;
        paths.push({ id: pid, name: pname, points: pts, ...(closed ? { closed: true } : {}) });
      }
    }
  }

  const inheritedPathIds = new Set(basePreset ? (BASE_PRESET_PATH_IDS[basePreset] ?? []) : []);

  // ── Layers ──
  const layers: VfxLayerSpec[] = [];
  let particleLayerCount = 0;
  let ribbonLayerCount = 0;
  let meshLayerCount = 0;
  let screenLayerCount = 0;
  let mangaLayerCount = 0;
  let totalParticles = 0;
  let totalRibbonStrands = 0;
  let maxLayerEnd = basePreset && !replaceLayers ? BASE_PRESET_DURATION_SEC[basePreset] : 0;

  if (root.layers !== undefined) {
    if (!Array.isArray(root.layers)) {
      issues.push({ path: "layers", code: "INVALID_LAYERS", message: "layers must be an array." });
    } else if (root.layers.length > VFX_RECIPE_LIMITS.maxLayers) {
      issues.push({
        path: "layers",
        code: "TOO_MANY_LAYERS",
        message: `layers count (${root.layers.length}) exceeds maximum of ${VFX_RECIPE_LIMITS.maxLayers}.`,
      });
    } else {
      for (let i = 0; i < root.layers.length; i += 1) {
        const lPath = `layers[${i}]`;
        const lObj = asRecord(root.layers[i]);
        if (!lObj) {
          issues.push({ path: lPath, code: "INVALID_LAYER", message: "Each layer must be an object." });
          continue;
        }
        const lType = lObj.type;
        if (
          lType !== "particles" &&
          lType !== "ribbon" &&
          lType !== "mesh" &&
          lType !== "screen" &&
          lType !== "manga"
        ) {
          issues.push({
            path: `${lPath}.type`,
            code: "INVALID_LAYER_TYPE",
            message: `Unsupported layer type "${describeValue(lType)}". Expected "particles", "ribbon", "mesh", "screen", or "manga".`,
          });
          continue;
        }

        const layerId =
          typeof lObj.id === "string" && lObj.id.trim().length > 0
            ? lObj.id.trim().slice(0, 64)
            : `${id.slice(0, 60) || "custom"}_l${i}`;
        if (RESERVED_IDS.has(layerId)) {
          issues.push({
            path: `${lPath}.id`,
            code: "INVALID_LAYER_ID",
            message: `Layer id "${layerId}" is reserved.`,
          });
          continue;
        }
        const layerName =
          typeof lObj.name === "string" && lObj.name.trim().length > 0
            ? lObj.name.trim().slice(0, VFX_RECIPE_LIMITS.maxNameLength)
            : `${lType}_${i}`;
        const visible = sanitizeBoolean(lObj.visible, true, `${lPath}.visible`, warnings);
        const start = sanitizeNumber(lObj.start, 0, 0, VFX_RECIPE_LIMITS.maxDurationSec, `${lPath}.start`, warnings);

        if (lType === "screen") {
          const dur = sanitizeNumber(lObj.dur, 0.25, 0.05, 1.5, `${lPath}.dur`, warnings);
          const flashColor = sanitizeHexColor(lObj.flashColor ?? "#cfe9ff", "#cfe9ff", `${lPath}.flashColor`, warnings);
          const maxFlash =
            effectiveSurfaceMode === "daylight"
              ? VFX_RECIPE_LIMITS.maxScreenFlashDaylight
              : VFX_RECIPE_LIMITS.maxScreenFlashDark;
          const flashAmt = sanitizeNumber(lObj.flashAmt, 0.12, 0, maxFlash, `${lPath}.flashAmt`, warnings);
          const shakeAmp = sanitizeNumber(
            lObj.shakeAmp,
            0.08,
            0,
            VFX_RECIPE_LIMITS.maxScreenShakeAmp,
            `${lPath}.shakeAmp`,
            warnings,
          );
          const shakeFreq = sanitizeNumber(
            lObj.shakeFreq,
            9,
            VFX_RECIPE_LIMITS.minScreenShakeFreq,
            VFX_RECIPE_LIMITS.maxScreenShakeFreq,
            `${lPath}.shakeFreq`,
            warnings,
          );
          const visCurve = sanitizeCurve(lObj.visCurve, VFX_RECIPE_CURVE_PRESETS.down!, `${lPath}.visCurve`, warnings, 1);
          screenLayerCount += 1;
          maxLayerEnd = Math.max(maxLayerEnd, start + dur);
          layers.push({
            type: "screen",
            id: layerId,
            name: layerName,
            visible,
            start,
            dur,
            flashColor,
            flashAmt,
            shakeAmp,
            shakeFreq,
            visCurve,
          });
          continue;
        }

        if (lType === "manga") {
          const dur = sanitizeNumber(lObj.dur, 0.6, 0.05, VFX_RECIPE_LIMITS.maxDurationSec, `${lPath}.dur`, warnings);
          const mode = sanitizeEnum<VfxMangaMode>(lObj.mode, MANGA_MODE_SET, "impact", `${lPath}.mode`, warnings);
          const color = sanitizeHexColor(lObj.color ?? "#111827", "#111827", `${lPath}.color`, warnings);
          const color2 = sanitizeHexColor(lObj.color2 ?? "#f3efe6", "#f3efe6", `${lPath}.color2`, warnings);
          const opacity = sanitizeNumber(lObj.opacity, 0.45, 0, 1, `${lPath}.opacity`, warnings);
          const density = sanitizeNumber(lObj.density, 80, 4, 240, `${lPath}.density`, warnings);
          const visCurve = sanitizeCurve(lObj.visCurve, VFX_RECIPE_CURVE_PRESETS.fade!, `${lPath}.visCurve`, warnings, 1);
          mangaLayerCount += 1;
          maxLayerEnd = Math.max(maxLayerEnd, start + dur);
          layers.push({
            type: "manga",
            id: layerId,
            name: layerName,
            visible,
            start,
            dur,
            mode,
            color,
            color2,
            opacity,
            density,
            visCurve,
          });
          continue;
        }

        // Spatial layer base fields
        const defaultDur = lType === "mesh" ? 0.75 : 1.0;
        const dur = sanitizeNumber(lObj.dur, defaultDur, 0.05, VFX_RECIPE_LIMITS.maxDurationSec, `${lPath}.dur`, warnings);
        const pos = sanitizeVec3(
          lObj.pos,
          [0, 0, 0],
          VFX_RECIPE_LIMITS.coordMin,
          VFX_RECIPE_LIMITS.coordMax,
          `${lPath}.pos`,
          warnings,
        );
        const rawPathId = lObj.pathId;
        let pathId: string | null = null;
        if (rawPathId !== undefined && rawPathId !== null) {
          if (typeof rawPathId === "string" && rawPathId.trim().length > 0) {
            pathId = rawPathId.trim();
            if (!pathIds.has(pathId) && !inheritedPathIds.has(pathId)) {
              issues.push({
                path: `${lPath}.pathId`,
                code: "UNKNOWN_PATH_ID",
                message: `Layer "${layerName}" references unknown pathId "${describeValue(pathId)}".`,
              });
            }
          } else {
            warnings.push(`${lPath}.pathId: invalid pathId replaced with null`);
          }
        }
        const pathFrom = sanitizeNumber(lObj.pathFrom, 0, 0, 1, `${lPath}.pathFrom`, warnings);
        const pathTo = sanitizeNumber(lObj.pathTo, 1, 0, 1, `${lPath}.pathTo`, warnings);
        const pathEase = sanitizeEnum<VfxEaseName>(
          lObj.pathEase,
          EASE_SET,
          lType === "ribbon" ? "inOut" : "linear",
          `${lPath}.pathEase`,
          warnings,
        );
        const additive = sanitizeNumber(lObj.additive, 0.85, 0, 1, `${lPath}.additive`, warnings);
        const alpha = sanitizeNumber(lObj.alpha, 1, 0, 1, `${lPath}.alpha`, warnings);
        const daylightRole =
          lObj.daylightRole !== undefined
            ? sanitizeEnum<VfxDaylightRole>(
                lObj.daylightRole,
                DAYLIGHT_ROLE_SET,
                "standard",
                `${lPath}.daylightRole`,
                warnings,
              )
            : undefined;
        const defaultGradient = lType === "particles" ? DEFAULT_PARTICLE_SURF_GRAD : SAFE_GRAD_DEFAULTS;
        let grad = sanitizeGradient(
          lObj.grad,
          defaultGradient,
          `${lPath}.grad`,
          warnings,
        );

        if (
          effectiveSurfaceMode === "daylight" &&
          daylightRole !== "ink" &&
          daylightRole !== "comic" &&
          isFlatWhiteGradient(grad)
        ) {
          warnings.push(
            `${lPath}.grad: flat near-white gradient in daylight mode replaced with chromatic stops.`,
          );
          grad = sanitizeGradient(undefined, defaultGradient, `${lPath}.grad`, warnings);
        }

        const alphaCurve = sanitizeCurve(
          lObj.alphaCurve,
          lType === "particles"
            ? [
                { t: 0, v: 1 },
                { t: 0.7, v: 1 },
                { t: 1, v: 0 },
              ]
            : VFX_RECIPE_CURVE_PRESETS.flat!,
          `${lPath}.alphaCurve`,
          warnings,
          1,
        );
        const sizeCurve = sanitizeCurve(
          lObj.sizeCurve,
          lType === "ribbon"
            ? [
                { t: 0, v: 0 },
                { t: 0.2, v: 1 },
                { t: 1, v: 0 },
              ]
            : lType === "mesh"
              ? [
                  { t: 0, v: 0.15 },
                  { t: 0.3, v: 0.9 },
                  { t: 1, v: 1 },
                ]
              : [
                  { t: 0, v: 0.2 },
                  { t: 0.2, v: 1 },
                  { t: 1, v: 0.3 },
                ],
          `${lPath}.sizeCurve`,
          warnings,
          2,
        );
        const visCurve = sanitizeCurve(
          lObj.visCurve,
          lType === "mesh"
            ? [
                { t: 0, v: 1 },
                { t: 0.35, v: 1 },
                { t: 1, v: 0 },
              ]
            : VFX_RECIPE_CURVE_PRESETS.flat!,
          `${lPath}.visCurve`,
          warnings,
          1,
        );

        const intensity = sanitizeSpatialIntensity(
          lObj.intensity,
          lType === "particles" ? 2.4 : 2.1,
          lPath,
          effectiveSurfaceMode,
          lType === "particles" || daylightRole === "core",
          warnings,
        );

        const baseSpec: VfxBaseLayerSpec = {
          id: layerId,
          name: layerName,
          visible,
          start,
          dur,
          pos,
          pathId,
          pathFrom,
          pathTo,
          pathEase,
          additive,
          intensity,
          alpha,
          grad,
          alphaCurve,
          sizeCurve,
          visCurve,
          ...(daylightRole ? { daylightRole } : {}),
        };

        if (lType === "particles") {
          const count = sanitizeNumber(
            lObj.count,
            80,
            VFX_RECIPE_LIMITS.minParticleCount,
            VFX_RECIPE_LIMITS.maxParticleCount,
            `${lPath}.count`,
            warnings,
            true,
          );
          const emit = sanitizeEnum<VfxParticleEmitMode>(lObj.emit, EMIT_MODE_SET, "stream", `${lPath}.emit`, warnings);
          const burstSpread = sanitizeNumber(lObj.burstSpread, 0, 0, 4, `${lPath}.burstSpread`, warnings);
          const loop = sanitizeBoolean(lObj.loop, false, `${lPath}.loop`, warnings);
          const life = sanitizeVec2(lObj.life, [0.45, 0.95], 0.05, 8, `${lPath}.life`, warnings, true);
          const seed = sanitizeNumber(lObj.seed, i + 1, 0, 1_000_000, `${lPath}.seed`, warnings, true);
          const emitMode = sanitizeEnum<VfxParticlePathEmitMode>(
            lObj.emitMode,
            PATH_EMIT_SET,
            "follow",
            `${lPath}.emitMode`,
            warnings,
          );
          const alignPath = sanitizeBoolean(lObj.alignPath, false, `${lPath}.alignPath`, warnings);
          const motion = sanitizeEnum<VfxParticleMotionMode>(
            lObj.motion,
            MOTION_SET,
            "free",
            `${lPath}.motion`,
            warnings,
          );
          const pathTravel = sanitizeNumber(lObj.pathTravel, 0.3, -4, 4, `${lPath}.pathTravel`, warnings);
          const shape = sanitizeEnum<VfxParticleEmitterShape>(
            lObj.shape,
            SHAPE_SET,
            "point",
            `${lPath}.shape`,
            warnings,
          );
          const radius = sanitizeNumber(lObj.radius, 0.3, 0, 12, `${lPath}.radius`, warnings);
          const thickness = sanitizeNumber(lObj.thickness, 1, 0, 1, `${lPath}.thickness`, warnings);
          const shapeScale = sanitizeVec3(lObj.shapeScale, [1, 1, 1], 0.05, 10, `${lPath}.shapeScale`, warnings);
          const rot = sanitizeVec3(lObj.rot, [0, 0, 0], -360, 360, `${lPath}.rot`, warnings);
          const speed = sanitizeVec2(lObj.speed, [1, 2.4], -25, 25, `${lPath}.speed`, warnings, true);
          const dir = sanitizeVec3(lObj.dir, [0, 1, 0], -10, 10, `${lPath}.dir`, warnings);
          const spread = sanitizeNumber(lObj.spread, 30, 0, 180, `${lPath}.spread`, warnings);
          const radial = sanitizeVec2(lObj.radial, [0, 0], -25, 25, `${lPath}.radial`, warnings, true);
          const gravity = sanitizeNumber(lObj.gravity, 0, -25, 25, `${lPath}.gravity`, warnings);
          const drag = sanitizeNumber(lObj.drag, 0, 0, 20, `${lPath}.drag`, warnings);
          const orbit = sanitizeNumber(lObj.orbit, 0, -20, 20, `${lPath}.orbit`, warnings);
          const converge = sanitizeNumber(lObj.converge, 0, -2, 2, `${lPath}.converge`, warnings);
          const turbAmp = sanitizeNumber(lObj.turbAmp, 0, 0, 4, `${lPath}.turbAmp`, warnings);
          const turbFreq = sanitizeNumber(lObj.turbFreq, 1, 0.05, 16, `${lPath}.turbFreq`, warnings);
          const turbSpeed = sanitizeNumber(lObj.turbSpeed, 0.6, -12, 12, `${lPath}.turbSpeed`, warnings);
          const size = sanitizeVec2(lObj.size, [0.06, 0.14], 0.005, 3, `${lPath}.size`, warnings, true);
          const stretch = sanitizeNumber(lObj.stretch, 0, 0, 0.5, `${lPath}.stretch`, warnings);
          const rotRand = sanitizeNumber(lObj.rotRand, 1, 0, 1, `${lPath}.rotRand`, warnings);
          const spin = sanitizeNumber(lObj.spin, 0, -24, 24, `${lPath}.spin`, warnings);
          let sprite = sanitizeEnum<VfxSpriteShape>(lObj.sprite, SPRITE_SET, "glow", `${lPath}.sprite`, warnings);
          if (sprite === "image") {
            warnings.push(`${lPath}.sprite: "image" sprite has no bound texture in declarative recipes; replaced with "glow"`);
            sprite = "glow";
          }
          const soft = sanitizeNumber(lObj.soft, 0.1, 0.005, 1, `${lPath}.soft`, warnings);
          const halo = sanitizeNumber(lObj.halo, 0, 0, 2, `${lPath}.halo`, warnings);
          const maxCore =
            effectiveSurfaceMode === "daylight"
              ? daylightRole === "core"
                ? VFX_RECIPE_LIMITS.maxDaylightCoreHighlight
                : VFX_RECIPE_LIMITS.maxDaylightCoreStandard
              : 1.0;
          let core = sanitizeNumber(lObj.core, 0.25, 0, 1, `${lPath}.core`, warnings);
          if (effectiveSurfaceMode === "daylight" && core > maxCore) {
            warnings.push(
              `${lPath}.core: clamped daylight core from ${core} to ${maxCore} to prevent whiteout over bright sunlit terrain`,
            );
            core = maxCore;
          }
          const dissolve = sanitizeNumber(lObj.dissolve, 0, 0, 1.5, `${lPath}.dissolve`, warnings);
          const shade = sanitizeNumber(lObj.shade, 0, 0, 1, `${lPath}.shade`, warnings);
          const hueVar = sanitizeNumber(lObj.hueVar, 0, 0, 1, `${lPath}.hueVar`, warnings);
          const flicker = sanitizeNumber(lObj.flicker, 0, 0, 1, `${lPath}.flicker`, warnings);
          const flipCols = sanitizeNumber(lObj.flipCols, 1, 1, 8, `${lPath}.flipCols`, warnings, true);
          const flipRows = sanitizeNumber(lObj.flipRows, 1, 1, 8, `${lPath}.flipRows`, warnings, true);
          const flipFps = sanitizeNumber(lObj.flipFps, 0, 0, 60, `${lPath}.flipFps`, warnings);
          const texColor = sanitizeBoolean(lObj.texColor, true, `${lPath}.texColor`, warnings);
          const texLuma = sanitizeBoolean(lObj.texLuma, false, `${lPath}.texLuma`, warnings);

          particleLayerCount += 1;
          totalParticles += count;
          maxLayerEnd = Math.max(maxLayerEnd, start + (emit === "burst" ? burstSpread : dur) + life[1]);
          layers.push({
            ...baseSpec,
            type: "particles",
            count,
            emit,
            burstSpread,
            loop,
            life,
            seed,
            emitMode,
            alignPath,
            motion,
            pathTravel,
            shape,
            radius,
            thickness,
            shapeScale,
            rot,
            speed,
            dir,
            spread,
            radial,
            gravity,
            drag,
            orbit,
            converge,
            turbAmp,
            turbFreq,
            turbSpeed,
            size,
            stretch,
            rotRand,
            spin,
            sprite,
            soft,
            halo,
            core,
            dissolve,
            shade,
            hueVar,
            flicker,
            flipCols,
            flipRows,
            flipFps,
            texColor,
            texLuma,
          });
          continue;
        }

        if (lType === "ribbon") {
          if (!pathId) {
            issues.push({
              path: `${lPath}.pathId`,
              code: "MISSING_RIBBON_PATH",
              message: `Ribbon layer "${layerName}" requires a valid pathId from the recipe or its base preset.`,
            });
            continue;
          }
          const surf = sanitizeSurfaceProps(lObj, DEFAULT_RIBBON_SURF, lPath, effectiveSurfaceMode, daylightRole, warnings);
          const mode = sanitizeEnum<VfxRibbonMode>(lObj.mode, RIBBON_MODE_SET, "travel", `${lPath}.mode`, warnings);
          const travel = sanitizeNumber(lObj.travel, 0.6, 0.05, 1, `${lPath}.travel`, warnings);
          const tailDelay = sanitizeNumber(lObj.tailDelay, 0.3, 0, 1, `${lPath}.tailDelay`, warnings);
          const len = sanitizeNumber(lObj.len, 4, 0.05, 20, `${lPath}.len`, warnings);
          const width = sanitizeNumber(lObj.width, 0.45, 0.01, 4, `${lPath}.width`, warnings);
          const face = sanitizeEnum<VfxRibbonFace>(lObj.face, RIBBON_FACE_SET, "camera", `${lPath}.face`, warnings);
          const strands = sanitizeNumber(
            lObj.strands,
            1,
            VFX_RECIPE_LIMITS.minRibbonStrands,
            VFX_RECIPE_LIMITS.maxRibbonStrands,
            `${lPath}.strands`,
            warnings,
            true,
          );
          const strandVar = sanitizeNumber(lObj.strandVar, 0, 0, 0.9, `${lPath}.strandVar`, warnings);
          const helixR = sanitizeNumber(lObj.helixR, 0, 0, 4, `${lPath}.helixR`, warnings);
          const helixTurns = sanitizeNumber(lObj.helixTurns, 3, -12, 12, `${lPath}.helixTurns`, warnings);
          const helixSpin = sanitizeNumber(lObj.helixSpin, 0, -24, 24, `${lPath}.helixSpin`, warnings);
          const jitAmp = sanitizeNumber(lObj.jitAmp, 0, 0, 2, `${lPath}.jitAmp`, warnings);
          const jitFreq = sanitizeNumber(lObj.jitFreq, 7, 0.5, 32, `${lPath}.jitFreq`, warnings);
          const jitRate = sanitizeNumber(lObj.jitRate, 18, 0, 60, `${lPath}.jitRate`, warnings);
          const pin = sanitizeNumber(lObj.pin, 0, 0, 1, `${lPath}.pin`, warnings);
          const anchor = sanitizeBoolean(lObj.anchor, false, `${lPath}.anchor`, warnings);
          const edgePow = sanitizeNumber(lObj.edgePow, 2, 0.2, 8, `${lPath}.edgePow`, warnings);
          const bias = sanitizeNumber(lObj.bias, 0, -2, 2, `${lPath}.bias`, warnings);
          const tailErode = sanitizeNumber(lObj.tailErode, 0.5, 0, 1, `${lPath}.tailErode`, warnings);

          if (mode === "travel" && surf.noise === "none" && sizeCurve[0] && sizeCurve[0].t <= 0.02 && sizeCurve[0].v > 0.35) {
            warnings.push(
              `${lPath}.sizeCurve: travel ribbon with noise="none" starts at width ${sizeCurve[0].v}; tapering sizeCurve[0].v to 0 prevents blunt rectangular leading edges`,
            );
          }

          ribbonLayerCount += 1;
          totalRibbonStrands += strands;
          maxLayerEnd = Math.max(maxLayerEnd, start + dur);
          layers.push({
            ...baseSpec,
            ...surf,
            type: "ribbon",
            mode,
            travel,
            tailDelay,
            len,
            width,
            face,
            strands,
            strandVar,
            helixR,
            helixTurns,
            helixSpin,
            jitAmp,
            jitFreq,
            jitRate,
            pin,
            anchor,
            edgePow,
            bias,
            tailErode,
          });
          continue;
        }

        // Mesh layer
        const prim = sanitizeEnum<VfxMeshPrimitive>(lObj.prim, MESH_PRIM_SET, "ring", `${lPath}.prim`, warnings);
        const surf = sanitizeSurfaceProps(lObj, DEFAULT_MESH_SURF, lPath, effectiveSurfaceMode, daylightRole, warnings);
        const inner = sanitizeNumber(lObj.inner, 0.72, 0, 0.99, `${lPath}.inner`, warnings);
        const taper = sanitizeNumber(lObj.taper, 1, 0.05, 4, `${lPath}.taper`, warnings);
        const spikes = sanitizeNumber(lObj.spikes, 28, 3, VFX_RECIPE_LIMITS.maxMeshSpikes, `${lPath}.spikes`, warnings, true);
        const seed = sanitizeNumber(lObj.seed, i + 1, 0, 1_000_000, `${lPath}.seed`, warnings, true);
        const size = sanitizeVec3(lObj.size, [2.2, 1, 2.2], 0.02, 16, `${lPath}.size`, warnings);
        const rot = sanitizeVec3(lObj.rot, [0, 0, 0], -360, 360, `${lPath}.rot`, warnings);
        const spin = sanitizeNumber(lObj.spin, 0, -720, 720, `${lPath}.spin`, warnings);
        const facing = sanitizeEnum<VfxMeshFacing>(lObj.facing, MESH_FACING_SET, "none", `${lPath}.facing`, warnings);
        const alignPath = sanitizeBoolean(lObj.alignPath, false, `${lPath}.alignPath`, warnings);
        const twist = sanitizeNumber(lObj.twist, 0, -12, 12, `${lPath}.twist`, warnings);
        const wobble = sanitizeNumber(lObj.wobble, 0, 0, 1.5, `${lPath}.wobble`, warnings);
        const wobTile = sanitizeNumber(lObj.wobTile, 3, 0.5, 16, `${lPath}.wobTile`, warnings);
        const wobSpeed = sanitizeNumber(lObj.wobSpeed, 1, -12, 12, `${lPath}.wobSpeed`, warnings);
        let fadeV0 = sanitizeNumber(lObj.fadeV0, 0.12, 0, 1, `${lPath}.fadeV0`, warnings);
        let fadeV1 = sanitizeNumber(lObj.fadeV1, 0.3, 0, 1, `${lPath}.fadeV1`, warnings);
        const fresnel = sanitizeNumber(lObj.fresnel, 0, -1, 1, `${lPath}.fresnel`, warnings);
        const fresPow = sanitizeNumber(lObj.fresPow, 2, 0.2, 8, `${lPath}.fresPow`, warnings);
        const depthWrite =
          lObj.depthWrite !== undefined ? sanitizeBoolean(lObj.depthWrite, false, `${lPath}.depthWrite`, warnings) : undefined;

        // Anti-white-block guardrail: unmasked plane with noise="none" and fadeV0===0 && fadeV1===0
        if (prim === "plane" && surf.noise === "none" && fadeV0 === 0 && fadeV1 === 0) {
          fadeV0 = 0.22;
          fadeV1 = 0.22;
          if (surf.core > 0.5) {
            surf.core = 0.5;
          }
          warnings.push(
            `${lPath}: unmasked plane mesh with noise="none" and fadeV0=0, fadeV1=0 auto-patched to fadeV0=0.22, fadeV1=0.22 to prevent solid white rectangle artifacts`,
          );
        }

        meshLayerCount += 1;
        maxLayerEnd = Math.max(maxLayerEnd, start + dur);
        layers.push({
          ...baseSpec,
          ...surf,
          type: "mesh",
          prim,
          inner,
          taper,
          spikes,
          seed,
          size,
          rot,
          spin,
          facing,
          alignPath,
          twist,
          wobble,
          wobTile,
          wobSpeed,
          fadeV0,
          fadeV1,
          fresnel,
          fresPow,
          ...(depthWrite !== undefined ? { depthWrite } : {}),
        });
      }
    }
  }

  const spatialLayerCount = particleLayerCount + ribbonLayerCount + meshLayerCount;
  const requiresSpatialLayer = !basePreset || replaceLayers === true;
  if (requiresSpatialLayer && spatialLayerCount === 0) {
    issues.push({
      path: "layers",
      code: "NO_SPATIAL_LAYERS",
      message: basePreset
        ? "Recipe sets replaceLayers=true and must declare at least 1 spatial visual layer (particles, ribbon, or mesh)."
        : "Original VFX recipe (without basePreset) must declare at least 1 spatial visual layer (particles, ribbon, or mesh).",
    });
  }

  let tags: string[] | undefined;
  if (root.tags !== undefined) {
    if (Array.isArray(root.tags)) {
      const cleaned: string[] = [];
      for (const tag of root.tags) {
        const trimmed = typeof tag === "string" ? tag.trim() : "";
        if (trimmed) cleaned.push(trimmed.slice(0, 32));
        if (cleaned.length === VFX_RECIPE_LIMITS.maxTags) break;
      }
      if (cleaned.length > 0) tags = cleaned;
    } else {
      warnings.push("tags: ignored non-array tags field");
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      warnings,
      issues,
      errors: issues.map((issue) => `${issue.path}: ${issue.message}`),
    };
  }

  const inferredDurationSec =
    explicitDurationSec ??
    roundNum(
      Math.min(
        VFX_RECIPE_LIMITS.maxDurationSec,
        Math.max(VFX_RECIPE_LIMITS.minDurationSec, maxLayerEnd > 0 ? maxLayerEnd : 1.6),
      ),
    );

  const swatch = deriveSwatch(root.swatch, palette, layers, warnings);

  const recipe: VfxRecipeDocument = {
    schemaVersion: VFX_RECIPE_SCHEMA_VERSION,
    id,
    name: rawName,
    ...(description !== undefined ? { description } : {}),
    ...(basePreset !== undefined ? { basePreset } : {}),
    ...(replaceLayers !== undefined ? { replaceLayers } : {}),
    ...(palette !== undefined ? { palette } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(explicitDurationSec !== undefined || !basePreset || replaceLayers ? { durationSec: inferredDurationSec } : {}),
    ...(durationScale !== undefined ? { durationScale } : {}),
    ...(intensityScale !== undefined ? { intensityScale } : {}),
    ...(explicitSurfaceMode !== undefined ? { surfaceMode: explicitSurfaceMode } : {}),
    ...(contrastBoost !== undefined ? { contrastBoost } : {}),
    ...(darkRim !== undefined ? { darkRim } : {}),
    ...(swatch !== undefined ? { swatch } : {}),
    ...(tags !== undefined ? { tags } : {}),
    paths,
    layers,
  };

  const budget: VfxRecipeBudgetSummary = {
    usesBasePreset: Boolean(basePreset),
    basePresetId: basePreset ?? null,
    replaceLayers: Boolean(replaceLayers),
    pathCount: paths.length,
    totalPathPoints,
    layerCount: layers.length,
    spatialLayerCount,
    particleLayerCount,
    ribbonLayerCount,
    meshLayerCount,
    screenLayerCount,
    mangaLayerCount,
    totalParticles,
    totalRibbonStrands,
    estimatedDrawCalls: spatialLayerCount,
    durationSec: inferredDurationSec,
    effectiveSurfaceMode,
  };

  return {
    ok: true,
    recipe,
    warnings,
    errors: [],
    issues: [],
    budget,
  };
}

export function parseVfxRecipe(
  input: unknown,
  options?: SanitizeVfxRecipeOptions,
): VfxRecipeDocument {
  const result = sanitizeVfxRecipe(input, options);
  if (!result.ok) {
    throw new Error(`Invalid VFX recipe: ${result.errors.join("; ")}`);
  }
  return result.recipe;
}
