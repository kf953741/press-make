/*!
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 *
 * MIT License
 *
 * Copyright (c) 2026 Spellbound Labs
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export {
  VFX_PALETTE_IDS,
  VFX_PRESET_IDS,
  type SanitizeVfxRecipeOptions,
  type VfxBaseLayerSpec,
  type VfxCurvePoint,
  type VfxDaylightRole,
  type VfxEaseName,
  type VfxEffectDefinition,
  type VfxEffectId,
  type VfxEffectMetadata,
  type VfxGradMapMode,
  type VfxGradientStop,
  type VfxInstanceHandle,
  type VfxLabManager,
  type VfxLabManagerOptions,
  type VfxLabResetOptions,
  type VfxLabStats,
  type VfxLayerSpec,
  type VfxMangaLayerSpec,
  type VfxMangaMode,
  type VfxMeshFacing,
  type VfxMeshLayerSpec,
  type VfxMeshPrimitive,
  type VfxNoiseType,
  type VfxPaletteId,
  type VfxPaletteInput,
  type VfxPaletteSpec,
  type VfxParticleEmitMode,
  type VfxParticleEmitterShape,
  type VfxParticleLayerSpec,
  type VfxParticleMotionMode,
  type VfxParticlePathEmitMode,
  type VfxPathSpec,
  type VfxPresetDefinition,
  type VfxPresetId,
  type VfxPresetMetadata,
  type VfxRecipeBudgetSummary,
  type VfxRecipeDocument,
  type VfxRecipeValidationIssue,
  type VfxRecipeValidationResult,
  type VfxRegisteredRecipe,
  type VfxRibbonFace,
  type VfxRibbonLayerSpec,
  type VfxRibbonMode,
  type VfxScreenCue,
  type VfxScreenLayerSpec,
  type VfxSpawnOptions,
  type VfxSpriteShape,
  type VfxSurfaceLayerProps,
  type VfxSurfaceMode,
  type VfxVec2Tuple,
  type VfxVec3Like,
  type VfxVec3Tuple,
} from "./types.js";

export {
  EASE,
  RAMP_WIDTH,
  VFX_PALETTES,
  bakeRampTexture,
  clamp,
  ease,
  evalCurve,
  evalGradient,
  hexToHsl,
  hexToRgb,
  hslToHex,
  lerp,
  makeRampTexture,
  paletteCacheKey,
  recolorLayers,
  rgbToHex,
  rng,
  type VfxRampSource,
} from "./math.js";

export { PATH_SAMPLES, PathData } from "./path-data.js";

export { G_NOISE, G_PATH, G_SURF, G_TONE, M_FS, M_VS, P_FS, P_VS, R_FS, R_VS } from "./shaders.js";

export {
  DAYLIGHT_ROLES,
  FACES,
  GRAD_MAPS,
  MeshFX,
  NOISE_TYPES,
  ParticleFX,
  RibbonFX,
  SPRITES,
  primGeometry,
  ribbonGeometry,
  spikesGeo,
  surfGeo,
  type SpatialFxLayer,
  type VfxLayerContext,
  type VfxSurfaceRenderState,
} from "./layers.js";

export {
  VFX_CURVES,
  VFX_PRESET_METADATA,
  VFX_PRESET_REGISTRY,
  getVfxPreset,
  listVfxPresets,
} from "./presets.js";

export {
  VFX_RECIPE_CURVE_PRESETS,
  VFX_RECIPE_LIMITS,
  VFX_RECIPE_SCHEMA_VERSION,
  compileVfxRecipe,
  parseVfxRecipe,
  recipeFingerprint,
  sanitizeVfxRecipe,
  type CompiledVfxRecipe,
} from "./recipe.js";

export { createVfxLabManager } from "./manager.js";
