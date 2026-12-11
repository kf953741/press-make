/** Decodes interleaved and sparse attributes backed by the GLB or an embedded data URI. */
type JsonObject = Record<string, unknown>;

export const MESHOPT_EXTENSIONS = ["EXT_meshopt_compression", "KHR_meshopt_compression"] as const;

export function parseGltfDataUri(uri: string): { bytes: Buffer; mediaType: string } | undefined {
  const comma = uri.indexOf(",");
  if (comma < 0) return;
  const header = /^data:([^;,]+);base64$/i.exec(uri.slice(0, comma));
  if (!header) return;
  const payload = uri.slice(comma + 1);
  if (!/^[a-z0-9+/]+={0,2}$/i.test(payload) || payload.length % 4 === 1 ||
      (payload.endsWith("=") && payload.length % 4 !== 0)) return;
  return { bytes: Buffer.from(payload, "base64"), mediaType: header[1]!.toLowerCase() };
}

const NORMALIZED_DIVISORS: Record<number, number> = {
  5120: 127,
  5121: 255,
  5122: 32767,
  5123: 65535,
};

/** Converts an integer glTF accessor value to its normalized float per glTF 2.0 / KHR_mesh_quantization. */
export function dequantizeAccessorComponent(value: number, componentType: number, normalized?: boolean): number {
  if (!normalized) return value;
  const divisor = NORMALIZED_DIVISORS[componentType];
  if (!divisor) return value;
  const scaled = value / divisor;
  return componentType === 5120 || componentType === 5122 ? Math.max(-1, scaled) : scaled;
}

/** Dequantizes a VEC3 accessor tuple (such as accessor min/max) when `normalized: true` is set. */
export function dequantizeAccessorVec3(
  vec: readonly [number, number, number],
  acc: JsonObject | undefined,
): [number, number, number] {
  if (!acc || acc.normalized !== true) return [vec[0], vec[1], vec[2]];
  const componentType = Number(acc.componentType);
  return [
    dequantizeAccessorComponent(vec[0], componentType, true),
    dequantizeAccessorComponent(vec[1], componentType, true),
    dequantizeAccessorComponent(vec[2], componentType, true),
  ];
}

export function createAccessorReader(accessors: (JsonObject | undefined)[], views: unknown[], buffers: unknown[], binary?: Buffer) {
  const embedded = new Map<number, Buffer>();
  function bytesFor(index: number): Buffer | undefined {
    const buffer = buffers[index] as JsonObject | undefined;
    if (!buffer) return;
    if (buffer.uri === undefined) return index === 0 ? binary : undefined;
    if (typeof buffer.uri !== "string") return;
    if (!embedded.has(index)) {
      const data = parseGltfDataUri(buffer.uri);
      if (data) embedded.set(index, data.bytes);
    }
    return embedded.get(index);
  }

  function layout(viewIndex: unknown, byteOffset: unknown, count: number, components: number, component: number, packed = false) {
    const view = typeof viewIndex === "number" ? views[viewIndex] as JsonObject | undefined : undefined;
    if (!view) return;
    const extensions = view.extensions as JsonObject | undefined;
    if (MESHOPT_EXTENSIONS.some(name => extensions?.[name] !== undefined)) return;
    const bufferIndex = Number(view.buffer);
    const bytes = bytesFor(bufferIndex);
    const size = [5120,5121].includes(component) ? 1 : [5122,5123].includes(component) ? 2 : [5125,5126].includes(component) ? 4 : 0;
    const element = components * size;
    const start = Number(byteOffset ?? 0), base = Number(view.byteOffset ?? 0);
    const stride = Number(view.byteStride ?? element);
    const viewLength = Number(view.byteLength);
    const bufferLength = Number((buffers[bufferIndex] as JsonObject | undefined)?.byteLength);
    const end = start + (count - 1) * stride + element;
    if (!bytes || !size || !Number.isSafeInteger(start) || start < 0 || start % size ||
        !Number.isSafeInteger(base) || base < 0 || (start + base) % size ||
        !Number.isSafeInteger(viewLength) || !Number.isSafeInteger(bufferLength) ||
        !Number.isSafeInteger(stride) || stride < element || stride % size || (packed && view.byteStride !== undefined) ||
        end > viewLength || base + end > Math.min(bytes.length, bufferLength)) return;
    return (vertex: number, c: number): number => {
      const i = base + start + vertex * stride + c * size;
      switch (component) {
        case 5120: return bytes.readInt8(i);
        case 5121: return bytes[i]!;
        case 5122: return bytes.readInt16LE(i);
        case 5123: return bytes.readUInt16LE(i);
        case 5125: return bytes.readUInt32LE(i);
        default: return bytes.readFloatLE(i);
      }
    };
  }

  return function accessor(
    index: unknown,
    type: "SCALAR" | "VEC3" | "VEC4" | "MAT4",
  ) {
    const acc = typeof index === "number" ? accessors[index] : undefined;
    if (!acc || acc.type !== type) return;
    const count = Number(acc.count), component = Number(acc.componentType);
    const components = type === "MAT4" ? 16 : type === "VEC4" ? 4 : type === "VEC3" ? 3 : 1;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 16_777_216 ||
        ![5120, 5121, 5122, 5123, 5125, 5126].includes(component)) return;
    const base = layout(acc.bufferView, acc.byteOffset, count, components, component);
    if (!base && acc.bufferView !== undefined) return;
    const sparse = acc.sparse as JsonObject | undefined;
    if (!base && !sparse) return;
    let read = base ?? (() => 0);
    if (sparse) {
      const n = Number(sparse.count), ids = sparse.indices as JsonObject, values = sparse.values as JsonObject;
      if (!ids || !values || !Number.isSafeInteger(n) || n < 1 || n > count || ![5121,5123,5125].includes(Number(ids.componentType))) return;
      const indices = layout(ids.bufferView, ids.byteOffset, n, 1, Number(ids.componentType), true);
      const overlay = layout(values.bufferView, values.byteOffset, n, components, component, true);
      if (!indices || !overlay) return;
      const replacements = new Map<number, number>();
      let previous = -1;
      for (let i = 0; i < n; i++) {
        const vertex = indices(i, 0);
        if (vertex <= previous || vertex >= count) return;
        replacements.set(vertex, i);
        previous = vertex;
      }
      read = (v, c) => {
        const replacement = replacements.get(v);
        return replacement === undefined ? base?.(v, c) ?? 0 : overlay(replacement, c);
      };
    }
    if (acc.normalized === true) {
      if (!NORMALIZED_DIVISORS[component]) return;
      const unnormalized = read;
      read = (v, c) => dequantizeAccessorComponent(unnormalized(v, c), component, true);
    }
    return { count, read };
  };
}
