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
