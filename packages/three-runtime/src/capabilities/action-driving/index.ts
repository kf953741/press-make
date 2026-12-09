export {
  DEFAULT_CIRCUIT_CONTROL_POINTS,
  DRIVING_PHYSICS_PARAMETERS,
  createDrivingPhysicsCapability,
  type DrivingFeelTelemetry,
  type DrivingPhysicsCapabilityOptions,
  type DrivingPhysicsState,
} from "./driving-physics.js";

export {
  FOLLOW_CAMERA_3C_PARAMETERS,
  createFollowCamera3CCapability,
  type FollowCamera3CCapabilityOptions,
  type FollowCamera3CCapabilityState,
} from "./follow-camera-3c.js";

export {
  DRIFT_FEEDBACK_PARAMETERS,
  createDriftFeedbackCapability,
  type DriftFeedbackCapabilityOptions,
  type DriftFeedbackState,
} from "./drift-feedback.js";

export {
  createActionDrivingCraftSuite,
  type ActionDrivingCraftSuiteHandle,
  type ActionDrivingCraftSuiteOptions,
} from "./driving-craft.js";

export {
  buildFallbackRimAccents,
  buildFallbackVehicleModel,
  buildHeadlightHazeCones,
  buildTaillightGlowGroup,
  classifyVerifiedMaterialRole,
  cloneHeroAssetForOpponent,
  createSignatureEffects,
  createStylizedChibiDriver,
  createVerifiedRoleMaterial,
  disposeClonedOpponent,
  findWheelHubs,
  isWheelName,
  mountSeatedDriver,
  type ChibiDriverOptions,
  type OpponentLiveryOptions,
  type SeatedDriverHandle,
  type SeatedDriverMountOptions,
  type SeatedDriverOptions,
  type SignatureEffectsHandle,
  type SignatureEffectsHeroState,
  type SignatureEffectsOptions,
  type SignatureEffectsStats,
  type VehicleHeadlightBundle,
  type VehicleTaillightBundle,
  type VehicleWheelHub,
  type VerifiedVehicleMaterialRole,
} from "./vehicle-presentation.js";

export {
  buildPbrWheelAssembly,
  buildStationaryBrakeCaliper,
  createVehicleWheelRigController,
  getRegisteredVehicleWheelRigs,
  mountReplacementPbrWheels,
  mountVehicleWheelRig,
  unregisterVehicleWheelRig,
  type PbrWheelAssemblyOptions,
  type PbrWheelAssemblyResult,
  type RegisteredVehicleWheelEntry,
  type RegisteredVehicleWheelRig,
  type StationaryBrakeCaliperOptions,
  type StationaryBrakeCaliperResult,
  type VehicleWheelFitContract,
  type VehicleWheelFitEntry,
  type VehicleWheelRigController,
  type VehicleWheelRigControllerOptions,
  type VehicleWheelRigMode,
  type VehicleWheelRigMountResult,
  type VehicleWheelRigSnapshot,
  type VehicleWheelSlot,
  type VehicleWheelStepInput,
} from "./vehicle-materials.js";
