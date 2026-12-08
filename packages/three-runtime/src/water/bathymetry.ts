import * as THREE from "three";
import {
  clampNumber,
  type ResolvedBounds,
  type WaterDepth,
} from "./types.js";

export type BathymetryEncoding = "uniform" | "raw" | "normalized-u8";

export interface ResolvedBathymetry {
  readonly encoding: BathymetryEncoding;
  readonly uniformDepth: number;
  /** Texture bound to GPU shaders (`null` when `encoding === "uniform"`). */
  readonly texture: THREE.DataTexture | null;
  /** Decoding parameters: `depth = rangeOffset + texel.r * rangeScale` (for `raw`: offset=0, scale=1). */
  readonly rangeOffset: number;
  readonly rangeScale: number;
  readonly width: number;
  readonly height: number;
  readonly sampleDepthCpu: (x: number, z: number) => number;
  readonly isWetCpu: (x: number, z: number) => boolean;
  readonly dispose: () => void;
}

export interface CreateBathymetryOptions {
  readonly bounds: ResolvedBounds;
  readonly depth: WaterDepth;
  readonly bakeResolution: readonly [number, number];
  readonly supportsHalfFloatLinear: boolean;
  readonly supportsFloatLinear: boolean;
  readonly isWebGL2: boolean;
}

function readTextureChannelValues(texture: THREE.DataTexture): {
  values: Float32Array;
  width: number;
  height: number;
} | null {
  const image = texture.image as {
    data?: ArrayBufferView | null;
    width?: number;
    height?: number;
  } | null;
  if (!image || !image.data || !image.width || !image.height) return null;
  const width = Math.floor(image.width);
  const height = Math.floor(image.height);
  if (width <= 0 || height <= 0) return null;
  const totalPixels = width * height;
  const data = image.data;

  let stride = 1;
  if (texture.format === THREE.RGBAFormat) stride = 4;
  else if (texture.format === THREE.RGFormat) stride = 2;
  else if (texture.format === THREE.RedFormat) stride = 1;
  else if ("length" in data && typeof (data as Uint8Array).length === "number") {
    stride = Math.max(1, Math.round((data as Uint8Array).length / totalPixels));
  }

  const out = new Float32Array(totalPixels);
  if (data instanceof Uint16Array && texture.type === THREE.HalfFloatType) {
    for (let i = 0; i < totalPixels; i++) {
      const v = THREE.DataUtils.fromHalfFloat(data[i * stride] ?? 0);
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return { values: out, width, height };
  }
  if (data instanceof Float32Array) {
    for (let i = 0; i < totalPixels; i++) {
      const v = data[i * stride] ?? 0;
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return { values: out, width, height };
  }
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) {
    for (let i = 0; i < totalPixels; i++) {
      out[i] = (data[i * stride] ?? 0) / 255;
    }
    return { values: out, width, height };
  }
  if (data instanceof Int8Array) {
    for (let i = 0; i < totalPixels; i++) {
      out[i] = (data[i * stride] ?? 0) / 127;
    }
    return { values: out, width, height };
  }
  return null;
}

function createSignedNormalizedByteTexture(
  values: Float32Array,
  width: number,
  height: number,
  isWebGL2: boolean,
): { texture: THREE.DataTexture; rangeOffset: number; rangeScale: number } {
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    minVal = 0;
    maxVal = 1;
  }
  const span = Math.max(1e-4, maxVal - minVal);
  const rangeOffset = minVal;
  const rangeScale = span;

  if (isWebGL2) {
    const bytes = new Uint8Array(width * height);
    for (let i = 0; i < values.length; i++) {
      const norm = clampNumber((values[i]! - rangeOffset) / rangeScale, 0, 1);
      bytes[i] = Math.round(norm * 255);
    }
    const tex = new THREE.DataTexture(bytes, width, height, THREE.RedFormat, THREE.UnsignedByteType);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    tex.name = "ReactiveWaterBathymetryU8";
    return { texture: tex, rangeOffset, rangeScale };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < values.length; i++) {
    const norm = clampNumber((values[i]! - rangeOffset) / rangeScale, 0, 1);
    const b = Math.round(norm * 255);
    const idx = i * 4;
    rgba[idx] = b;
    rgba[idx + 1] = b;
    rgba[idx + 2] = b;
    rgba[idx + 3] = 255;
  }
  const tex = new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  tex.name = "ReactiveWaterBathymetryU8RGBA";
  return { texture: tex, rangeOffset, rangeScale };
}

function makeCpuGridSampler(
  bounds: ResolvedBounds,
  values: Float32Array,
  width: number,
  height: number,
): (x: number, z: number) => number {
  return (x: number, z: number): number => {
    const u = clampNumber((x - bounds.minX) / bounds.spanX, 0, 1);
    const v = clampNumber((z - bounds.minZ) / bounds.spanZ, 0, 1);
    // Match GPU texel-center linear sampling: texel i sits at (i + 0.5) / N
    const fx = clampNumber(u * width - 0.5, 0, width - 1);
    const fz = clampNumber(v * height - 0.5, 0, height - 1);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(width - 1, x0 + 1);
    const z1 = Math.min(height - 1, z0 + 1);
    const tx = fx - x0;
    const tz = fz - z0;
    const d00 = values[z0 * width + x0] ?? 0;
    const d10 = values[z0 * width + x1] ?? 0;
    const d01 = values[z1 * width + x0] ?? 0;
    const d11 = values[z1 * width + x1] ?? 0;
    const d0 = d00 + (d10 - d00) * tx;
    const d1 = d01 + (d11 - d01) * tx;
    return d0 + (d1 - d0) * tz;
  };
}

export function createBathymetryResource(options: CreateBathymetryOptions): ResolvedBathymetry {
  const { bounds, depth, bakeResolution, supportsHalfFloatLinear, supportsFloatLinear, isWebGL2 } = options;

  // 1. Uniform depth: NO sampler texture allocated.
  if (typeof depth === "number") {
    if (!Number.isFinite(depth)) {
      throw new RangeError("Reactive water uniform depth must be a finite number");
    }
    return {
      encoding: "uniform",
      uniformDepth: depth,
      texture: null,
      rangeOffset: depth,
      rangeScale: 0,
      width: 1,
      height: 1,
      sampleDepthCpu: () => depth,
      isWetCpu: (x, z) =>
        depth > 0 && x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ,
      dispose: () => {},
    };
  }

  // 2. Analytical callback depth: bake ONCE at texel centers preserving signed depth.
  if (typeof depth === "function") {
    const width = Math.max(2, Math.floor(bakeResolution[0]));
    const height = Math.max(2, Math.floor(bakeResolution[1]));
    const values = new Float32Array(width * height);

    for (let row = 0; row < height; row++) {
      const z = bounds.minZ + ((row + 0.5) / height) * bounds.spanZ;
      for (let col = 0; col < width; col++) {
        const x = bounds.minX + ((col + 0.5) / width) * bounds.spanX;
        const sampled = depth(x, z);
        if (!Number.isFinite(sampled)) {
          throw new RangeError(`Reactive water depth callback returned non-finite value at (${x}, ${z})`);
        }
        values[row * width + col] = sampled;
      }
    }

    const sampleDepthCpu = makeCpuGridSampler(bounds, values, width, height);
    let disposed = false;

    if (isWebGL2 && supportsHalfFloatLinear) {
      const halfData = new Uint16Array(width * height);
      for (let i = 0; i < values.length; i++) {
        halfData[i] = THREE.DataUtils.toHalfFloat(clampNumber(values[i]!, -65504, 65504));
      }
      const tex = new THREE.DataTexture(halfData, width, height, THREE.RedFormat, THREE.HalfFloatType);
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.name = "ReactiveWaterBakedBathymetryR16F";
      tex.needsUpdate = true;

      return {
        encoding: "raw",
        uniformDepth: 0,
        texture: tex,
        rangeOffset: 0,
        rangeScale: 1,
        width,
        height,
        sampleDepthCpu,
        isWetCpu: (x, z) =>
          x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ && sampleDepthCpu(x, z) > 0,
        dispose: () => {
          if (disposed) return;
          disposed = true;
          tex.dispose();
        },
      };
    }

    const repacked = createSignedNormalizedByteTexture(values, width, height, isWebGL2);
    return {
      encoding: "normalized-u8",
      uniformDepth: 0,
      texture: repacked.texture,
      rangeOffset: repacked.rangeOffset,
      rangeScale: repacked.rangeScale,
      width,
      height,
      sampleDepthCpu,
      isWetCpu: (x, z) =>
        x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ && sampleDepthCpu(x, z) > 0,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        repacked.texture.dispose();
      },
    };
  }

  // 3. Prebuilt DataTexture ({ texture, ownership?: "borrow" | "transfer" })
  const sourceTexture = depth.texture;
  const ownership = depth.ownership ?? "borrow";
  const decoded = readTextureChannelValues(sourceTexture);
  const width = decoded?.width ?? (sourceTexture.image as { width?: number } | null)?.width ?? 1;
  const height = decoded?.height ?? (sourceTexture.image as { height?: number } | null)?.height ?? 1;

  const isHalfFloat = sourceTexture.type === THREE.HalfFloatType;
  const isFloat = sourceTexture.type === THREE.FloatType;
  const isRedFormat = sourceTexture.format === THREE.RedFormat;

  const canSampleDirectly =
    (!isRedFormat || isWebGL2) &&
    (!isHalfFloat || (isWebGL2 && supportsHalfFloatLinear)) &&
    (!isFloat || supportsFloatLinear);

  const sampleDepthCpu = decoded
    ? makeCpuGridSampler(bounds, decoded.values, decoded.width, decoded.height)
    : () => 1;

  let disposed = false;

  if (canSampleDirectly) {
    return {
      encoding: "raw",
      uniformDepth: 0,
      texture: sourceTexture,
      rangeOffset: 0,
      rangeScale: 1,
      width,
      height,
      sampleDepthCpu,
      isWetCpu: (x, z) =>
        x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ && sampleDepthCpu(x, z) > 0,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (ownership === "transfer") {
          sourceTexture.dispose();
        }
      },
    };
  }

  // Repack unsupported sampling format into signed-range normalized byte texture.
  const fallbackValues = decoded?.values ?? new Float32Array([1]);
  const repacked = createSignedNormalizedByteTexture(
    fallbackValues,
    decoded?.width ?? 1,
    decoded?.height ?? 1,
    isWebGL2,
  );
  return {
    encoding: "normalized-u8",
    uniformDepth: 0,
    texture: repacked.texture,
    rangeOffset: repacked.rangeOffset,
    rangeScale: repacked.rangeScale,
    width: decoded?.width ?? 1,
    height: decoded?.height ?? 1,
    sampleDepthCpu,
    isWetCpu: (x, z) =>
      x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ && sampleDepthCpu(x, z) > 0,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      repacked.texture.dispose();
      if (ownership === "transfer") {
        sourceTexture.dispose();
      }
    },
  };
}

export function buildFieldUvGlsl(bounds: ResolvedBounds): string {
  return `
  vec2 fieldUV(vec2 p) {
    return (p - vec2(${bounds.minX.toFixed(6)}, ${bounds.minZ.toFixed(6)})) / vec2(${bounds.spanX.toFixed(6)}, ${bounds.spanZ.toFixed(6)});
  }
`;
}

export function buildBathymetrySamplerGlsl(encoding: BathymetryEncoding): string {
  if (encoding === "uniform") {
    return `
  uniform float uUniformDepth;
  float sampleBathymetry(vec2 uv) {
    return uUniformDepth;
  }
`;
  }
  if (encoding === "normalized-u8") {
    return `
  uniform sampler2D uBathymetry;
  uniform vec2 uBathymetryRange;
  float sampleBathymetry(vec2 uv) {
    return uBathymetryRange.x + texture2D(uBathymetry, uv).r * uBathymetryRange.y;
  }
`;
  }
  return `
  uniform sampler2D uBathymetry;
  float sampleBathymetry(vec2 uv) {
    return texture2D(uBathymetry, uv).r;
  }
`;
}
