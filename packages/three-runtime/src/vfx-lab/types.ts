/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import type * as THREE from "three";

export const VFX_PRESET_IDS = [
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

export type VfxPresetId = (typeof VFX_PRESET_IDS)[number];

/** Any built-in preset ID or registered custom recipe ID. */
export type VfxEffectId = VfxPresetId | (string & {});

export const VFX_PALETTE_IDS = [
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

export type VfxPaletteId = (typeof VFX_PALETTE_IDS)[number];

export type VfxPaletteInput = VfxPaletteId | readonly string[];

export interface VfxPaletteSpec {
  readonly id: VfxPaletteId;
  readonly name: string;
  readonly hue: number;
  readonly sat: number;
}

export type VfxVec3Tuple = readonly [number, number, number];
export type VfxVec2Tuple = readonly [number, number];

export type VfxVec3Like =
  | VfxVec3Tuple
  | { readonly x: number; readonly y: number; readonly z: number };

export interface VfxCurvePoint {
  readonly t: number;
  readonly v: number;
}

export interface VfxGradientStop {
  t: number;
  c: string;
}

export type VfxEaseName =
  | "linear"
  | "in"
  | "out"
  | "inOut"
  | "cubicIn"
  | "cubicOut"
  | "expoIn"
  | "expoOut"
  | "backOut";

export type VfxSurfaceMode = "daylight" | "dark";

export type VfxDaylightRole = "standard" | "core" | "ink" | "comic" | "shell";

export type VfxNoiseType =
  | "clouds"
  | "flames"
  | "cells"
  | "sigil"
  | "none"
  | "streaks"
  | "waves"
  | "dots"
  | "image"
  | "hex";

export type VfxGradMapMode = "life" | "noise" | "v";

export type VfxSpriteShape =
  | "glow"
  | "disc"
  | "ring"
  | "star"
  | "streak"
  | "smoke"
  | "flame"
  | "diamond"
  | "shard"
  | "cross"
  | "crescent"
  | "square"
  | "image"
  | "heart"
  | "drop"
  | "vein"
  | "bang"
  | "spiral";

export type VfxParticleEmitMode = "stream" | "burst";
export type VfxParticlePathEmitMode = "follow" | "along";
export type VfxParticleMotionMode = "free" | "path";
export type VfxParticleEmitterShape = "point" | "sphere" | "ring" | "box" | "line";

export type VfxRibbonMode = "travel" | "full";
export type VfxRibbonFace = "camera" | "flat" | "upright";

export type VfxMeshPrimitive =
  | "ring"
  | "disc"
  | "cylinder"
  | "sphere"
  | "dome"
  | "torus"
  | "plane"
  | "spikes"
  | "burst";

export type VfxMeshFacing = "none" | "camera";

export type VfxMangaMode = "focus" | "speed" | "burst" | "tone" | "impact";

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
  /** Optional semantic hint for daylight high-contrast grading (default: "standard"). */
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

export interface VfxEffectMetadata {
  readonly id: VfxEffectId;
  readonly name: string;
  readonly duration: number;
  readonly swatch: readonly [string, string, string];
  readonly hasScreenCue: boolean;
  readonly hasMangaCue: boolean;
}

export interface VfxEffectDefinition extends VfxEffectMetadata {
  readonly paths: readonly VfxPathSpec[];
  readonly layers: readonly VfxLayerSpec[];
}

export interface VfxPresetMetadata extends VfxEffectMetadata {
  readonly id: VfxPresetId;
}

export interface VfxPresetDefinition extends VfxPresetMetadata, VfxEffectDefinition {
  readonly id: VfxPresetId;
}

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

export interface VfxRegisteredRecipe extends VfxEffectMetadata {
  readonly id: string;
  readonly basePreset?: VfxPresetId;
  readonly surfaceMode?: VfxSurfaceMode;
  readonly warnings: readonly string[];
  readonly budget: VfxRecipeBudgetSummary;
  readonly recipe: VfxRecipeDocument;
}

export interface VfxScreenCue {
  readonly instanceId: number;
  readonly presetId: VfxEffectId;
  readonly simTime: number;
  readonly localTime: number;
  readonly progress: number;
  readonly flashRgb: readonly [number, number, number];
  readonly flashColor: string;
  readonly flashAmount: number;
  readonly shakeAmp: number;
  readonly shakeX: number;
  readonly shakeY: number;
  readonly shakeFreq: number;
  readonly manga?: {
    readonly mode: VfxMangaMode;
    readonly color: string;
    readonly opacity: number;
    readonly density: number;
  };
}

export interface VfxSpawnOptions {
  readonly position?: VfxVec3Like;
  readonly rotationY?: number;
  readonly rotation?: VfxVec3Like;
  readonly scale?: number | VfxVec3Like;
  readonly palette?: VfxPaletteInput;
  readonly durationScale?: number;
  readonly loop?: boolean;
  readonly startTime?: number;
  readonly attachTo?: THREE.Object3D | null;
  readonly intensityScale?: number;
  /** Optional per-spawn override of manager surfaceMode ("daylight" | "dark"). */
  readonly surfaceMode?: VfxSurfaceMode;
  /** Optional per-spawn override of daylight saturation/contrast boost (0.5..2.0). */
  readonly contrastBoost?: number;
  /** Optional per-spawn override of daylight dark contour rim strength (0.0..2.0). */
  readonly darkRim?: number;
  readonly onScreenCue?: (cue: VfxScreenCue) => void;
}

export interface VfxInstanceHandle {
  readonly id: number;
  readonly presetId: VfxEffectId;
  /** Transform node for this spawn. It detaches when the instance stops or is recycled. */
  readonly root: THREE.Group;
  readonly duration: number;
  readonly loop: boolean;
  isActive(): boolean;
  setPosition(position: VfxVec3Like): void;
  setRotationY(rotationY: number): void;
  setScale(scale: number | VfxVec3Like): void;
  stop(): void;
}

export interface VfxLabManagerOptions {
  /** Maximum active instances before oldest active instance is recycled (default: 32). */
  readonly maxActiveInstances?: number;
  /** Optional handler invoked whenever a preset emits screen flash, camera shake, or manga cues. */
  readonly onScreenCue?: (cue: VfxScreenCue) => void;
  /** Global intensity scale applied to all spatial shaders (default: 1.0). */
  readonly intensityScale?: number;
  /**
   * Soft-shoulder highlight compression in fragment shaders (default: true).
   * Prevents high-intensity HDR presets from clipping to flat white on standard 8-bit canvases.
   * Set to false if feeding raw HDR output directly into a bloom post-processing pipeline.
   */
  readonly toneCompress?: boolean;
  /** Optional list of preset or registered recipe IDs to pre-warm into the instance pool on creation. */
  readonly warmup?: readonly VfxEffectId[];
  /** Optional custom VFX recipes to register on manager creation. */
  readonly recipes?: readonly unknown[] | Readonly<Record<string, unknown>>;
  /** Base renderOrder for VFX layers (default: 10). */
  readonly baseRenderOrder?: number;
  /**
   * Background contrast profile (default: "daylight").
   * - "daylight": Premultiplied dual-blend (saturated alpha-over body + dark contrast rim + selective luminous core)
   *   so effects remain bold and crisp over bright sunlit terrain (75-85% luminance) without whitewash.
   * - "dark": Upstream vfx.lab additive-glow profile for dark/night/noir/space backgrounds.
   */
  readonly surfaceMode?: VfxSurfaceMode;
  /**
   * Daylight color deepening & saturation boost multiplier (default: 1.0, clamped to 0.5..2.0).
   */
  readonly contrastBoost?: number;
  /**
   * Daylight dark contour/ink rim strength (default: 1.0 in daylight mode, 0.0 in dark mode; clamped to 0.0..2.0).
   */
  readonly darkRim?: number;
}

export interface VfxLabStats {
  readonly activeCount: number;
  readonly pooledCount: number;
  readonly totalAllocated: number;
  readonly maxActiveInstances: number;
  readonly poolHits: number;
  readonly poolMisses: number;
  readonly recycledOnOverflow: number;
  readonly activeParticles: number;
  readonly lastSimTime: number;
}

export interface VfxLabResetOptions {
  /** Whether to reset internal simulation clock (`lastSimTime`) to 0 (default: true). */
  readonly resetClock?: boolean;
}

export interface VfxLabManager {
  readonly root: THREE.Group;
  registerRecipe(recipe: unknown): VfxRegisteredRecipe;
  registerRecipe(id: string, recipe: unknown): VfxRegisteredRecipe;
  registerRecipes(recipes: readonly unknown[] | Readonly<Record<string, unknown>>): readonly VfxRegisteredRecipe[];
  hasRecipe(id: string): boolean;
  listRecipes(): readonly VfxRegisteredRecipe[];
  unregisterRecipe(id: string): boolean;
  spawn(presetId: VfxEffectId, options?: VfxSpawnOptions): VfxInstanceHandle;
  spawnCustom(recipe: unknown, options?: VfxSpawnOptions): VfxInstanceHandle;
  update(simTime: number): void;
  warmup(presetIds?: readonly VfxEffectId[]): void;
  /** Clears all active instances while preserving `lastSimTime` so mid-session spawns do not expire immediately. */
  clear(): void;
  /** Clears all active instances and resets counters; resets `lastSimTime` to 0 unless `resetClock: false`. */
  reset(options?: VfxLabResetOptions): void;
  getActiveCount(): number;
  getStats(): VfxLabStats;
  dispose(): void;
}
