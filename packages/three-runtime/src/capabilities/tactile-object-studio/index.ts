export {
  ORBIT_SHOWCASE_CAMERA_PARAMETERS,
  createOrbitShowcaseCameraCapability,
  type OrbitShowcaseCameraOptions,
  type OrbitShowcaseCameraState,
} from "./orbit-showcase-camera.js";

export {
  TACTILE_MATERIAL_CRAFT_PARAMETERS,
  TACTILE_MATERIAL_PRESETS,
  createTactileMaterialCraftCapability,
  getTactileMaterialFinishPatch,
  type TactileMaterialCraftOptions,
  type TactileMaterialCraftState,
  type TactileMaterialFinishId,
  type TactileMaterialPreset,
} from "./tactile-material-craft.js";

export {
  SURFACE_SCULPT_PAINT_PARAMETERS,
  buildSculptLathePoints,
  createSurfaceSculptPaintCapability,
  type SurfaceSculptPaintOptions,
  type SurfaceSculptPaintState,
  type SurfaceSculptStrokeBackup,
} from "./surface-sculpt-paint.js";

export {
  createTactileStudioCraftSuite,
  type TactileStudioCraftSuiteHandle,
  type TactileStudioCraftSuiteOptions,
} from "./studio-craft.js";
