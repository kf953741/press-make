/**
 * Zero-dependency pure-TypeScript glTF 2.0 binary (.glb) parser & interactive
 * Canvas2D perspective 3D turntable viewer for Press Make Workbench.
 * - Zero WebGL context/driver crash risk in Electron modals
 * - 100% CSP-safe & offline
 * - Strictly bounds-checked and unit-testable directly in Node/Vitest
 */

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION_2 = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"
const MAX_GLB_VIEWER_BYTES = 8 * 1024 * 1024;
const MAX_GLB_DATA_URL_CHARS = 4 * Math.ceil(MAX_GLB_VIEWER_BYTES / 3) + 64;
const MAX_GLB_VIEWER_JSON_BYTES = 1024 * 1024;
const DEFAULT_MAX_TRIANGLES = 12_000;
const MAX_NODE_DEPTH = 32;
const MAX_NODE_VISITS = 2_048;
const MAX_PRIMITIVE_VISITS = 8_192;
const MAX_TRANSFORMED_VERTICES = 120_000;
const MAX_PROCESSED_INDICES = 120_000;
const MAX_PROCESSED_TRIANGLES = 36_000;

export class GlbViewerBudgetError extends Error {
  constructor(readonly resource: string, readonly limit: number) {
    super(`GLB viewer budget exceeded: ${resource} (limit ${limit})`);
    this.name = "GlbViewerBudgetError";
  }
}

function checkBudget(resource: string, count: number, limit: number): void {
  if (count > limit) throw new GlbViewerBudgetError(resource, limit);
}

export type Vec3 = [number, number, number];
type Mat4 = Float64Array; // 16 entries, column-major (glTF convention)

export interface ParsedGlbTriangle {
  a: Vec3;
  b: Vec3;
  c: Vec3;
  normal: Vec3;
  colorRgb: [number, number, number];
  emissiveRgb: [number, number, number];
}

export interface ParsedGlbViewerScene {
  triangles: ParsedGlbTriangle[];
  totalTriangles: number;
  truncated: boolean;
  meshCount: number;
  materialCount: number;
  bounds: {
    min: Vec3;
    max: Vec3;
    size: Vec3;
    center: Vec3;
    radius: number;
  };
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function validIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < length;
}

interface SceneNode {
  spec: Record<string, unknown>;
  children: number[];
  mesh: number | undefined;
}

interface AccessorLayout {
  offset: number;
  stride: number;
  count: number;
  itemBytes: number;
}

interface MeshGeometry {
  primitives: Array<{
    positions: AccessorLayout;
    indices: AccessorLayout | null;
    triangleCount: number;
    material: number | undefined;
  }>;
  vertexCount: number;
  indexCount: number;
  triangleCount: number;
}

function validateHierarchy(root: Record<string, unknown>, meshCount: number): {
  nodes: SceneNode[];
  roots: number[];
} {
  const rawNodes = asArray(root.nodes);
  const scenes = asArray(root.scenes);
  checkBudget("nodes", rawNodes.length, MAX_NODE_VISITS);
  checkBudget("scenes", scenes.length, MAX_NODE_VISITS);
  const parents = new Int32Array(rawNodes.length).fill(-1);
  let links = 0;
  const nodes = rawNodes.map((raw, i): SceneNode => {
    const spec = asRecord(raw);
    if (!spec || (spec.children !== undefined && !Array.isArray(spec.children))) {
      throw new Error(`Invalid glTF node ${i}`);
    }
    const kids = asArray(spec.children);
    links += kids.length;
    checkBudget("node links", links, MAX_NODE_VISITS);
    const children = kids.map((child) => {
      if (!validIndex(child, rawNodes.length) || child === i || parents[child] !== -1) {
        throw new Error(`Invalid glTF hierarchy at node ${i}: invalid child or multiple parents`);
      }
      parents[child] = i;
      return child;
    });
    const mesh = spec.mesh;
    if (mesh !== undefined && !validIndex(mesh, meshCount)) {
      throw new Error(`Invalid glTF mesh reference at node ${i}`);
    }
    return { spec, children, mesh };
  });

  const forestRoots: number[] = [];
  for (let i = 0; i < parents.length; i++) {
    if (parents[i] === -1) forestRoots.push(i);
  }
  let visits = 0;
  const validateDepth = (index: number, depth: number) => {
    checkBudget("node depth", depth, MAX_NODE_DEPTH);
    visits++;
    for (const child of nodes[index]!.children) validateDepth(child, depth + 1);
  };
  for (const index of forestRoots) validateDepth(index, 1);
  if (visits !== nodes.length) throw new Error("Invalid glTF hierarchy: node cycle");

  if (root.scene !== undefined && !validIndex(root.scene, scenes.length)) {
    throw new Error("Invalid glTF active scene reference");
  }
  const activeScene = root.scene ?? 0;
  let sceneLinks = 0;
  let roots = forestRoots;
  for (const [i, raw] of scenes.entries()) {
    const scene = asRecord(raw);
    if (!scene || (scene.nodes !== undefined && !Array.isArray(scene.nodes))) {
      throw new Error(`Invalid glTF scene ${i}`);
    }
    const sceneNodes = asArray(scene.nodes);
    sceneLinks += sceneNodes.length;
    checkBudget("scene root references", sceneLinks, MAX_NODE_VISITS);
    const seen = new Set<number>();
    for (const index of sceneNodes) {
      if (!validIndex(index, nodes.length) || parents[index] !== -1 || seen.has(index)) {
        throw new Error(`Invalid glTF scene ${i}: invalid or repeated root node`);
      }
      seen.add(index);
    }
    if (i === activeScene) roots = [...seen];
  }
  return { nodes, roots };
}

function linearToSrgbByte(c: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(c) ? c : 0));
  const srgb = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

function identityMat4(): Mat4 {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mulMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[row]! * b0 +
        a[4 + row]! * b1 +
        a[8 + row]! * b2 +
        a[12 + row]! * b3;
    }
  }
  return out;
}

function nodeLocalMatrix(node: Record<string, unknown>): Mat4 {
  const rawMat = asArray(node.matrix);
  if (rawMat.length === 16 && rawMat.every((n) => typeof n === "number" && Number.isFinite(n))) {
    return Float64Array.from(rawMat as number[]);
  }
  const t = asArray(node.translation);
  const r = asArray(node.rotation);
  const s = asArray(node.scale);

  const tx = typeof t[0] === "number" && Number.isFinite(t[0]) ? t[0] : 0;
  const ty = typeof t[1] === "number" && Number.isFinite(t[1]) ? t[1] : 0;
  const tz = typeof t[2] === "number" && Number.isFinite(t[2]) ? t[2] : 0;

  let qx = typeof r[0] === "number" && Number.isFinite(r[0]) ? r[0] : 0;
  let qy = typeof r[1] === "number" && Number.isFinite(r[1]) ? r[1] : 0;
  let qz = typeof r[2] === "number" && Number.isFinite(r[2]) ? r[2] : 0;
  let qw = typeof r[3] === "number" && Number.isFinite(r[3]) ? r[3] : 1;
  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-8) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  } else {
    qx = 0;
    qy = 0;
    qz = 0;
    qw = 1;
  }

  const sx = typeof s[0] === "number" && Number.isFinite(s[0]) ? s[0] : 1;
  const sy = typeof s[1] === "number" && Number.isFinite(s[1]) ? s[1] : 1;
  const sz = typeof s[2] === "number" && Number.isFinite(s[2]) ? s[2] : 1;

  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  const out = new Float64Array(16);
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = tx;
  out[13] = ty;
  out[14] = tz;
  out[15] = 1;
  return out;
}

function transformPoint(m: Mat4, p: Vec3): Vec3 {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
  ];
}

function faceNormal(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Decodes a `data:model/gltf-binary;base64,...` (or octet-stream) data URL into bytes.
 * Works identically in Electron renderer (`atob`) and Node/Vitest (`Buffer`).
 */
export function decodeGlbDataUrl(dataUrl: string): Uint8Array {
  checkBudget("data URL characters", dataUrl.length, MAX_GLB_DATA_URL_CHARS);
  const m = /^data:(?:model\/gltf-binary|application\/octet-stream);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    dataUrl.trim(),
  );
  if (!m) {
    throw new Error("Invalid GLB data URL");
  }
  const b64 = m[1]!.replace(/\s+/g, "");
  if (b64.length === 0) throw new Error("Empty GLB payload");
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  checkBudget("GLB bytes", Math.floor(b64.length * 3 / 4) - padding, MAX_GLB_VIEWER_BYTES);
  if (typeof globalThis.atob === "function") {
    const bin = globalThis.atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  throw new Error("No base64 decoder available");
}

/**
 * Parses a self-contained glTF 2.0 binary (.glb) buffer into world-space triangles,
 * material colors, and bounding sphere for interactive 3D turntable preview.
 */
export function parseGlbTrianglesForViewer(
  bytes: Uint8Array,
  opts?: { maxTriangles?: number },
): ParsedGlbViewerScene {
  const requestedMax = opts?.maxTriangles ?? DEFAULT_MAX_TRIANGLES;
  const maxTriangles = Number.isFinite(requestedMax)
    ? Math.max(1, Math.min(MAX_PROCESSED_TRIANGLES, Math.floor(requestedMax)))
    : DEFAULT_MAX_TRIANGLES;
  if (bytes.byteLength < 28) {
    throw new Error("GLB file is too small");
  }
  checkBudget("GLB bytes", bytes.byteLength, MAX_GLB_VIEWER_BYTES);

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  const totalLen = dv.getUint32(8, true);
  if (magic !== GLB_MAGIC || version !== GLB_VERSION_2) {
    throw new Error("Invalid glTF 2.0 binary header");
  }
  if (totalLen < 28 || totalLen > bytes.byteLength) {
    throw new Error("Truncated GLB container length");
  }

  let jsonBytes: Uint8Array | null = null;
  let binBytes: Uint8Array | null = null;
  let offset = 12;
  let chunkIndex = 0;
  while (offset < totalLen) {
    if (totalLen - offset < 8) throw new Error("Truncated GLB chunk header");
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    if (chunkLen % 4 !== 0 || chunkLen > totalLen - offset - 8) {
      throw new Error("Invalid GLB chunk bounds");
    }
    const slice = bytes.subarray(offset + 8, offset + 8 + chunkLen);
    if (chunkIndex === 0) {
      if (chunkType !== CHUNK_TYPE_JSON) throw new Error("GLB first chunk must be JSON");
      checkBudget("JSON chunk bytes", chunkLen, MAX_GLB_VIEWER_JSON_BYTES);
      jsonBytes = slice;
    } else if (chunkType === CHUNK_TYPE_BIN && chunkIndex === 1) {
      binBytes = slice;
    }
    offset += 8 + chunkLen;
    chunkIndex++;
    if (chunkIndex > 32) throw new Error("Too many GLB chunks");
  }
  if (!jsonBytes) throw new Error("Missing glTF JSON chunk");
  if (!binBytes) throw new Error("GLB contains no embedded binary geometry chunk");

  const rootText = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
  const root = asRecord(JSON.parse(rootText));
  if (!root) throw new Error("Invalid glTF JSON root");
  const asset = asRecord(root.asset);
  if (asset?.version !== "2.0") throw new Error("Unsupported glTF version");

  const bufferViews = asArray(root.bufferViews);
  const accessors = asArray(root.accessors);
  const materials = asArray(root.materials);
  const meshes = asArray(root.meshes);
  const { nodes, roots } = validateHierarchy(root, meshes.length);
  const binLength = binBytes.byteLength;
  const binDv = new DataView(binBytes.buffer, binBytes.byteOffset, binBytes.byteLength);

  const layout = (acc: Record<string, unknown>, itemBytes: number): AccessorLayout | null => {
    const { count, bufferView, byteOffset: accessorOffset = 0, sparse } = acc;
    if (sparse !== undefined || !validIndex(count, binLength + 1) || count === 0 ||
        !validIndex(bufferView, bufferViews.length)) return null;
    const bv = asRecord(bufferViews[bufferView]);
    if (!bv || (bv.buffer !== undefined && bv.buffer !== 0)) return null;
    const { byteOffset: bufferOffset = 0, byteLength, byteStride: stride = itemBytes } = bv;
    if (!validIndex(bufferOffset, binLength + 1) || !validIndex(byteLength, binLength + 1) ||
        !validIndex(accessorOffset, byteLength) || !validIndex(stride, binLength + 1) ||
        stride < itemBytes || bufferOffset + byteLength > binLength ||
        accessorOffset + (count - 1) * stride + itemBytes > byteLength) return null;
    return { offset: bufferOffset + accessorOffset, count, stride, itemBytes };
  };

  const geometryByMesh = new Map<number, MeshGeometry>();
  const instances: Array<{ geometry: MeshGeometry; worldMat: Mat4 }> = [];
  let primitiveVisits = 0;
  let vertexCount = 0;
  let indexCount = 0;
  let totalTriangles = 0;
  const queueMesh = (meshIndex: number, worldMat: Mat4) => {
    const definitions = asArray(asRecord(meshes[meshIndex])?.primitives);
    primitiveVisits += definitions.length;
    checkBudget("mesh primitives", primitiveVisits, MAX_PRIMITIVE_VISITS);
    let geometry = geometryByMesh.get(meshIndex);
    if (!geometry) {
      geometry = { primitives: [], vertexCount: 0, indexCount: 0, triangleCount: 0 };
      for (const definition of definitions) {
        const prim = asRecord(definition);
        if (!prim || (prim.mode ?? 4) !== 4) continue;
        const positionIndex = asRecord(prim.attributes)?.POSITION;
        const position = validIndex(positionIndex, accessors.length) ? asRecord(accessors[positionIndex]) : undefined;
        if (position?.componentType !== 5126 || position.type !== "VEC3") continue;
        const positions = layout(position, 12);
        if (!positions) continue;
        let indices: AccessorLayout | null = null;
        if (prim.indices !== undefined) {
          const acc = validIndex(prim.indices, accessors.length) ? asRecord(accessors[prim.indices]) : undefined;
          if (acc?.type !== "SCALAR") continue;
          const bytes = acc.componentType === 5121 ? 1 : acc.componentType === 5123 ? 2 : acc.componentType === 5125 ? 4 : 0;
          if (bytes === 0) continue;
          indices = layout(acc, bytes);
          if (!indices) continue;
        }
        const elements = indices?.count ?? positions.count;
        if (elements < 3 || elements % 3 !== 0) continue;
        const triangleCount = elements / 3;
        const material = validIndex(prim.material, materials.length) ? prim.material : undefined;
        geometry.primitives.push({ positions, indices, triangleCount, material });
        geometry.vertexCount += positions.count;
        geometry.indexCount += indices?.count ?? 0;
        geometry.triangleCount += triangleCount;
      }
      geometryByMesh.set(meshIndex, geometry);
    }
    // Count every mesh instance even when they share binary accessors. No vertex
    // or index data is read until all geometry has passed the aggregate budget.
    vertexCount += geometry.vertexCount;
    indexCount += geometry.indexCount;
    totalTriangles += geometry.triangleCount;
    checkBudget("transformed vertices", vertexCount, MAX_TRANSFORMED_VERTICES);
    checkBudget("decoded indices", indexCount, MAX_PROCESSED_INDICES);
    checkBudget("processed triangles", totalTriangles, MAX_PROCESSED_TRIANGLES);
    instances.push({ geometry, worldMat });
  };

  const visit = (index: number, parentMat: Mat4) => {
    const node = nodes[index]!;
    const worldMat = mulMat4(parentMat, nodeLocalMatrix(node.spec));
    if (node.mesh !== undefined) queueMesh(node.mesh, worldMat);
    for (const child of node.children) visit(child, worldMat);
  };
  const identity = identityMat4();
  if (nodes.length === 0) {
    checkBudget("mesh instances", meshes.length, MAX_NODE_VISITS);
    for (let i = 0; i < meshes.length; i++) queueMesh(i, identity);
  } else {
    for (const index of roots) visit(index, identity);
  }

  const resolveMaterialColors = (
    matIdx: number | undefined,
  ): { colorRgb: [number, number, number]; emissiveRgb: [number, number, number] } => {
    const mat = matIdx !== undefined ? asRecord(materials[matIdx]) : undefined;
    const pbr = asRecord(mat?.pbrMetallicRoughness);
    const bcf = asArray(pbr?.baseColorFactor);
    const colorRgb: [number, number, number] =
      bcf.length >= 3 && bcf.slice(0, 3).every((n) => typeof n === "number")
        ? [
            linearToSrgbByte(bcf[0] as number),
            linearToSrgbByte(bcf[1] as number),
            linearToSrgbByte(bcf[2] as number),
          ]
        : [194, 206, 224];
    const em = asArray(mat?.emissiveFactor);
    const emissiveRgb: [number, number, number] =
      em.length >= 3 && em.slice(0, 3).every((n) => typeof n === "number")
        ? [
            linearToSrgbByte(em[0] as number),
            linearToSrgbByte(em[1] as number),
            linearToSrgbByte(em[2] as number),
          ]
        : [0, 0, 0];
    return { colorRgb, emissiveRgb };
  };

  const triangles: ParsedGlbTriangle[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const includePoint = (p: Vec3) => {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  };

  for (const { geometry, worldMat } of instances) {
    for (const { positions, indices, triangleCount, material } of geometry.primitives) {
      const transformed: Vec3[] = new Array(positions.count);
      for (let i = 0; i < positions.count; i++) {
        const offset = positions.offset + i * positions.stride;
        const point = transformPoint(worldMat, [
          binDv.getFloat32(offset, true),
          binDv.getFloat32(offset + 4, true),
          binDv.getFloat32(offset + 8, true),
        ]);
        if (!point.every(Number.isFinite)) throw new Error("GLB contains a non-finite transformed vertex");
        transformed[i] = point;
      }
      const vertexAt = (i: number): Vec3 => {
        if (!indices) return transformed[i]!;
        const offset = indices.offset + i * indices.stride;
        const index = indices.itemBytes === 1 ? binDv.getUint8(offset)
          : indices.itemBytes === 2 ? binDv.getUint16(offset, true) : binDv.getUint32(offset, true);
        const vertex = transformed[index];
        if (!vertex) throw new Error("GLB triangle index is out of bounds");
        return vertex;
      };
      const { colorRgb, emissiveRgb } = resolveMaterialColors(material);
      for (let t = 0; t < triangleCount; t++) {
        const a = vertexAt(t * 3);
        const b = vertexAt(t * 3 + 1);
        const c = vertexAt(t * 3 + 2);
        includePoint(a);
        includePoint(b);
        includePoint(c);
        if (triangles.length < maxTriangles) {
          triangles.push({
            a,
            b,
            c,
            normal: faceNormal(a, b, c),
            colorRgb,
            emissiveRgb,
          });
        }
      }
    }
  }

  if (triangles.length === 0 || !Number.isFinite(minX)) {
    throw new Error("GLB contains no renderable triangle geometry");
  }

  const size: Vec3 = [maxX - minX, maxY - minY, maxZ - minZ];
  const center: Vec3 = [minX + size[0] * 0.5, minY + size[1] * 0.5, minZ + size[2] * 0.5];
  const radius = Math.max(0.05, Math.hypot(size[0], size[1], size[2]) * 0.5);
  if (!Number.isFinite(radius)) throw new Error("GLB contains non-finite bounds");

  return {
    triangles,
    totalTriangles,
    truncated: triangles.length < totalTriangles,
    meshCount: meshes.length,
    materialCount: materials.length,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size,
      center,
      radius,
    },
  };
}

export interface GlbTurntableViewerCallbacks {
  onSceneLoaded?: (scene: ParsedGlbViewerScene) => void;
  onError?: (error: Error) => void;
}

/**
 * Interactive Canvas2D 3D Turntable Viewer with pointer orbit, wheel zoom,
 * auto-spin, wireframe overlay, studio ground grid, and deterministic cleanup.
 */
export class GlbTurntableViewer {
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: GlbTurntableViewerCallbacks;
  private scene: ParsedGlbViewerScene | null = null;
  private yaw = -0.65;
  private pitch = 0.42;
  private distance = 2.85;
  private autoSpin = true;
  private wireframe = false;
  private dragging = false;
  private activePointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private rafId: number | null = null;
  private lastFrameTs = 0;
  private disposed = false;

  private readonly onPointerDown = (ev: PointerEvent) => {
    if (this.disposed || !this.scene) return;
    this.dragging = true;
    this.activePointerId = ev.pointerId;
    this.lastPointerX = ev.clientX;
    this.lastPointerY = ev.clientY;
    try {
      this.canvas.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
  };

  private readonly onPointerMove = (ev: PointerEvent) => {
    if (!this.dragging || ev.pointerId !== this.activePointerId) return;
    const dx = ev.clientX - this.lastPointerX;
    const dy = ev.clientY - this.lastPointerY;
    this.lastPointerX = ev.clientX;
    this.lastPointerY = ev.clientY;
    this.yaw += dx * 0.011;
    this.pitch = Math.max(-1.32, Math.min(1.32, this.pitch + dy * 0.009));
    this.renderFrame();
  };

  private readonly onPointerUp = (ev: PointerEvent) => {
    if (ev.pointerId !== this.activePointerId) return;
    this.dragging = false;
    this.activePointerId = null;
    try {
      if (this.canvas.hasPointerCapture(ev.pointerId)) {
        this.canvas.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore release errors.
    }
  };

  private readonly onWheel = (ev: WheelEvent) => {
    if (this.disposed || !this.scene) return;
    ev.preventDefault();
    const factor = ev.deltaY > 0 ? 1.09 : 0.92;
    this.distance = Math.max(1.45, Math.min(6.2, this.distance * factor));
    this.renderFrame();
  };

  constructor(canvas: HTMLCanvasElement, callbacks: GlbTurntableViewerCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
  }

  loadGlbDataUrl(dataUrl: string): ParsedGlbViewerScene | null {
    try {
      const bytes = decodeGlbDataUrl(dataUrl);
      return this.loadGlbBytes(bytes);
    } catch (err) {
      this.clear();
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  loadGlbBytes(bytes: Uint8Array): ParsedGlbViewerScene | null {
    if (this.disposed) return null;
    try {
      const parsed = parseGlbTrianglesForViewer(bytes);
      this.scene = parsed;
      this.resetView();
      this.callbacks.onSceneLoaded?.(parsed);
      this.ensureLoop();
      this.renderFrame();
      return parsed;
    } catch (err) {
      this.clear();
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  setAutoSpin(enabled: boolean): void {
    this.autoSpin = enabled;
    if (enabled && this.scene) {
      this.ensureLoop();
    } else if (!enabled && this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  getAutoSpin(): boolean {
    return this.autoSpin;
  }

  setWireframe(enabled: boolean): void {
    this.wireframe = enabled;
    this.renderFrame();
  }

  getWireframe(): boolean {
    return this.wireframe;
  }

  resetView(): void {
    this.yaw = -0.65;
    this.pitch = 0.42;
    this.distance = 2.85;
    this.renderFrame();
  }

  clear(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.scene = null;
    this.dragging = false;
    this.activePointerId = null;
    const ctx = this.canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerUp);
    this.canvas.removeEventListener("wheel", this.onWheel);
  }

  private ensureLoop(): void {
    if (this.disposed || !this.autoSpin || !this.scene || this.rafId !== null) return;
    this.lastFrameTs = performance.now();
    const tick = (now: number) => {
      this.rafId = null;
      if (this.disposed || !this.scene) return;
      const dt = Math.min(0.08, Math.max(0, (now - this.lastFrameTs) / 1000));
      this.lastFrameTs = now;
      if (this.autoSpin && !this.dragging) {
        this.yaw += dt * 0.62;
        this.renderFrame();
      }
      if (this.autoSpin) {
        this.rafId = requestAnimationFrame(tick);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  renderFrame(): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const cssW = this.canvas.clientWidth || this.canvas.width || 480;
    const cssH = this.canvas.clientHeight || this.canvas.height || 360;
    const dpr = Math.min(2, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Studio radial backdrop
    const bg = ctx.createRadialGradient(cssW * 0.5, cssH * 0.42, 20, cssW * 0.5, cssH * 0.5, Math.max(cssW, cssH) * 0.72);
    bg.addColorStop(0, "#1c2436");
    bg.addColorStop(1, "#0d111a");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssW, cssH);

    const scene = this.scene;
    if (!scene) {
      ctx.restore();
      return;
    }

    const { center, radius, min } = scene.bounds;
    const normScale = 1 / radius;
    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);
    const fov = Math.min(cssW, cssH) * 0.92;
    const cx = cssW * 0.5;
    const cy = cssH * 0.52;
    const camDist = this.distance;

    const toCam = (p: Vec3): Vec3 => {
      const lx = (p[0] - center[0]) * normScale;
      const ly = (p[1] - center[1]) * normScale;
      const lz = (p[2] - center[2]) * normScale;
      const rx = lx * cosY + lz * sinY;
      const rz = -lx * sinY + lz * cosY;
      const py = ly * cosP - rz * sinP;
      const pz = ly * sinP + rz * cosP;
      return [rx, py, pz + camDist];
    };

    const project = (c: Vec3): [number, number] => {
      const z = Math.max(0.18, c[2]);
      return [cx + (c[0] * fov) / z, cy - (c[1] * fov) / z];
    };

    // Subtle 3D turntable ground grid beneath model minY
    const floorY = min[1] - 0.02 * radius;
    const gridHalf = radius * 1.45;
    const gridSteps = 6;
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -gridSteps; i <= gridSteps; i++) {
      const t = (i / gridSteps) * gridHalf;
      const xA = toCam([center[0] - gridHalf, floorY, center[2] + t]);
      const xB = toCam([center[0] + gridHalf, floorY, center[2] + t]);
      if (xA[2] > 0.2 && xB[2] > 0.2) {
        const pA = project(xA);
        const pB = project(xB);
        ctx.moveTo(pA[0], pA[1]);
        ctx.lineTo(pB[0], pB[1]);
      }
      const zA = toCam([center[0] + t, floorY, center[2] - gridHalf]);
      const zB = toCam([center[0] + t, floorY, center[2] + gridHalf]);
      if (zA[2] > 0.2 && zB[2] > 0.2) {
        const pA = project(zA);
        const pB = project(zB);
        ctx.moveTo(pA[0], pA[1]);
        ctx.lineTo(pB[0], pB[1]);
      }
    }
    ctx.stroke();

    // Key & rim directional lights in camera space
    const keyL: Vec3 = [0.46, 0.72, -0.52];
    const rimL: Vec3 = [-0.55, 0.25, 0.79];

    const drawList: Array<{
      depth: number;
      pa: [number, number];
      pb: [number, number];
      pc: [number, number];
      fill: string;
    }> = [];

    for (const tri of scene.triangles) {
      const ca = toCam(tri.a);
      const cb = toCam(tri.b);
      const cc = toCam(tri.c);
      if (ca[2] <= 0.2 && cb[2] <= 0.2 && cc[2] <= 0.2) continue;
      const depth = (ca[2] + cb[2] + cc[2]) / 3;

      // Rotate normal to camera space
      const n = tri.normal;
      const rnx = n[0] * cosY + n[2] * sinY;
      const rnz = -n[0] * sinY + n[2] * cosY;
      const pny = n[1] * cosP - rnz * sinP;
      const pnz = n[1] * sinP + rnz * cosP;

      const ndl = Math.max(0, rnx * keyL[0] + pny * keyL[1] + pnz * keyL[2]);
      const backNdl = Math.max(0, -(rnx * keyL[0] + pny * keyL[1] + pnz * keyL[2])) * 0.35;
      const rim = Math.max(0, rnx * rimL[0] + pny * rimL[1] + pnz * rimL[2]) * 0.22;
      const light = 0.28 + Math.max(ndl, backNdl) * 0.74 + rim;

      const r = Math.min(255, Math.round(tri.colorRgb[0] * light + tri.emissiveRgb[0] * 0.85));
      const g = Math.min(255, Math.round(tri.colorRgb[1] * light + tri.emissiveRgb[1] * 0.85));
      const b = Math.min(255, Math.round(tri.colorRgb[2] * light + tri.emissiveRgb[2] * 0.85));

      drawList.push({
        depth,
        pa: project(ca),
        pb: project(cb),
        pc: project(cc),
        fill: `rgb(${r},${g},${b})`,
      });
    }

    // Painter's algorithm (far to near)
    drawList.sort((u, v) => v.depth - u.depth);

    ctx.lineJoin = "round";
    for (const item of drawList) {
      ctx.beginPath();
      ctx.moveTo(item.pa[0], item.pa[1]);
      ctx.lineTo(item.pb[0], item.pb[1]);
      ctx.lineTo(item.pc[0], item.pc[1]);
      ctx.closePath();
      if (this.wireframe) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
        ctx.fill();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.78)";
        ctx.lineWidth = 0.85;
        ctx.stroke();
      } else {
        ctx.fillStyle = item.fill;
        ctx.fill();
        ctx.strokeStyle = item.fill;
        ctx.lineWidth = 0.55;
        ctx.stroke();
      }
    }

    ctx.restore();
  }
}
