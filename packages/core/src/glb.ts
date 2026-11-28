import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { resolveWorkspacePath } from "./sandbox.js";

const GLB_MAGIC = 0x46546c67; // "glTF" little-endian
const GLB_VERSION_2 = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"
const MAX_GLB_JSON_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_GLB_FILE_BYTES = 256 * 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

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

function parseGlbJsonChunk(
  jsonText: string,
  fileBytes: number,
  jsonChunkBytes: number,
  binChunkBytes: number,
): GlbInspectionReport {
  let root: Record<string, unknown>;
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("glTF JSON root must be an object");
    }
    root = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Invalid glTF JSON chunk: ${err instanceof Error ? err.message : String(err)}`);
  }

  const asset = asRecord(root.asset);
  const assetVersion = typeof asset?.version === "string" ? asset.version : "";
  if (!assetVersion.startsWith("2.")) {
    throw new Error(`Unsupported glTF asset.version "${assetVersion || "missing"}" (expected 2.x)`);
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
  const accessors = asArray(root.accessors).map((a) => asRecord(a));
  const buffers = asArray(root.buffers);
  const images = asArray(root.images);

  const externalUris: string[] = [];
  for (const item of [...buffers, ...images]) {
    const rec = asRecord(item);
    const uri = typeof rec?.uri === "string" ? rec.uri.trim() : "";
    if (uri && !uri.toLowerCase().startsWith("data:")) {
      externalUris.push(uri);
    }
  }

  let primitiveCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const rawMesh of meshes) {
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

      if (isFiniteVec3(posAcc?.min) && isFiniteVec3(posAcc?.max)) {
        minX = Math.min(minX, posAcc.min[0]);
        minY = Math.min(minY, posAcc.min[1]);
        minZ = Math.min(minZ, posAcc.min[2]);
        maxX = Math.max(maxX, posAcc.max[0]);
        maxY = Math.max(maxY, posAcc.max[1]);
        maxZ = Math.max(maxZ, posAcc.max[2]);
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

  return {
    valid: true,
    version: GLB_VERSION_2,
    fileBytes,
    jsonChunkBytes,
    binChunkBytes,
    ...(generator ? { generator } : {}),
    sceneCount: scenes.length,
    nodeCount: nodes.length,
    meshCount: meshes.length,
    primitiveCount,
    materialCount: materials.length,
    textureCount: textures.length,
    animationCount: animations.length,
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

/**
 * Pure-Node glTF 2.0 binary (`.glb`) buffer validator & metadata extractor.
 */
export function inspectGlbBuffer(raw: Uint8Array): GlbInspectionReport {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.byteLength < 20) {
    throw new Error(`GLB truncated: expected at least 20 bytes, got ${buf.byteLength}`);
  }
  const magic = buf.readUInt32LE(0);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic header (expected "glTF", got 0x${magic.toString(16)})`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== GLB_VERSION_2) {
    throw new Error(`Unsupported GLB version ${version} (expected 2)`);
  }
  const declaredLen = buf.readUInt32LE(8);
  if (declaredLen !== buf.byteLength) {
    throw new Error(`GLB header length mismatch: header=${declaredLen}, actual=${buf.byteLength}`);
  }

  const jsonChunkLen = buf.readUInt32LE(12);
  const jsonChunkType = buf.readUInt32LE(16);
  if (jsonChunkType !== CHUNK_TYPE_JSON) {
    throw new Error("GLB first chunk must be JSON (0x4E4F534A)");
  }
  if (jsonChunkLen === 0 || jsonChunkLen > MAX_GLB_JSON_CHUNK_BYTES || jsonChunkLen % 4 !== 0) {
    throw new Error(`Invalid GLB JSON chunk length: ${jsonChunkLen}`);
  }
  let offset = 20 + jsonChunkLen;
  if (offset > buf.byteLength) {
    throw new Error("GLB JSON chunk extends past end of file");
  }
  const jsonText = buf.subarray(20, offset).toString("utf8").replace(/\0+$/, "").trim();

  let binChunkBytes = 0;
  let seenBin = false;
  while (offset < buf.byteLength) {
    if (offset + 8 > buf.byteLength) {
      throw new Error("GLB trailing truncated chunk header");
    }
    const cLen = buf.readUInt32LE(offset);
    const cType = buf.readUInt32LE(offset + 4);
    if (cLen % 4 !== 0) {
      throw new Error(`GLB chunk at offset ${offset} is not 4-byte aligned (len=${cLen})`);
    }
    offset += 8;
    if (offset + cLen > buf.byteLength) {
      throw new Error(`GLB chunk at offset ${offset - 8} extends past end of file`);
    }
    if (cType === CHUNK_TYPE_BIN) {
      if (seenBin) throw new Error("GLB contains multiple BIN chunks");
      seenBin = true;
      binChunkBytes = cLen;
    }
    offset += cLen;
  }

  return parseGlbJsonChunk(jsonText, buf.byteLength, jsonChunkLen, binChunkBytes);
}

/**
 * Inspects a `.glb` file on disk using O(1) memory with respect to the BIN geometry buffer
 * (reads ONLY the 12-byte GLB header, chunk framing headers, and bounded JSON chunk!).
 */
export async function inspectGlbFile(
  filePath: string,
  opts?: { maxFileBytes?: number },
): Promise<GlbInspectionReport> {
  const maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_GLB_FILE_BYTES;
  const fh = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error("GLB target is not a regular file");
    }
    if (st.size < 20) {
      throw new Error(`GLB file too small (${st.size} bytes)`);
    }
    if (st.size > maxFileBytes) {
      throw new Error(`GLB file exceeds maximum supported size (${st.size} > ${maxFileBytes})`);
    }

    const readExact = async (pos: number, len: number): Promise<Buffer> => {
      const out = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const { bytesRead } = await fh.read(out, readTotal, len - readTotal, pos + readTotal);
        if (bytesRead === 0) throw new Error("Unexpected EOF while reading GLB file");
        readTotal += bytesRead;
      }
      return out;
    };

    const head = await readExact(0, 20);
    const magic = head.readUInt32LE(0);
    if (magic !== GLB_MAGIC) {
      throw new Error(`Invalid GLB magic header (expected "glTF", got 0x${magic.toString(16)})`);
    }
    const version = head.readUInt32LE(4);
    if (version !== GLB_VERSION_2) {
      throw new Error(`Unsupported GLB version ${version} (expected 2)`);
    }
    const declaredLen = head.readUInt32LE(8);
    if (declaredLen !== st.size) {
      throw new Error(`GLB header length mismatch: header=${declaredLen}, fileSize=${st.size}`);
    }

    const jsonChunkLen = head.readUInt32LE(12);
    const jsonChunkType = head.readUInt32LE(16);
    if (jsonChunkType !== CHUNK_TYPE_JSON) {
      throw new Error("GLB first chunk must be JSON (0x4E4F534A)");
    }
    if (jsonChunkLen === 0 || jsonChunkLen > MAX_GLB_JSON_CHUNK_BYTES || jsonChunkLen % 4 !== 0) {
      throw new Error(`Invalid GLB JSON chunk length: ${jsonChunkLen}`);
    }
    let offset = 20 + jsonChunkLen;
    if (offset > st.size) {
      throw new Error("GLB JSON chunk extends past end of file");
    }
    const jsonBuf = await readExact(20, jsonChunkLen);
    const jsonText = jsonBuf.toString("utf8").replace(/\0+$/, "").trim();

    let binChunkBytes = 0;
    let seenBin = false;
    while (offset < st.size) {
      if (offset + 8 > st.size) {
        throw new Error("GLB trailing truncated chunk header");
      }
      const ch = await readExact(offset, 8);
      const cLen = ch.readUInt32LE(0);
      const cType = ch.readUInt32LE(4);
      if (cLen % 4 !== 0) {
        throw new Error(`GLB chunk at offset ${offset} is not 4-byte aligned (len=${cLen})`);
      }
      offset += 8;
      if (offset + cLen > st.size) {
        throw new Error(`GLB chunk at offset ${offset - 8} extends past end of file`);
      }
      if (cType === CHUNK_TYPE_BIN) {
        if (seenBin) throw new Error("GLB contains multiple BIN chunks");
        seenBin = true;
        binChunkBytes = cLen;
      }
      offset += cLen;
    }

    return parseGlbJsonChunk(jsonText, st.size, jsonChunkLen, binChunkBytes);
  } finally {
    await fh.close();
  }
}

/**
 * Inspects a `.glb` inside a Press Make workspace with strict path & symlink containment.
 */
export async function inspectGlbInWorkspace(
  workspaceDir: string,
  relPath: string,
): Promise<GlbInspectionReport & { path: string }> {
  const fullPath = await resolveWorkspacePath(workspaceDir, relPath);
  const report = await inspectGlbFile(fullPath);
  return { path: relPath, ...report };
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

  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + binChunk.byteLength;
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION_2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonChunk.byteLength, 12);
  out.writeUInt32LE(CHUNK_TYPE_JSON, 16);
  jsonChunk.copy(out, 20);
  const binHeaderOffset = 20 + jsonChunk.byteLength;
  out.writeUInt32LE(binChunk.byteLength, binHeaderOffset);
  out.writeUInt32LE(CHUNK_TYPE_BIN, binHeaderOffset + 4);
  binChunk.copy(out, binHeaderOffset + 8);
  return out;
}
