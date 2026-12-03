import { probeImageBytes } from "./image-probe.js";
import { createAccessorReader } from "./gltf-accessors.js";
import { openVerifiedRegularFile, resolveWorkspacePath } from "./sandbox.js";

const GLB_MAGIC = 0x46546c67; // "glTF" little-endian
const GLB_VERSION_2 = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"
const MAX_GLB_JSON_CHUNK_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_GLB_FILE_BYTES = 256 * 1024 * 1024;
const MAX_GLB_CHUNKS = 32;

export interface GlbBounds {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

export interface GlbInspectionReport {
  valid: boolean;
  version: number;
  fileBytes: number;
  jsonChunkBytes: number;
  binChunkBytes: number;
  generator?: string;
  sceneCount: number;
  nodeCount: number;
  meshCount: number;
  primitiveCount: number;
  materialCount: number;
  textureCount: number;
  animationCount: number;
  skinCount: number;
  jointCount: number;
  jointNames: string[];
  hasSkinningAttributes: boolean;
  humanoidRigCoverage: number;
  pivotGrounded: boolean;
  heightMeters: number | null;
  vertexCount: number;
  triangleCount: number;
  selfContained: boolean;
  externalUris: string[];
  bounds: GlbBounds | null;
  warnings: string[];
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function isFiniteVec3(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length >= 3 &&
    typeof v[0] === "number" &&
    Number.isFinite(v[0]) &&
    typeof v[1] === "number" &&
    Number.isFinite(v[1]) &&
    typeof v[2] === "number" &&
    Number.isFinite(v[2])
  );
}

type Mat4 = number[];
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function nodeMatrix(node: Record<string, unknown>): Mat4 {
  function vector(value: unknown, defaults: number[]): number[] {
    if (value === undefined) return defaults;
    if (!Array.isArray(value) || value.length !== defaults.length || !value.every(Number.isFinite)) {
      throw new Error("Invalid glTF node transform");
    }
    return value;
  }
  if (node.matrix !== undefined) return vector(node.matrix, IDENTITY);
  const [x = 0, y = 0, z = 0, w = 1] = vector(node.rotation, [0, 0, 0, 1]);
  const [a = 1, b = 1, c = 1] = vector(node.scale, [1, 1, 1]);
  const t = vector(node.translation, [0, 0, 0]);
  return [
    a*(1-2*(y*y+z*z)), a*2*(x*y+w*z), a*2*(x*z-w*y), 0,
    b*2*(x*y-w*z), b*(1-2*(x*x+z*z)), b*2*(y*z+w*x), 0,
    c*2*(x*z+w*y), c*2*(y*z-w*x), c*(1-2*(x*x+y*y)), 0,
    ...t, 1,
  ];
}

function multiplyMatrices(parent: Mat4, local: Mat4): Mat4 {
  return local.map((_, i) => {
    const row = i % 4, col = i - row;
    return parent[row]! * local[col]! + parent[row+4]! * local[col+1]! +
      parent[row+8]! * local[col+2]! + parent[row+12]! * local[col+3]!;
  });
}

export function collectGltfSceneNodes(root: Record<string, unknown>) {
  const nodes = asArray(root.nodes);
  const scene = asRecord(asArray(root.scenes)[Number(root.scene ?? 0)]);
  const pending = asArray(scene?.nodes).map(index => ({ index, parentIndex: null as number | null }));
  const result = new Map<number, { node: Record<string, unknown>; matrix: Mat4; parentIndex: number | null }>();
  while (pending.length) {
    const { index, parentIndex } = pending.pop()!;
    if (typeof index !== "number" || result.has(index)) throw new Error("Invalid glTF scene hierarchy");
    const node = asRecord(nodes[index]);
    if (!node) throw new Error("Missing glTF scene node");
    const matrix = multiplyMatrices(parentIndex === null ? IDENTITY : result.get(parentIndex)!.matrix, nodeMatrix(node));
    result.set(index, { node, matrix, parentIndex });
    for (const child of asArray(node.children)) pending.push({ index: child, parentIndex: index });
  }
  return result;
}

export function transformGltfCoordinate(m: Mat4, x: number, y: number, z: number, axis: number): number {
  return m[axis]! * x + m[4+axis]! * y + m[8+axis]! * z + m[12+axis]!;
}

function parseDocument(json: Buffer): Record<string, unknown> {
  let root: Record<string, unknown>;
  try {
    if (json.includes(0)) throw new Error("JSON chunk contains NUL bytes; GLB padding must use spaces");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(json);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("glTF JSON root must be an object");
    }
    root = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Invalid glTF JSON chunk: ${err instanceof Error ? err.message : String(err)}`);
  }

  return root;
}

function parseGlbJsonChunk(
  json: Buffer,
  fileBytes: number,
  binChunkBytes: number | undefined,
  signal?: AbortSignal,
  binary?: Buffer,
  root = parseDocument(json),
): GlbInspectionReport {
  const asset = asRecord(root.asset);
  const assetVersion = typeof asset?.version === "string" ? asset.version : "";
  if (assetVersion !== "2.0" || (asset?.minVersion !== undefined && asset.minVersion !== "2.0")) {
    throw new Error(`Unsupported glTF asset version "${assetVersion || "missing"}" (expected 2.0)`);
  }
  const generator = typeof asset?.generator === "string" && asset.generator.trim()
    ? asset.generator.trim()
    : undefined;

  const scenes = asArray(root.scenes);
  const nodes = asArray(root.nodes);
  const meshes = asArray(root.meshes);
  const materials = asArray(root.materials);
  const textures = asArray(root.textures);
  const animations = asArray(root.animations);
  const skins = asArray(root.skins);
  const accessors = asArray(root.accessors).map((a) => asRecord(a));
  const buffers = optionalArray(root, "buffers");
  const views = optionalArray(root, "bufferViews");
  const images = optionalArray(root, "images");
  const externalUris: string[] = [];
  const resourceUri = (record: Record<string, unknown>, label: string): string | undefined => {
    if (record.uri === undefined) return undefined;
    if (typeof record.uri !== "string" || !record.uri.trim()) throw new Error(`Invalid ${label}.uri`);
    const uri = record.uri;
    if (!uri.startsWith("data:")) externalUris.push(uri);
    return uri;
  };

  const bufferSizes = buffers.map((item, index) => {
    signal?.throwIfAborted();
    const label = `glTF buffers[${index}]`;
    const buffer = asRecord(item);
    if (!buffer) throw new Error(`Invalid ${label}`);
    const size = nonnegativeInteger(buffer.byteLength, `${label}.byteLength`, 1);
    if (resourceUri(buffer, label) === undefined &&
        (index !== 0 || binChunkBytes === undefined || size > binChunkBytes || binChunkBytes - size > 3)) {
      throw new Error(`${label} does not match the embedded GLB BIN chunk`);
    }
    return size;
  });

  for (const [index, item] of views.entries()) {
    signal?.throwIfAborted();
    const label = `glTF bufferViews[${index}]`;
    const view = asRecord(item);
    if (!view) throw new Error(`Invalid ${label}`);
    const size = nonnegativeInteger(view.byteLength, `${label}.byteLength`, 1);
    const offset = nonnegativeInteger(view.byteOffset === undefined ? 0 : view.byteOffset, `${label}.byteOffset`);
    const bufferIndex = nonnegativeInteger(view.buffer, `${label}.buffer`);
    const bufferSize = bufferSizes[bufferIndex];
    if (bufferSize === undefined || size > bufferSize - offset) {
      throw new Error(`${label} exceeds the referenced buffer's byte length`);
    }
  }

  for (const [index, item] of images.entries()) {
    signal?.throwIfAborted();
    const image = asRecord(item);
    const label = `glTF images[${index}]`;
    if (!image) throw new Error(`Invalid ${label}`);
    if (resourceUri(image, label) === undefined) {
      const view = nonnegativeInteger(image.bufferView, `${label}.bufferView`);
      if (view >= views.length) throw new Error(`${label} references a missing bufferView`);
    }
  }

  let primitiveCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let hasSkinningAttributes = false;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const readAccessor = createAccessorReader(accessors, views, buffers, binary);
  function extendBounds(x: number, y: number, z: number): void {
    if (![x,y,z].every(Number.isFinite)) throw new Error("Non-finite glTF world position");
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  const transform = transformGltfCoordinate;

  const jointIndices = new Set<number>();
  let invalidSkin = false;
  const worlds = collectGltfSceneNodes(root);
  for (const { node, matrix } of worlds.values()) {
    if (node.mesh === undefined) continue;
    const rawMesh = meshes[Number(node.mesh)];
    const skin = asRecord(skins[Number(node.skin)]);
    const joints = asArray(skin?.joints);
    signal?.throwIfAborted();
    const mesh = asRecord(rawMesh);
    const prims = asArray(mesh?.primitives);
    for (const rawPrim of prims) {
      const prim = asRecord(rawPrim);
      if (!prim) continue;
      primitiveCount++;
      const attrs = asRecord(prim.attributes);
      const posIdx = typeof attrs?.POSITION === "number" ? attrs.POSITION : -1;
      const posAcc = posIdx >= 0 ? accessors[posIdx] : undefined;
      const posCount = typeof posAcc?.count === "number" && posAcc.count >= 0 ? Math.floor(posAcc.count) : 0;
      vertexCount += posCount;

      const positions = readAccessor(posIdx, "VEC3");
      if (node.skin !== undefined) {
        const inverseBind = readAccessor(skin?.inverseBindMatrices, "MAT4");
        const bindValid = skin?.inverseBindMatrices === undefined || (inverseBind && inverseBind.count >= joints.length &&
          accessors[Number(skin?.inverseBindMatrices)]?.componentType === 5126);
        const jointMatrices = joints.map((j, i) => {
          const world = typeof j === "number" ? worlds.get(j)?.matrix : undefined;
          if (!world || !bindValid) return;
          return inverseBind ? multiplyMatrices(world, IDENTITY.map((_, k) => inverseBind.read(i, k))) : world;
        });
        const influences = Object.keys(attrs ?? {}).filter(key => /^JOINTS_\d+$/.test(key)).map(key => {
          const j = attrs![key], w = attrs!["WEIGHTS_" + key.slice(7)];
          const jointsAcc = accessors[Number(j)], weightsAcc = accessors[Number(w)];
          if (!jointsAcc || !weightsAcc || ![5121,5123].includes(Number(jointsAcc.componentType)) || jointsAcc.normalized ||
              !(weightsAcc.componentType === 5126 || ([5121,5123].includes(Number(weightsAcc.componentType)) && weightsAcc.normalized === true))) return;
          const indices = readAccessor(j, "VEC4"), weights = readAccessor(w, "VEC4");
          return indices?.count === posCount && weights?.count === posCount ? { indices, weights } : undefined;
        });
        let usable = !!bindValid && !!positions && posCount > 0 && attrs?.JOINTS_0 !== undefined && influences.length > 0 &&
          influences.every(Boolean) && joints.length > 0 && jointMatrices.every(Boolean);
        for (let v = 0; usable && v < posCount; v++) {
          const x = positions!.read(v,0), y = positions!.read(v,1), z = positions!.read(v,2);
          let tx = 0, ty = 0, tz = 0, total = 0;
          for (const set of influences) for (let channel = 0; channel < 4; channel++) {
            const m = jointMatrices[set!.indices.read(v,channel)], w = set!.weights.read(v,channel);
            if (!m || !Number.isFinite(w) || w < 0) { usable = false; break; }
            if (w === 0) continue;
            total += w;
            tx += w * transform(m,x,y,z,0);
            ty += w * transform(m,x,y,z,1);
            tz += w * transform(m,x,y,z,2);
          }
          if (total > 0 && usable) extendBounds(tx/total, ty/total, tz/total);
          else usable = false;
        }
        if (usable) {
          hasSkinningAttributes = true;
          for (const j of joints) jointIndices.add(j as number);
        } else invalidSkin = true;
      } else if (posCount && isFiniteVec3(posAcc?.min) && isFiniteVec3(posAcc?.max)) {
        if (positions && [1,2,4,6,8,9].some(i => Math.abs(matrix[i]!) > 1e-9)) {
          for (let v=0; v<posCount; v++) {
            const x=positions.read(v,0), y=positions.read(v,1), z=positions.read(v,2);
            extendBounds(transform(matrix,x,y,z,0), transform(matrix,x,y,z,1), transform(matrix,x,y,z,2));
          }
        } else {
          for (const x of [posAcc.min[0], posAcc.max[0]]) for (const y of [posAcc.min[1], posAcc.max[1]]) {
            for (const z of [posAcc.min[2], posAcc.max[2]]) {
              extendBounds(transform(matrix,x,y,z,0), transform(matrix,x,y,z,1), transform(matrix,x,y,z,2));
            }
          }
        }
      }

      const mode = typeof prim.mode === "number" ? prim.mode : 4; // 4 = TRIANGLES
      const idxAccIdx = typeof prim.indices === "number" ? prim.indices : -1;
      const idxAcc = idxAccIdx >= 0 ? accessors[idxAccIdx] : undefined;
      const elemCount =
        typeof idxAcc?.count === "number" && idxAcc.count >= 0 ? Math.floor(idxAcc.count) : posCount;

      if (mode === 4) {
        triangleCount += Math.floor(elemCount / 3);
      } else if (mode === 5 || mode === 6) {
        triangleCount += Math.max(0, elemCount - 2);
      }
    }
  }

  const bounds: GlbBounds | null =
    Number.isFinite(minX) && Number.isFinite(maxX)
      ? {
          min: [Number(minX.toFixed(4)), Number(minY.toFixed(4)), Number(minZ.toFixed(4))],
          max: [Number(maxX.toFixed(4)), Number(maxY.toFixed(4)), Number(maxZ.toFixed(4))],
          size: [
            Number((maxX - minX).toFixed(4)),
            Number((maxY - minY).toFixed(4)),
            Number((maxZ - minZ).toFixed(4)),
          ],
        }
      : null;

  const warnings: string[] = [];
  if (externalUris.length > 0) {
    warnings.push(`GLB references ${externalUris.length} external URI(s); re-export self-contained GLB for offline games.`);
  }
  if (meshCountIsEmpty(meshes.length, primitiveCount)) {
    warnings.push("GLB contains zero renderable mesh primitives.");
  }
  if (triangleCount > 100_000) {
    warnings.push(`High polygon count (${triangleCount.toLocaleString()} triangles) may reduce mobile WebGL framerate.`);
  }
  if (fileBytes > 32 * 1024 * 1024) {
    warnings.push(`Large GLB asset (${(fileBytes / (1024 * 1024)).toFixed(1)} MiB); consider Draco/texture compression.`);
  }

  const jointNames: string[] = [];
  for (const idx of jointIndices) {
    const node = asRecord(nodes[idx]);
    const name = typeof node?.name === "string" && node.name.trim() ? node.name.trim() : `joint_${idx}`;
    jointNames.push(name);
  }
  const CORE_HUMANOID_TOKENS = [
    ["hips", "hip", "pelvis"],
    ["spine", "chest"],
    ["head"],
    ["upperarm_l", "arm_upperl", "leftarm", "arm_l"],
    ["lowerarm_l", "arm_lowerl", "leftforearm", "forearm_l"],
    ["upperarm_r", "arm_upperr", "rightarm", "arm_r"],
    ["lowerarm_r", "arm_lowerr", "rightforearm", "forearm_r"],
    ["thigh_l", "leg_upperl", "leftupleg", "upleg_l"],
    ["calf_l", "leg_lowerl", "leftleg", "shin_l"],
    ["foot_l", "footl", "leftfoot"],
    ["thigh_r", "leg_upperr", "rightupleg", "upleg_r"],
    ["calf_r", "leg_lowerr", "rightleg", "shin_r"],
    ["foot_r", "footr", "rightfoot"],
  ];
  const lowerJoints = jointNames.map((n) => n.toLowerCase().replace(/[^a-z0-9_]/g, ""));
  let matchedCore = 0;
  for (const group of CORE_HUMANOID_TOKENS) {
    if (lowerJoints.some((jn) => group.some((tok) => jn.includes(tok)))) {
      matchedCore++;
    }
  }
  const humanoidRigCoverage = Number((matchedCore / CORE_HUMANOID_TOKENS.length).toFixed(3));
  const heightMeters = bounds ? Number(bounds.size[1].toFixed(4)) : null;
  const pivotGrounded = Boolean(bounds && Math.abs(bounds.min[1]) <= 0.12);

  return {
    valid: true,
    version: GLB_VERSION_2,
    fileBytes,
    jsonChunkBytes: json.length,
    binChunkBytes: binChunkBytes ?? 0,
    ...(generator ? { generator } : {}),
    sceneCount: scenes.length,
    nodeCount: nodes.length,
    meshCount: meshes.length,
    primitiveCount,
    materialCount: materials.length,
    textureCount: textures.length,
    animationCount: animations.length,
    skinCount: skins.length,
    jointCount: jointIndices.size,
    jointNames,
    hasSkinningAttributes: hasSkinningAttributes && !invalidSkin,
    humanoidRigCoverage,
    pivotGrounded,
    heightMeters,
    vertexCount,
    triangleCount,
    selfContained: externalUris.length === 0,
    externalUris,
    bounds,
    warnings,
  };
}

function meshCountIsEmpty(meshCount: number, primitiveCount: number): boolean {
  return meshCount === 0 || primitiveCount === 0;
}

function optionalArray(root: Record<string, unknown>, key: string): unknown[] {
  if (root[key] !== undefined && !Array.isArray(root[key])) {
    throw new Error(`glTF ${key} must be an array`);
  }
  return asArray(root[key]);
}

function nonnegativeInteger(value: unknown, label: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

interface GlbReadOptions {
  maxFileBytes?: number;
  signal?: AbortSignal;
}

function checkGlbSize(bytes: number, max = DEFAULT_MAX_GLB_FILE_BYTES): void {
  if (bytes < 20) throw new Error(`GLB truncated: expected at least 20 bytes, got ${bytes}`);
  if (bytes > max) throw new Error(`GLB file exceeds maximum supported size (${bytes} > ${max})`);
}

/** Shared layout validation for the in-memory and random-access readers. */
function* readGlbLayout(header: Buffer, size: number, signal?: AbortSignal): Generator<number, {
  jsonBytes: number;
  binBytes?: number;
}, Buffer> {
  const magic = header.readUInt32LE(0);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic header (expected "glTF", got 0x${magic.toString(16)})`);
  }
  const version = header.readUInt32LE(4);
  if (version !== GLB_VERSION_2) throw new Error(`Unsupported GLB version ${version} (expected 2)`);
  const declared = header.readUInt32LE(8);
  if (declared !== size) throw new Error(`GLB header length mismatch: header=${declared}, actual=${size}`);

  let offset = 12;
  let jsonBytes = 0;
  let binBytes: number | undefined;
  for (let chunk = 0; offset < size; chunk++) {
    signal?.throwIfAborted();
    if (chunk >= MAX_GLB_CHUNKS) throw new Error(`GLB exceeds ${MAX_GLB_CHUNKS} chunks`);
    if (size - offset < 8) throw new Error("GLB trailing truncated chunk header");
    const chunkHeader: Buffer = yield offset;
    const length = chunkHeader.readUInt32LE(0);
    const type = chunkHeader.readUInt32LE(4);
    if (length % 4 !== 0) throw new Error(`GLB chunk at offset ${offset} is not 4-byte aligned`);
    if (length > size - offset - 8) throw new Error(`GLB chunk at offset ${offset} extends past end of file`);
    if (chunk === 0) {
      if (type !== CHUNK_TYPE_JSON) throw new Error("GLB first chunk must be JSON (0x4E4F534A)");
      if (length === 0 || length > MAX_GLB_JSON_CHUNK_BYTES) throw new Error("Invalid GLB JSON chunk length");
      jsonBytes = length;
    } else if (type === CHUNK_TYPE_JSON) {
      throw new Error("GLB contains multiple JSON chunks");
    } else if (type === CHUNK_TYPE_BIN) {
      if (chunk !== 1) throw new Error("GLB BIN chunk must be the second chunk");
      binBytes = length;
    }
    offset += 8 + length;
  }
  return { jsonBytes, ...(binBytes === undefined ? {} : { binBytes }) };
}

/** Pure-Node glTF 2.0 binary validator and metadata extractor. */
export function inspectGlbBuffer(raw: Uint8Array, opts?: GlbReadOptions): GlbInspectionReport {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  checkGlbSize(buf.length, opts?.maxFileBytes);
  const layout = readGlbLayout(buf.subarray(0, 12), buf.length, signal);
  let step = layout.next();
  while (!step.done) step = layout.next(buf.subarray(step.value, step.value + 8));
  const { jsonBytes, binBytes } = step.value;
  return parseGlbJsonChunk(buf.subarray(20, 20 + jsonBytes), buf.length, binBytes, signal,
    binBytes ? buf.subarray(28 + jsonBytes, 28 + jsonBytes + binBytes) : undefined);
}

/** Reads supported embedded texture sizes from validated self-contained GLB bytes. */
export function inspectEmbeddedGlbTextures(bytes: Buffer): readonly { width: number; height: number }[] {
  const layout = readGlbLayout(bytes.subarray(0, 12), bytes.length);
  let chunk = layout.next();
  while (!chunk.done) chunk = layout.next(bytes.subarray(chunk.value, chunk.value + 8));
  const { jsonBytes, binBytes } = chunk.value;
  const doc = parseDocument(bytes.subarray(20, 20 + jsonBytes));
  const views = asArray(doc.bufferViews);
  const binStart = 28 + jsonBytes;
  return asArray(doc.images).map((value, i) => {
    const img = asRecord(value);
    const view = typeof img?.bufferView === "number" ? asRecord(views[img.bufferView]) : undefined;
    const start = view?.byteOffset ?? 0;
    const len = view?.byteLength;
    if (img?.uri !== undefined || !view || view.buffer !== 0 || typeof start !== "number" ||
        !Number.isSafeInteger(start) || start < 0 || typeof len !== "number" || !Number.isSafeInteger(len) ||
        len <= 0 || !binBytes || start + len > binBytes) {
      throw new Error(`Texture ${i + 1} must be an embedded GLB image before local resizing`);
    }
    try {
      const { width, height } = probeImageBytes(bytes.subarray(binStart + start, binStart + start + len));
      return { width, height };
    } catch {
      throw new Error(`Texture ${i + 1} must be a supported PNG, JPEG or WebP image before local resizing`);
    }
  });
}

/** Geometry-only inspections need only the chunk headers and bounded JSON metadata. */
export async function inspectGlbFile(filePath: string, opts?: GlbReadOptions): Promise<GlbInspectionReport> {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const fh = await openVerifiedRegularFile(filePath);
  try {
    const before = await fh.stat();
    checkGlbSize(before.size, opts?.maxFileBytes);
    const readExact = async (pos: number, len: number): Promise<Buffer> => {
      const out = Buffer.allocUnsafe(len);
      let total = 0;
      while (total < len) {
        signal?.throwIfAborted();
        const { bytesRead } = await fh.read(out, total, Math.min(64 * 1024, len - total), pos + total);
        if (bytesRead === 0) throw new Error("Unexpected EOF while reading GLB file");
        total += bytesRead;
      }
      return out;
    };
    const layout = readGlbLayout(await readExact(0, 12), before.size, signal);
    let step = layout.next();
    while (!step.done) step = layout.next(await readExact(step.value, 8));
    const { jsonBytes, binBytes } = step.value;
    const json = await readExact(20, jsonBytes);
    const doc = parseDocument(json);
    const needsVertexData = asArray(doc.skins).length > 0 || asArray(doc.nodes).some(item => {
      const node = asRecord(item);
      return node?.rotation !== undefined || node?.matrix !== undefined;
    });
    const binary = binBytes && needsVertexData ? await readExact(28 + jsonBytes, binBytes) : undefined;
    const after = await fh.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error("GLB file changed during inspection");
    }
    signal?.throwIfAborted();
    return parseGlbJsonChunk(json, before.size, binBytes, signal, binary, doc);
  } finally {
    await fh.close();
  }
}

/** Inspects a GLB under the same workspace path checks as other asset reads. */
export async function inspectGlbInWorkspace(
  workspaceDir: string,
  relPath: string,
  opts?: GlbReadOptions,
): Promise<GlbInspectionReport & { path: string }> {
  opts?.signal?.throwIfAborted();
  const fullPath = await resolveWorkspacePath(workspaceDir, relPath);
  return { path: relPath, ...(await inspectGlbFile(fullPath, opts)) };
}

/**
 * Builds a minimal, spec-compliant glTF 2.0 binary `.glb` buffer (for deterministic fixtures & tests).
 */
export function buildMinimalValidGlb(opts?: {
  name?: string;
  triangles?: number;
  externalUri?: string;
  generator?: string;
}): Buffer {
  const triCount = Math.max(1, Math.floor(opts?.triangles ?? 1));
  const vertexCount = triCount * 3;
  const floatsPerVert = 3;
  const binRaw = Buffer.alloc(vertexCount * floatsPerVert * 4);
  // Write a simple unit triangle repeated so POSITION bounds are well-defined [0,0,0]..[1,1,0]
  for (let i = 0; i < triCount; i++) {
    const base = i * 9 * 4;
    binRaw.writeFloatLE(0, base);
    binRaw.writeFloatLE(0, base + 4);
    binRaw.writeFloatLE(0, base + 8);
    binRaw.writeFloatLE(1, base + 12);
    binRaw.writeFloatLE(0, base + 16);
    binRaw.writeFloatLE(0, base + 20);
    binRaw.writeFloatLE(0, base + 24);
    binRaw.writeFloatLE(1, base + 28);
    binRaw.writeFloatLE(0, base + 32);
  }
  const binPad = (4 - (binRaw.byteLength % 4)) % 4;
  const binChunk = binPad ? Buffer.concat([binRaw, Buffer.alloc(binPad, 0)]) : binRaw;

  const gltf: Record<string, unknown> = {
    asset: { version: "2.0", generator: opts?.generator ?? "Press Make Test GLB Builder" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: opts?.name ?? "Mesh", mesh: 0 }],
    meshes: [{ name: opts?.name ?? "Mesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    materials: [{ name: "Default" }],
    buffers: [
      {
        byteLength: binRaw.byteLength,
        ...(opts?.externalUri ? { uri: opts.externalUri } : {}),
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binRaw.byteLength }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertexCount,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunk = jsonPad ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLen = 12 + 8 + jsonChunk.byteLength + (opts?.externalUri ? 0 : 8 + binChunk.byteLength);
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION_2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonChunk.byteLength, 12);
  out.writeUInt32LE(CHUNK_TYPE_JSON, 16);
  jsonChunk.copy(out, 20);
  if (!opts?.externalUri) {
    const binHeaderOffset = 20 + jsonChunk.byteLength;
    out.writeUInt32LE(binChunk.byteLength, binHeaderOffset);
    out.writeUInt32LE(CHUNK_TYPE_BIN, binHeaderOffset + 4);
    binChunk.copy(out, binHeaderOffset + 8);
  }
  return out;
}
