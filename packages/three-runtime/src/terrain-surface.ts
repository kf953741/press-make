import * as THREE from "three";
import type { SplineRoadTrack } from "./arcade-car-physics.js";
import {
  createStylizedCelMaterial,
  getCelLightingController,
  type CelLightingController,
} from "./cel-material.js";
import { createSeededRng } from "./physics.js";

export interface TerrainSampleResult {
  readonly height: number;
  readonly slope?: number;
  readonly region?: string;
}

export type TerrainSamplerFn = (x: number, z: number) => number | TerrainSampleResult;

export interface TerrainRegionPalette {
  readonly baseColor?: THREE.ColorRepresentation;
  readonly rockColor?: THREE.ColorRepresentation;
  readonly strataLight?: THREE.ColorRepresentation;
  readonly strataDark?: THREE.ColorRepresentation;
  readonly meadowColor?: THREE.ColorRepresentation;
  readonly wetlineColor?: THREE.ColorRepresentation;
  readonly creviceDarken?: number;
  readonly grassSlopeMin?: number;
  readonly grassHeightMin?: number;
  readonly wetlineHeight?: number;
  readonly regions?: Readonly<Record<string, THREE.ColorRepresentation>>;
}

export interface TerrainCorridorOptions {
  readonly stepS?: number;
  readonly chunkLength?: number;
  readonly minS?: number;
  readonly maxS?: number;
  readonly roadMargin?: number;
  /** -1 = left side (-right) is inland cliff, +1 = right side (+right) is inland cliff. */
  readonly inlandSide?: -1 | 1;
  readonly inlandOffsets?: readonly number[];
  readonly inlandBaseHeights?: readonly number[];
  readonly seawardOffsets?: readonly number[];
  readonly buildInland?: boolean;
  readonly buildSeaward?: boolean;
  readonly buildSeaStacks?: boolean;
  readonly buildHeadlands?: boolean;
  readonly waterLevel?: number;
}

export interface TerrainSurfaceOptions {
  /** World-space height sampler `(x, z) => number | { height, slope?, region? }`. */
  readonly sampler?: TerrainSamplerFn;
  /** Optional road spline track to generate coastal inland cliffs, seaward bluffs, and sea stacks. */
  readonly track?: SplineRoadTrack;
  readonly corridor?: TerrainCorridorOptions;
  /** Grid dimensions for world-space sampler mode (meters). */
  readonly width?: number;
  readonly depth?: number;
  readonly originX?: number;
  readonly originZ?: number;
  readonly cellSize?: number;
  readonly chunkSize?: number;
  /** Lit shading mode: "cel" uses createStylizedCelMaterial, "pbr" uses MeshStandardMaterial. NEVER MeshBasicMaterial. */
  readonly shading?: "cel" | "pbr";
  readonly lighting?: CelLightingController;
  readonly palette?: TerrainRegionPalette;
  readonly shadowTint?: THREE.ColorRepresentation;
  readonly map?: THREE.Texture | null;
  readonly normalMap?: THREE.Texture | null;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly seed?: number;
}

export interface TerrainSurfaceHandle {
  readonly group: THREE.Group;
  readonly chunks: readonly THREE.Mesh[];
  readonly material: THREE.Material;
  sampleHeight(x: number, z: number): number;
  dispose(): void;
}

const DEFAULT_INLAND_OFFSETS = [0, 3.0, 8.5, 16.0, 26.0, 42.0, 68.0, 108.0, 165.0] as const;
const DEFAULT_INLAND_HEIGHTS = [-0.6, 2.2, 11.5, 16.5, 29.0, 44.0, 58.0, 74.0, 88.0] as const;
const DEFAULT_SEAWARD_OFFSETS = [0, 3.2, 8.0, 14.5, 22.0, 31.0, 44.0] as const;

function pseudoTerrainNoise(x: number, z: number): number {
  const s = Math.sin(x * 0.091 + z * 0.063) * 0.5 + Math.cos(x * 0.047 - z * 0.082) * 0.5;
  const s2 = Math.sin(x * 0.21 - z * 0.17 + 1.3) * 0.35;
  return s + s2;
}

function normalizeSample(raw: number | TerrainSampleResult): TerrainSampleResult {
  if (typeof raw === "number") {
    return { height: Number.isFinite(raw) ? raw : 0 };
  }
  return {
    height: Number.isFinite(raw.height) ? raw.height : 0,
    ...(raw.slope !== undefined ? { slope: raw.slope } : {}),
    ...(raw.region !== undefined ? { region: raw.region } : {}),
  };
}

function computeVertexPaletteColor(
  x: number,
  y: number,
  z: number,
  normalY: number,
  region: string | undefined,
  palette: TerrainRegionPalette,
  out: THREE.Color,
): THREE.Color {
  const baseCol = new THREE.Color(palette.baseColor ?? "#d97c54");
  const rockCol = new THREE.Color(palette.rockColor ?? "#c46848");
  const lightCol = new THREE.Color(palette.strataLight ?? "#e3c49e");
  const darkCol = new THREE.Color(palette.strataDark ?? "#8c4a45");
  const meadowCol = new THREE.Color(palette.meadowColor ?? "#5a8248");
  const wetCol = new THREE.Color(palette.wetlineColor ?? "#3d455c");

  const wave = Math.sin(z * 0.042) * 2.4 + Math.cos(x * 0.055) * 1.8;
  const sy = y + wave;
  const band = ((sy * 0.085) % 1 + 1) % 1;
  out.copy(lightCol);
  if (band > 0.2) out.lerp(baseCol, THREE.MathUtils.clamp((band - 0.2) / 0.22, 0, 1));
  if (band > 0.45) out.lerp(rockCol, THREE.MathUtils.clamp((band - 0.45) / 0.22, 0, 1));
  if (band > 0.72) out.lerp(darkCol, THREE.MathUtils.clamp((band - 0.72) / 0.22, 0, 1));

  const creaseDist = Math.abs((((sy * 0.17) % 1 + 1) % 1) - 0.5);
  const crease = 1.0 - THREE.MathUtils.clamp(creaseDist / 0.06, 0, 1);
  out.multiplyScalar(1.0 - crease * (palette.creviceDarken ?? 0.22));

  const grassSlopeMin = palette.grassSlopeMin ?? 0.68;
  const grassHeightMin = palette.grassHeightMin ?? 4.0;
  if (normalY > grassSlopeMin && y > grassHeightMin) {
    const slopeBlend = THREE.MathUtils.clamp((normalY - grassSlopeMin) / 0.18, 0, 1);
    const heightBlend = THREE.MathUtils.clamp((y - grassHeightMin) / 6.0, 0, 1);
    out.lerp(meadowCol, slopeBlend * heightBlend * 0.85);
  }

  const wetHeight = palette.wetlineHeight ?? 2.8;
  if (y < wetHeight) {
    const wetBlend = THREE.MathUtils.clamp((wetHeight - y) / 3.2, 0, 1);
    out.lerp(wetCol, wetBlend * 0.65);
  }

  if (region && palette.regions && palette.regions[region] !== undefined) {
    const regionTint = new THREE.Color(palette.regions[region]);
    out.lerp(regionTint, 0.72);
  }

  return out;
}

/**
 * Builds a single craggy, flat-faceted limestone sea-stack spire cluster merged into one
 * BufferGeometry (no raw primitive sphere/icosahedron spam).
 */
function buildMergedSeaStackGeometry(rx: number, ry: number, rz: number, seedOffset: number): THREE.BufferGeometry {
  const spireSpecs: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
    [rx * 0.82, ry * 1.12, rz * 0.78, 0, 0, seedOffset],
    [rx * 0.62, ry * 0.64, rz * 0.58, -rx * 0.56, rz * 0.24, seedOffset + 2.1],
    [rx * 0.55, ry * 0.36, rz * 0.64, rx * 0.52, -rz * 0.22, seedOffset + 4.3],
  ];

  const positions: number[] = [];
  const colors: number[] = [];
  const tmpCol = new THREE.Color();

  for (const [sx, sy, sz, ox, oz, sOff] of spireSpecs) {
    const raw = new THREE.CylinderGeometry(0.28, 1.05, 1.0, 7, 5);
    const nonIdx = raw.toNonIndexed();
    raw.dispose();
    const pos = nonIdx.getAttribute("position");
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i);
      let y = pos.getY(i);
      let z = pos.getZ(i);
      const ang = Math.atan2(z, x);
      const hNorm = y + 0.5;
      const crag = 1.0 + Math.sin(ang * 3.0 + sOff) * 0.26 + Math.cos(ang * 5.0 - hNorm * 4.5 + sOff) * 0.16;
      const ledgeStep = Math.sin(hNorm * 11.0 + sOff) * 0.10;
      const peakSlope = hNorm > 0.72 ? (x * 0.35 + z * 0.2) * (hNorm - 0.72) * 0.85 : 0;
      const wx = ox + x * sx * crag * (1.0 + ledgeStep);
      const wy = (hNorm + peakSlope) * sy;
      const wz = oz + z * sz * crag * (1.0 - ledgeStep * 0.7);
      positions.push(wx, wy, wz);
      tmpCol.setRGB(0.84, 0.56, 0.42).multiplyScalar(0.75 + hNorm * 0.32);
      colors.push(tmpCol.r, tmpCol.g, tmpCol.b);
    }
    nonIdx.dispose();
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Reusable chunked, shadow-receiving lit terrain & coastal cliff mesh generator.
 * Ports Route B's stratified inland cliffs, seaward coastal bluffs, and craggy sea stacks,
 * and also generates chunked grid terrain from any caller-supplied `(x, z) => { height, slope?, region? }`
 * sampler. Always uses lit cel or PBR materials (NEVER MeshBasicMaterial).
 */
export function createTerrainSurface(
  scene: THREE.Scene,
  opts: TerrainSurfaceOptions = {},
): TerrainSurfaceHandle {
  const shading = opts.shading ?? "cel";
  const lighting = opts.lighting ?? getCelLightingController(scene);
  // Default terrain castShadow to false so large low-poly cliff slopes receive crisp shadows
  // from architecture/foliage/vehicles without self-shadowing zebra acne stripes.
  const castShadow = opts.castShadow ?? false;
  const receiveShadow = opts.receiveShadow ?? true;
  const useVertexPalette = opts.palette !== undefined || shading === "pbr";
  const palette: TerrainRegionPalette = opts.palette ?? {};

  let material: THREE.Material;
  if (shading === "pbr") {
    material = new THREE.MeshStandardMaterial({
      color: useVertexPalette ? 0xffffff : (palette.baseColor ?? "#d97c54"),
      vertexColors: true,
      map: opts.map ?? null,
      normalMap: opts.normalMap ?? null,
      roughness: 0.88,
      metalness: 0.04,
    });
  } else {
    const celMat = createStylizedCelMaterial({
      color: useVertexPalette ? "#ffffff" : (palette.baseColor ?? "#d97c54"),
      scene,
      lighting,
      shadowTint: opts.shadowTint ?? "#453970",
      midTint: "#ffefe0",
      highlightTint: "#ffe5bd",
      sunWarmColor: "#ffd296",
      shadowThreshold: 0.06,
      highlightThreshold: 0.54,
      highlightLift: 0.24,
      rimColor: "#ffcb78",
      rimStrength: 0.42,
      rimPower: 2.8,
      rimThreshold: 0.46,
      map: opts.map ?? null,
      normalMap: opts.normalMap ?? null,
      surfaceMode: useVertexPalette ? 0 : 2,
    });
    if (opts.normalMap) {
      // Gently damp photographic rock normal maps on cel ramps to keep cliffs painterly
      // without noisy black/yellow contour static across coarse terrain quads.
      celMat.normalScale.set(0.18, 0.18);
    }
    if (useVertexPalette) {
      celMat.vertexColors = true;
    }
    material = celMat;
  }

  const group = new THREE.Group();
  group.name = "PressMakeTerrainSurface";
  group.userData.pressmakeRole = "terrain";

  const chunks: THREE.Mesh[] = [];
  const geometries: THREE.BufferGeometry[] = [];
  const extraMaterials: THREE.Material[] = [];
  const tmpColor = new THREE.Color();

  let heightQuery: (x: number, z: number) => number;

  if (opts.track) {
    const track = opts.track;
    const cor = opts.corridor ?? {};
    const stepS = Math.max(1.0, cor.stepS ?? 3.0);
    const chunkLen = Math.max(stepS * 4, cor.chunkLength ?? 120);
    const minS = cor.minS ?? 0;
    const maxS = cor.maxS ?? track.totalLength;
    const roadMargin = cor.roadMargin ?? 1.1;
    const inlandSide = cor.inlandSide ?? -1;
    const seawardSide: -1 | 1 = inlandSide === -1 ? 1 : -1;
    const inlandOffsets = cor.inlandOffsets ?? DEFAULT_INLAND_OFFSETS;
    const inlandBaseHeights = cor.inlandBaseHeights ?? DEFAULT_INLAND_HEIGHTS;
    const seawardOffsets = cor.seawardOffsets ?? DEFAULT_SEAWARD_OFFSETS;
    const waterLevel = cor.waterLevel ?? 0;

    const sampleInlandElevation = (s: number, c: number, wx: number, wz: number, roadY: number): number => {
      if (opts.sampler) {
        const sampled = normalizeSample(opts.sampler(wx, wz));
        const blend = c === 0 ? 0.0 : c === 1 ? 0.35 : 1.0;
        return THREE.MathUtils.lerp(roadY - 0.55, sampled.height, blend);
      }
      const n = pseudoTerrainNoise(wx, wz);
      const terraceFactor = c === 0 ? 0 : c === 1 ? 0.25 : 1.0;
      const ridgeBoost = c >= 4 ? Math.sin(s * 0.017 + c * 0.7) * 9.5 + Math.cos(s * 0.031) * 5.2 : 0;
      const baseH = inlandBaseHeights[Math.min(c, inlandBaseHeights.length - 1)] ?? 0;
      return roadY + baseH + (n * 5.2 + ridgeBoost) * terraceFactor;
    };

    const sampleSeawardElevation = (c: number, cols: number, wx: number, wz: number, roadY: number): number => {
      if (opts.sampler) {
        const sampled = normalizeSample(opts.sampler(wx, wz));
        const blend = c === 0 ? 0.0 : c === 1 ? 0.4 : 1.0;
        return THREE.MathUtils.lerp(roadY - 0.55, sampled.height, blend);
      }
      const n = pseudoTerrainNoise(wx * 1.4, wz * 1.4);
      if (c === 0) return roadY - 0.55;
      if (c === 1) return roadY - 4.2 + n * 1.2;
      if (c === 2) return roadY - 10.5 + n * 2.2;
      if (c === 3) return Math.max(waterLevel + 2.4, roadY - 15.8 + n * 2.6);
      if (c === 4) return waterLevel + 1.6 + n * 1.5;
      if (c >= cols - 1) return waterLevel - 6.5;
      return waterLevel - 1.6 + n * 0.8;
    };

    const buildCorridorSkirt = (isInland: boolean): void => {
      const offsets = isInland ? inlandOffsets : seawardOffsets;
      const side = isInland ? inlandSide : seawardSide;
      const cols = offsets.length;
      if (cols < 2) return;

      const totalSpan = Math.max(stepS, maxS - minS);
      const numChunks = Math.max(1, Math.ceil(totalSpan / chunkLen));

      for (let chunkIdx = 0; chunkIdx < numChunks; chunkIdx++) {
        const s0 = minS + chunkIdx * chunkLen;
        const s1 = Math.min(maxS, s0 + chunkLen);
        const rows = Math.max(2, Math.ceil((s1 - s0) / stepS) + 1);
        const positions = new Float32Array(rows * cols * 3);
        const colors = new Float32Array(rows * cols * 3);
        const uvs = new Float32Array(rows * cols * 2);
        const indices: number[] = [];

        for (let i = 0; i < rows; i++) {
          const fracS = rows > 1 ? i / (rows - 1) : 0;
          const s = THREE.MathUtils.lerp(s0, s1, fracS);
          const sample = track.sampleAtS(s, 0);
          const coveWobble = isInland
            ? 0
            : 6.5 * Math.sin(s * 0.043 + 1.1) + 4.2 * Math.cos(s * 0.089);

          for (let c = 0; c < cols; c++) {
            const idx = i * cols + c;
            const t = c / (cols - 1);
            const latDist = track.roadHalfWidth + roadMargin + offsets[c]! + coveWobble * t;
            const wx = sample.centerX + sample.rightX * (side * latDist);
            const wz = sample.centerZ + sample.rightZ * (side * latDist);
            const wy = isInland
              ? sampleInlandElevation(s, c, wx, wz, sample.centerY)
              : sampleSeawardElevation(c, cols, wx, wz, sample.centerY);

            positions[idx * 3] = wx;
            positions[idx * 3 + 1] = wy;
            positions[idx * 3 + 2] = wz;
            uvs[idx * 2] = latDist * 0.04;
            uvs[idx * 2 + 1] = s * 0.04;
          }

          if (i < rows - 1) {
            for (let c = 0; c < cols - 1; c++) {
              const a = i * cols + c;
              const b = a + 1;
              const d = (i + 1) * cols + c;
              const e = d + 1;
              // Keep upward/outward CCW winding on both left (-1) and right (+1) corridors.
              if (side < 0) {
                indices.push(a, d, b, b, d, e);
              } else {
                indices.push(a, b, d, b, e, d);
              }
            }
          }
        }

        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
        geo.setIndex(indices);
        geo.computeVertexNormals();

        const normAttr = geo.getAttribute("normal");
        for (let v = 0; v < rows * cols; v++) {
          const wx = positions[v * 3]!;
          const wy = positions[v * 3 + 1]!;
          const wz = positions[v * 3 + 2]!;
          const ny = normAttr.getY(v);
          const region = opts.sampler ? normalizeSample(opts.sampler(wx, wz)).region : undefined;
          computeVertexPaletteColor(wx, wy, wz, ny, region, palette, tmpColor);
          colors[v * 3] = tmpColor.r;
          colors[v * 3 + 1] = tmpColor.g;
          colors[v * 3 + 2] = tmpColor.b;
        }
        geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geometries.push(geo);

        const mesh = new THREE.Mesh(geo, material);
        mesh.name = `${isInland ? "InlandCliffChunk" : "SeawardBluffChunk"}_${chunkIdx}`;
        mesh.castShadow = castShadow;
        mesh.receiveShadow = receiveShadow;
        mesh.userData.pressmakeRole = "terrain";
        group.add(mesh);
        chunks.push(mesh);
      }
    };

    if (cor.buildInland !== false) buildCorridorSkirt(true);
    if (cor.buildSeaward !== false) buildCorridorSkirt(false);

    if (cor.buildSeaStacks !== false && cor.buildSeaward !== false) {
      const rng = createSeededRng((opts.seed ?? 4207) ^ 0x62b11);
      const stackCount = Math.max(3, Math.min(10, Math.floor((maxS - minS) / 130)));
      for (let i = 0; i < stackCount; i++) {
        const s = minS + ((i + 0.5) / stackCount) * (maxS - minS);
        const sample = track.sampleAtS(s, 0);
        const distOut = track.roadHalfWidth + 88 + rng() * 52;
        const rx = 13 + rng() * 9;
        const ry = 18 + rng() * 14;
        const rz = 11 + rng() * 8;
        const stackGeo = buildMergedSeaStackGeometry(rx, ry, rz, i * 1.7 + 1.1);
        geometries.push(stackGeo);
        const stackMesh = new THREE.Mesh(stackGeo, material);
        stackMesh.name = `CoastalSeaStack_${i}`;
        stackMesh.position.set(
          sample.centerX + sample.rightX * (seawardSide * distOut),
          waterLevel - 2.5,
          sample.centerZ + sample.rightZ * (seawardSide * distOut),
        );
        stackMesh.castShadow = castShadow;
        stackMesh.receiveShadow = receiveShadow;
        stackMesh.userData.pressmakeRole = "terrain";
        group.add(stackMesh);
        chunks.push(stackMesh);
      }
    }

    if (cor.buildHeadlands === true) {
      const headlandMat =
        shading === "cel"
          ? createStylizedCelMaterial({
              color: "#c9785c",
              scene,
              lighting,
              shadowTint: "#4f4074",
              midTint: "#f9e3cf",
              highlightTint: "#ffd8a8",
              sunWarmColor: "#ffca88",
              rimColor: "#ffd48c",
              rimStrength: 0.55,
              surfaceMode: 2,
              fogFactor: 1.12,
            })
          : material;
      if (headlandMat !== material) extraMaterials.push(headlandMat);
      const midSample = track.sampleAtS((minS + maxS) * 0.5, 0);
      for (let i = 0; i < 3; i++) {
        const hlGeo = buildMergedSeaStackGeometry(90 + i * 35, 58 + i * 24, 72 + i * 28, 11.2 + i * 7.5);
        geometries.push(hlGeo);
        const hlMesh = new THREE.Mesh(hlGeo, headlandMat);
        hlMesh.name = `DistantHeadland_${i}`;
        const ahead = 260 + i * 220;
        const sideDist = 180 + i * 70;
        hlMesh.position.set(
          midSample.centerX + midSample.tangentX * ahead + midSample.rightX * (seawardSide * sideDist),
          waterLevel - 8,
          midSample.centerZ + midSample.tangentZ * ahead + midSample.rightZ * (seawardSide * sideDist),
        );
        hlMesh.castShadow = false;
        hlMesh.receiveShadow = receiveShadow;
        hlMesh.userData.pressmakeRole = "terrain";
        group.add(hlMesh);
        chunks.push(hlMesh);
      }
    }

    heightQuery = (x: number, z: number): number => {
      if (opts.sampler) return normalizeSample(opts.sampler(x, z)).height;
      const closest = track.projectPoint(x, z);
      const absLat = Math.abs(closest.lateral);
      if (absLat <= track.roadHalfWidth + roadMargin) {
        return closest.roadHeight;
      }
      const onInland = Math.sign(closest.lateral) === inlandSide;
      if (onInland) {
        const lat = absLat - (track.roadHalfWidth + roadMargin);
        for (let c = 0; c < inlandOffsets.length - 1; c++) {
          const l0 = inlandOffsets[c]!;
          const l1 = inlandOffsets[c + 1]!;
          if (lat <= l1) {
            const t = THREE.MathUtils.clamp((lat - l0) / Math.max(0.001, l1 - l0), 0, 1);
            const h0 = sampleInlandElevation(closest.s, c, x, z, closest.centerY);
            const h1 = sampleInlandElevation(closest.s, c + 1, x, z, closest.centerY);
            return THREE.MathUtils.lerp(h0, h1, t);
          }
        }
        return sampleInlandElevation(closest.s, inlandOffsets.length - 1, x, z, closest.centerY);
      }
      const coveWobble = 6.5 * Math.sin(closest.s * 0.043 + 1.1) + 4.2 * Math.cos(closest.s * 0.089);
      const lat = absLat - (track.roadHalfWidth + roadMargin);
      const cols = seawardOffsets.length;
      for (let c = 0; c < cols - 1; c++) {
        const l0 = seawardOffsets[c]! + coveWobble * (c / (cols - 1));
        const l1 = seawardOffsets[c + 1]! + coveWobble * ((c + 1) / (cols - 1));
        if (lat <= l1) {
          const t = THREE.MathUtils.clamp((lat - l0) / Math.max(0.001, l1 - l0), 0, 1);
          const h0 = sampleSeawardElevation(c, cols, x, z, closest.centerY);
          const h1 = sampleSeawardElevation(c + 1, cols, x, z, closest.centerY);
          return THREE.MathUtils.lerp(h0, h1, t);
        }
      }
      return waterLevel - 6.5;
    };
  } else {
    const sampler: TerrainSamplerFn =
      opts.sampler ??
      ((x, z) => ({
        height: Math.sin(x * 0.045) * 4.5 + Math.cos(z * 0.038) * 3.8 + pseudoTerrainNoise(x, z) * 2.2,
      }));

    const width = Math.max(8, opts.width ?? 240);
    const depth = Math.max(8, opts.depth ?? 240);
    const originX = opts.originX ?? 0;
    const originZ = opts.originZ ?? 0;
    const cellSize = Math.max(0.5, opts.cellSize ?? 4);
    const chunkSize = Math.max(cellSize * 2, opts.chunkSize ?? 64);

    const chunksX = Math.max(1, Math.ceil(width / chunkSize));
    const chunksZ = Math.max(1, Math.ceil(depth / chunkSize));
    const minX = originX - width * 0.5;
    const minZ = originZ - depth * 0.5;
    const eps = Math.max(0.25, cellSize * 0.5);

    for (let cz = 0; cz < chunksZ; cz++) {
      const z0 = minZ + cz * chunkSize;
      const z1 = Math.min(minZ + depth, z0 + chunkSize);
      const segsZ = Math.max(1, Math.round((z1 - z0) / cellSize));
      const rows = segsZ + 1;

      for (let cx = 0; cx < chunksX; cx++) {
        const x0 = minX + cx * chunkSize;
        const x1 = Math.min(minX + width, x0 + chunkSize);
        const segsX = Math.max(1, Math.round((x1 - x0) / cellSize));
        const cols = segsX + 1;

        const positions = new Float32Array(rows * cols * 3);
        const normals = new Float32Array(rows * cols * 3);
        const colors = new Float32Array(rows * cols * 3);
        const uvs = new Float32Array(rows * cols * 2);
        const indices: number[] = [];

        for (let r = 0; r < rows; r++) {
          const wz = THREE.MathUtils.lerp(z0, z1, r / segsZ);
          for (let c = 0; c < cols; c++) {
            const wx = THREE.MathUtils.lerp(x0, x1, c / segsX);
            const sample = normalizeSample(sampler(wx, wz));
            const hL = normalizeSample(sampler(wx - eps, wz)).height;
            const hR = normalizeSample(sampler(wx + eps, wz)).height;
            const hD = normalizeSample(sampler(wx, wz - eps)).height;
            const hU = normalizeSample(sampler(wx, wz + eps)).height;
            const nx = hL - hR;
            const ny = 2 * eps;
            const nz = hD - hU;
            const nLen = Math.hypot(nx, ny, nz) || 1;
            const normalY = ny / nLen;

            const idx = r * cols + c;
            positions[idx * 3] = wx;
            positions[idx * 3 + 1] = sample.height;
            positions[idx * 3 + 2] = wz;
            normals[idx * 3] = nx / nLen;
            normals[idx * 3 + 1] = normalY;
            normals[idx * 3 + 2] = nz / nLen;
            uvs[idx * 2] = (wx - minX) * 0.05;
            uvs[idx * 2 + 1] = (wz - minZ) * 0.05;

            computeVertexPaletteColor(wx, sample.height, wz, normalY, sample.region, palette, tmpColor);
            colors[idx * 3] = tmpColor.r;
            colors[idx * 3 + 1] = tmpColor.g;
            colors[idx * 3 + 2] = tmpColor.b;
          }

          if (r < rows - 1) {
            for (let c = 0; c < cols - 1; c++) {
              const a = r * cols + c;
              const b = a + 1;
              const d = (r + 1) * cols + c;
              const e = d + 1;
              // +Z increases with r, +X increases with c -> (a, d, b) gives +Y CCW normal!
              indices.push(a, d, b, b, d, e);
            }
          }
        }

        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
        geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
        geo.setIndex(indices);
        geo.computeBoundingSphere();
        geometries.push(geo);

        const mesh = new THREE.Mesh(geo, material);
        mesh.name = `TerrainGridChunk_${cx}_${cz}`;
        mesh.castShadow = castShadow;
        mesh.receiveShadow = receiveShadow;
        mesh.userData.pressmakeRole = "terrain";
        group.add(mesh);
        chunks.push(mesh);
      }
    }

    heightQuery = (x: number, z: number): number => normalizeSample(sampler(x, z)).height;
  }

  scene.add(group);
  let disposed = false;

  return {
    group,
    chunks,
    material,
    sampleHeight(x: number, z: number): number {
      return heightQuery(x, z);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      scene.remove(group);
      for (const geo of geometries) geo.dispose();
      material.dispose();
      for (const extra of extraMaterials) extra.dispose();
    },
  };
}
