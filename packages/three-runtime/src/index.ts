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
