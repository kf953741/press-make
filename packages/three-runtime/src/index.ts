export {
  ContactBus,
  type ContactEvent,
  type ContactEventKind,
  type ContactEventListener,
  type SurfaceMaterial,
  type Vec3Tuple,
} from "./contact-bus.js";

export {
  DEFAULT_SLOPE_GLIDE_TUNING,
  FIXED_DT,
  ProceduralHeightfield,
  SlopeGlideController,
  createSeededRng,
  type ProceduralTerrainOptions,
  type SlopeGlideInput,
  type SlopeGlideState,
  type SlopeGlideTuning,
  type TerrainSample,
  type TerrainSampler,
} from "./physics.js";

export {
  ATMOSPHERE_PRESETS,
  createAtmosphericSkyRig,
  createSurfaceTrailSystem,
  createTieredRenderer,
  type AtmospherePalette,
  type AtmospherePresetId,
  type AtmosphericSkyRig,
  type SurfaceTrailHandle,
  type TieredRendererHandle,
} from "./atmosphere.js";

export {
  PRESSMAKE_HUMANOID_BONES,
  createHumanoidPoseController,
  createStylizedArticulatedRig,
  createWeaponTrailRibbon,
  solveTwoBoneIk,
  type ActorContract,
  type HumanoidBoneName,
  type HumanoidPoseController,
  type PoseTelemetry,
  type RiderPoseInput,
  type RigVec3Like,
  type RigidEquipmentOffset,
  type RigidEquipmentSlot,
  type StrideLocomotionInput,
  type TwoBoneIkSolution,
  type WeaponTrailRibbonHandle,
  type WeaponTrailRibbonOptions,
} from "./rig-ik.js";

export {
  createFollowCamera3C,
  createHeroFramingDolly,
  createObjectiveScreenGuide,
  createThirdPersonOrbitCamera,
  createTopDownCamera,
  measureObjectiveGuideViewport,
  type Camera3CTelemetry,
  type CameraFocusTarget,
  type CameraTargetState,
  type FollowCamera3C,
  type FollowCamera3CHandle,
  type FollowCamera3COptions,
  type FollowCameraFraming,
  type FollowCameraOptions,
  type FramingDollySuggestion,
  type ObjectiveGuidePoint,
  type ObjectiveGuideLayout,
  type ObjectiveGuideViewport,
  type ThirdPersonOrbitCamera,
  type ThirdPersonOrbitCameraOptions,
  type ThirdPersonOrbitCameraTelemetry,
  type TopDownCamera,
  type TopDownCameraBounds,
  type TopDownCameraOptions,
  type TopDownCameraTarget,
  type TopDownCameraTelemetry,
} from "./camera-3c.js";

export {
  createContactVfxSystem,
  createLayeredAudioEngine,
  type AudioMixerTelemetry,
  type ContactVfxHandle,
  type ContactVfxPalette,
  type LayeredAudioEngine,
  type LayeredAudioEngineOptions,
} from "./vfx-audio.js";

export {
  FrameTimeTracker,
  type RuntimeQualityTelemetry,
} from "./telemetry.js";

export {
  DEFAULT_HYDROFOIL_TUNING,
  HydrofoilSkiffController,
  OceanWaveField,
  type HydrofoilSkiffInput,
  type HydrofoilSkiffState,
  type HydrofoilSkiffTuning,
  type OceanWaveComponent,
  type OceanWaveFieldOptions,
  type OceanWaveSample,
  type OceanWaveShaderParams,
} from "./ocean-physics.js";

export {
  createOceanSurface,
  createRibbonWakeSystem,
  type OceanShorelineFoamOptions,
  type OceanSurfaceHandle,
  type OceanSurfaceOptions,
  type RibbonWakeHandle,
  type RibbonWakeOptions,
} from "./ocean-surface.js";

export {
  createConfiguredGltfLoader,
  loadActorWithContract,
  loadMeshoptDecoder,
  updateSeatedPilotOnVehicle,
  type ActorLoadStatus,
  type ConfiguredGltfLoaderOptions,
  type LoadActorWithContractOptions,
  type LoadedGlbAsset,
  type SeatedPilotTelemetry,
} from "./actor-loader.js";

export {
  ACTOR_ANIMATION_SLOTS,
  createActorAnimationGraph,
  scoreClipForSlot,
  type ActorAnimationEvent,
  type ActorAnimationFiredEvent,
  type ActorAnimationGraph,
  type ActorAnimationGraphOptions,
  type ActorAnimationGraphTelemetry,
  type ActorAnimationSlot,
  type ActorAnimationState,
  type ActorOneShotOptions,
  type ActorTransitionOptions,
} from "./animation-graph.js";

export {
  blendAtmosphereStormMood,
  createKitbashDressing,
  createProceduralTextureSet,
  createVolumetricBeacon,
  createWhirlpoolVortex,
  scatterInstancedOceanProps,
  upgradeStylizedAssetMaterial,
  type InstancedSeaPropsHandle,
  type KitbashDressingHandle,
  type KitbashDressingOptions,
  type KitbashExplicitPoint,
  type KitbashGltfLoaderLike,
  type KitbashPlacementCluster,
  type KitbashPlacementRecord,
  type KitbashPlacementZone,
  type ProceduralTextureSet,
  type UpgradeStylizedAssetMaterialOptions,
  type VolumetricBeaconHandle,
  type WhirlpoolVortexHandle,
} from "./scene-dressing.js";

export {
  ArcadeCarController,
  DEFAULT_ARCADE_CAR_TUNING,
  SplineRoadTrack,
  type ArcadeCarInput,
  type ArcadeCarState,
  type ArcadeCarTuning,
  type RoadControlPoint,
  type RoadSample,
} from "./arcade-car-physics.js";

export {
  createDualTireSkidSystem,
  createNitroExhaustSystem,
  createWetAsphaltRoad,
  type DualSkidMarksHandle,
  type NitroExhaustHandle,
  type WetAsphaltRoadHandle,
} from "./street-track.js";

export {
  RENDER_TIER_CONFIGS,
  RENDER_TIER_ORDER,
  createCinemaPostPipeline,
  detectRenderCapabilityTier,
  type ActionIntensityDetail,
  type CinemaLookPreset,
  type CinemaPostPipelineHandle,
  type CinemaPostPipelineOptions,
  type CinemaPostTelemetry,
  type RenderCapabilityTier,
  type RenderTierConfig,
  type StandardPbrGradeOptions,
} from "./render-pipeline.js";

export {
  createStudioIblEnvironment,
  type StudioIblHandle,
  type StudioIblLoaderLike,
  type StudioIblOptions,
  type StudioIblPreset,
  type StudioIblSource,
} from "./studio-ibl.js";

export {
  DEFAULT_CEL_FOG_COOL,
  DEFAULT_CEL_FOG_WARM,
  DEFAULT_CEL_INK_COLOR,
  DEFAULT_CEL_SHADOW_TINT,
  DEFAULT_CEL_SUN_COLOR,
  DEFAULT_CEL_SUN_DIR,
  DEFAULT_CEL_SUN_INTENSITY,
  attachSmoothOutline,
  computeSmoothNormalsAttribute,
  createCelLightingController,
  createSmoothOutlineMaterial,
  createStylizedCelMaterial,
  getCelLightingController,
  type CelHalftoneShadowsOptions,
  type CelLightingController,
  type CelLightingOptions,
  type CelLightingUniforms,
  type ComputeSmoothNormalsOptions,
  type SmoothOutlineHandle,
  type SmoothOutlineOptions,
  type StylizedCelMaterial,
  type StylizedCelMaterialOptions,
  type StylizedCelMaterialUniforms,
  type Vec3Like,
} from "./cel-material.js";

export {
  createPlanarWetRoad,
  type PlanarWetRoadHandle,
  type PlanarWetRoadMaps,
  type PlanarWetRoadOptions,
  type WetRoadHeroState,
  type WetRoadVec3Like,
} from "./planar-wet-road.js";

export {
  createComicOnomatopoeiaSystem,
  createMergedCelSmoke,
  createUnboundGraffitiVfx,
  type ComicOnomatopoeiaHandle,
  type ComicOnomatopoeiaOptions,
  type ComicOnomatopoeiaPresetText,
  type ComicOnomatopoeiaSpawnOptions,
  type MergedCelSmokeHandle,
  type MergedCelSmokeOptions,
  type MergedCelSmokeStyle,
  type UnboundExhaustLayout,
  type UnboundGraffitiState,
  type UnboundGraffitiVfxHandle,
  type UnboundGraffitiVfxOptions,
  type VfxVec3Like,
} from "./stylized-vfx.js";

export {
  attachPressMakeSceneProbe,
  getActiveSceneProbe,
  registerSceneProbe,
  unregisterSceneProbe,
  type PressMakeSceneProbeEntry,
} from "./scene-probe.js";

export {
  createCelSky,
  createWorldPresentation,
  type CelSkyHandle,
  type CelSkyMood,
  type CelSkyOptions,
  type WorldPresentationAssets,
  type WorldPresentationHandle,
  type WorldPresentationOptions,
  type WorldPresentationTelemetry,
  type WorldPresentationUpdateParams,
} from "./world-presentation.js";

export {
  createTerrainSurface,
  type TerrainCorridorOptions,
  type TerrainRegionPalette,
  type TerrainSampleResult,
  type TerrainSamplerFn,
  type TerrainSurfaceHandle,
  type TerrainSurfaceOptions,
} from "./terrain-surface.js";

export {
  createPathSurface,
  type PathCurveLike,
  type PathCurvePointsSpec,
  type PathSurfaceBoostPadSpec,
  type PathSurfaceBoostPadsOptions,
  type PathSurfaceChevronsOptions,
  type PathSurfaceGantryOptions,
  type PathSurfaceHandle,
  type PathSurfaceKerbsOptions,
  type PathSurfaceMaps,
  type PathSurfaceOptions,
  type PathSurfaceParapetOptions,
  type PathSurfaceStyle,
  type PathSurfaceTrackInput,
  type PathSurfaceWetnessOptions,
} from "./path-surface.js";

export {
  createWindowFacadeMaterial,
  type WindowFacadeMaterialOptions,
} from "./facade-material.js";

export {
  cloneHeroAssetForOpponent,
  createHeroPresentation,
  createSignatureEffects,
  createStylizedChibiDriver,
  disposeClonedOpponent,
  mountSeatedDriver,
  type ChibiDriverOptions,
  type HeroActorContract,
  type HeroAssetKind,
  type HeroLookMode,
  type HeroMotionState,
  type HeroPresentationHandle,
  type HeroPresentationInfo,
  type HeroPresentationOptions,
  type HeroRigStatus,
  type HeroWheelFallbackMode,
  type HeroWheelRigInfo,
  type OpponentLiveryOptions,
  type SeatedDriverHandle,
  type SeatedDriverMountOptions,
  type SeatedDriverOptions,
  type SignatureEffectsHandle,
  type SignatureEffectsHeroState,
  type SignatureEffectsOptions,
  type SignatureEffectsStats,
} from "./hero-presentation.js";

export {
  DEFAULT_KART_DRIFT_TUNING,
  KART_DEFAULT_KEY_BINDINGS,
  KartDriftController,
  createKartInputState,
  type KartBoostPad,
  type KartBoostSource,
  type KartDriftControllerOptions,
  type KartDriftInput,
  type KartDriftPhase,
  type KartDriftState,
  type KartDriftTuning,
  type KartInputStateHandle,
  type KartKeyBindings,
} from "./kart-drift-physics.js";

export {
  OKLAB_90_PALETTE_HEX,
  createCutawayController,
  createPixelDioramaPipeline,
  findNearestOklabPaletteIndex,
  rgbToOklab,
  type CutawayControllerHandle,
  type CutawayControllerOptions,
  type CutawayEntryState,
  type CutawayMode,
  type CutawayRegisterOptions,
  type OklabColor,
  type PixelDioramaMutableOptions,
  type PixelDioramaPipelineHandle,
  type PixelDioramaPipelineOptions,
  type PixelDioramaTelemetry,
  type PixelDioramaVec3Like,
} from "./pixel-diorama.js";

export {
  MAX_MIRROR_WATER_RIPPLES,
  createMirrorWaterSurface,
  type MirrorWaterRippleOptions,
  type MirrorWaterSurfaceHandle,
  type MirrorWaterSurfaceOptions,
} from "./mirror-water.js";

export { inspectKartFleetPair, loadKartFleetRacer, type KartFleetRacerOptions } from "./kart-fleet-art.js";

export {
  coerceBoundThreeLookSpec,
  resolveShellOptionsFromLookSpec,
  resolveWebGlLookPreset,
  type BoundArtMedium,
  type BoundIblPresetId,
  type BoundLookPresetId,
  type BoundOutlineMode,
  type BoundPostProcessGrade,
  type BoundThreeLookSpec,
  type BoundThreeLookSpecInput,
  type BoundWetReflectionMode,
  type BoundWorldThemeId,
} from "./look-spec-adapter.js";

export {
  createStagePicker,
  createThreeGameShell,
  markStageSelectable,
  resolveStageSelectable,
  type StagePickCoordinates,
  type StagePickHit,
  type StagePickOptions,
  type StagePicker,
  type StageSelectableMeta,
  type ThreeGameShellHandle,
  type ThreeGameShellOptions,
} from "./game-shell.js";

export {
  applyCameraEditablePatch,
  applyObject3dEditablePatch,
  collectObjectMaterials,
  extractCameraEditableState,
  extractInitialEntityOverrides,
  extractObject3dEditableState,
  mergeEditablePropSpecs,
  readInitialEditableDocument,
  sanitizeRuntimePropPatch,
  type RuntimeEditApplyPolicy,
  type RuntimeEditableDocumentLike,
  type RuntimeEditablePropGroup,
  type RuntimeEditablePropSpec,
  type RuntimeEditablePropType,
  type RuntimeEditablePropValue,
  type RuntimeObjectPatchAck,
  type RuntimeObjectPatchMeta,
} from "./editable-props.js";

export {
  createOriginalThreeGame,
  type OriginalGameConfigInput,
  type OriginalGameNormalizedRect,
  type OriginalGameObjectDescriptor,
  type OriginalGameOutcomeDetail,
  type OriginalGamePhase,
  type OriginalGameProjectionObject,
  type OriginalGameSelfTestEntry,
  type OriginalGameSelfTestResult,
  type OriginalGameSnapshot,
  type OriginalGameSnapshotObject,
  type OriginalGameStateContribution,
  type OriginalGameStateSummary,
  type OriginalGameTouchAction,
  type OriginalGameTuningSpec,
  type OriginalThreeGameContext,
  type OriginalThreeGameHandle,
  type OriginalThreeGameOptions,
  type PressMakeOriginalGameHook,
} from "./original-game.js";
