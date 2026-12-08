/*
 * Browser-safe Draco WASM limits & borrowed-handle helpers for `@pressmake/three-runtime`.
 * Zero external dependencies so the sealed esbuild Three.js game bundler (`packages/engines/three-3d`)
 * and staged Desktop runtime (`extra-runtime/engine-libs/@pressmake/three-runtime`) compile cleanly.
 * Kept in strict parity with `@pressmake/protocol/draco` (verified by cross-package tests).
 */

export const MAX_DRACO_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_DRACO_OUTPUT_BYTES = 96 * 1024 * 1024;
export const MAX_DRACO_VERTICES = 2_000_000;
export const MAX_DRACO_TRIANGLES = 2_000_000;

const MAX_MEMORY_PAGES = 4_096; // 256 MiB, including decoding scratch space.

/** Bounds the private memory declared by the shipped Draco WASM before instantiation. */
export function boundDracoWasmMemory(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  let offset = 8;
  const invalid = () => new Error("Unexpected Draco WASM memory layout");
  const readUint = (end: number) => {
    let value = 0;
    for (let shift = 0; shift < 35 && offset < end; shift += 7) {
      const byte = bytes[offset++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80 && value <= 0xffff_ffff) return value;
    }
    throw invalid();
  };
  const encodeUint = (value: number): number[] => {
    const result: number[] = [];
    while (value >= 0x80) {
      result.push((value & 0x7f) | 0x80);
      value >>>= 7;
    }
    result.push(value);
    return result;
  };

  while (offset < bytes.length) {
    const sectionStart = offset;
    const sectionId = bytes[offset++];
    const size = readUint(bytes.length);
    const end = offset + size;
    if (end > bytes.length) throw invalid();
    if (sectionId !== 5) {
      offset = end;
      continue;
    }
    // Both vendor binaries use a single non-shared wasm32 memory with a maximum.
    if (readUint(end) !== 1 || readUint(end) !== 1) throw invalid();
    const minimum = readUint(end);
    const maximum = Math.min(readUint(end), MAX_MEMORY_PAGES);
    if (offset !== end || minimum > maximum) throw invalid();
    const limits = [1, 1, ...encodeUint(minimum), ...encodeUint(maximum)];
    const section = [5, ...encodeUint(limits.length), ...limits];
    const bounded = new Uint8Array(bytes.length - (end - sectionStart) + section.length);
    bounded.set(bytes.subarray(0, sectionStart));
    bounded.set(section, sectionStart);
    bounded.set(bytes.subarray(end), sectionStart + section.length);
    return bounded;
  }
  throw invalid();
}

export function isBoundedDracoInput(bytes: Uint8Array | Int8Array): boolean {
  return bytes.byteLength >= 11 && bytes.byteLength <= MAX_DRACO_INPUT_BYTES &&
    bytes[0] === 68 && bytes[1] === 82 && bytes[2] === 65 && bytes[3] === 67 && bytes[4] === 79;
}

export interface DracoBorrowedHandle {
  readonly ptr: number;
  readonly __class__?: object;
}

/** Release the JS binding for a borrowed C++ handle. Its owner releases the native storage. */
export function forgetDracoBorrowedHandle(
  module: { getCache?: (type: object) => Record<number, unknown> },
  handle: DracoBorrowedHandle,
): void {
  if (handle.ptr && handle.__class__ && module.getCache) {
    delete module.getCache(handle.__class__)[handle.ptr];
  }
}
