export {
  blendAtmosphereStormMood,
  createProceduralTextureSet,
  createWhirlpoolVortex,
  scatterInstancedOceanProps,
  type InstancedSeaPropsHandle,
  type ProceduralTextureSet,
  type WhirlpoolVortexHandle,
} from "./ocean-dressing.js";

export {
  URBAN_NEON_THEMES,
  buildCandyWindmillPrefab,
  buildCartoonTownHousePrefab,
  buildCircuitGrandstandPrefab,
  buildPuffyTreeClusterPrefab,
  buildSculptedCypressPrefab,
  buildSculptedPinePrefab,
  buildSculptedTowerPrefab,
  buildSculptedVillaPrefab,
  buildThemedPrefabMap,
  buildTrackBalloonClusterPrefab,
  createDistantSkylineRingMesh,
  mergePartGeometries,
  type NeonColorway,
} from "./themed-prefabs.js";

export {
  createKitbashDressing,
  sampleFootprintGroundY,
  upgradeStylizedAssetMaterial,
  type KitbashDressingHandle,
  type KitbashDressingOptions,
  type KitbashExplicitPoint,
  type KitbashGltfLoaderLike,
  type KitbashPlacementCluster,
  type KitbashPlacementRecord,
  type KitbashPlacementZone,
  type UpgradeStylizedAssetMaterialOptions,
} from "./kitbash-dressing.js";

export {
  mergeStaticProps,
  type MergeStaticPropEntry,
  type MergeStaticPropsOptions,
  type MergedStaticPropsResult,
  type StaticPropMergeInput,
} from "./static-prop-batching.js";
