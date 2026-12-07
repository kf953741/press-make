import * as THREE from "three";
import { createConfiguredGltfLoader } from "../../actor-loader.js";
import type { SplineRoadTrack } from "../../arcade-car-physics.js";
import {
  attachSmoothOutline,
  computeSmoothNormalsAttribute,
  createStylizedCelMaterial,
  getCelLightingController,
  type CelLightingController,
  type SmoothOutlineHandle,
  type SmoothOutlineOptions,
  type Vec3Like,
} from "../../cel-material.js";
import { createWindowFacadeMaterial } from "../../facade-material.js";
import { createSeededRng } from "../../physics.js";
import type { CinemaLookPreset } from "../../render-pipeline.js";
import {
  URBAN_NEON_THEMES,
  buildThemedPrefabMap,
  createDistantSkylineRingMesh,
} from "./themed-prefabs.js";

export interface UpgradeStylizedAssetMaterialOptions {
  readonly look?: CinemaLookPreset;
  readonly scene?: THREE.Scene;
  readonly lighting?: CelLightingController;
  readonly neonPaletteIndex?: number;
  readonly isTower?: boolean;
  readonly windowQuality?: "near" | "distant";
  readonly bannerTexture?: THREE.Texture | null;
}

/**
 * Upgrades an imported GLB / kitbash material to sunlit stylized cel shading
 * or dark-glass + triplanar window + neon PBR shading while preserving albedo
 * and normal textures and never emitting opaque unlit MeshBasicMaterial.
 */
export function upgradeStylizedAssetMaterial(
  orig: THREE.Material,
  opts: UpgradeStylizedAssetMaterialOptions = {},
): THREE.Material {
  const look = opts.look ?? "stylized-cel";
  const std = orig as THREE.MeshStandardMaterial;
  const name = (orig.name || "").toLowerCase();
  const baseColor = std.color ? std.color.clone() : new THREE.Color("#e0d0b8");

  if (look === "unbound-neon") {
    const theme = URBAN_NEON_THEMES[Math.abs(Math.floor(opts.neonPaletteIndex ?? 0)) % URBAN_NEON_THEMES.length]!;
    const quality = opts.windowQuality ?? "near";

    if (name.includes("sign_gantry") || name.includes("banner")) {
      const map = opts.bannerTexture ?? std.map ?? std.emissiveMap ?? null;
      return new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: map,
        emissiveIntensity: 1.28,
        roughness: 0.22,
        metalness: 0.1,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
    }
    if (name.includes("neon_cyan")) {
      return new THREE.MeshStandardMaterial({ color: theme.primary, emissive: theme.primary, emissiveIntensity: 2.3, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("neon_magenta")) {
      return new THREE.MeshStandardMaterial({ color: theme.secondary, emissive: theme.secondary, emissiveIntensity: 2.4, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("neon_amber")) {
      return new THREE.MeshStandardMaterial({ color: theme.tertiary, emissive: theme.tertiary, emissiveIntensity: 2.15, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("beacon")) {
      return new THREE.MeshStandardMaterial({ color: 0xff102c, emissive: 0xff102c, emissiveIntensity: 3.1, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("lamp")) {
      return opts.isTower
        ? createWindowFacadeMaterial({ biasWarm: 0.35, storefront: true, quality })
        : new THREE.MeshStandardMaterial({ color: 0xd4ecff, emissive: 0xd4ecff, emissiveIntensity: 2.8, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("window_warm")) {
      return createWindowFacadeMaterial({ biasWarm: 0.55, storefront: false, quality });
    }
    if (name.includes("window_cool") || name.includes("window")) {
      return createWindowFacadeMaterial({ biasWarm: -0.45, storefront: false, quality });
    }
    if (name.includes("glass")) {
      return new THREE.MeshPhysicalMaterial({
        color: 0x060f1e,
        metalness: 0.86,
        roughness: 0.14,
        clearcoat: 0.9,
        clearcoatRoughness: 0.08,
        envMapIntensity: 1.25,
      });
    }
    if (name.includes("steel_brushed")) {
      return new THREE.MeshStandardMaterial({ color: 0x2c3648, metalness: 0.86, roughness: 0.28, envMapIntensity: 1.4 });
    }
    if (name.includes("steel")) {
      return new THREE.MeshStandardMaterial({ color: 0x171f2e, metalness: 0.8, roughness: 0.34, envMapIntensity: 1.3 });
    }
    return new THREE.MeshStandardMaterial({
      color: std.map ? 0xffffff : baseColor.clone().multiplyScalar(0.35),
      map: std.map ?? null,
      normalMap: std.normalMap ?? null,
      metalness: 0.18,
      roughness: 0.72,
      envMapIntensity: 0.85,
    });
  }

  const celLighting = opts.lighting ?? (opts.scene ? getCelLightingController(opts.scene) : undefined);

  if (name.includes("coastal_banner") || name.includes("banner")) {
    const map = opts.bannerTexture ?? std.map ?? std.emissiveMap ?? null;
    return new THREE.MeshStandardMaterial({
      color: "#fff9ed",
      map,
      emissive: "#fff4df",
      emissiveMap: map,
      emissiveIntensity: 0.48,
      roughness: 0.42,
      metalness: 0.05,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
  }

  if (name.includes("villa_window") || name.includes("window")) {
    return createStylizedCelMaterial({
      color: "#ffce78",
      ...(opts.scene ? { scene: opts.scene } : {}),
      ...(celLighting ? { lighting: celLighting } : {}),
      emissive: "#ffb84d",
      emissiveIntensity: 0.95,
      shadowTint: "#7a5275",
      rimStrength: 0.35,
    });
  }

  let shadowTint = "#453b70";
  let rimStrength = 0.45;
  let specStrength = 0.0;
  let highlightLift = 0.24;

  if (name.includes("pine") || name.includes("cypress") || name.includes("grass") || name.includes("foliage") || name.includes("leaf")) {
    baseColor.offsetHSL(0.0, 0.12, 0.04);
    shadowTint = "#28365c";
    rimStrength = 0.56;
    highlightLift = 0.28;
  } else if (name.includes("terracotta") || name.includes("roof")) {
    baseColor.offsetHSL(-0.01, 0.1, 0.03);
    shadowTint = "#4e3363";
    rimStrength = 0.48;
  } else if (name.includes("stucco") || name.includes("plaster")) {
    shadowTint = "#5d528a";
    rimStrength = 0.42;
  } else if (name.includes("shutter_blue")) {
    baseColor.set("#2278b8");
    shadowTint = "#2b2d5c";
    rimStrength = 0.44;
  } else if (name.includes("limestone") || name.includes("stone") || name.includes("rock")) {
    shadowTint = "#493c72";
    rimStrength = 0.46;
  } else if (name.includes("rally_red")) {
    baseColor.set("#f0382b");
    shadowTint = "#4e3162";
    rimStrength = 0.45;
  } else if (name.includes("rally_white")) {
    baseColor.set("#fff6e5");
    shadowTint = "#5d538a";
    rimStrength = 0.38;
  } else if (name.includes("rally_steel") || name.includes("steel")) {
    baseColor.set("#474c66");
    shadowTint = "#282644";
    specStrength = 0.42;
    rimStrength = 0.48;
  } else if (name.includes("balloon") || name.includes("candy_cap") || name.includes("canopy")) {
    shadowTint = "#4b4384";
    specStrength = 0.56;
    rimStrength = 0.58;
    highlightLift = 0.3;
  } else if (name.includes("windmill_sail") || name.includes("bleacher") || name.includes("cartoon_trim") || name.includes("candy_tower")) {
    shadowTint = "#4d457c";
    specStrength = 0.2;
    rimStrength = 0.48;
    highlightLift = 0.25;
  }

  return createStylizedCelMaterial({
    color: baseColor,
    ...(opts.scene ? { scene: opts.scene } : {}),
    ...(celLighting ? { lighting: celLighting } : {}),
    map: std.map ?? null,
    normalMap: std.normalMap ?? null,
    shadowTint,
    midTint: "#fff5ea",
    highlightTint: "#ffebd0",
    sunWarmColor: "#ffd99e",
    shadowThreshold: 0.08,
    highlightThreshold: 0.54,
    highlightLift,
    specStrength,
    specPower: 36,
    rimColor: "#ffd182",
    rimStrength,
    rimPower: 2.7,
    rimThreshold: 0.44,
  });
}

export interface KitbashPlacementCluster {
  readonly companionPrefabs: readonly string[];
  readonly count: number;
  readonly radius: number;
  readonly scaleRange?: readonly [number, number];
  readonly sink?: number;
}

export interface KitbashExplicitPoint {
  readonly x: number;
  readonly z: number;
  readonly y?: number;
  readonly yaw?: number;
  readonly scale?: number | readonly [number, number, number];
  readonly prefab?: string;
}

export interface KitbashPlacementZone {
  readonly name?: string;
  readonly kind?: "corridor" | "rect" | "ring" | "points";
  readonly prefabs: readonly string[];
  /** Corridor placement parameters (requires `track`). */
  readonly sStart?: number;
  readonly sEnd?: number;
  readonly stepS?: number;
  readonly side?: -1 | 1 | "both";
  readonly lateralMin?: number;
  readonly lateralMax?: number;
  readonly density?: number;
  /** Rect / ring scatter parameters. */
  readonly center?: readonly [number, number];
  readonly width?: number;
  readonly depth?: number;
  readonly innerRadius?: number;
  readonly outerRadius?: number;
  readonly count?: number;
  readonly minSpacing?: number;
  /** Explicit point placements. */
  readonly points?: readonly KitbashExplicitPoint[];
  /** Shared transform & shading controls. */
  readonly scaleRange?: readonly [number, number];
  readonly heightScaleRange?: readonly [number, number];
  /** Downward embed depth into terrain minimum footprint height (meters, default 0.6). */
  readonly sink?: number;
  readonly yawMode?: "random" | "road" | "face-road" | "cardinal";
  readonly yawOffset?: number;
  readonly footprintRadius?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly outline?: boolean;
  readonly windowQuality?: "near" | "distant";
  readonly cluster?: KitbashPlacementCluster;
}

export interface KitbashGltfLoaderLike {
  loadAsync(url: string): Promise<{ scene: THREE.Object3D }>;
}

export interface KitbashDressingOptions {
  readonly look?: CinemaLookPreset;
  readonly style?: "coastal" | "urban-canyon" | "cartoon-circuit" | "custom";
  readonly lighting?: CelLightingController;
  readonly prefabs?: Readonly<Record<string, THREE.Object3D>>;
  readonly glbUrl?: string;
  readonly gltfLoader?: KitbashGltfLoaderLike;
  readonly track?: SplineRoadTrack;
  readonly zones?: readonly KitbashPlacementZone[];
  readonly sampleHeight?: (x: number, z: number) => number;
  readonly footprintRadius?: number;
  readonly exclusions?: ReadonlyArray<{ readonly x: number; readonly z: number; readonly radius: number }>;
  readonly seed?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly outline?: boolean | SmoothOutlineOptions;
  readonly useInstancing?: boolean;
  readonly distantSkyline?: boolean;
}

export interface KitbashPlacementRecord {
  readonly prefab: string;
  readonly position: readonly [number, number, number];
  readonly yaw: number;
  readonly scale: readonly [number, number, number];
  readonly groundedY: number;
}

export interface KitbashDressingHandle {
  readonly group: THREE.Group;
  readonly ready: Promise<void>;
  readonly instancedMeshes: readonly THREE.InstancedMesh[];
  readonly placements: readonly KitbashPlacementRecord[];
  update(time: number, focus?: Vec3Like): void;
  dispose(): void;
}

interface PreparedPrefabPart {
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly localMatrix: THREE.Matrix4;
}

export function sampleFootprintGroundY(
  sampleHeight: (x: number, z: number) => number,
  x: number,
  z: number,
  radius: number,
): number {
  if (radius <= 0) return sampleHeight(x, z);
  return Math.min(
    sampleHeight(x, z),
    sampleHeight(x - radius, z),
    sampleHeight(x + radius, z),
    sampleHeight(x, z - radius),
    sampleHeight(x, z + radius),
  );
}

/**
 * Deterministic seeded kitbash world dressing & spatial InstancedMesh batcher.
 * Supports coastal, cartoon-circuit, urban-canyon, and caller-supplied custom prefabs
 * with 5-point minimum footprint grounding, real cast/receive shadows, and smooth outlines.
 */
export function createKitbashDressing(
  scene: THREE.Scene,
  opts: KitbashDressingOptions = {},
): KitbashDressingHandle {
  const look: CinemaLookPreset = opts.look ?? "stylized-cel";
  const style = opts.style ?? (look === "unbound-neon" ? "urban-canyon" : "coastal");
  const lighting = opts.lighting ?? getCelLightingController(scene);
  const defaultCastShadow = opts.castShadow ?? look === "stylized-cel";
  const defaultReceiveShadow = opts.receiveShadow ?? true;
  const defaultOutline = opts.outline !== undefined ? opts.outline !== false : look === "stylized-cel";
  const outlineConfig: SmoothOutlineOptions =
    typeof opts.outline === "object"
      ? opts.outline
      : { thickness: 0.92, minWidth: 0.016, maxWidth: 0.095, maxDistance: 360 };
  const useInstancing = opts.useInstancing ?? true;
  const defaultFootprint = Math.max(0, opts.footprintRadius ?? 2.8);
  const exclusions = opts.exclusions ?? [];

  const group = new THREE.Group();
  group.name = "PressMakeKitbashDressing";
  group.userData.pressmakeRole = "dressing";

  const instancedMeshes: THREE.InstancedMesh[] = [];
  const placements: KitbashPlacementRecord[] = [];
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const ownedTextures: THREE.Texture[] = [];
  const outlineHandles: SmoothOutlineHandle[] = [];
  const clonedObjects: THREE.Object3D[] = [];

  let skylineMesh: THREE.Mesh | null = null;
  if (opts.distantSkyline ?? style === "urban-canyon") {
    const ring = createDistantSkylineRingMesh();
    skylineMesh = ring.mesh;
    ownedGeometries.push(ring.mesh.geometry);
    ownedMaterials.push(ring.mesh.material as THREE.Material);
    if (ring.texture) ownedTextures.push(ring.texture);
    group.add(skylineMesh);
  }

  function clearPopulated(): void {
    for (const h of outlineHandles) h.dispose();
    outlineHandles.length = 0;
    for (const inst of instancedMeshes) {
      group.remove(inst);
      inst.dispose();
    }
    instancedMeshes.length = 0;
    for (const obj of clonedObjects) group.remove(obj);
    clonedObjects.length = 0;
    placements.length = 0;
  }

  function disposePrefabMap(prefabs: Record<string, THREE.Object3D>): void {
    const disposedGeos = new Set<THREE.BufferGeometry>();
    const disposedMats = new Set<THREE.Material>();
    for (const root of Object.values(prefabs)) {
      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        if (obj.geometry && !disposedGeos.has(obj.geometry)) {
          disposedGeos.add(obj.geometry);
          obj.geometry.dispose();
        }
        const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
        for (const m of mats) {
          if (!disposedMats.has(m)) {
            disposedMats.add(m);
            m.dispose();
          }
        }
      });
    }
  }

  function resolveDefaultZones(availableNames: readonly string[]): KitbashPlacementZone[] {
    if (opts.zones && opts.zones.length > 0) return [...opts.zones];
    const track = opts.track;
    if (style === "urban-canyon") {
      const towerNames = availableNames.filter((n) => n.toLowerCase().includes("tower"));
      const picks = towerNames.length > 0 ? towerNames : availableNames;
      if (track) {
        const hw = track.roadHalfWidth;
        return [
          {
            name: "UrbanFrontCanyon",
            kind: "corridor",
            prefabs: picks,
            side: "both",
            stepS: 26,
            lateralMin: hw + 14.5,
            lateralMax: hw + 20.5,
            scaleRange: [0.92, 1.16],
            heightScaleRange: [0.88, 1.34],
            sink: 0.2,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: true,
            outline: false,
            windowQuality: "near",
          },
          {
            name: "UrbanSecondRowSkyline",
            kind: "corridor",
            prefabs: picks,
            side: "both",
            stepS: 36,
            lateralMin: hw + 44,
            lateralMax: hw + 62,
            scaleRange: [1.1, 1.4],
            heightScaleRange: [1.28, 1.88],
            sink: 0.2,
            yawMode: "cardinal",
            castShadow: false,
            receiveShadow: false,
            outline: false,
            windowQuality: "distant",
          },
        ];
      }
      return [
        {
          name: "UrbanRing",
          kind: "ring",
          prefabs: picks,
          innerRadius: 26,
          outerRadius: 95,
          count: 24,
          scaleRange: [0.9, 1.25],
          heightScaleRange: [0.9, 1.65],
          sink: 0.2,
          yawMode: "cardinal",
          windowQuality: "near",
        },
      ];
    }

    if (style === "cartoon-circuit") {
      const pickBy = (needle: string): readonly string[] => {
        const matched = availableNames.filter((n) => n.toLowerCase().includes(needle));
        return matched.length > 0 ? matched : availableNames;
      };
      const grandstands = pickBy("grandstand");
      const windmills = pickBy("windmill");
      const houses = pickBy("house");
      const balloons = pickBy("balloon");
      const trees = pickBy("tree");

      if (track) {
        const hw = track.roadHalfWidth;
        return [
          {
            name: "CartoonCircuitGrandstands",
            kind: "corridor",
            prefabs: grandstands,
            side: -1,
            stepS: 68,
            lateralMin: hw + 11.5,
            lateralMax: hw + 15.0,
            minSpacing: 16,
            footprintRadius: 5.5,
            scaleRange: [0.96, 1.08],
            sink: 0.65,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitWindmills",
            kind: "corridor",
            prefabs: windmills,
            side: 1,
            stepS: 82,
            lateralMin: hw + 16.0,
            lateralMax: hw + 21.5,
            minSpacing: 14,
            footprintRadius: 5.2,
            scaleRange: [0.95, 1.12],
            sink: 0.7,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitTownHouses",
            kind: "corridor",
            prefabs: houses,
            side: "both",
            stepS: 44,
            lateralMin: hw + 12.5,
            lateralMax: hw + 20.5,
            density: 0.85,
            minSpacing: 11.5,
            footprintRadius: 4.8,
            scaleRange: [0.94, 1.12],
            sink: 0.65,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitBalloons",
            kind: "corridor",
            prefabs: balloons,
            side: "both",
            stepS: 30,
            lateralMin: hw + 6.5,
            lateralMax: hw + 10.5,
            density: 0.85,
            minSpacing: 7.5,
            footprintRadius: 3.0,
            scaleRange: [0.92, 1.16],
            sink: 0.3,
            yawMode: "random",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitPuffyGroves",
            kind: "corridor",
            prefabs: trees,
            side: "both",
            stepS: 17,
            lateralMin: hw + 7.2,
            lateralMax: hw + 21.0,
            density: 0.85,
            minSpacing: 7.2,
            footprintRadius: 3.8,
            scaleRange: [0.88, 1.22],
            sink: 0.6,
            yawMode: "random",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
        ];
      }
      return [
        {
          name: "CartoonCircuitRing",
          kind: "ring",
          prefabs: availableNames,
          innerRadius: 20,
          outerRadius: 85,
          count: 28,
          minSpacing: 9.5,
          scaleRange: [0.9, 1.16],
          sink: 0.6,
          yawMode: "random",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
        },
      ];
    }

    if (style === "custom") {
      if (track) {
        const hw = track.roadHalfWidth;
        return [
          {
            name: "CustomCorridorDressing",
            kind: "corridor",
            prefabs: availableNames,
            side: "both",
            stepS: 24,
            lateralMin: hw + 8,
            lateralMax: hw + 22,
            scaleRange: [0.92, 1.16],
            sink: 0.6,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
        ];
      }
      return [
        {
          name: "CustomScenicRing",
          kind: "ring",
          prefabs: availableNames,
          innerRadius: 20,
          outerRadius: 90,
          count: 24,
          scaleRange: [0.9, 1.2],
          sink: 0.6,
          yawMode: "random",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
        },
      ];
    }

    const villas = availableNames.filter((n) => n.toLowerCase().includes("villa"));
    const trees = availableNames.filter((n) => n.toLowerCase().includes("pine") || n.toLowerCase().includes("cypress"));
    const treeList = trees.length > 0 ? trees : availableNames;
    const villaList = villas.length > 0 ? villas : availableNames;

    if (track) {
      const hw = track.roadHalfWidth;
      return [
        {
          name: "CoastalVillageClusters",
          kind: "corridor",
          prefabs: villaList,
          side: -1,
          stepS: 54,
          lateralMin: hw + 15,
          lateralMax: hw + 28,
          scaleRange: [1.05, 1.24],
          sink: 0.7,
          yawMode: "face-road",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
          cluster: {
            companionPrefabs: treeList,
            count: 3,
            radius: 7.5,
            scaleRange: [0.9, 1.12],
            sink: 1.6,
          },
        },
        {
          name: "CoastalHillsideGroves",
          kind: "corridor",
          prefabs: treeList,
          side: -1,
          stepS: 15,
          lateralMin: hw + 5.4,
          lateralMax: hw + 24,
          density: 0.82,
          scaleRange: [0.86, 1.28],
          sink: 1.5,
          yawMode: "random",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
        },
      ];
    }

    return [
      {
        name: "CoastalScenicRing",
        kind: "ring",
        prefabs: availableNames,
        innerRadius: 20,
        outerRadius: 90,
        count: 26,
        scaleRange: [0.88, 1.24],
        sink: 0.8,
        yawMode: "random",
        castShadow: defaultCastShadow,
        receiveShadow: defaultReceiveShadow,
        outline: defaultOutline,
      },
    ];
  }

  function populateFromPrefabs(rawPrefabs: Record<string, THREE.Object3D>): void {
    clearPopulated();
    const availableNames = Object.keys(rawPrefabs);
    if (availableNames.length === 0) return;
    const zones = resolveDefaultZones(availableNames);
    const rng = createSeededRng((opts.seed ?? 2026) ^ 0x4b12a);
    const track = opts.track;

    const findPrefabEntry = (requested: string): { key: string; node: THREE.Object3D } | null => {
      if (rawPrefabs[requested]) return { key: requested, node: rawPrefabs[requested]! };
      const lower = requested.toLowerCase();
      for (const k of availableNames) {
        if (k.toLowerCase() === lower || k.toLowerCase().includes(lower)) {
          return { key: k, node: rawPrefabs[k]! };
        }
      }
      const fallbackKey = availableNames[0]!;
      return { key: fallbackKey, node: rawPrefabs[fallbackKey]! };
    };

    const isExcluded = (x: number, z: number, pad: number): boolean => {
      for (const ex of exclusions) {
        if (Math.hypot(x - ex.x, z - ex.z) < ex.radius + pad) return true;
      }
      if (track) {
        const proj = track.projectPoint(x, z);
        if (Math.abs(proj.lateral) < track.roadHalfWidth + Math.max(1.8, pad)) return true;
      }
      return false;
    };

    interface PendingPlacement {
      readonly prefabKey: string;
      readonly prefabNode: THREE.Object3D;
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly yaw: number;
      readonly sx: number;
      readonly sy: number;
      readonly sz: number;
      readonly castShadow: boolean;
      readonly receiveShadow: boolean;
      readonly outline: boolean;
      readonly windowQuality: "near" | "distant";
      readonly paletteIndex: number;
    }

    const pending: PendingPlacement[] = [];
    let paletteCounter = 0;

    const pushPlacement = (
      prefabName: string,
      x: number,
      z: number,
      explicitY: number | undefined,
      yaw: number,
      sx: number,
      sy: number,
      sz: number,
      zone: KitbashPlacementZone,
      sinkOverride?: number,
    ): void => {
      const resolved = findPrefabEntry(prefabName);
      if (!resolved) return;
      const sink = Math.max(0, sinkOverride ?? zone.sink ?? 0.6);
      const fpRadius = zone.footprintRadius ?? defaultFootprint;
      let y: number;
      if (explicitY !== undefined && Number.isFinite(explicitY)) {
        y = explicitY;
      } else if (opts.sampleHeight) {
        y = sampleFootprintGroundY(opts.sampleHeight, x, z, fpRadius) - sink;
      } else if (track) {
        y = track.projectPoint(x, z).centerY - sink;
      } else {
        y = -sink;
      }

      const castShadow = zone.castShadow ?? defaultCastShadow;
      const receiveShadow = zone.receiveShadow ?? defaultReceiveShadow;
      const outline = zone.outline ?? defaultOutline;
      const windowQuality = zone.windowQuality ?? "near";

      pending.push({
        prefabKey: resolved.key,
        prefabNode: resolved.node,
        x,
        y,
        z,
        yaw,
        sx,
        sy,
        sz,
        castShadow,
        receiveShadow,
        outline,
        windowQuality,
        paletteIndex: paletteCounter++,
      });
      placements.push({
        prefab: resolved.key,
        position: [x, y, z],
        yaw,
        scale: [sx, sy, sz],
        groundedY: y,
      });
    };

    const pickScale = (zone: KitbashPlacementZone): [number, number, number] => {
      const [sMin, sMax] = zone.scaleRange ?? [0.9, 1.18];
      const sx = sMin + rng() * Math.max(0, sMax - sMin);
      const [hMin, hMax] = zone.heightScaleRange ?? [sMin, sMax];
      const sy = zone.heightScaleRange ? hMin + rng() * Math.max(0, hMax - hMin) : sx;
      return [sx, sy, sx];
    };

    for (const zone of zones) {
      if (zone.prefabs.length === 0) continue;
      const kind = zone.kind ?? (zone.points ? "points" : track ? "corridor" : "ring");

      if (kind === "points" && zone.points) {
        for (let i = 0; i < zone.points.length; i++) {
          const pt = zone.points[i]!;
          const pName = pt.prefab ?? zone.prefabs[i % zone.prefabs.length]!;
          let sx = 1;
          let sy = 1;
          let sz = 1;
          if (Array.isArray(pt.scale)) {
            [sx, sy, sz] = pt.scale;
          } else if (typeof pt.scale === "number") {
            sx = sy = sz = pt.scale;
          }
          pushPlacement(pName, pt.x, pt.z, pt.y, pt.yaw ?? 0, sx, sy, sz, zone);
        }
        continue;
      }

      if (kind === "corridor" && track) {
        const sStart = zone.sStart ?? 0;
        const sEnd = zone.sEnd ?? track.totalLength;
        const stepS = Math.max(2, zone.stepS ?? 18);
        const density = THREE.MathUtils.clamp(zone.density ?? 1.0, 0.05, 1.0);
        const latMin = zone.lateralMin ?? track.roadHalfWidth + 6;
        const latMax = Math.max(latMin, zone.lateralMax ?? latMin + 14);
        const sides: readonly (-1 | 1)[] = zone.side === "both" ? [-1, 1] : [zone.side ?? -1];
        let idx = 0;

        for (const side of sides) {
          for (let s = sStart + stepS * 0.5; s <= sEnd - stepS * 0.25; s += stepS) {
            if (rng() > density) continue;
            const sJitter = s + (rng() - 0.5) * stepS * 0.35;
            const sample = track.sampleAtS(sJitter, 0);
            const lat = latMin + rng() * (latMax - latMin);
            const wx = sample.centerX + sample.rightX * (side * lat);
            const wz = sample.centerZ + sample.rightZ * (side * lat);
            const trackClearance = zone.footprintRadius !== undefined ? Math.max(1.5, zone.footprintRadius) : 1.5;
            if (isExcluded(wx, wz, trackClearance)) continue;
            if (zone.minSpacing && zone.minSpacing > 0 && pending.some((p) => Math.hypot(p.x - wx, p.z - wz) < zone.minSpacing!)) {
              continue;
            }

            const [sx, sy, sz] = pickScale(zone);
            let yaw = rng() * Math.PI * 2;
            if (zone.yawMode === "road") yaw = sample.heading;
            else if (zone.yawMode === "face-road") yaw = sample.heading + (side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
            else if (zone.yawMode === "cardinal") yaw = sample.heading + Math.floor(rng() * 4) * (Math.PI * 0.5);
            yaw += zone.yawOffset ?? 0;

            const pName = zone.prefabs[idx % zone.prefabs.length]!;
            pushPlacement(pName, wx, wz, undefined, yaw, sx, sy, sz, zone);
            idx++;

            if (zone.cluster && zone.cluster.companionPrefabs.length > 0) {
              for (let c = 0; c < zone.cluster.count; c++) {
                const ang = (c / Math.max(1, zone.cluster.count)) * Math.PI * 2 + rng() * 0.9;
                const dist = zone.cluster.radius * (0.55 + rng() * 0.55);
                const cx = wx + Math.cos(ang) * dist;
                const cz = wz + Math.sin(ang) * dist;
                if (isExcluded(cx, cz, 1.2)) continue;
                const [cMin, cMax] = zone.cluster.scaleRange ?? [0.85, 1.15];
                const cs = cMin + rng() * Math.max(0, cMax - cMin);
                const compName = zone.cluster.companionPrefabs[c % zone.cluster.companionPrefabs.length]!;
                pushPlacement(compName, cx, cz, undefined, rng() * Math.PI * 2, cs, cs, cs, zone, zone.cluster.sink);
              }
            }
          }
        }
        continue;
      }

      const center = zone.center ?? [0, 0];
      const targetCount = Math.max(1, zone.count ?? 20);
      const minSpacing = Math.max(0, zone.minSpacing ?? 4.5);
      const placedPts: Array<[number, number]> = [];
      const maxAttempts = targetCount * 8;

      for (let attempt = 0; attempt < maxAttempts && placedPts.length < targetCount; attempt++) {
        let wx: number;
        let wz: number;
        if (kind === "rect") {
          const w = zone.width ?? 160;
          const d = zone.depth ?? 160;
          wx = center[0] + (rng() - 0.5) * w;
          wz = center[1] + (rng() - 0.5) * d;
        } else {
          const rIn = Math.max(0, zone.innerRadius ?? 18);
          const rOut = Math.max(rIn + 4, zone.outerRadius ?? 85);
          const ang = rng() * Math.PI * 2;
          const rad = Math.sqrt(rIn * rIn + rng() * (rOut * rOut - rIn * rIn));
          wx = center[0] + Math.cos(ang) * rad;
          wz = center[1] + Math.sin(ang) * rad;
        }
        if (isExcluded(wx, wz, 2.0)) continue;
        if (minSpacing > 0 && placedPts.some(([px, pz]) => Math.hypot(px - wx, pz - wz) < minSpacing)) continue;

        placedPts.push([wx, wz]);
        const [sx, sy, sz] = pickScale(zone);
        const yaw = zone.yawMode === "cardinal" ? Math.floor(rng() * 4) * (Math.PI * 0.5) : rng() * Math.PI * 2;
        const pName = zone.prefabs[(placedPts.length - 1) % zone.prefabs.length]!;
        pushPlacement(pName, wx, wz, undefined, yaw + (zone.yawOffset ?? 0), sx, sy, sz, zone);
      }
    }

    if (pending.length === 0) return;

    const preparedCache = new Map<string, PreparedPrefabPart[]>();
    const getPreparedParts = (
      prefabKey: string,
      prefabNode: THREE.Object3D,
      windowQuality: "near" | "distant",
      themeBucket: number,
    ): PreparedPrefabPart[] => {
      const cacheKey = `${prefabKey}|${windowQuality}|${themeBucket}`;
      const cached = preparedCache.get(cacheKey);
      if (cached) return cached;

      const clone = prefabNode.clone(true);
      clone.position.set(0, 0, 0);
      clone.rotation.set(0, 0, 0);
      clone.scale.set(1, 1, 1);
      clone.updateMatrixWorld(true);
      const invRoot = new THREE.Matrix4().copy(clone.matrixWorld).invert();
      const isTower = prefabKey.toLowerCase().includes("tower");
      const parts: PreparedPrefabPart[] = [];

      clone.traverse((child) => {
        if (!(child instanceof THREE.Mesh) || !child.geometry) return;
        const geo = child.geometry.clone();
        computeSmoothNormalsAttribute(geo);
        ownedGeometries.push(geo);
        const origMat = Array.isArray(child.material) ? child.material[0] : child.material;
        const upgraded = origMat
          ? upgradeStylizedAssetMaterial(origMat, {
              look,
              scene,
              lighting,
              neonPaletteIndex: themeBucket,
              isTower,
              windowQuality,
            })
          : createStylizedCelMaterial({ color: "#d8c8b0", scene, lighting });
        ownedMaterials.push(upgraded);
        const localMatrix = new THREE.Matrix4().multiplyMatrices(invRoot, child.matrixWorld);
        parts.push({ geometry: geo, material: upgraded, localMatrix });
      });

      preparedCache.set(cacheKey, parts);
      return parts;
    };

    if (useInstancing) {
      interface BatchBucket {
        readonly name: string;
        readonly geometry: THREE.BufferGeometry;
        readonly material: THREE.Material;
        readonly castShadow: boolean;
        readonly receiveShadow: boolean;
        readonly outline: boolean;
        readonly matrices: THREE.Matrix4[];
      }
      const buckets = new Map<string, BatchBucket>();
      const rootDummy = new THREE.Object3D();
      const combinedMat = new THREE.Matrix4();

      for (const item of pending) {
        const themeBucket = look === "unbound-neon" ? item.paletteIndex % URBAN_NEON_THEMES.length : 0;
        const parts = getPreparedParts(item.prefabKey, item.prefabNode, item.windowQuality, themeBucket);
        rootDummy.position.set(item.x, item.y, item.z);
        rootDummy.rotation.set(0, item.yaw, 0);
        rootDummy.scale.set(item.sx, item.sy, item.sz);
        rootDummy.updateMatrix();

        for (let p = 0; p < parts.length; p++) {
          const part = parts[p]!;
          const bKey = `${item.prefabKey}|${item.windowQuality}|${themeBucket}|${p}|${item.castShadow ? 1 : 0}|${item.receiveShadow ? 1 : 0}|${item.outline ? 1 : 0}`;
          let bucket = buckets.get(bKey);
          if (!bucket) {
            bucket = {
              name: `${item.prefabKey}_Part${p}`,
              geometry: part.geometry,
              material: part.material,
              castShadow: item.castShadow,
              receiveShadow: item.receiveShadow,
              outline: item.outline,
              matrices: [],
            };
            buckets.set(bKey, bucket);
          }
          combinedMat.multiplyMatrices(rootDummy.matrix, part.localMatrix);
          bucket.matrices.push(combinedMat.clone());
        }
      }

      for (const bucket of buckets.values()) {
        const inst = new THREE.InstancedMesh(bucket.geometry, bucket.material, bucket.matrices.length);
        inst.name = bucket.name;
        inst.castShadow = bucket.castShadow;
        inst.receiveShadow = bucket.receiveShadow;
        inst.userData.pressmakeRole = "dressing";
        for (let i = 0; i < bucket.matrices.length; i++) {
          inst.setMatrixAt(i, bucket.matrices[i]!);
        }
        inst.instanceMatrix.needsUpdate = true;
        group.add(inst);
        instancedMeshes.push(inst);
        if (bucket.outline && look === "stylized-cel") {
          outlineHandles.push(attachSmoothOutline(inst, outlineConfig));
        }
      }
    } else {
      for (const item of pending) {
        const themeBucket = look === "unbound-neon" ? item.paletteIndex % URBAN_NEON_THEMES.length : 0;
        const parts = getPreparedParts(item.prefabKey, item.prefabNode, item.windowQuality, themeBucket);
        const holder = new THREE.Group();
        holder.name = item.prefabKey;
        holder.position.set(item.x, item.y, item.z);
        holder.rotation.set(0, item.yaw, 0);
        holder.scale.set(item.sx, item.sy, item.sz);
        for (const part of parts) {
          const mesh = new THREE.Mesh(part.geometry, part.material);
          mesh.applyMatrix4(part.localMatrix);
          mesh.castShadow = item.castShadow;
          mesh.receiveShadow = item.receiveShadow;
          mesh.userData.pressmakeRole = "dressing";
          holder.add(mesh);
        }
        if (item.outline && look === "stylized-cel") {
          outlineHandles.push(attachSmoothOutline(holder, outlineConfig));
        }
        group.add(holder);
        clonedObjects.push(holder);
      }
    }
  }

  let disposed = false;
  let ready: Promise<void>;

  if (opts.prefabs && Object.keys(opts.prefabs).length > 0) {
    populateFromPrefabs({ ...opts.prefabs });
    ready = Promise.resolve();
  } else if (opts.glbUrl) {
    const glbUrl = opts.glbUrl;
    const loader: KitbashGltfLoaderLike = opts.gltfLoader ?? createConfiguredGltfLoader();
    ready = (async () => {
      try {
        const gltf = await loader.loadAsync(glbUrl);
        if (disposed) return;
        const extracted: Record<string, THREE.Object3D> = {};
        for (const child of gltf.scene.children) {
          if (child.name) extracted[child.name] = child;
        }
        if (Object.keys(extracted).length === 0) {
          extracted.KitbashRoot = gltf.scene;
        }
        populateFromPrefabs(extracted);
      } catch {
        if (!disposed) {
          const fallback = buildThemedPrefabMap(style);
          if (Object.keys(fallback).length > 0) {
            populateFromPrefabs(fallback);
            disposePrefabMap(fallback);
          }
        }
      }
    })();
  } else {
    const fallback = buildThemedPrefabMap(style);
    if (Object.keys(fallback).length > 0) {
      populateFromPrefabs(fallback);
      disposePrefabMap(fallback);
    }
    ready = Promise.resolve();
  }

  scene.add(group);

  return {
    group,
    ready,
    instancedMeshes,
    placements,
    update(_time: number, focus?: Vec3Like): void {
      if (disposed || !skylineMesh || !focus) return;
      if (focus instanceof THREE.Vector3) {
        skylineMesh.position.x = focus.x;
        skylineMesh.position.z = focus.z;
      } else {
        skylineMesh.position.x = focus[0];
        skylineMesh.position.z = focus[2];
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearPopulated();
      scene.remove(group);
      for (const geo of ownedGeometries) geo.dispose();
      for (const mat of ownedMaterials) mat.dispose();
      for (const tex of ownedTextures) tex.dispose();
    },
  };
}
