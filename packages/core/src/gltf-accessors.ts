/** Decodes interleaved and sparse attributes backed by the GLB or an embedded data URI. */
type JsonObject = Record<string, unknown>;

export function createAccessorReader(accessors: (JsonObject | undefined)[], views: unknown[], buffers: unknown[], binary?: Buffer) {
  const embedded = new Map<number, Buffer>();
  function bytesFor(index: number): Buffer | undefined {
    const buffer = buffers[index] as JsonObject | undefined;
    if (!buffer) return;
    if (buffer.uri === undefined) return index === 0 ? binary : undefined;
    if (typeof buffer.uri !== "string" || !/^data:[^,]*;base64,/i.test(buffer.uri)) return;
    if (!embedded.has(index)) embedded.set(index, Buffer.from(buffer.uri.slice(buffer.uri.indexOf(",") + 1), "base64"));
    return embedded.get(index);
  }

  function layout(viewIndex: unknown, byteOffset: unknown, count: number, components: number, component: number, packed = false) {
    const view = typeof viewIndex === "number" ? views[viewIndex] as JsonObject | undefined : undefined;
    if (!view) return;
    const bytes = bytesFor(Number(view.buffer));
    const size = [5120,5121].includes(component) ? 1 : [5122,5123].includes(component) ? 2 : [5125,5126].includes(component) ? 4 : 0;
    const element = components * size;
    const start = Number(byteOffset ?? 0), base = Number(view.byteOffset ?? 0);
    const stride = Number(view.byteStride ?? element);
    const end = start + (count - 1) * stride + element;
    if (!bytes || !size || !Number.isSafeInteger(start) || start < 0 || (start + base) % size ||
        !Number.isSafeInteger(stride) || stride < element || stride % size || (packed && view.byteStride !== undefined) ||
        end > Number(view.byteLength) || base + end > bytes.length) return;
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

  return function accessor(index: unknown, type: "VEC3" | "VEC4" | "MAT4") {
    const acc = typeof index === "number" ? accessors[index] : undefined;
    if (!acc || acc.type !== type) return;
    const count = Number(acc.count), component = Number(acc.componentType);
    const components = type === "MAT4" ? 16 : type === "VEC4" ? 4 : 3;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 16_777_216) return;
    const base = layout(acc.bufferView, acc.byteOffset, count, components, component);
    if (!base && acc.bufferView !== undefined) return;
    const sparse = acc.sparse as JsonObject | undefined;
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
    if (acc.normalized) {
      const divisor = ({ 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 } as Record<number, number>)[component];
      if (!divisor) return;
      const unnormalized = read;
      read = (v, c) => Math.max(-1, unnormalized(v, c) / divisor);
    }
    return { count, read };
  };
}
