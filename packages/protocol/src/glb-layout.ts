export const GLB_MAGIC = 0x46546c67;
export const GLB_VERSION_2 = 2;
export const CHUNK_TYPE_JSON = 0x4e4f534a;
export const CHUNK_TYPE_BIN = 0x004e4942;
const MAX_GLB_JSON_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_GLB_CHUNKS = 32;

/** Reads the container layout without loading the binary geometry payload. */
export function* readGlbLayout(header: Buffer, size: number, signal?: AbortSignal): Generator<number, {
  jsonBytes: number;
  binBytes?: number;
}, Buffer> {
  if (header.length < 12 || size < 20) throw new Error("GLB truncated: expected at least 20 bytes");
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
    if (chunkHeader.length < 8) throw new Error("GLB trailing truncated chunk header");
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

export function parseGlbDocumentJson(json: Buffer): Record<string, unknown> {
  try {
    if (json.includes(0)) throw new Error("JSON chunk contains NUL bytes; GLB padding must use spaces");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(json);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("glTF JSON root must be an object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Invalid glTF JSON chunk: ${err instanceof Error ? err.message : String(err)}`);
  }
}
