import {
  PROP_3D_PRESETS,
  type AssetProvenance,
  type AssetSlotEntry,
  type Prop3DPresetId,
} from "@pressmake/protocol";
import { inspectGlbBuffer, type GlbInspectionReport } from "./glb.js";
import { workspaceFileIdentity, type RestrictedWorkspaceOps } from "./sandbox.js";

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION_2 = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a;
const CHUNK_TYPE_BIN = 0x004e4942;

type Vec3 = [number, number, number];

interface MeshGroupBuilder {
  materialName: string;
  baseColorFactor: [number, number, number, number];
  metallicFactor: number;
  roughnessFactor: number;
  emissiveFactor?: [number, number, number];
  positions: number[];
  normals: number[];
  indices: number[];
}

export interface Procedural3DPropOptions {
  preset: Prop3DPresetId;
  primaryHex?: string;
  accentHex?: string;
  scale?: number;
  seed?: number;
}

export interface Procedural3DPropResult {
  glbBuffer: Buffer;
  report: GlbInspectionReport;
  preset: Prop3DPresetId;
  primaryHex: string;
  accentHex: string;
  scale: number;
  seed: number;
  bytes: number;
}

export async function findModel3dSlotsAtPath(
  ops: Pick<RestrictedWorkspaceOps, "statFile">,
  slots: readonly AssetSlotEntry[],
  outputPath: string,
): Promise<AssetSlotEntry[]> {
  const foldedPath = outputPath.toLowerCase();
  const candidates = slots.filter(
    (slot) => slot.kind === "model3d" && slot.adoptedPath.toLowerCase() === foldedPath,
  );
  if (candidates.every((slot) => slot.adoptedPath === outputPath)) return candidates;
  const identity = (await ops.statFile(outputPath)).identity;
  const statFile = ops.statFile.bind(ops);
  const matches: AssetSlotEntry[] = [];
  for (const slot of candidates) {
    if (slot.adoptedPath === outputPath || (await workspaceFileIdentity(statFile, slot.adoptedPath)) === identity) {
      matches.push(slot);
    }
  }
  return matches;
}

export function proceduralGlbProvenance(prop: Procedural3DPropResult): AssetProvenance {
  return {
    source: "procedural",
    license: "cc0-procedural",
    provider: "pressmake-3d-workshop",
    prompt: `preset:${prop.preset} primary:${prop.primaryHex} accent:${prop.accentHex} scale:${prop.scale} seed:${prop.seed}`,
  };
}

const DEFAULT_COLORS: Record<Prop3DPresetId, { primary: string; accent: string }> = {
  crate: { primary: "#B47B46", accent: "#475569" },
  crystal: { primary: "#38BDF8", accent: "#A855F7" },
  tree: { primary: "#22C55E", accent: "#78350F" },
  spaceship: { primary: "#E2E8F0", accent: "#38BDF8" },
  tower: { primary: "#64748B", accent: "#FBBF24" },
  coin: { primary: "#FBBF24", accent: "#FEF08A" },
};

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeHex(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? "";
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) return `#${trimmed.toUpperCase()}`;
  return fallback;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToLinearRgba(hex: string): [number, number, number, number] {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [
    Number(srgbToLinear(r).toFixed(4)),
    Number(srgbToLinear(g).toFixed(4)),
    Number(srgbToLinear(b).toFixed(4)),
    1,
  ];
}

function addTriangle(g: MeshGroupBuilder, a: Vec3, b: Vec3, c: Vec3): void {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;

  const baseIdx = g.positions.length / 3;
  g.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  g.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  g.indices.push(baseIdx, baseIdx + 1, baseIdx + 2);
}

function addQuad(g: MeshGroupBuilder, a: Vec3, b: Vec3, c: Vec3, d: Vec3): void {
  addTriangle(g, a, b, c);
  addTriangle(g, a, c, d);
}

function addBox(
  g: MeshGroupBuilder,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const z0 = cz - hz;
  const z1 = cz + hz;
  // +Z front
  addQuad(g, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  // -Z back
  addQuad(g, [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]);
  // +X right
  addQuad(g, [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]);
  // -X left
  addQuad(g, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
  // +Y top
  addQuad(g, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]);
  // -Y bottom
  addQuad(g, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
}

function addPrism(
  g: MeshGroupBuilder,
  cx: number,
  yBottom: number,
  cz: number,
  height: number,
  radiusBottom: number,
  radiusTop: number,
  sides: number,
  yawOffset = 0,
): void {
  const yTop = yBottom + height;
  const bottomRing: Vec3[] = [];
  const topRing: Vec3[] = [];
  for (let i = 0; i < sides; i++) {
    const a = yawOffset + (i / sides) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    bottomRing.push([cx + ca * radiusBottom, yBottom, cz + sa * radiusBottom]);
    topRing.push([cx + ca * radiusTop, yTop, cz + sa * radiusTop]);
  }
  const bottomCenter: Vec3 = [cx, yBottom, cz];
  const topCenter: Vec3 = [cx, yTop, cz];

  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    const b0 = bottomRing[i]!;
    const b1 = bottomRing[next]!;
    const t0 = topRing[i]!;
    const t1 = topRing[next]!;
    if (radiusTop <= 1e-5) {
      addTriangle(g, b1, b0, topCenter);
    } else if (radiusBottom <= 1e-5) {
      addTriangle(g, bottomCenter, t0, t1);
    } else {
      addQuad(g, b1, b0, t0, t1);
    }
    if (radiusBottom > 1e-5) {
      addTriangle(g, bottomCenter, b0, b1);
    }
    if (radiusTop > 1e-5) {
      addTriangle(g, topCenter, t1, t0);
    }
  }
}

function rotatePoint(p: Vec3, rx: number, ry: number, rz: number): Vec3 {
  let [x, y, z] = p;
  if (rx !== 0) {
    const c = Math.cos(rx);
    const s = Math.sin(rx);
    [y, z] = [y * c - z * s, y * s + z * c];
  }
  if (ry !== 0) {
    const c = Math.cos(ry);
    const s = Math.sin(ry);
    [x, z] = [x * c + z * s, -x * s + z * c];
  }
  if (rz !== 0) {
    const c = Math.cos(rz);
    const s = Math.sin(rz);
    [x, y] = [x * c - y * s, x * s + y * c];
  }
  return [x, y, z];
}

function addCrystalShard(
  g: MeshGroupBuilder,
  origin: Vec3,
  radius: number,
  height: number,
  sides: number,
  rx: number,
  ry: number,
  rz: number,
): void {
  const midY = height * 0.62;
  const base: Vec3 = [0, 0, 0];
  const tip: Vec3 = [0, height, 0];
  const ring: Vec3[] = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    ring.push([Math.cos(a) * radius, midY, Math.sin(a) * radius]);
  }
  const xform = (v: Vec3): Vec3 => {
    const r = rotatePoint(v, rx, ry, rz);
    return [r[0] + origin[0], r[1] + origin[1], r[2] + origin[2]];
  };
  const bWorld = xform(base);
  const tWorld = xform(tip);
  const rWorld = ring.map(xform);
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    addTriangle(g, bWorld, rWorld[i]!, rWorld[next]!);
    addTriangle(g, rWorld[next]!, rWorld[i]!, tWorld);
  }
}

function addWedgeWing(
  g: MeshGroupBuilder,
  side: -1 | 1,
  rootX: number,
  tipX: number,
  y: number,
  zFront: number,
  zBack: number,
  thickness: number,
): void {
  const h = thickness / 2;
  const rFrontTop: Vec3 = [rootX * side, y + h, zFront];
  const rBackTop: Vec3 = [rootX * side, y + h, zBack];
  const tipTop: Vec3 = [tipX * side, y + h * 0.5, zBack + 0.15];
  const rFrontBot: Vec3 = [rootX * side, y - h, zFront];
  const rBackBot: Vec3 = [rootX * side, y - h, zBack];
  const tipBot: Vec3 = [tipX * side, y - h * 0.5, zBack + 0.15];
  if (side > 0) {
    addTriangle(g, rFrontTop, rBackTop, tipTop);
    addTriangle(g, rFrontBot, tipBot, rBackBot);
    addQuad(g, rFrontBot, rFrontTop, tipTop, tipBot);
    addQuad(g, tipBot, tipTop, rBackTop, rBackBot);
  } else {
    addTriangle(g, rFrontTop, tipTop, rBackTop);
    addTriangle(g, rFrontBot, rBackBot, tipBot);
    addQuad(g, rFrontTop, rFrontBot, tipBot, tipTop);
    addQuad(g, tipTop, tipBot, rBackBot, rBackTop);
  }
}

function buildPropGroups(
  preset: Prop3DPresetId,
  primaryHex: string,
  accentHex: string,
  seed: number,
): MeshGroupBuilder[] {
  const rng = mulberry32(seed);
  const pCol = hexToLinearRgba(primaryHex);
  const aCol = hexToLinearRgba(accentHex);

  const primary: MeshGroupBuilder = {
    materialName: `${preset}-primary`,
    baseColorFactor: pCol,
    metallicFactor: preset === "coin" ? 0.85 : preset === "spaceship" ? 0.35 : 0.12,
    roughnessFactor: preset === "crystal" ? 0.18 : preset === "coin" ? 0.25 : 0.65,
    ...(preset === "crystal"
      ? { emissiveFactor: [pCol[0] * 0.28, pCol[1] * 0.28, pCol[2] * 0.28] as [number, number, number] }
      : {}),
    positions: [],
    normals: [],
    indices: [],
  };

  const accent: MeshGroupBuilder = {
    materialName: `${preset}-accent`,
    baseColorFactor: aCol,
    metallicFactor: preset === "crate" ? 0.55 : preset === "coin" ? 0.9 : 0.2,
    roughnessFactor: preset === "crystal" || preset === "spaceship" || preset === "tower" ? 0.2 : 0.72,
    ...(preset === "crystal" || preset === "spaceship" || preset === "tower"
      ? { emissiveFactor: [aCol[0] * 0.38, aCol[1] * 0.38, aCol[2] * 0.38] as [number, number, number] }
      : {}),
    positions: [],
    normals: [],
    indices: [],
  };

  if (preset === "crate") {
    addBox(primary, 0, 0.55, 0, 1.0, 1.0, 1.0);
    // Reinforced corner posts & top/bottom metal bands
    const band = 1.08;
    addBox(accent, 0, 0.1, 0, band, 0.14, band);
    addBox(accent, 0, 1.0, 0, band, 0.14, band);
    for (const sx of [-0.48, 0.48]) {
      for (const sz of [-0.48, 0.48]) {
        addBox(accent, sx, 0.55, sz, 0.14, 1.04, 0.14);
      }
    }
    // Lid center latch
    addBox(accent, 0, 1.09, 0, 0.28, 0.08, 0.28);
  } else if (preset === "crystal") {
    const mainH = 1.65 + rng() * 0.25;
    addCrystalShard(primary, [0, 0, 0], 0.38, mainH, 6, 0, rng() * Math.PI, 0);
    addCrystalShard(accent, [-0.34, 0, 0.18], 0.24, mainH * 0.68, 5, 0.24, 0.4, 0.34);
    addCrystalShard(primary, [0.32, 0, -0.14], 0.22, mainH * 0.58, 5, -0.22, 1.1, -0.32);
    addCrystalShard(accent, [0.06, 0, 0.35], 0.18, mainH * 0.46, 5, 0.36, 0.2, -0.1);
  } else if (preset === "tree") {
    // Trunk (accent = wood brown)
    addPrism(accent, 0, 0, 0, 0.72, 0.2, 0.15, 6);
    // 3 stacked low-poly pine tiers (primary = foliage green)
    const jitter = (rng() - 0.5) * 0.08;
    addPrism(primary, 0, 0.55, 0, 0.75, 0.78 + jitter, 0.02, 7, 0.1);
    addPrism(primary, 0, 1.02, 0, 0.68, 0.62, 0.02, 7, 0.45);
    addPrism(primary, 0, 1.46, 0, 0.58, 0.42, 0.0, 7, 0.8);
  } else if (preset === "spaceship") {
    // Sleek central fuselage + nose cone along -Z / +Z
    addBox(primary, 0, 0.4, 0.05, 0.56, 0.34, 1.35);
    // Pointed nose pyramid
    const noseTip: Vec3 = [0, 0.38, -1.25];
    const nTL: Vec3 = [-0.28, 0.57, -0.62];
    const nTR: Vec3 = [0.28, 0.57, -0.62];
    const nBL: Vec3 = [-0.28, 0.23, -0.62];
    const nBR: Vec3 = [0.28, 0.23, -0.62];
    addTriangle(primary, nTL, nTR, noseTip);
    addTriangle(primary, nTR, nBR, noseTip);
    addTriangle(primary, nBR, nBL, noseTip);
    addTriangle(primary, nBL, nTL, noseTip);
    // Swept delta wings
    addWedgeWing(primary, 1, 0.26, 1.22, 0.36, -0.35, 0.55, 0.1);
    addWedgeWing(primary, -1, 0.26, 1.22, 0.36, -0.35, 0.55, 0.1);
    // Glowing cockpit & twin engine thrusters
    addBox(accent, 0, 0.62, -0.15, 0.34, 0.2, 0.54);
    addBox(accent, -0.18, 0.38, 0.78, 0.18, 0.18, 0.2);
    addBox(accent, 0.18, 0.38, 0.78, 0.18, 0.18, 0.2);
    // Vertical dorsal fin
    addBox(accent, 0, 0.68, 0.48, 0.08, 0.32, 0.38);
  } else if (preset === "tower") {
    // Stone base plinth + tapered octagonal shaft + parapet
    addPrism(primary, 0, 0, 0, 0.32, 0.72, 0.64, 8);
    addPrism(primary, 0, 0.32, 0, 1.25, 0.52, 0.42, 8);
    addPrism(primary, 0, 1.57, 0, 0.24, 0.58, 0.62, 8);
    // 4 parapet battlements
    for (const [bx, bz] of [[-0.4, -0.4], [0.4, -0.4], [-0.4, 0.4], [0.4, 0.4]] as const) {
      addBox(primary, bx, 1.93, bz, 0.2, 0.24, 0.2);
    }
    // Glowing beacon crystal atop tower
    addCrystalShard(accent, [0, 1.85, 0], 0.22, 0.62, 6, 0, 0.3, 0);
  } else if (preset === "coin") {
    // Vertical standing faceted coin (rotated in X-Y plane, centered at y=0.65)
    const sides = 14;
    const outerR = 0.62;
    const innerR = 0.42;
    const halfT = 0.1;
    const cy = 0.65;
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * Math.PI * 2;
      const a1 = ((i + 1) / sides) * Math.PI * 2;
      const x0 = Math.cos(a0) * outerR;
      const y0 = cy + Math.sin(a0) * outerR;
      const x1 = Math.cos(a1) * outerR;
      const y1 = cy + Math.sin(a1) * outerR;
      // Outer rim
      addQuad(primary, [x0, y0, halfT], [x0, y0, -halfT], [x1, y1, -halfT], [x1, y1, halfT]);
      // Front & back faces
      addTriangle(primary, [0, cy, halfT], [x0, y0, halfT], [x1, y1, halfT]);
      addTriangle(primary, [0, cy, -halfT], [x1, y1, -halfT], [x0, y0, -halfT]);
    }
    // Raised center emblem diamond on both faces
    const eZ = halfT + 0.035;
    const top: Vec3 = [0, cy + innerR * 0.85, eZ];
    const right: Vec3 = [innerR * 0.6, cy, eZ];
    const bot: Vec3 = [0, cy - innerR * 0.85, eZ];
    const left: Vec3 = [-innerR * 0.6, cy, eZ];
    addQuad(accent, left, bot, right, top);
    addQuad(
      accent,
      [-innerR * 0.6, cy, -eZ],
      [0, cy + innerR * 0.85, -eZ],
      [innerR * 0.6, cy, -eZ],
      [0, cy - innerR * 0.85, -eZ],
    );
  }

  return [primary, accent].filter((g) => g.indices.length > 0);
}

function packGlbFromGroups(name: string, groups: MeshGroupBuilder[], scale: number): Buffer {
  const binChunks: Buffer[] = [];
  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const materials: Array<Record<string, unknown>> = [];
  const primitives: Array<Record<string, unknown>> = [];

  let byteOffset = 0;

  const appendAlignedBuffer = (raw: Buffer, target?: number): number => {
    const viewIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: raw.byteLength,
      ...(target !== undefined ? { target } : {}),
    });
    binChunks.push(raw);
    byteOffset += raw.byteLength;
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) {
      binChunks.push(Buffer.alloc(pad, 0));
      byteOffset += pad;
    }
    return viewIndex;
  };

  for (const g of groups) {
    const vertCount = g.positions.length / 3;
    const posBuf = Buffer.alloc(vertCount * 3 * 4);
    const normBuf = Buffer.alloc(vertCount * 3 * 4);
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (let i = 0; i < vertCount; i++) {
      const px = Math.fround(g.positions[i * 3]! * scale);
      const py = Math.fround(g.positions[i * 3 + 1]! * scale);
      const pz = Math.fround(g.positions[i * 3 + 2]! * scale);
      posBuf.writeFloatLE(px, i * 12);
      posBuf.writeFloatLE(py, i * 12 + 4);
      posBuf.writeFloatLE(pz, i * 12 + 8);
      if (px < min[0]) min[0] = px;
      if (py < min[1]) min[1] = py;
      if (pz < min[2]) min[2] = pz;
      if (px > max[0]) max[0] = px;
      if (py > max[1]) max[1] = py;
      if (pz > max[2]) max[2] = pz;

      normBuf.writeFloatLE(g.normals[i * 3]!, i * 12);
      normBuf.writeFloatLE(g.normals[i * 3 + 1]!, i * 12 + 4);
      normBuf.writeFloatLE(g.normals[i * 3 + 2]!, i * 12 + 8);
    }

    const idxBuf = Buffer.alloc(g.indices.length * 2);
    for (let i = 0; i < g.indices.length; i++) {
      idxBuf.writeUInt16LE(g.indices[i]!, i * 2);
    }

    const posView = appendAlignedBuffer(posBuf, 34962);
    const normView = appendAlignedBuffer(normBuf, 34962);
    const idxView = appendAlignedBuffer(idxBuf, 34963);

    const posAcc = accessors.length;
    accessors.push({
      bufferView: posView,
      componentType: 5126,
      count: vertCount,
      type: "VEC3",
      min,
      max,
    });

    const normAcc = accessors.length;
    accessors.push({
      bufferView: normView,
      componentType: 5126,
      count: vertCount,
      type: "VEC3",
    });

    const idxAcc = accessors.length;
    accessors.push({
      bufferView: idxView,
      componentType: 5123,
      count: g.indices.length,
      type: "SCALAR",
    });

    const matIdx = materials.length;
    materials.push({
      name: g.materialName,
      pbrMetallicRoughness: {
        baseColorFactor: g.baseColorFactor,
        metallicFactor: g.metallicFactor,
        roughnessFactor: g.roughnessFactor,
      },
      ...(g.emissiveFactor ? { emissiveFactor: g.emissiveFactor } : {}),
    });

    primitives.push({
      attributes: {
        POSITION: posAcc,
        NORMAL: normAcc,
      },
      indices: idxAcc,
      material: matIdx,
      mode: 4,
    });
  }

  const binChunk = Buffer.concat(binChunks);
  const gltf = {
    asset: {
      version: "2.0",
      generator: "Press Make Procedural 3D Workshop",
    },
    scene: 0,
    scenes: [{ name: `${name}-scene`, nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [{ name, primitives }],
    materials,
    buffers: [{ byteLength: binChunk.byteLength }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunk = jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + binChunk.byteLength;
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION_2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonChunk.byteLength, 12);
  out.writeUInt32LE(CHUNK_TYPE_JSON, 16);
  jsonChunk.copy(out, 20);
  const binOff = 20 + jsonChunk.byteLength;
  out.writeUInt32LE(binChunk.byteLength, binOff);
  out.writeUInt32LE(CHUNK_TYPE_BIN, binOff + 4);
  binChunk.copy(out, binOff + 8);
  return out;
}

/**
 * Pure-Node procedural low-poly glTF 2.0 `.glb` prop generator (zero native deps,
 * zero external URIs, immediately verified via `inspectGlbBuffer`).
 */
export function generateProceduralGlbBuffer(opts: Procedural3DPropOptions): Procedural3DPropResult {
  if (!PROP_3D_PRESETS.includes(opts.preset)) {
    throw new Error(`Unsupported 3D prop preset "${String(opts.preset)}"`);
  }
  const defaults = DEFAULT_COLORS[opts.preset];
  const primaryHex = normalizeHex(opts.primaryHex, defaults.primary);
  const accentHex = normalizeHex(opts.accentHex, defaults.accent);
  const scale = Math.max(0.2, Math.min(10, Number.isFinite(opts.scale) ? opts.scale! : 1));
  const seed = Number.isSafeInteger(opts.seed) ? Math.max(0, Math.min(1_000_000, opts.seed!)) : 42;

  const groups = buildPropGroups(opts.preset, primaryHex, accentHex, seed);
  const glbBuffer = packGlbFromGroups(`prop-${opts.preset}`, groups, scale);
  const report = inspectGlbBuffer(glbBuffer);
  return {
    glbBuffer,
    report,
    preset: opts.preset,
    primaryHex,
    accentHex,
    scale,
    seed,
    bytes: glbBuffer.byteLength,
  };
}
