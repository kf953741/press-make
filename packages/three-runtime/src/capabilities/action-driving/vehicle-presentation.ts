export {
  alignVehicleLightBundles,
  buildFallbackRimAccents,
  buildFallbackVehicleModel,
  buildHeadlightHazeCones,
  buildTaillightGlowGroup,
  classifyVerifiedMaterialRole,
  createVerifiedRoleMaterial,
  findWheelHubs,
  isWheelName,
  mountVehicleWheelRig,
  type VehicleHeadlightBundle,
  type VehicleTaillightBundle,
  type VehicleWheelHub,
  type VehicleWheelRigMountResult,
  type VerifiedVehicleMaterialRole,
} from "./vehicle-materials.js";

export {
  createSignatureEffects,
  type SignatureEffectsHandle,
  type SignatureEffectsHeroState,
  type SignatureEffectsOptions,
  type SignatureEffectsStats,
} from "./vehicle-signature-effects.js";

export {
  cloneHeroAssetForOpponent,
  createStylizedChibiDriver,
  disposeClonedOpponent,
  mountSeatedDriver,
  refitSeatedDriverRoot,
  type ChibiDriverOptions,
  type OpponentLiveryOptions,
  type SeatedDriverHandle,
  type SeatedDriverMountOptions,
  type SeatedDriverOptions,
} from "./vehicle-driver-livery.js";
