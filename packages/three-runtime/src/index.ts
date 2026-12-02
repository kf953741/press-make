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
  type ActorContract,
  type HumanoidBoneName,
  type HumanoidPoseController,
  type PoseTelemetry,
  type RiderPoseInput,
} from "./rig-ik.js";

export {
  createFollowCamera3C,
  type Camera3CTelemetry,
  type CameraTargetState,
  type FollowCamera3C,
  type FollowCameraOptions,
} from "./camera-3c.js";

export {
  createContactVfxSystem,
  createLayeredAudioEngine,
  type AudioMixerTelemetry,
  type ContactVfxHandle,
  type ContactVfxPalette,
  type LayeredAudioEngine,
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
  type OceanSurfaceHandle,
  type OceanSurfaceOptions,
  type RibbonWakeHandle,
  type RibbonWakeOptions,
} from "./ocean-surface.js";

export {
  loadActorWithContract,
  updateSeatedPilotOnVehicle,
  type ActorLoadStatus,
  type LoadActorWithContractOptions,
  type LoadedGlbAsset,
  type SeatedPilotTelemetry,
} from "./actor-loader.js";

export {
  blendAtmosphereStormMood,
  createProceduralTextureSet,
  createVolumetricBeacon,
  createWhirlpoolVortex,
  scatterInstancedOceanProps,
  type InstancedSeaPropsHandle,
  type ProceduralTextureSet,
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
  createMergedCelSmoke,
  createUnboundGraffitiVfx,
  type MergedCelSmokeHandle,
  type MergedCelSmokeOptions,
  type UnboundExhaustLayout,
  type UnboundGraffitiState,
  type UnboundGraffitiVfxHandle,
  type UnboundGraffitiVfxOptions,
  type VfxVec3Like,
} from "./stylized-vfx.js";
