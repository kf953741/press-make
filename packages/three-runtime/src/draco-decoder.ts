import * as THREE from "three";
import {
  boundDracoWasmMemory,
  forgetDracoBorrowedHandle,
  isBoundedDracoInput,
  MAX_DRACO_OUTPUT_BYTES,
  MAX_DRACO_TRIANGLES,
  MAX_DRACO_VERTICES,
  type DracoBorrowedHandle,
} from "./draco-wasm.js";

type DracoTypedArray =
  | Float32Array
  | Int8Array
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array;

type DracoTypedArrayConstructor =
  | Float32ArrayConstructor
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor;

const TYPED_ARRAY_CONSTRUCTORS: Readonly<Record<string, DracoTypedArrayConstructor>> = {
  Float32Array,
  Int8Array,
  Uint8Array,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
};

const DEFAULT_ATTRIBUTE_IDS: Readonly<Record<string, string>> = {
  position: "POSITION",
  normal: "NORMAL",
  color: "COLOR",
  uv: "TEX_COORD",
};

const DEFAULT_ATTRIBUTE_TYPES: Readonly<Record<string, string>> = {
  position: "Float32Array",
  normal: "Float32Array",
  color: "Float32Array",
  uv: "Float32Array",
};

interface DracoStatus extends DracoBorrowedHandle {
  ok(): boolean;
  error_msg(): string;
}

interface DracoPointAttribute extends DracoBorrowedHandle {
  num_components(): number;
  data_type(): number;
}

interface DracoPointCloud {
  readonly ptr: number;
  num_points(): number;
}

interface DracoMesh extends DracoPointCloud {
  num_faces(): number;
}

interface DracoDecoder {
  readonly ptr: number;
  GetEncodedGeometryType(data: Int8Array): number;
  DecodeArrayToMesh(data: Int8Array, byteLength: number, mesh: DracoMesh): DracoStatus;
  DecodeArrayToPointCloud(data: Int8Array, byteLength: number, pointCloud: DracoPointCloud): DracoStatus;
  GetAttributeId(geometry: DracoPointCloud, attributeType: number): number;
  GetAttribute(geometry: DracoPointCloud, attributeId: number): DracoPointAttribute;
  GetAttributeByUniqueId(geometry: DracoPointCloud, uniqueId: number): DracoPointAttribute;
  GetTrianglesUInt32Array(mesh: DracoMesh, byteLength: number, ptr: number): boolean;
  GetAttributeDataArrayForAllPoints(
    geometry: DracoPointCloud,
    attribute: DracoPointAttribute,
    dataType: number,
    byteLength: number,
    ptr: number,
  ): boolean;
}

export interface InlineDracoWasmModule {
  readonly TRIANGULAR_MESH: number;
  readonly POINT_CLOUD: number;
  readonly POSITION: number;
  readonly NORMAL: number;
  readonly COLOR: number;
  readonly TEX_COORD: number;
  readonly GENERIC: number;
  readonly DT_INT8: number;
  readonly DT_UINT8: number;
  readonly DT_INT16: number;
  readonly DT_UINT16: number;
  readonly DT_INT32: number;
  readonly DT_UINT32: number;
  readonly DT_FLOAT32: number;
  readonly HEAPU8: Uint8Array;
  readonly Decoder: new () => DracoDecoder;
  readonly Mesh: new () => DracoMesh;
  readonly PointCloud: new () => DracoPointCloud;
  _malloc(byteLength: number): number;
  _free(ptr: number): void;
  getCache?(type: object): Record<number, unknown>;
  destroy(obj: unknown): void;
}

type DracoModuleFactory = (config: {
  wasmBinary: ArrayBuffer;
  onModuleLoaded?: (draco: InlineDracoWasmModule) => void;
  onAbort?: (reason: unknown) => void;
}) => Promise<InlineDracoWasmModule> | InlineDracoWasmModule | void;

export interface InlineDracoTaskConfig {
  readonly attributeIDs?: Readonly<Record<string, number | string>> | null;
  readonly attributeTypes?: Readonly<Record<string, string>> | null;
  readonly useUniqueIDs?: boolean;
  readonly vertexColorSpace?: THREE.ColorSpace;
}

interface NodeProcessLike {
  readonly versions?: { readonly node?: string };
  readonly getBuiltinModule?: (id: string) => unknown;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function extractDracoFactory(candidate: unknown): DracoModuleFactory | null {
  if (typeof candidate === "function") return candidate as DracoModuleFactory;
  if (!candidate || typeof candidate !== "object") return null;
  const rec = candidate as Record<string, unknown>;
  if (typeof rec.default === "function") return rec.default as DracoModuleFactory;
  if (typeof rec.DracoDecoderModule === "function") return rec.DracoDecoderModule as DracoModuleFactory;
  if (rec.default && typeof rec.default === "object") {
    const nested = rec.default as Record<string, unknown>;
    if (typeof nested.default === "function") return nested.default as DracoModuleFactory;
    if (typeof nested.DracoDecoderModule === "function") return nested.DracoDecoderModule as DracoModuleFactory;
  }
  return null;
}

function extractWasmBytes(candidate: unknown): Uint8Array | null {
  const value =
    candidate && typeof candidate === "object" && "default" in candidate
      ? (candidate as { default: unknown }).default
      : candidate;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function loadDracoAssetsInNode(): { factory: DracoModuleFactory; wasmBinary: ArrayBuffer } | null {
  const nodeProcess = (globalThis as { process?: NodeProcessLike }).process;
  if (!nodeProcess?.versions?.node || typeof nodeProcess.getBuiltinModule !== "function") {
    return null;
  }
  try {
    const modBuiltin = nodeProcess.getBuiltinModule("node:module") as {
      createRequire?: (filename: string) => { resolve: (specifier: string) => string };
    } | null;
    const fsBuiltin = nodeProcess.getBuiltinModule("node:fs") as {
      readFileSync?: (filePath: string, encoding?: "utf8") => string | Uint8Array;
    } | null;
    const vmBuiltin = nodeProcess.getBuiltinModule("node:vm") as {
      runInThisContext?: (code: string, options?: { filename?: string }) => unknown;
    } | null;
    if (
      typeof modBuiltin?.createRequire !== "function" ||
      typeof fsBuiltin?.readFileSync !== "function" ||
      typeof vmBuiltin?.runInThisContext !== "function"
    ) {
      return null;
    }

    const req = modBuiltin.createRequire(import.meta.url);
    const wrapperPath = req.resolve("three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js");
    const wasmPath = req.resolve("three/examples/jsm/libs/draco/gltf/draco_decoder.wasm");
    const wrapperSource = fsBuiltin.readFileSync(wrapperPath, "utf8");
    const rawWasm = fsBuiltin.readFileSync(wasmPath);
    if (typeof wrapperSource !== "string" || !(rawWasm instanceof Uint8Array)) {
      return null;
    }

    const evaluator = vmBuiltin.runInThisContext(
      `(function(module, exports, define, require, process, __filename, __dirname) {\n${wrapperSource}\nreturn typeof DracoDecoderModule === "function" ? DracoDecoderModule : (module.exports && (module.exports.default || module.exports));\n})`,
      { filename: wrapperPath },
    ) as (...args: unknown[]) => unknown;
    const modBox = { exports: {} as Record<string, unknown> };
    const factory = extractDracoFactory(
      evaluator(modBox, modBox.exports, undefined, undefined, undefined, undefined, undefined),
    );
    if (!factory) return null;

    return {
      factory,
      wasmBinary: toExactArrayBuffer(rawWasm),
    };
  } catch {
    return null;
  }
}

async function loadDracoAssets(): Promise<{ factory: DracoModuleFactory; wasmBinary: ArrayBuffer }> {
  const nodeAssets = loadDracoAssetsInNode();
  if (nodeAssets) return nodeAssets;

  let factory: DracoModuleFactory | null = null;
  let wasmBytes: Uint8Array | null = null;

  try {
    // @ts-expect-error — three@0.174 ships draco_wasm_wrapper.js without a .d.ts file; bundled via esbuild UMD->ESM plugin.
    const wrapperMod: unknown = await import("three/addons/libs/draco/gltf/draco_wasm_wrapper.js");
    factory = extractDracoFactory(wrapperMod);
  } catch {
    factory = null;
  }

  try {
    // @ts-expect-error — esbuild binary loader inlines draco_decoder.wasm as a Uint8Array default export.
    const wasmMod: unknown = await import("three/addons/libs/draco/gltf/draco_decoder.wasm");
    wasmBytes = extractWasmBytes(wasmMod);
  } catch {
    wasmBytes = null;
  }

  if (factory && wasmBytes) {
    return {
      factory,
      wasmBinary: toExactArrayBuffer(wasmBytes),
    };
  }

  throw new Error("THREE.InlineDracoLoader: Draco WASM decoder assets are unavailable in this runtime.");
}

let cachedDracoModulePromise: Promise<{ draco: InlineDracoWasmModule }> | null = null;

/**
 * Loads and caches Three's bundled Draco glTF WASM decoder on the main thread with ZERO Web Workers,
 * ZERO `URL.createObjectURL`, and ZERO `fetch()`.
 */
export function loadInlineDracoModule(): Promise<InlineDracoWasmModule> {
  if (typeof WebAssembly !== "object") {
    return Promise.reject(new Error("THREE.InlineDracoLoader: WebAssembly is unavailable in this runtime."));
  }
  if (!cachedDracoModulePromise) {
    cachedDracoModulePromise = (async () => {
      const { factory, wasmBinary } = await loadDracoAssets();
      return await new Promise<{ draco: InlineDracoWasmModule }>((resolve, reject) => {
        let settled = false;
        const resolveOnce = (draco: InlineDracoWasmModule) => {
          if (settled) return;
          settled = true;
          // Strip Emscripten's legacy self-resolving `.then` if present to prevent infinite microtask loops.
          const maybeThenable = draco as unknown as { then?: unknown };
          if (typeof maybeThenable.then === "function") {
            delete maybeThenable.then;
          }
          resolve({ draco });
        };
        const rejectOnce = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err instanceof Error ? err : new Error(String(err)));
        };

        try {
          const maybeReady = factory({
            wasmBinary: boundDracoWasmMemory(new Uint8Array(wasmBinary)).buffer,
            onModuleLoaded(draco) {
              resolveOnce(draco);
            },
            onAbort(reason) {
              rejectOnce(new Error(`THREE.InlineDracoLoader: WASM module aborted (${String(reason)})`));
            },
          });
          if (maybeReady && typeof (maybeReady as Promise<InlineDracoWasmModule>).then === "function") {
            (maybeReady as Promise<InlineDracoWasmModule>).then(resolveOnce, rejectOnce);
          }
        } catch (err) {
          rejectOnce(err);
        }
      });
    })().catch((err) => {
      cachedDracoModulePromise = null;
      throw err;
    });
  }
  return cachedDracoModulePromise.then(({ draco }) => draco);
}

function getDracoDataType(draco: InlineDracoWasmModule, ctor: DracoTypedArrayConstructor): number {
  switch (ctor) {
    case Float32Array:
      return draco.DT_FLOAT32;
    case Int8Array:
      return draco.DT_INT8;
    case Uint8Array:
      return draco.DT_UINT8;
    case Int16Array:
      return draco.DT_INT16;
    case Uint16Array:
      return draco.DT_UINT16;
    case Int32Array:
      return draco.DT_INT32;
    case Uint32Array:
      return draco.DT_UINT32;
    default:
      return draco.DT_FLOAT32;
  }
}

function inferTypedArrayCtor(
  draco: InlineDracoWasmModule,
  typeName: string | undefined,
  dracoDataType: number,
): DracoTypedArrayConstructor {
  if (typeName && Object.hasOwn(TYPED_ARRAY_CONSTRUCTORS, typeName)) {
    return TYPED_ARRAY_CONSTRUCTORS[typeName]!;
  }
  switch (dracoDataType) {
    case draco.DT_INT8:
      return Int8Array;
    case draco.DT_UINT8:
      return Uint8Array;
    case draco.DT_INT16:
      return Int16Array;
    case draco.DT_UINT16:
      return Uint16Array;
    case draco.DT_INT32:
      return Int32Array;
    case draco.DT_UINT32:
      return Uint32Array;
    default:
      return Float32Array;
  }
}

function getSemanticAttributeEnum(draco: InlineDracoWasmModule, semantic: string): number | null {
  switch (semantic) {
    case "POSITION":
      return draco.POSITION;
    case "NORMAL":
      return draco.NORMAL;
    case "COLOR":
      return draco.COLOR;
    case "TEX_COORD":
      return draco.TEX_COORD;
    case "GENERIC":
      return draco.GENERIC;
    default:
      return null;
  }
}

function decodeIndexBuffer(
  draco: InlineDracoWasmModule,
  decoder: DracoDecoder,
  mesh: DracoMesh,
  numIndices: number,
  numPoints: number,
): Uint16Array | Uint32Array {
  const byteLength = numIndices * Uint32Array.BYTES_PER_ELEMENT;
  const ptr = draco._malloc(byteLength);
  if (ptr === 0) {
    throw new Error("THREE.InlineDracoLoader: Failed to allocate WASM memory for index buffer.");
  }
  try {
    if (!decoder.GetTrianglesUInt32Array(mesh, byteLength, ptr)) {
      throw new Error("THREE.InlineDracoLoader: Failed to decode Draco triangle indices.");
    }
    const data = new Uint32Array(draco.HEAPU8.buffer, ptr, numIndices);
    if (data.some((index) => index >= numPoints)) {
      throw new Error("THREE.InlineDracoLoader: Invalid Draco triangle indices.");
    }
    return numPoints <= 65_535 ? new Uint16Array(data) : data.slice();
  } finally {
    draco._free(ptr);
  }
}

function decodeAttributeBuffer(
  draco: InlineDracoWasmModule,
  decoder: DracoDecoder,
  dracoGeometry: DracoPointCloud,
  attribute: DracoPointAttribute,
  ctor: DracoTypedArrayConstructor,
  numValues: number,
): DracoTypedArray {
  const byteLength = numValues * ctor.BYTES_PER_ELEMENT;
  const dataType = getDracoDataType(draco, ctor);
  const ptr = draco._malloc(byteLength);
  if (ptr === 0) {
    throw new Error("THREE.InlineDracoLoader: Failed to allocate WASM memory for vertex attribute.");
  }
  try {
    const ok = decoder.GetAttributeDataArrayForAllPoints(
      dracoGeometry,
      attribute,
      dataType,
      byteLength,
      ptr,
    );
    if (!ok) {
      throw new Error("THREE.InlineDracoLoader: Failed to decode Draco vertex attribute.");
    }
    const heapBuffer = draco.HEAPU8.buffer as ArrayBuffer;
    const array = new ctor(heapBuffer, ptr, numValues);
    if (array instanceof Float32Array && array.some((value) => !Number.isFinite(value))) {
      throw new Error("THREE.InlineDracoLoader: Non-finite Draco vertex attribute.");
    }
    return array.slice();
  } finally {
    draco._free(ptr);
  }
}

function assignVertexColorSpace(attribute: THREE.BufferAttribute, inputColorSpace: THREE.ColorSpace): void {
  if (inputColorSpace !== THREE.SRGBColorSpace) return;
  const color = new THREE.Color();
  for (let i = 0; i < attribute.count; i++) {
    color.fromBufferAttribute(attribute, i);
    THREE.ColorManagement.toWorkingColorSpace(color, THREE.SRGBColorSpace);
    attribute.setXYZ(i, color.r, color.g, color.b);
  }
}

function decodeGeometrySync(
  draco: InlineDracoWasmModule,
  buffer: ArrayBuffer | ArrayBufferView,
  config: InlineDracoTaskConfig,
  byteBudget: number,
): { geometry: THREE.BufferGeometry; decodedBytes: number } {
  const inputBytes =
    buffer instanceof ArrayBuffer
      ? new Int8Array(buffer)
      : new Int8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (!isBoundedDracoInput(inputBytes)) {
    throw new Error("THREE.InlineDracoLoader: Invalid or oversized Draco buffer.");
  }

  const attributeIDs = config.attributeIDs ?? DEFAULT_ATTRIBUTE_IDS;
  const attributeTypes = config.attributeTypes ?? DEFAULT_ATTRIBUTE_TYPES;
  const useUniqueIDs = config.useUniqueIDs ?? Boolean(config.attributeIDs);
  const vertexColorSpace = config.vertexColorSpace ?? THREE.LinearSRGBColorSpace;

  const decoder = new draco.Decoder();
  let dracoGeometry: DracoMesh | DracoPointCloud | null = null;
  try {
    if (!decoder.ptr) throw new Error("THREE.InlineDracoLoader: Could not allocate a Draco decoder.");
    const geometryType = decoder.GetEncodedGeometryType(inputBytes);
    let status: DracoStatus;
    if (geometryType === draco.TRIANGULAR_MESH) {
      const mesh = new draco.Mesh();
      dracoGeometry = mesh;
      if (!mesh.ptr) throw new Error("THREE.InlineDracoLoader: Could not allocate a Draco mesh.");
      status = decoder.DecodeArrayToMesh(inputBytes, inputBytes.byteLength, mesh);
    } else if (geometryType === draco.POINT_CLOUD) {
      const pointCloud = new draco.PointCloud();
      dracoGeometry = pointCloud;
      if (!pointCloud.ptr) throw new Error("THREE.InlineDracoLoader: Could not allocate a Draco point cloud.");
      status = decoder.DecodeArrayToPointCloud(inputBytes, inputBytes.byteLength, pointCloud);
    } else {
      throw new Error("THREE.InlineDracoLoader: Unexpected Draco geometry type.");
    }

    try {
      if (!status.ptr || !status.ok()) {
        const detail = status.ptr ? status.error_msg() : "no decode status";
        throw new Error(`THREE.InlineDracoLoader: Decoding failed: ${detail}`);
      }
    } finally {
      // Decode status belongs to Decoder, and PointAttributes belong to the geometry.
      forgetDracoBorrowedHandle(draco, status);
    }

    const numPoints = dracoGeometry.num_points();
    const mesh = geometryType === draco.TRIANGULAR_MESH ? (dracoGeometry as DracoMesh) : null;
    const numFaces = mesh?.num_faces() ?? 0;
    if (numPoints < 1 || numPoints > MAX_DRACO_VERTICES ||
        (mesh && (numFaces < 1 || numFaces > MAX_DRACO_TRIANGLES))) {
      throw new Error("THREE.InlineDracoLoader: Invalid Draco geometry counts.");
    }
    let decodedBytes = numFaces * 3 * (numPoints <= 65_535 ? 2 : 4);
    if (decodedBytes > byteBudget) throw new Error("THREE.InlineDracoLoader: Draco geometry exceeds its byte budget.");
    const geometry = new THREE.BufferGeometry();

    for (const attributeName of Object.keys(attributeIDs)) {
      const rawId = attributeIDs[attributeName];
      if (rawId === undefined) continue;

      let attribute: DracoPointAttribute;
      if (useUniqueIDs) {
        if (typeof rawId !== "number" || !Number.isInteger(rawId) || rawId < 0 || rawId > 0xffff_ffff) {
          throw new Error(`THREE.InlineDracoLoader: Invalid unique attribute ID for ${attributeName}.`);
        }
        attribute = decoder.GetAttributeByUniqueId(dracoGeometry, rawId);
        if (!attribute || attribute.ptr === 0) {
          throw new Error(
            `THREE.InlineDracoLoader: Missing Draco attribute "${attributeName}" (uniqueId=${rawId}).`,
          );
        }
      } else {
        const semanticEnum =
          typeof rawId === "number" ? rawId : getSemanticAttributeEnum(draco, rawId);
        if (semanticEnum === null) continue;
        const attrId = decoder.GetAttributeId(dracoGeometry, semanticEnum);
        if (attrId === -1) continue;
        attribute = decoder.GetAttribute(dracoGeometry, attrId);
        if (!attribute || attribute.ptr === 0) continue;
      }

      try {
        const ctor = inferTypedArrayCtor(draco, attributeTypes[attributeName], attribute.data_type());
        const itemSize = attribute.num_components();
        if (itemSize < 1 || itemSize > 4 || (attributeName === "position" && itemSize !== 3)) {
          throw new Error(`THREE.InlineDracoLoader: Invalid Draco attribute size for ${attributeName}.`);
        }
        const numValues = numPoints * itemSize;
        decodedBytes += numValues * ctor.BYTES_PER_ELEMENT;
        if (decodedBytes > byteBudget) throw new Error("THREE.InlineDracoLoader: Draco geometry exceeds its byte budget.");
        const array = decodeAttributeBuffer(draco, decoder, dracoGeometry, attribute, ctor, numValues);
        const bufferAttribute = new THREE.BufferAttribute(array, itemSize);
        if (attributeName === "color") {
          assignVertexColorSpace(bufferAttribute, vertexColorSpace);
          bufferAttribute.normalized = !(array instanceof Float32Array);
        }
        geometry.setAttribute(attributeName, bufferAttribute);
      } finally {
        forgetDracoBorrowedHandle(draco, attribute);
      }
    }

    if (mesh) {
      const indexArray = decodeIndexBuffer(draco, decoder, mesh, numFaces * 3, numPoints);
      geometry.setIndex(new THREE.BufferAttribute(indexArray, 1));
    }

    return { geometry, decodedBytes };
  } finally {
    try {
      if (dracoGeometry) draco.destroy(dracoGeometry);
    } finally {
      draco.destroy(decoder);
    }
  }
}

/**
 * Zero-Worker, zero-fetch, main-thread Draco glTF decoder compatible with Three.js r174
 * `GLTFLoader.setDRACOLoader(...)` and strict CSP sandboxes (`worker-src 'none'; child-src 'none';
 * connect-src 'none'`).
 */
export class InlineDracoLoader extends THREE.Loader {
  decoderPath = "";
  decoderConfig: Record<string, unknown> = {};
  workerLimit = 0;

  constructor(manager?: THREE.LoadingManager, private remainingBytes?: number) {
    super(manager);
  }

  setDecoderPath(path: string): this {
    this.decoderPath = path;
    return this;
  }

  setDecoderConfig(config: Record<string, unknown>): this {
    this.decoderConfig = config;
    return this;
  }

  setWorkerLimit(workerLimit: number): this {
    this.workerLimit = workerLimit;
    return this;
  }

  preload(): this {
    void loadInlineDracoModule().catch(() => {});
    return this;
  }

  override load(
    url: string,
    onLoad: (geometry: THREE.BufferGeometry) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (err: unknown) => void,
  ): void {
    const loader = new THREE.FileLoader(this.manager);
    loader.setPath(this.path);
    loader.setResponseType("arraybuffer");
    loader.setRequestHeader(this.requestHeader);
    loader.setWithCredentials(this.withCredentials);
    loader.load(
      url,
      (buffer) => {
        if (buffer instanceof ArrayBuffer) {
          this.parse(buffer, onLoad, onError);
        } else {
          onError?.(new Error("THREE.InlineDracoLoader: Expected ArrayBuffer response."));
        }
      },
      onProgress,
      onError,
    );
  }

  parse(
    buffer: ArrayBuffer | ArrayBufferView,
    onLoad: (geometry: THREE.BufferGeometry) => void,
    onError: (err: unknown) => void = () => {},
  ): void {
    void this.decodeDracoFile(buffer, onLoad, null, null, THREE.SRGBColorSpace, onError);
  }

  decodeGeometry(
    buffer: ArrayBuffer | ArrayBufferView,
    taskConfig: InlineDracoTaskConfig = {},
  ): Promise<THREE.BufferGeometry> {
    return loadInlineDracoModule().then((draco) => {
      try {
        const budget = Math.min(this.remainingBytes ?? MAX_DRACO_OUTPUT_BYTES, MAX_DRACO_OUTPUT_BYTES);
        const { geometry, decodedBytes } = decodeGeometrySync(draco, buffer, taskConfig, budget);
        if (this.remainingBytes !== undefined) this.remainingBytes -= decodedBytes;
        return geometry;
      } catch (err) {
        // A trap can leave temporary C++ allocations live. Drop that WASM instance.
        if (err instanceof WebAssembly.RuntimeError) cachedDracoModulePromise = null;
        throw err;
      }
    });
  }

  decodeDracoFile(
    buffer: ArrayBuffer | ArrayBufferView,
    callback: (geometry: THREE.BufferGeometry) => void,
    attributeIDs?: Readonly<Record<string, number | string>> | null,
    attributeTypes?: Readonly<Record<string, string>> | null,
    vertexColorSpace: THREE.ColorSpace = THREE.LinearSRGBColorSpace,
    onError: (err: unknown) => void = () => {},
  ): Promise<void> {
    const taskConfig: InlineDracoTaskConfig = {
      attributeIDs: attributeIDs ?? DEFAULT_ATTRIBUTE_IDS,
      attributeTypes: attributeTypes ?? DEFAULT_ATTRIBUTE_TYPES,
      useUniqueIDs: Boolean(attributeIDs),
      vertexColorSpace,
    };
    return this.decodeGeometry(buffer, taskConfig).then(callback).catch(onError);
  }

  dispose(): this {
    return this;
  }
}

export function createInlineDracoLoader(manager?: THREE.LoadingManager): InlineDracoLoader {
  return new InlineDracoLoader(manager);
}
