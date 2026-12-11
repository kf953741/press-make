export {
  UI_GLYPH_PATHS,
  VISUAL_DIRECTION_PRESETS,
  applyUiSurfaceTokens,
  createUiGlyphSvg,
  createVisualDirection,
  getShapeClipPathCss,
  getShapeRadiusCss,
  safeAreaEdgeCss,
  type GameVisualDirection,
  type GameVisualDirectionInput,
  type UiDirectionPresetId,
  type UiGlyphId,
  type UiMaterialWashStyle,
  type UiShapeMotif,
} from "./tokens.js";

export {
  buildProceduralTextureCacheKey,
  clearProceduralTextureCache,
  createProceduralSurfaceTexture,
  getProceduralTextureCacheSize,
  type ProceduralSurfaceTextureOptions,
  type ProceduralSurfaceTextureResult,
} from "./procedural-texture.js";

export {
  computeNineSliceRegions,
  createCanvasNineSliceCache,
  mountNineSliceSkinLayer,
  mountUiSkinBundle,
  type MountedNineSliceHandle,
  type MountedUiSkinBundleHandle,
  type NineSliceRegionRect,
  type UiSkinBundleDescriptorLike,
  type UiSkinDescriptorLike,
  type UiSkinInsetsLike,
} from "./nine-slice.js";

export {
  mountDiegeticCardSurface,
  type DiegeticCardKind,
  type DiegeticCardSurfaceOptions,
  type MountedDiegeticCardHandle,
} from "./diegetic-card.js";

export {
  createFirstActionHint,
  type FirstActionHintController,
  type FirstActionHintCue,
  type FirstActionHintMotion,
  type FirstActionHintOptions,
  type FirstActionHintState,
} from "./first-action-hint.js";

export {
  createUniversalUiSurfaceAdapter,
  createVitalityBarController,
  mountUniversalUiSurface,
  type HudFighterViewModel,
  type UniversalUiPhase,
  type UniversalUiSurfaceHandle,
  type UniversalUiSurfaceOptions,
  type UniversalUiViewModel,
  type VitalityBarController,
  type VitalityBarOptions,
  type VitalityBarSnapshot,
} from "./primitives.js";
