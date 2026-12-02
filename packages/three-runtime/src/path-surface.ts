import * as THREE from "three";
import {
  SplineRoadTrack,
  type RoadControlPoint,
  type RoadSample,
} from "./arcade-car-physics.js";
import {
  createStylizedCelMaterial,
  getCelLightingController,
  type CelLightingController,
} from "./cel-material.js";
import {
  createPlanarWetRoad,
  isCoplanarWetRoadGeometry,
  type PlanarWetRoadHandle,
  type TextureLoaderLike,
  type WetRoadHeroState,
} from "./planar-wet-road.js";
import type { CinemaLookPreset, RenderCapabilityTier } from "./render-pipeline.js";

export interface PathSurfaceMaps {
  readonly albedo?: THREE.Texture | null;
  readonly normal?: THREE.Texture | null;
  readonly roughness?: THREE.Texture | null;
  readonly albedoUrl?: string;
  readonly normalUrl?: string;
  readonly roughnessUrl?: string;
  /** World-space repeat tile size in meters (default 6m). */
  readonly tileMeters?: number;
}

export interface PathSurfaceKerbsOptions {
  readonly width?: number;
  readonly height?: number;
  readonly blockLength?: number;
  readonly colorA?: THREE.ColorRepresentation;
  readonly colorB?: THREE.ColorRepresentation;
  readonly curvatureThreshold?: number;
  readonly allTrack?: boolean;
  readonly sides?: readonly (-1 | 1)[];
}

export interface PathSurfaceParapetOptions {
  readonly sides?: readonly (-1 | 1)[];
  readonly wallHeight?: number;
  readonly wallWidth?: number;
  readonly pillarSpacing?: number;
  readonly stuccoColor?: THREE.ColorRepresentation;
  readonly capColor?: THREE.ColorRepresentation;
}

export interface PathSurfaceChevronsOptions {
  readonly curvatureThreshold?: number;
  readonly spacing?: number;
  readonly maxBoards?: number;
  readonly boardColor?: THREE.ColorRepresentation;
  readonly arrowColor?: THREE.ColorRepresentation;
}

export interface PathSurfaceGantryOptions {
  readonly stations?: readonly number[];
  readonly clearanceHeight?: number;
  readonly label?: string;
  readonly accentColor?: string;
}

export interface PathSurfaceWetnessOptions {
  readonly intensity?: number;
  readonly coplanar?: boolean;
  readonly renderer?: THREE.WebGLRenderer;
  readonly tier?: RenderCapabilityTier;
  readonly fogColor?: THREE.ColorRepresentation;
  readonly fogDensity?: number;
}

export type PathSurfaceStyle = "pbr-asphalt" | "stylized-circuit";

export interface PathSurfaceBoostPadsOptions {
  readonly stations?: readonly number[];
  readonly lateral?: number;
  readonly width?: number;
  readonly length?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly count?: number;
}

export interface PathSurfaceBoostPadSpec {
  readonly s: number;
  readonly lateral: number;
  readonly length: number;
  readonly width: number;
  readonly position: [number, number, number];
}

export interface PathCurveLike {
  readonly totalLength: number;
  readonly roadHalfWidth: number;
  readonly closed?: boolean;
  sampleAtS(s: number, lateral?: number): RoadSample;
}

export interface PathCurvePointsSpec {
  readonly points: readonly RoadControlPoint[];
  readonly roadHalfWidth?: number;
  readonly closed?: boolean;
  readonly samplesPerSegment?: number;
}

export type PathSurfaceTrackInput = SplineRoadTrack | PathCurveLike | PathCurvePointsSpec;

export interface PathSurfaceOptions {
  readonly look?: CinemaLookPreset;
  readonly surfaceStyle?: PathSurfaceStyle;
  readonly materialMode?: "cel" | "pbr";
  readonly lighting?: CelLightingController;
  readonly stepMeters?: number;
  readonly crownHeight?: number;
  readonly maps?: PathSurfaceMaps;
  readonly textureLoader?: TextureLoaderLike;
  readonly maxAnisotropy?: number;
  readonly baseColor?: THREE.ColorRepresentation;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly normalScale?: number;
  readonly kerbs?: boolean | PathSurfaceKerbsOptions;
  readonly parapets?: boolean | PathSurfaceParapetOptions;
  readonly dashedMarkings?: boolean;
  readonly chevrons?: boolean | PathSurfaceChevronsOptions;
  readonly gantry?: boolean | PathSurfaceGantryOptions;
  readonly boostPads?: boolean | PathSurfaceBoostPadsOptions;
  readonly wetness?: boolean | number | PathSurfaceWetnessOptions;
}

export interface PathSurfaceHandle {
  readonly group: THREE.Group;
  readonly roadMesh: THREE.Mesh;
  readonly material: THREE.Material;
  readonly ready: Promise<void>;
  readonly kerbsGroup: THREE.Group | null;
  readonly parapetGroup: THREE.Group | null;
  readonly markingsMesh: THREE.Mesh | null;
  readonly chevronsGroup: THREE.Group | null;
  readonly gantryGroup: THREE.Group | null;
  readonly boostPadsMesh: THREE.Mesh | null;
  readonly boostPads: readonly PathSurfaceBoostPadSpec[];
  readonly wetRoad: PlanarWetRoadHandle | null;
  update(time: number, heroState?: WetRoadHeroState): void;
  dispose(): void;
}

function isPointsSpec(input: PathSurfaceTrackInput): input is PathCurvePointsSpec {
  return "points" in input && Array.isArray((input as PathCurvePointsSpec).points);
}

function resolveCurve(input: PathSurfaceTrackInput): PathCurveLike {
  if (isPointsSpec(input)) {
    return new SplineRoadTrack(input);
  }
  return input;
}

interface FrameBasis {
  readonly s: number;
  readonly pos: THREE.Vector3;
  readonly tangent: THREE.Vector3;
  readonly right: THREE.Vector3;
  readonly up: THREE.Vector3;
  readonly curvature: number;
  readonly bank: number;
}

function sampleFrameBasis(curve: PathCurveLike, s: number): FrameBasis {
  const sample = curve.sampleAtS(s, 0);
  const bankSin = Math.sin(sample.bank);
  const bankCos = Math.cos(sample.bank);
  const right = new THREE.Vector3(sample.rightX * bankCos, bankSin, sample.rightZ * bankCos).normalize();
  const up = new THREE.Vector3(-sample.rightX * bankSin, bankCos, -sample.rightZ * bankSin).normalize();
  const tangent = new THREE.Vector3().crossVectors(up, right).normalize();
  return {
    s,
    pos: new THREE.Vector3(sample.centerX, sample.centerY, sample.centerZ),
    tangent,
    right,
    up,
    curvature: sample.curvature,
    bank: sample.bank,
  };
}

function configureRoadTexture(
  tex: THREE.Texture,
  isAlbedo: boolean,
  repeatU: number,
  repeatVPerMeter: number,
  anisotropy: number,
): void {
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatU, repeatVPerMeter);
  tex.colorSpace = isAlbedo ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = Math.max(1, anisotropy);
  tex.needsUpdate = true;
}

/**
 * Appends an oriented beveled-top prism (8-vert chamfered block) into flat position/normal/index arrays
 * so racing kerbs & stone parapet piers merge into 1–2 architectural draw calls with zero raw BoxGeometry spam.
 */
function appendBeveledBlock(
  positions: number[],
  indices: number[],
  center: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  forward: THREE.Vector3,
  halfW: number,
  height: number,
  halfL: number,
  topInset = 0.08,
): void {
  const baseIdx = positions.length / 3;
  const topW = Math.max(0.05, halfW - topInset);
  const topL = Math.max(0.05, halfL - topInset * 0.5);
  const corners: ReadonlyArray<readonly [number, number, number]> = [
    [-halfW, 0, -halfL],
    [halfW, 0, -halfL],
    [halfW, 0, halfL],
    [-halfW, 0, halfL],
    [-topW, height, -topL],
    [topW, height, -topL],
    [topW, height, topL],
    [-topW, height, topL],
  ];
  for (const [lx, ly, lz] of corners) {
    positions.push(
      center.x + right.x * lx + up.x * ly + forward.x * lz,
      center.y + right.y * lx + up.y * ly + forward.y * lz,
      center.z + right.z * lx + up.z * ly + forward.z * lz,
    );
  }
  const b = baseIdx;
  // Top, +X, -X, +Z, -Z faces (outward CCW)
  indices.push(
    b + 4, b + 5, b + 6, b + 4, b + 6, b + 7,
    b + 1, b + 2, b + 6, b + 1, b + 6, b + 5,
    b + 3, b + 0, b + 4, b + 3, b + 4, b + 7,
    b + 2, b + 3, b + 7, b + 2, b + 7, b + 6,
    b + 0, b + 1, b + 5, b + 0, b + 5, b + 4,
  );
}

/**
 * Appends a single flat-shaded oriented textured quad into merged BufferGeometry arrays.
 */
function appendTexturedQuad(
  positions: number[],
  normals: number[],
  uvs: number[],
  indices: number[],
  center: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  normal: THREE.Vector3,
  width: number,
  height: number,
): void {
  const b = positions.length / 3;
  const hw = width * 0.5;
  const hh = height * 0.5;
  const corners: ReadonlyArray<readonly [number, number, number, number]> = [
    [-hw, -hh, 0, 0],
    [hw, -hh, 1, 0],
    [hw, hh, 1, 1],
    [-hw, hh, 0, 1],
  ];
  for (const [lx, ly, u, v] of corners) {
    positions.push(
      center.x + right.x * lx + up.x * ly,
      center.y + right.y * lx + up.y * ly,
      center.z + right.z * lx + up.z * ly,
    );
    normals.push(normal.x, normal.y, normal.z);
    uvs.push(u, v);
  }
  indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
}

/**
 * Appends an oriented 6-face flat-shaded textured panel box into merged BufferGeometry arrays
 * so corner chevron signs batch into 1 architectural draw call with zero BoxGeometry primitive spam.
 */
function appendTexturedPanelBox(
  positions: number[],
  normals: number[],
  uvs: number[],
  indices: number[],
  center: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  front: THREE.Vector3,
  width: number,
  height: number,
  depth: number,
): void {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const hd = depth * 0.5;
  const pushFace = (
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    p3: readonly [number, number, number],
    nx: number,
    ny: number,
    nz: number,
    faceUvs: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]],
  ) => {
    const b = positions.length / 3;
    const pts = [p0, p1, p2, p3] as const;
    for (let i = 0; i < 4; i++) {
      const [lx, ly, lz] = pts[i]!;
      positions.push(
        center.x + right.x * lx + up.x * ly + front.x * lz,
        center.y + right.y * lx + up.y * ly + front.y * lz,
        center.z + right.z * lx + up.z * ly + front.z * lz,
      );
      normals.push(nx, ny, nz);
      uvs.push(faceUvs[i]![0], faceUvs[i]![1]);
    }
    indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
  };
  const fullUv = [[0, 0], [1, 0], [1, 1], [0, 1]] as const;
  const rimUv = [[0.01, 0.01], [0.02, 0.01], [0.02, 0.02], [0.01, 0.02]] as const;
  // Front (+front) & Back (-front) carry the full chevron artwork.
  pushFace([-hw, -hh, hd], [hw, -hh, hd], [hw, hh, hd], [-hw, hh, hd], front.x, front.y, front.z, fullUv);
  pushFace([hw, -hh, -hd], [-hw, -hh, -hd], [-hw, hh, -hd], [hw, hh, -hd], -front.x, -front.y, -front.z, fullUv);
  // Thin metal bezel rims (+right, -right, +up, -up) sample the dark border frame cleanly.
  pushFace([hw, -hh, hd], [hw, -hh, -hd], [hw, hh, -hd], [hw, hh, hd], right.x, right.y, right.z, rimUv);
  pushFace([-hw, -hh, -hd], [-hw, -hh, hd], [-hw, hh, hd], [-hw, hh, -hd], -right.x, -right.y, -right.z, rimUv);
  pushFace([-hw, hh, hd], [hw, hh, hd], [hw, hh, -hd], [-hw, hh, -hd], up.x, up.y, up.z, rimUv);
  pushFace([-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd], -up.x, -up.y, -up.z, rimUv);
}

function makeChevronTexture(boardHex: string, arrowHex: string): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = boardHex;
  ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = arrowHex;
  for (const ox of [32, 118, 204]) {
    ctx.beginPath();
    ctx.moveTo(ox - 24, 16);
    ctx.lineTo(ox + 12, 16);
    ctx.lineTo(ox + 38, 64);
    ctx.lineTo(ox + 12, 112);
    ctx.lineTo(ox - 24, 112);
    ctx.lineTo(ox + 2, 64);
    ctx.closePath();
    ctx.fill();
  }
  ctx.strokeStyle = "#161529";
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, 250, 122);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeGantryBannerTexture(label: string, accent: string): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 192;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#111829";
  ctx.fillRect(0, 0, 1024, 192);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 1024, 18);
  ctx.fillRect(0, 174, 1024, 18);
  ctx.fillStyle = "#fff7e8";
  ctx.font = "900 72px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, 512, 98);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural vibrant cartoon-circuit tarmac CanvasTexture: clean daylight slate-blue pavement,
 * subtle stylized micro-grain (never dark cracked realistic asphalt), crisp bright white/cream
 * road-edge border lines, and optional center/lane dash markings.
 */
function makeStylizedCircuitTarmacTexture(dashedMarkings: boolean): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 512;
  const h = 512;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return null;

  // Clean, bright cartoon circuit pavement gradient across road width.
  const across = ctx.createLinearGradient(0, 0, w, 0);
  across.addColorStop(0.0, "#556682");
  across.addColorStop(0.12, "#5f6f8a");
  across.addColorStop(0.5, "#6a7c99");
  across.addColorStop(0.88, "#5f6f8a");
  across.addColorStop(1.0, "#556682");
  ctx.fillStyle = across;
  ctx.fillRect(0, 0, w, h);

  // Subtle stylized racing-line sheen bands.
  ctx.fillStyle = "rgba(255, 252, 245, 0.045)";
  ctx.fillRect(w * 0.24, 0, w * 0.14, h);
  ctx.fillRect(w * 0.62, 0, w * 0.14, h);

  // Deterministic subtle stylized grain speckles (clean cel feel, zero gritty cracks).
  let seed = 0x1a2b3c4d;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 900; i++) {
    const x = nextRand() * w;
    const y = nextRand() * h;
    const sw = 2 + nextRand() * 4;
    const sh = 6 + nextRand() * 14;
    ctx.fillStyle = nextRand() > 0.5 ? "rgba(186, 206, 236, 0.06)" : "rgba(44, 56, 82, 0.065)";
    ctx.fillRect(x, y, sw, sh);
  }

  // Crisp bright white/cream road-edge border lines with subtle outer shoulder trim.
  ctx.fillStyle = "#7285a3";
  ctx.fillRect(0, 0, 22, h);
  ctx.fillRect(w - 22, 0, 22, h);

  ctx.fillStyle = "#fffaf0";
  ctx.fillRect(24, 0, 16, h);
  ctx.fillRect(w - 40, 0, 16, h);

  // Subtle sky-blue racing accent pinstripe inside borders.
  ctx.fillStyle = "rgba(155, 218, 255, 0.42)";
  ctx.fillRect(43, 0, 4, h);
  ctx.fillRect(w - 47, 0, 4, h);

  if (dashedMarkings) {
    // Crisp center dashed stripes (2 evenly spaced dashes per repeating tile).
    ctx.fillStyle = "#fffaf0";
    for (const dy of [36, 292]) {
      ctx.fillRect(w * 0.5 - 6, dy, 12, 160);
    }
    // Subtle secondary lane guide dashes.
    ctx.fillStyle = "rgba(255, 250, 240, 0.34)";
    for (const lx of [Math.round(w * 0.28), Math.round(w * 0.72)]) {
      for (const dy of [52, 308]) {
        ctx.fillRect(lx - 3, dy, 6, 124);
      }
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural seamlessly tiling emissive boost-pad chevron CanvasTexture.
 * Arrows point upward (toward y = 0 / v = 1 = forward along +s) so decreasing offset.y
 * scrolls the glowing cyan/gold chevrons forward along the racing direction.
 */
function makeBoostPadTexture(accentColor: THREE.Color): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 256;
  const h = 512;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return null;

  const accentHex = `#${accentColor.getHexString()}`;
  const goldHex = "#ffd426";

  // Deep luminous circuit-pad trough backdrop.
  const bg = ctx.createLinearGradient(0, 0, w, 0);
  bg.addColorStop(0.0, "#0b2244");
  bg.addColorStop(0.18, "#103766");
  bg.addColorStop(0.5, "#174d82");
  bg.addColorStop(0.82, "#103766");
  bg.addColorStop(1.0, "#0b2244");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Bright glowing side guide rails.
  ctx.fillStyle = accentHex;
  ctx.fillRect(10, 0, 14, h);
  ctx.fillRect(w - 24, 0, 14, h);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(14, 0, 5, h);
  ctx.fillRect(w - 19, 0, 5, h);

  // 4 evenly spaced forward-pointing glowing chevrons (periodic over h = 512 -> seamless tile).
  const drawChevron = (cy: number, fill: string, thickness: number, insetX: number) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(w * 0.5, cy - 38);
    ctx.lineTo(w - insetX, cy + 16);
    ctx.lineTo(w - insetX, cy + 16 + thickness);
    ctx.lineTo(w * 0.5, cy - 38 + thickness);
    ctx.lineTo(insetX, cy + 16 + thickness);
    ctx.lineTo(insetX, cy + 16);
    ctx.closePath();
    ctx.fill();
  };

  for (let i = 0; i < 4; i++) {
    const cy = 64 + i * 128;
    const isGold = i % 2 === 1;
    drawChevron(cy, isGold ? goldHex : accentHex, 38, 34);
    drawChevron(cy + 7, "#f4ffff", 16, 48);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Builds a high-craft road/path corridor along a `SplineRoadTrack` or custom sample curve:
 * - Meter-scaled continuous UVs (`u` across road, `v` in exact arc-length meters)
 * - Upward CCW winding, `receiveShadow = true`, `side: THREE.DoubleSide`
 * - Loads & binds CC0 PBR textures (`albedo`, `normal`, `roughness`) onto lit PBR or cel-specular
 *   road materials with roughness explicitly wired into specular sheen
 * - Independently toggleable beveled racing kerbs, stone parapet walls + pillars, dashed markings,
 *   corner chevron boards, overhead race gantry, and planar/banked wet-road reflection support.
 */
export function createPathSurface(
  scene: THREE.Scene,
  trackInput: PathSurfaceTrackInput,
  opts: PathSurfaceOptions = {},
): PathSurfaceHandle {
  const curve = resolveCurve(trackInput);
  const look: CinemaLookPreset = opts.look ?? "stylized-cel";
  const surfaceStyle: PathSurfaceStyle = opts.surfaceStyle ?? "pbr-asphalt";
  const isStylizedCircuit = surfaceStyle === "stylized-circuit";
  const materialMode = opts.materialMode ?? (look === "unbound-neon" ? "pbr" : "cel");
  const lighting = opts.lighting ?? getCelLightingController(scene);
  const hw = curve.roadHalfWidth;
  const roadWidth = hw * 2;
  const stepMeters = Math.max(0.5, opts.stepMeters ?? 2.0);
  const dashedMarkings = opts.dashedMarkings ?? true;
  const tileMeters = Math.max(0.5, opts.maps?.tileMeters ?? 6.0);
  const repeatU = roadWidth / tileMeters;
  const repeatVPerMeter = curve.closed && curve.totalLength > 0
    ? Math.max(1, Math.round(curve.totalLength / tileMeters)) / curve.totalLength
    : 1 / tileMeters;
  const maxAnisotropy = Math.max(1, opts.maxAnisotropy ?? 8);

  const wetnessSpec: PathSurfaceWetnessOptions | null =
    opts.wetness === true
      ? { intensity: 0.72 }
      : typeof opts.wetness === "number" && opts.wetness > 0
        ? { intensity: THREE.MathUtils.clamp(opts.wetness, 0, 1) }
        : typeof opts.wetness === "object" && opts.wetness !== null
          ? opts.wetness
          : null;
  const crownHeight = opts.crownHeight ?? (wetnessSpec?.coplanar === true ? 0 : 0.055);
  const wetnessAmount = wetnessSpec ? THREE.MathUtils.clamp(wetnessSpec.intensity ?? 0.72, 0, 1) : 0;
  const baseRoughness = THREE.MathUtils.clamp(
    opts.roughness ?? (materialMode === "pbr" ? 0.78 : 0.68),
    0.05,
    1.0,
  );
  const effectiveRoughness = THREE.MathUtils.clamp(baseRoughness * (1 - wetnessAmount * 0.68), 0.08, 1.0);

  const group = new THREE.Group();
  group.name = "PressMakePathSurface";
  group.userData.pressmakeRole = "road";

  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  const ownedTextures: THREE.Texture[] = [];

  // 1. Sample frames along the curve.
  const segCount = Math.max(4, Math.ceil(curve.totalLength / stepMeters));
  const rowCount = segCount + 1;
  const frames: FrameBasis[] = [];
  for (let i = 0; i < rowCount; i++) {
    const s = i === segCount ? curve.totalLength : (i / segCount) * curve.totalLength;
    frames.push(curve.closed && i === segCount ? { ...frames[0]!, s } : sampleFrameBasis(curve, s));
  }

  // 2. Build 4-column crowned road ribbon geometry with meter-scaled continuous UVs.
  const cols = 4;
  const offsets = [-hw, -hw * 0.35, hw * 0.35, hw] as const;
  const uCoords = [0.0, 0.325, 0.675, 1.0] as const;
  const crown = [0.0, crownHeight, crownHeight, 0.0] as const;

  const roadPositions = new Float32Array(rowCount * cols * 3);
  const roadUvs = new Float32Array(rowCount * cols * 2);
  const roadIndices: number[] = [];

  for (let i = 0; i < rowCount; i++) {
    const f = frames[i]!;
    for (let c = 0; c < cols; c++) {
      const idx = i * cols + c;
      const off = offsets[c]!;
      const cr = crown[c]!;
      roadPositions[idx * 3] = f.pos.x + f.right.x * off + f.up.x * cr;
      roadPositions[idx * 3 + 1] = f.pos.y + f.right.y * off + f.up.y * cr;
      roadPositions[idx * 3 + 2] = f.pos.z + f.right.z * off + f.up.z * cr;
      roadUvs[idx * 2] = uCoords[c]!;
      roadUvs[idx * 2 + 1] = f.s;
    }
    if (i < rowCount - 1) {
      for (let c = 0; c < cols - 1; c++) {
        const a = i * cols + c;
        const b = a + 1;
        const d = (i + 1) * cols + c;
        const e = d + 1;
        // Upward CCW winding (+Y normals).
        roadIndices.push(a, b, d, b, e, d);
      }
    }
  }

  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute("position", new THREE.BufferAttribute(roadPositions, 3));
  roadGeo.setAttribute("uv", new THREE.BufferAttribute(roadUvs, 2));
  roadGeo.setIndex(roadIndices);
  roadGeo.computeVertexNormals();
  if (curve.closed) {
    const normals = roadGeo.getAttribute("normal");
    const first = new THREE.Vector3();
    const last = new THREE.Vector3();
    for (let column = 0; column < cols; column++) {
      const end = segCount * cols + column;
      first.fromBufferAttribute(normals, column).add(last.fromBufferAttribute(normals, end)).normalize();
      normals.setXYZ(column, first.x, first.y, first.z);
      normals.setXYZ(end, first.x, first.y, first.z);
    }
  }
  geometries.push(roadGeo);

  // 3. Create lit PBR or cel-specular road material with roughness explicitly wired into specular sheen.
  const initialAlbedo = opts.maps?.albedo ?? null;
  const initialNormal = opts.maps?.normal ?? null;
  const initialRoughness = opts.maps?.roughness ?? null;
  if (initialAlbedo) configureRoadTexture(initialAlbedo, true, repeatU, repeatVPerMeter, maxAnisotropy);
  if (initialNormal) configureRoadTexture(initialNormal, false, repeatU, repeatVPerMeter, maxAnisotropy);
  if (initialRoughness) configureRoadTexture(initialRoughness, false, repeatU, repeatVPerMeter, maxAnisotropy);

  const hasCustomAlbedo = Boolean(initialAlbedo || opts.maps?.albedoUrl);
  let circuitTex: THREE.CanvasTexture | null = null;
  if (isStylizedCircuit && !initialAlbedo) {
    // When async albedoUrl will replace circuitTex, avoid baking duplicate dashes into the temporary canvas texture;
    // the 3D dashed markings mesh overlay preserves dashedMarkings cleanly across both sync and async custom albedo maps.
    circuitTex = makeStylizedCircuitTarmacTexture(dashedMarkings && !hasCustomAlbedo);
    if (circuitTex) {
      const circuitTileMeters = 12.0;
      const circuitRepeatV = curve.closed && curve.totalLength > 0
        ? Math.max(1, Math.round(curve.totalLength / circuitTileMeters)) / curve.totalLength
        : 1 / circuitTileMeters;
      circuitTex.wrapS = THREE.ClampToEdgeWrapping;
      circuitTex.wrapT = THREE.RepeatWrapping;
      circuitTex.repeat.set(1, circuitRepeatV);
      circuitTex.anisotropy = maxAnisotropy;
      circuitTex.needsUpdate = true;
      ownedTextures.push(circuitTex);
    }
  }
  const resolvedAlbedo = initialAlbedo ?? circuitTex;

  const smoothness = THREE.MathUtils.clamp(1.0 - effectiveRoughness, 0.05, 0.95);
  const celRoughUniforms = {
    uRoadRoughnessMap: { value: initialRoughness as THREE.Texture | null },
    uRoadHasRoughnessMap: { value: initialRoughness ? 1.0 : 0.0 },
    uRoadRoughness: { value: effectiveRoughness },
    uRoadRoughRepeat: { value: new THREE.Vector2(repeatU, repeatVPerMeter) },
  };

  let roadMaterial: THREE.Material;
  if (materialMode === "pbr") {
    const pbrMat = new THREE.MeshPhysicalMaterial({
      color: opts.baseColor ?? (isStylizedCircuit ? (resolvedAlbedo ? "#ffffff" : "#5f6f8a") : look === "unbound-neon" ? "#222836" : "#4a4552"),
      map: resolvedAlbedo,
      normalMap: initialNormal,
      normalScale: new THREE.Vector2(opts.normalScale ?? 0.65, opts.normalScale ?? 0.65),
      roughnessMap: initialRoughness,
      roughness: effectiveRoughness,
      metalness: opts.metalness ?? (wetnessAmount > 0 ? 0.16 : 0.06),
      clearcoat: wetnessAmount > 0 ? 0.35 + wetnessAmount * 0.6 : 0.0,
      clearcoatRoughness: wetnessAmount > 0 ? 0.14 - wetnessAmount * 0.08 : 0.4,
      envMapIntensity: 0.95 + wetnessAmount * 0.95,
      side: THREE.DoubleSide,
    });
    pbrMat.userData.pressmakeRoadRoughness = effectiveRoughness;
    pbrMat.userData.pressmakeSurfaceStyle = surfaceStyle;
    roadMaterial = pbrMat;
  } else {
    const specStrength = isStylizedCircuit
      ? (0.10 + smoothness * smoothness * 0.34) * (1.0 + wetnessAmount * 0.75)
      : (0.14 + smoothness * smoothness * 0.62) * (1.0 + wetnessAmount * 0.85);
    const specPower = isStylizedCircuit ? 18.0 + smoothness * smoothness * 44.0 : 14.0 + smoothness * smoothness * 68.0;
    const celSurfaceMode: 0 | 3 = isStylizedCircuit ? 0 : (dashedMarkings ? 3 : 0);
    const celMat = createStylizedCelMaterial({
      color: opts.baseColor ?? (isStylizedCircuit ? (resolvedAlbedo ? "#ffffff" : "#5f6f8a") : "#ffffff"),
      scene,
      lighting,
      map: resolvedAlbedo,
      normalMap: initialNormal,
      normalScale: new THREE.Vector2(opts.normalScale ?? 0.55, opts.normalScale ?? 0.55),
      shadowTint: isStylizedCircuit ? "#5a6799" : "#59508d",
      midTint: isStylizedCircuit ? "#f7f9ff" : "#fff5e8",
      highlightTint: isStylizedCircuit ? "#ffffff" : "#ffe8c6",
      sunWarmColor: isStylizedCircuit ? "#fff0d2" : "#ffdba2",
      shadowThreshold: isStylizedCircuit ? -0.1 : -0.05,
      highlightThreshold: isStylizedCircuit ? 0.64 : 0.62,
      highlightLift: isStylizedCircuit ? 0.16 : 0.22,
      specStrength,
      specPower,
      specThreshold: wetnessAmount > 0 ? 0.42 : 0.58,
      specColor: isStylizedCircuit ? "#fff4dc" : "#ffdfa8",
      rimStrength: (isStylizedCircuit ? 0.10 : 0.12) + wetnessAmount * 0.14,
      surfaceMode: celSurfaceMode,
      side: THREE.DoubleSide,
    });
    const baseOnBeforeCompile = celMat.onBeforeCompile.bind(celMat);
    celMat.onBeforeCompile = (shader, renderer) => {
      baseOnBeforeCompile(shader, renderer);
      Object.assign(shader.uniforms, celRoughUniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "uniform float uSpecStrength;",
          `uniform float uSpecStrength;
uniform sampler2D uRoadRoughnessMap;
uniform float uRoadHasRoughnessMap;
uniform float uRoadRoughness;
uniform vec2 uRoadRoughRepeat;`,
        )
        .replace(
          "vec3 specContrib = uSpecColor * specBand * uSpecStrength;",
          `float roadRoughTex = uRoadHasRoughnessMap > 0.5 ? texture2D( uRoadRoughnessMap, vCelUv * uRoadRoughRepeat ).r : 1.0;
float roadGloss = clamp( 1.0 - clamp( roadRoughTex * uRoadRoughness, 0.0, 1.0 ), 0.08, 1.0 );
vec3 specContrib = uSpecColor * specBand * uSpecStrength * ( 0.30 + 1.25 * roadGloss * roadGloss );`,
        );
    };
    celMat.customProgramCacheKey = () =>
      `pressmake-path-cel-v1-style-${surfaceStyle}-mode-${celSurfaceMode}-wet-${wetnessAmount > 0 ? 1 : 0}`;
    celMat.userData.pressmakeRoadRoughness = effectiveRoughness;
    celMat.userData.pressmakeRoadRoughnessUniforms = celRoughUniforms;
    celMat.userData.shaderUniforms = celRoughUniforms;
    celMat.userData.roughnessMap = initialRoughness;
    celMat.userData.pressmakeSurfaceStyle = surfaceStyle;
    roadMaterial = celMat;
  }
  materials.push(roadMaterial);

  const roadMesh = new THREE.Mesh(roadGeo, roadMaterial);
  roadMesh.name = "PressMakePathRoadRibbon";
  roadMesh.receiveShadow = true;
  roadMesh.castShadow = false;
  roadMesh.userData.pressmakeRole = "road";
  group.add(roadMesh);

  // Async CC0 PBR texture URL loading.
  let disposed = false;
  const mapSpec = opts.maps;
  const ready: Promise<void> = (async () => {
    if (!mapSpec) return;
    const needLoad = Boolean(mapSpec.albedoUrl || mapSpec.normalUrl || mapSpec.roughnessUrl);
    if (!needLoad) return;
    const loader: TextureLoaderLike = opts.textureLoader ?? new THREE.TextureLoader();

    const loadOne = async (url?: string): Promise<THREE.Texture | null> => {
      if (!url) return null;
      try {
        return await loader.loadAsync(url);
      } catch {
        return null;
      }
    };

    const [albedoTex, normalTex, roughTex] = await Promise.all([
      loadOne(mapSpec.albedoUrl),
      loadOne(mapSpec.normalUrl),
      loadOne(mapSpec.roughnessUrl),
    ]);

    if (disposed) {
      albedoTex?.dispose();
      normalTex?.dispose();
      roughTex?.dispose();
      return;
    }

    if (albedoTex) {
      configureRoadTexture(albedoTex, true, repeatU, repeatVPerMeter, maxAnisotropy);
      ownedTextures.push(albedoTex);
      if ("map" in roadMaterial) {
        (roadMaterial as THREE.MeshStandardMaterial | THREE.MeshToonMaterial).map = albedoTex;
      }
    }
    if (normalTex) {
      configureRoadTexture(normalTex, false, repeatU, repeatVPerMeter, maxAnisotropy);
      ownedTextures.push(normalTex);
      if ("normalMap" in roadMaterial) {
        (roadMaterial as THREE.MeshStandardMaterial | THREE.MeshToonMaterial).normalMap = normalTex;
      }
    }
    if (roughTex) {
      configureRoadTexture(roughTex, false, repeatU, repeatVPerMeter, maxAnisotropy);
      ownedTextures.push(roughTex);
      if (roadMaterial instanceof THREE.MeshStandardMaterial) {
        roadMaterial.roughnessMap = roughTex;
      } else {
        celRoughUniforms.uRoadRoughnessMap.value = roughTex;
        celRoughUniforms.uRoadHasRoughnessMap.value = 1.0;
        roadMaterial.userData.roughnessMap = roughTex;
      }
    }
    roadMaterial.needsUpdate = true;
  })();

  // 4. Optional dashed markings overlay for PBR road mode or stylized-circuit with custom/async albedo maps
  // (classic cel asphalt renders markings in surfaceMode: 3; default stylized-circuit without custom albedo bakes them into circuitTex).
  let markingsMesh: THREE.Mesh | null = null;
  const markingsBakedIntoCircuitTex = Boolean(circuitTex && !hasCustomAlbedo);
  const needsMarkingsOverlay =
    dashedMarkings &&
    !markingsBakedIntoCircuitTex &&
    (materialMode === "pbr" || (isStylizedCircuit && hasCustomAlbedo));
  if (needsMarkingsOverlay) {
    const mPos: number[] = [];
    const mIdx: number[] = [];
    const addStripeSegment = (sStart: number, sEnd: number, latCenter: number, halfW: number) => {
      const f0 = sampleFrameBasis(curve, sStart);
      const f1 = sampleFrameBasis(curve, sEnd);
      const base = mPos.length / 3;
      const lift = crownHeight + 0.025;
      const pts = [
        f0.pos.clone().addScaledVector(f0.right, latCenter - halfW).addScaledVector(f0.up, lift),
        f0.pos.clone().addScaledVector(f0.right, latCenter + halfW).addScaledVector(f0.up, lift),
        f1.pos.clone().addScaledVector(f1.right, latCenter - halfW).addScaledVector(f1.up, lift),
        f1.pos.clone().addScaledVector(f1.right, latCenter + halfW).addScaledVector(f1.up, lift),
      ];
      for (const p of pts) mPos.push(p.x, p.y, p.z);
      mIdx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    };
    for (let s = 0; s < curve.totalLength - 4; s += 10.5) {
      addStripeSegment(s, Math.min(curve.totalLength, s + 5.2), 0, 0.14);
    }
    for (let i = 0; i < rowCount - 1; i++) {
      const s0 = frames[i]!.s;
      const s1 = frames[i + 1]!.s;
      addStripeSegment(s0, s1, -(hw - 0.55), 0.11);
      addStripeSegment(s0, s1, hw - 0.55, 0.11);
    }
    const markGeo = new THREE.BufferGeometry();
    markGeo.setAttribute("position", new THREE.Float32BufferAttribute(mPos, 3));
    markGeo.setIndex(mIdx);
    markGeo.computeVertexNormals();
    geometries.push(markGeo);
    const markMat = new THREE.MeshStandardMaterial({
      color: "#f8f0dc",
      emissive: look === "unbound-neon" ? "#dbeafe" : "#000000",
      emissiveIntensity: look === "unbound-neon" ? 0.35 : 0.0,
      roughness: 0.45,
      metalness: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      side: THREE.DoubleSide,
    });
    materials.push(markMat);
    markingsMesh = new THREE.Mesh(markGeo, markMat);
    markingsMesh.name = "PressMakeRoadMarkings";
    markingsMesh.receiveShadow = true;
    markingsMesh.castShadow = false;
    markingsMesh.userData.pressmakeRole = "road";
    group.add(markingsMesh);
  }

  // 5. Optional chunky beveled red/white racing apex kerbs (merged architectural BufferGeometry).
  let kerbsGroup: THREE.Group | null = null;
  if (opts.kerbs !== false) {
    const kOpts: PathSurfaceKerbsOptions = typeof opts.kerbs === "object" ? opts.kerbs : {};
    const kWidth = kOpts.width ?? 0.92;
    const kHeight = kOpts.height ?? 0.14;
    const blockLen = Math.max(0.8, kOpts.blockLength ?? 2.25);
    const sides = kOpts.sides ?? ([-1, 1] as const);
    const curvThresh = kOpts.curvatureThreshold ?? 0.004;
    const allTrack = kOpts.allTrack ?? false;

    const posA: number[] = [];
    const idxA: number[] = [];
    const posB: number[] = [];
    const idxB: number[] = [];

    const hasCurves = frames.some((f) => Math.abs(f.curvature) >= curvThresh);
    const placeEverywhere = allTrack || !hasCurves;
    let toggle = 0;

    for (let s = blockLen * 0.5; s <= curve.totalLength - blockLen * 0.5; s += blockLen + 0.05) {
      const f = sampleFrameBasis(curve, s);
      if (!placeEverywhere && Math.abs(f.curvature) < curvThresh) continue;
      for (const side of sides) {
        const center = f.pos
          .clone()
          .addScaledVector(f.right, side * (hw - 0.16))
          .addScaledVector(f.up, -0.01);
        const useA = (toggle + (side > 0 ? 1 : 0)) % 2 === 0;
        appendBeveledBlock(
          useA ? posA : posB,
          useA ? idxA : idxB,
          center,
          f.right,
          f.up,
          f.tangent,
          kWidth * 0.5,
          kHeight,
          blockLen * 0.5,
          0.11,
        );
      }
      toggle++;
    }

    if (posA.length > 0 || posB.length > 0) {
      kerbsGroup = new THREE.Group();
      kerbsGroup.name = "PressMakeRacingApexKerbs";
      const defaultKerbA = isStylizedCircuit ? "#f23c3c" : "#e8372b";
      const defaultKerbB = isStylizedCircuit ? "#ffffff" : "#fff4df";
      const matA =
        materialMode === "cel"
          ? createStylizedCelMaterial({
              color: kOpts.colorA ?? defaultKerbA,
              scene,
              lighting,
              shadowTint: "#483464",
              highlightLift: 0.25,
              rimStrength: 0.35,
            })
          : new THREE.MeshStandardMaterial({ color: kOpts.colorA ?? defaultKerbA, roughness: 0.52, metalness: 0.06 });
      const matB =
        materialMode === "cel"
          ? createStylizedCelMaterial({
              color: kOpts.colorB ?? defaultKerbB,
              scene,
              lighting,
              shadowTint: "#595085",
              highlightLift: 0.2,
              rimStrength: 0.28,
            })
          : new THREE.MeshStandardMaterial({ color: kOpts.colorB ?? defaultKerbB, roughness: 0.52, metalness: 0.04 });
      materials.push(matA, matB);

      const makeKerbMesh = (name: string, pos: number[], idx: number[], mat: THREE.Material) => {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        geo.setIndex(idx);
        geo.computeVertexNormals();
        geometries.push(geo);
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = name;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.pressmakeRole = "road";
        return mesh;
      };
      if (posA.length > 0) kerbsGroup.add(makeKerbMesh("RacingKerbBlocksA", posA, idxA, matA));
      if (posB.length > 0) kerbsGroup.add(makeKerbMesh("RacingKerbBlocksB", posB, idxB, matB));
      group.add(kerbsGroup);
    }
  }

  // 6. Optional stone parapet walls + molded capstones + rhythmic piers.
  let parapetGroup: THREE.Group | null = null;
  if (opts.parapets !== false) {
    const pOpts: PathSurfaceParapetOptions = typeof opts.parapets === "object" ? opts.parapets : {};
    const sides = pOpts.sides ?? ([-1, 1] as const);
    const wallH = pOpts.wallHeight ?? 0.62;
    const wallW = pOpts.wallWidth ?? 0.56;
    const pillarSpacing = Math.max(4, pOpts.pillarSpacing ?? 11.0);

    const stuccoMat =
      materialMode === "cel"
        ? createStylizedCelMaterial({
            color: pOpts.stuccoColor ?? (isStylizedCircuit ? "#f4f7fc" : "#f5e6cf"),
            scene,
            lighting,
            shadowTint: isStylizedCircuit ? "#5b6896" : "#55497e",
            midTint: isStylizedCircuit ? "#ffffff" : "#fff4e3",
            highlightTint: isStylizedCircuit ? "#ffffff" : "#ffefcf",
            highlightLift: 0.26,
            rimColor: isStylizedCircuit ? "#d9f0ff" : "#ffd48a",
            rimStrength: 0.45,
          })
        : new THREE.MeshStandardMaterial({ color: pOpts.stuccoColor ?? "#2a3142", roughness: 0.65, metalness: 0.22 });
    const capMat =
      materialMode === "cel"
        ? createStylizedCelMaterial({
            color: pOpts.capColor ?? (isStylizedCircuit ? "#3898ff" : "#d89b72"),
            scene,
            lighting,
            shadowTint: isStylizedCircuit ? "#2f4a8c" : "#483b6e",
            highlightLift: 0.24,
            rimStrength: 0.38,
          })
        : new THREE.MeshStandardMaterial({ color: pOpts.capColor ?? "#3a465e", roughness: 0.36, metalness: 0.68 });
    materials.push(stuccoMat, capMat);

    parapetGroup = new THREE.Group();
    parapetGroup.name = "PressMakeParapetWalls";

    const wallPos: number[] = [];
    const wallIdx: number[] = [];
    const capPos: number[] = [];
    const capIdx: number[] = [];

    const appendWallRibbon = (
      targetPos: number[],
      targetIdx: number[],
      offsetFromCenter: number,
      width: number,
      baseY: number,
      topY: number,
    ) => {
      const baseVert = targetPos.length / 3;
      const profile: ReadonlyArray<readonly [number, number]> = [
        [offsetFromCenter - width * 0.5, baseY],
        [offsetFromCenter - width * 0.5, topY],
        [offsetFromCenter + width * 0.5, topY],
        [offsetFromCenter + width * 0.5, baseY],
      ];
      for (let i = 0; i < rowCount; i++) {
        const f = frames[i]!;
        for (const [rx, ry] of profile) {
          targetPos.push(
            f.pos.x + f.right.x * rx + f.up.x * ry,
            f.pos.y + f.right.y * rx + f.up.y * ry,
            f.pos.z + f.right.z * rx + f.up.z * ry,
          );
        }
        if (i < rowCount - 1) {
          for (let p = 0; p < 3; p++) {
            const a = baseVert + i * 4 + p;
            const b = a + 1;
            const c = baseVert + (i + 1) * 4 + p;
            const d = c + 1;
            targetIdx.push(a, c, b, b, c, d);
          }
        }
      }
    };

    for (const side of sides) {
      const lat = side * (hw + 0.92);
      const hTop = side < 0 ? wallH * 1.45 : wallH;
      appendWallRibbon(wallPos, wallIdx, lat, wallW, -1.4, hTop);
      appendWallRibbon(capPos, capIdx, lat, wallW + 0.12, hTop, hTop + 0.14);

      for (let s = pillarSpacing * 0.5; s <= curve.totalLength - pillarSpacing * 0.5; s += pillarSpacing) {
        const f = sampleFrameBasis(curve, s);
        const pierBase = f.pos.clone().addScaledVector(f.right, lat).addScaledVector(f.up, -0.15);
        appendBeveledBlock(wallPos, wallIdx, pierBase, f.right, f.up, f.tangent, 0.39, hTop + 0.44, 0.39, 0.04);
        const capBase = f.pos.clone().addScaledVector(f.right, lat).addScaledVector(f.up, hTop + 0.29);
        appendBeveledBlock(capPos, capIdx, capBase, f.right, f.up, f.tangent, 0.46, 0.16, 0.46, 0.05);
      }
    }

    const buildMesh = (name: string, pos: number[], idx: number[], mat: THREE.Material) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      geometries.push(geo);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.pressmakeRole = "architecture";
      return mesh;
    };
    parapetGroup.add(
      buildMesh("ParapetStoneBodies", wallPos, wallIdx, stuccoMat),
      buildMesh("ParapetStoneCaps", capPos, capIdx, capMat),
    );
    group.add(parapetGroup);
  }

  // 7. Optional corner chevron boards.
  let chevronsGroup: THREE.Group | null = null;
  if (opts.chevrons) {
    const cOpts: PathSurfaceChevronsOptions = typeof opts.chevrons === "object" ? opts.chevrons : {};
    const curvThresh = cOpts.curvatureThreshold ?? 0.008;
    const spacing = Math.max(6, cOpts.spacing ?? 14);
    const maxBoards = Math.max(1, cOpts.maxBoards ?? 18);
    const boardHex = typeof cOpts.boardColor === "string" ? cOpts.boardColor : "#ffd426";
    const arrowHex = typeof cOpts.arrowColor === "string" ? cOpts.arrowColor : "#151828";
    const chevronTex = makeChevronTexture(boardHex, arrowHex);
    if (chevronTex) ownedTextures.push(chevronTex);

    const postPos: number[] = [];
    const postIdx: number[] = [];
    const boardPos: number[] = [];
    const boardNorm: number[] = [];
    const boardUv: number[] = [];
    const boardIdx: number[] = [];
    const boardMat = new THREE.MeshStandardMaterial({
      color: chevronTex ? "#ffffff" : boardHex,
      map: chevronTex,
      roughness: 0.38,
      metalness: 0.12,
    });
    const postMat = new THREE.MeshStandardMaterial({ color: "#4b556b", roughness: 0.45, metalness: 0.65 });
    materials.push(boardMat, postMat);

    const candidateStations: Array<{ s: number; side: -1 | 1 }> = [];
    for (let s = spacing; s < curve.totalLength - spacing && candidateStations.length < maxBoards; s += spacing) {
      const f = sampleFrameBasis(curve, s);
      if (Math.abs(f.curvature) >= curvThresh) {
        // Place on outside of corner.
        candidateStations.push({ s, side: f.curvature > 0 ? -1 : 1 });
      }
    }
    if (candidateStations.length === 0 && curve.totalLength > 20) {
      candidateStations.push({ s: curve.totalLength * 0.25, side: 1 });
      candidateStations.push({ s: curve.totalLength * 0.65, side: -1 });
    }

    chevronsGroup = new THREE.Group();
    chevronsGroup.name = "PressMakeChevronBoards";
    for (let i = 0; i < candidateStations.length; i++) {
      const st = candidateStations[i]!;
      const f = sampleFrameBasis(curve, st.s);
      const base = f.pos.clone().addScaledVector(f.right, st.side * (hw + 2.35));
      appendBeveledBlock(postPos, postIdx, base.clone().addScaledVector(f.up, -0.3), f.right, f.up, f.tangent, 0.08, 1.85, 0.08, 0.01);
      const boardCenter = base.clone().addScaledVector(f.up, 1.55);
      const yaw = st.side * -0.35;
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);
      const frontBase = f.tangent.clone().negate();
      const boardRight = f.right.clone().multiplyScalar(cosY).addScaledVector(frontBase, -sinY);
      const boardFront = f.right.clone().multiplyScalar(sinY).addScaledVector(frontBase, cosY);
      appendTexturedPanelBox(
        boardPos,
        boardNorm,
        boardUv,
        boardIdx,
        boardCenter,
        boardRight,
        f.up,
        boardFront,
        1.85,
        0.92,
        0.12,
      );
    }
    if (boardPos.length > 0) {
      const boardGeo = new THREE.BufferGeometry();
      boardGeo.setAttribute("position", new THREE.Float32BufferAttribute(boardPos, 3));
      boardGeo.setAttribute("normal", new THREE.Float32BufferAttribute(boardNorm, 3));
      boardGeo.setAttribute("uv", new THREE.Float32BufferAttribute(boardUv, 2));
      boardGeo.setIndex(boardIdx);
      geometries.push(boardGeo);
      const boardsMesh = new THREE.Mesh(boardGeo, boardMat);
      boardsMesh.name = "ChevronBoardsMerged";
      boardsMesh.castShadow = true;
      boardsMesh.receiveShadow = true;
      boardsMesh.userData.pressmakeRole = "architecture";
      chevronsGroup.add(boardsMesh);
    }
    if (postPos.length > 0) {
      const postGeo = new THREE.BufferGeometry();
      postGeo.setAttribute("position", new THREE.Float32BufferAttribute(postPos, 3));
      postGeo.setIndex(postIdx);
      postGeo.computeVertexNormals();
      geometries.push(postGeo);
      const postsMesh = new THREE.Mesh(postGeo, postMat);
      postsMesh.name = "ChevronPostsMerged";
      postsMesh.castShadow = true;
      postsMesh.receiveShadow = true;
      postsMesh.userData.pressmakeRole = "architecture";
      chevronsGroup.add(postsMesh);
    }
    group.add(chevronsGroup);
  }

  // 8. Optional overhead race gantry.
  let gantryGroup: THREE.Group | null = null;
  if (opts.gantry) {
    const gOpts: PathSurfaceGantryOptions = typeof opts.gantry === "object" ? opts.gantry : {};
    const stations = gOpts.stations ?? [Math.min(curve.totalLength * 0.15, 24)];
    const clearanceH = Math.max(5.0, gOpts.clearanceHeight ?? 6.8);
    const bannerTex = makeGantryBannerTexture(
      gOpts.label ?? (look === "unbound-neon" ? "APEX NIGHTLINE // SECTOR 01" : isStylizedCircuit ? "STARLIGHT CIRCUIT // LAP 01" : "COSTA DORADA // STAGE 01"),
      gOpts.accentColor ?? (look === "unbound-neon" || isStylizedCircuit ? "#00d4ff" : "#f04030"),
    );
    if (bannerTex) ownedTextures.push(bannerTex);

    const steelMat =
      materialMode === "cel"
        ? createStylizedCelMaterial({
            color: "#474c66",
            scene,
            lighting,
            shadowTint: "#282644",
            specStrength: 0.42,
            rimStrength: 0.48,
          })
        : new THREE.MeshStandardMaterial({ color: "#2c3648", roughness: 0.3, metalness: 0.84 });
    const bannerMat = new THREE.MeshStandardMaterial({
      color: "#ffffff",
      map: bannerTex,
      emissive: bannerTex ? "#ffffff" : "#22d3ee",
      emissiveMap: bannerTex,
      emissiveIntensity: look === "unbound-neon" ? 1.15 : 0.42,
      roughness: 0.28,
      metalness: 0.1,
      side: THREE.DoubleSide,
    });
    materials.push(steelMat, bannerMat);

    gantryGroup = new THREE.Group();
    gantryGroup.name = "PressMakeRaceGantries";

    const trussPos: number[] = [];
    const trussIdx: number[] = [];
    const bannerPos: number[] = [];
    const bannerNorm: number[] = [];
    const bannerUv: number[] = [];
    const bannerIdx: number[] = [];
    const spanHalf = hw + 1.95;

    for (let i = 0; i < stations.length; i++) {
      const f = sampleFrameBasis(curve, stations[i]!);
      for (const side of [-1, 1] as const) {
        const pierBase = f.pos.clone().addScaledVector(f.right, side * spanHalf).addScaledVector(f.up, -0.4);
        appendBeveledBlock(trussPos, trussIdx, pierBase, f.right, f.up, f.tangent, 0.48, clearanceH + 1.9, 0.55, 0.06);
      }
      const beamBase = f.pos.clone().addScaledVector(f.up, clearanceH);
      appendBeveledBlock(trussPos, trussIdx, beamBase, f.right, f.up, f.tangent, spanHalf + 0.5, 1.35, 0.52, 0.06);

      const bannerCenter = f.pos.clone().addScaledVector(f.up, clearanceH + 0.68).addScaledVector(f.tangent, -0.58);
      appendTexturedQuad(
        bannerPos,
        bannerNorm,
        bannerUv,
        bannerIdx,
        bannerCenter,
        f.right,
        f.up,
        f.tangent.clone().negate(),
        spanHalf * 1.82,
        1.55,
      );
    }

    if (bannerPos.length > 0) {
      const bannerGeo = new THREE.BufferGeometry();
      bannerGeo.setAttribute("position", new THREE.Float32BufferAttribute(bannerPos, 3));
      bannerGeo.setAttribute("normal", new THREE.Float32BufferAttribute(bannerNorm, 3));
      bannerGeo.setAttribute("uv", new THREE.Float32BufferAttribute(bannerUv, 2));
      bannerGeo.setIndex(bannerIdx);
      geometries.push(bannerGeo);
      const bannersMesh = new THREE.Mesh(bannerGeo, bannerMat);
      bannersMesh.name = "RaceGantryBannersMerged";
      bannersMesh.castShadow = true;
      bannersMesh.receiveShadow = true;
      bannersMesh.userData.pressmakeRole = "architecture";
      gantryGroup.add(bannersMesh);
    }

    const trussGeo = new THREE.BufferGeometry();
    trussGeo.setAttribute("position", new THREE.Float32BufferAttribute(trussPos, 3));
    trussGeo.setIndex(trussIdx);
    trussGeo.computeVertexNormals();
    geometries.push(trussGeo);
    const trussMesh = new THREE.Mesh(trussGeo, steelMat);
    trussMesh.name = "RaceGantryTrussMerged";
    trussMesh.castShadow = true;
    trussMesh.receiveShadow = true;
    trussMesh.userData.pressmakeRole = "architecture";
    gantryGroup.add(trussMesh);
    group.add(gantryGroup);
  }

  // 8b. Optional track boost pads (shared specs for physics + ONE merged animated BufferGeometry).
  const boostPads: PathSurfaceBoostPadSpec[] = [];
  let boostPadsMesh: THREE.Mesh | null = null;
  let boostPadTex: THREE.CanvasTexture | null = null;
  let boostPadMat: THREE.MeshStandardMaterial | null = null;
  if (opts.boostPads) {
    const bpOpts: PathSurfaceBoostPadsOptions = typeof opts.boostPads === "object" ? opts.boostPads : {};
    const padWidth = Math.max(1.2, Math.min(roadWidth * 0.72, bpOpts.width ?? Math.min(3.6, hw * 0.62)));
    const padLength = Math.max(2.5, bpOpts.length ?? 6.8);
    const maxLat = Math.max(0, hw - padWidth * 0.58 - 0.55);

    const wrapSampleS = (rawS: number): number => {
      if (curve.totalLength <= 0) return 0;
      if (curve.closed) {
        const m = rawS % curve.totalLength;
        return m < 0 ? m + curve.totalLength : m;
      }
      return THREE.MathUtils.clamp(rawS, 0, curve.totalLength);
    };

    const clampStationS = (rawS: number): number => {
      if (curve.totalLength <= 0) return 0;
      if (curve.closed) {
        const m = rawS % curve.totalLength;
        return m < 0 ? m + curve.totalLength : m;
      }
      const halfPad = Math.min(curve.totalLength * 0.5, padLength * 0.5);
      return THREE.MathUtils.clamp(rawS, halfPad, Math.max(halfPad, curve.totalLength - halfPad));
    };

    const stationList: number[] = [];
    if (bpOpts.stations && bpOpts.stations.length > 0) {
      for (const sVal of bpOpts.stations) {
        if (Number.isFinite(sVal)) stationList.push(clampStationS(sVal));
      }
    } else {
      const defaultCount = Math.max(3, Math.min(8, Math.round(curve.totalLength / 65)));
      const count = Math.max(1, Math.floor(bpOpts.count ?? defaultCount));
      for (let i = 0; i < count; i++) {
        const sVal = ((i + 0.5) / count) * curve.totalLength;
        stationList.push(clampStationS(sVal));
      }
    }

    const crownAtLateral = (lat: number): number => {
      const absLat = Math.abs(lat);
      const crownT = absLat <= hw * 0.35
        ? 1.0
        : Math.max(0, 1.0 - (absLat - hw * 0.35) / Math.max(1e-4, hw * 0.65));
      return crownHeight * crownT;
    };

    const lateralPattern = [0, -0.28, 0.28, 0, 0.24, -0.24] as const;
    const bpPositions: number[] = [];
    const bpUvs: number[] = [];
    const bpIndices: number[] = [];
    const padCols = 4;
    const uCols = [0.0, 0.14, 0.86, 1.0] as const;
    const bevelLift = [0.014, 0.048, 0.048, 0.014] as const;
    const padSegs = 6;

    for (let i = 0; i < stationList.length; i++) {
      const rawCenter = stationList[i]!;
      const rawLat = bpOpts.lateral !== undefined && Number.isFinite(bpOpts.lateral)
        ? bpOpts.lateral
        : lateralPattern[i % lateralPattern.length]! * maxLat;
      const lateral = THREE.MathUtils.clamp(rawLat, -maxLat, maxLat);

      const sStart = curve.closed
        ? rawCenter - Math.min(padLength, curve.totalLength) * 0.5
        : THREE.MathUtils.clamp(rawCenter - padLength * 0.5, 0, curve.totalLength);
      const sEnd = curve.closed
        ? rawCenter + Math.min(padLength, curve.totalLength) * 0.5
        : THREE.MathUtils.clamp(rawCenter + padLength * 0.5, 0, curve.totalLength);
      const actualLength = Math.max(0.01, sEnd - sStart);
      const actualCenter = curve.closed ? rawCenter : (sStart + sEnd) * 0.5;

      const centerFrame = sampleFrameBasis(curve, actualCenter);
      const centerPos = centerFrame.pos
        .clone()
        .addScaledVector(centerFrame.right, lateral)
        .addScaledVector(centerFrame.up, crownAtLateral(lateral) + 0.048);

      boostPads.push({
        s: actualCenter,
        lateral,
        length: actualLength,
        width: padWidth,
        position: [centerPos.x, centerPos.y, centerPos.z],
      });

      const baseVert = bpPositions.length / 3;
      for (let r = 0; r <= padSegs; r++) {
        const t = r / padSegs;
        const sampleS = wrapSampleS(sStart + t * actualLength);
        const f = sampleFrameBasis(curve, sampleS);
        for (let c = 0; c < padCols; c++) {
          const u = uCols[c]!;
          const lat = lateral + (u - 0.5) * padWidth;
          const lift = crownAtLateral(lat) + bevelLift[c]!;
          bpPositions.push(
            f.pos.x + f.right.x * lat + f.up.x * lift,
            f.pos.y + f.right.y * lat + f.up.y * lift,
            f.pos.z + f.right.z * lat + f.up.z * lift,
          );
          bpUvs.push(u, t);
        }
        if (r < padSegs) {
          for (let c = 0; c < padCols - 1; c++) {
            const a = baseVert + r * padCols + c;
            const b = a + 1;
            const d = baseVert + (r + 1) * padCols + c;
            const e = d + 1;
            bpIndices.push(a, b, d, b, e, d);
          }
        }
      }
    }

    if (bpPositions.length > 0) {
      const bpGeo = new THREE.BufferGeometry();
      bpGeo.setAttribute("position", new THREE.Float32BufferAttribute(bpPositions, 3));
      bpGeo.setAttribute("uv", new THREE.Float32BufferAttribute(bpUvs, 2));
      bpGeo.setIndex(bpIndices);
      bpGeo.computeVertexNormals();
      geometries.push(bpGeo);

      const accentColor = new THREE.Color(bpOpts.color ?? "#00e5ff");
      boostPadTex = makeBoostPadTexture(accentColor);
      if (boostPadTex) {
        boostPadTex.anisotropy = maxAnisotropy;
        ownedTextures.push(boostPadTex);
      }

      boostPadMat = new THREE.MeshStandardMaterial({
        color: boostPadTex ? "#ffffff" : accentColor,
        map: boostPadTex,
        emissive: boostPadTex
          ? new THREE.Color("#ffffff")
          : accentColor.clone().lerp(new THREE.Color("#ffd426"), 0.35),
        emissiveMap: boostPadTex,
        emissiveIntensity: 1.45,
        roughness: 0.24,
        metalness: 0.14,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        side: THREE.DoubleSide,
      });
      boostPadMat.userData.pressmakeBoostScrollPhase = 0;
      materials.push(boostPadMat);

      boostPadsMesh = new THREE.Mesh(bpGeo, boostPadMat);
      boostPadsMesh.name = "RaceBoostPadsMerged";
      boostPadsMesh.castShadow = false;
      boostPadsMesh.receiveShadow = true;
      boostPadsMesh.userData.pressmakeRole = "road";
      group.add(boostPadsMesh);
    }
  }

  // 9. Optional coplanar planar wet-road mirror integration (falls back cleanly to banked env wetness).
  let wetRoad: PlanarWetRoadHandle | null = null;
  if (wetnessSpec?.renderer && wetnessSpec.coplanar !== false && isCoplanarWetRoadGeometry(roadGeo)) {
    const mirror = createPlanarWetRoad({
      geometry: roadGeo,
      renderer: wetnessSpec.renderer,
      coplanarReflection: true,
      reflectionOnly: true,
      roadHalfWidth: hw,
      ...(wetnessSpec.tier !== undefined ? { tier: wetnessSpec.tier } : {}),
      ...(wetnessSpec.fogColor !== undefined ? { fogColor: wetnessSpec.fogColor } : {}),
      ...(wetnessSpec.fogDensity !== undefined ? { fogDensity: wetnessSpec.fogDensity } : {}),
      ...(opts.maps?.albedo || opts.maps?.normal || opts.maps?.roughness
        ? {
            maps: {
              ...(opts.maps.albedo !== undefined ? { albedo: opts.maps.albedo } : {}),
              ...(opts.maps.normal !== undefined ? { normal: opts.maps.normal } : {}),
              ...(opts.maps.roughness !== undefined ? { roughness: opts.maps.roughness } : {}),
            },
          }
        : {}),
    });
    wetRoad = mirror;
    group.add(mirror.group);
    void ready.then(() => {
      if (disposed) return;
      const litMaterial = roadMaterial as THREE.MeshToonMaterial | THREE.MeshPhysicalMaterial;
      const roughness = litMaterial instanceof THREE.MeshPhysicalMaterial
        ? litMaterial.roughnessMap
        : celRoughUniforms.uRoadRoughnessMap.value;
      if (litMaterial.map) mirror.uniforms.tAsphaltDiff!.value = litMaterial.map;
      if (litMaterial.normalMap) mirror.uniforms.tAsphaltNor!.value = litMaterial.normalMap;
      if (roughness) mirror.uniforms.tAsphaltRough!.value = roughness;
    });
  }

  scene.add(group);

  return {
    group,
    roadMesh,
    material: roadMaterial,
    ready,
    kerbsGroup,
    parapetGroup,
    markingsMesh,
    chevronsGroup,
    gantryGroup,
    boostPadsMesh,
    boostPads,
    wetRoad,
    update(time: number, heroState?: WetRoadHeroState): void {
      if (disposed) return;
      if (boostPadMat && Number.isFinite(time)) {
        const phase = (((time * 1.6) % 1) + 1) % 1;
        boostPadMat.userData.pressmakeBoostScrollPhase = phase;
        boostPadMat.emissiveIntensity = 1.25 + 0.45 * (0.5 + 0.5 * Math.sin(time * 5.2));
        if (boostPadTex) {
          boostPadTex.offset.y = -phase;
        }
      }
      wetRoad?.update(time, heroState);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      wetRoad?.dispose();
      scene.remove(group);
      for (const geo of geometries) geo.dispose();
      for (const mat of materials) mat.dispose();
      for (const tex of ownedTextures) tex.dispose();
    },
  };
}
