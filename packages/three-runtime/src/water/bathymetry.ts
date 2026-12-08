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
  readonly configure: (support: BathymetrySamplingSupport) => void;
  readonly dispose: () => void;
}

interface BathymetrySamplingSupport {
  readonly maxTextureSize?: number;
  readonly supportsHalfFloatLinear: boolean;
  readonly supportsFloatLinear: boolean;
  readonly isWebGL2: boolean;
}

export interface CreateBathymetryOptions extends BathymetrySamplingSupport {
  readonly bounds: ResolvedBounds;
  readonly depth: WaterDepth;
  readonly bakeResolution: readonly [number, number];
}

function readTextureChannelValues(texture: THREE.DataTexture): {
  data: Float32Array;
  width: number;
  height: number;
} {
  const { data, width, height } = texture.image;
  const stride = texture.format === THREE.RedFormat ? 1
    : texture.format === THREE.RGFormat ? 2
    : texture.format === THREE.RGBAFormat ? 4 : 0;
  const total = width * height;
  if (!stride || !Number.isSafeInteger(total) || !Number.isInteger(width) ||
      !Number.isInteger(height) || width <= 0 || height <= 0 ||
      !data || !("length" in data) || data.length !== total * stride) {
    throw new RangeError("Reactive water depth texture must contain a complete CPU-backed red channel");
  }

  let readValue: (index: number) => number;
  if (texture.type === THREE.HalfFloatType && data instanceof Uint16Array) {
    readValue = (index) => THREE.DataUtils.fromHalfFloat(data[index]!);
  } else if (texture.type === THREE.FloatType && data instanceof Float32Array) {
    readValue = (index) => data[index]!;
  } else if (texture.type === THREE.UnsignedByteType && (data instanceof Uint8Array || data instanceof Uint8ClampedArray)) {
    readValue = (index) => data[index]! / 255;
  } else if (texture.type === THREE.ByteType && data instanceof Int8Array) {
    readValue = (index) => Math.max(-1, data[index]! / 127);
  } else {
    throw new RangeError("Reactive water depth texture has an unsupported data type");
  }

  const values = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const value = readValue(i * stride);
    if (!Number.isFinite(value)) throw new RangeError("Reactive water depth texture contains non-finite samples");
    values[i] = value;
  }
  return { data: values, width, height };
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
  const { bounds, depth } = options;
  if (typeof depth === "number") {
    if (!Number.isFinite(Math.fround(depth))) {
      throw new RangeError("Reactive water uniform depth must be a finite float");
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
      configure: () => {},
      dispose: () => {},
    };
  }

  let source: THREE.DataTexture | null = null;
  let values: Float32Array;
  let width: number;
  let height: number;
  if (typeof depth === "function") {
    width = Math.max(2, Math.floor(options.bakeResolution[0]));
    height = Math.max(2, Math.floor(options.bakeResolution[1]));
    values = new Float32Array(width * height);
    for (let row = 0; row < height; row++) {
      const z = bounds.minZ + ((row + 0.5) / height) * bounds.spanZ;
      for (let col = 0; col < width; col++) {
        const x = bounds.minX + ((col + 0.5) / width) * bounds.spanX;
        const sampled = Math.fround(depth(x, z));
        if (!Number.isFinite(sampled)) {
          throw new RangeError(`Reactive water depth callback returned a non-finite float at (${x}, ${z})`);
        }
        values[row * width + col] = sampled;
      }
    }
  } else {
    source = depth.texture;
    ({ data: values, width, height } = readTextureChannelValues(source));
  }

  const ownedSource = typeof depth !== "function" && depth.ownership === "transfer" ? source : null;
  const sampleDepthCpu = makeCpuGridSampler(bounds, values, width, height);
  let samplingKey = "";
  let encoding: BathymetryEncoding = "raw";
  let texture: THREE.DataTexture | null = null;
  let rangeOffset = 0;
  let rangeScale = 1;
  let disposed = false;

  const configure = (support: BathymetrySamplingSupport): void => {
    const limit = support.maxTextureSize ?? Infinity;
    const w = Math.min(width, limit);
    const h = Math.min(height, limit);
    const fits = w === width && h === height;
    const direct = source && fits && source.type !== THREE.ByteType &&
      (support.isWebGL2 || source.format === THREE.RGBAFormat) &&
      (source.type !== THREE.FloatType || support.supportsFloatLinear) &&
      (source.type !== THREE.HalfFloatType || (support.isWebGL2 && support.supportsHalfFloatLinear));
    const half = !source && support.isWebGL2 && support.supportsHalfFloatLinear;
    const nextKey = direct ? "raw" : `${w}x${h}:${half ? "half" : support.isWebGL2 ? "u8-red" : "u8-rgba"}`;
    if (samplingKey === nextKey) return;

    let samples = values;
    if (!fits) {
      samples = new Float32Array(w * h);
      for (let row = 0; row < h; row++) {
        const z = bounds.minZ + ((row + 0.5) / h) * bounds.spanZ;
        for (let col = 0; col < w; col++) {
          const x = bounds.minX + ((col + 0.5) / w) * bounds.spanX;
          samples[row * w + col] = sampleDepthCpu(x, z);
        }
      }
    }

    let nextTexture: THREE.DataTexture;
    let nextEncoding: BathymetryEncoding = "raw";
    let nextOffset = 0;
    let nextScale = 1;
    if (direct && source) {
      // Use the original upload for canonical R16F inputs such as Reedlight.
      // Other textures get a private data view with the water sampling conventions.
      const canonical = source.version > 0 && !source.flipY && source.unpackAlignment === 1 &&
        source.colorSpace === THREE.NoColorSpace && source.internalFormat === null &&
        source.minFilter === THREE.LinearFilter && source.magFilter === THREE.LinearFilter &&
        source.wrapS === THREE.ClampToEdgeWrapping && source.wrapT === THREE.ClampToEdgeWrapping;
      nextTexture = canonical ? source : makeDepthTexture(source.image.data, w, h, source.format as THREE.PixelFormat, source.type);
    } else if (half) {
      const halfData = Uint16Array.from(samples, (value) => THREE.DataUtils.toHalfFloat(clampNumber(value, -65504, 65504)));
      nextTexture = makeDepthTexture(halfData, w, h, THREE.RedFormat, THREE.HalfFloatType);
    } else {
      const repacked = createSignedNormalizedByteTexture(samples, w, h, support.isWebGL2);
      nextTexture = repacked.texture;
      nextEncoding = "normalized-u8";
      nextOffset = repacked.rangeOffset;
      nextScale = repacked.rangeScale;
    }

    if (texture !== source) texture?.dispose();
    texture = nextTexture;
    encoding = nextEncoding;
    rangeOffset = nextOffset;
    rangeScale = nextScale;
    samplingKey = nextKey;
  };

  configure(options);
  return {
    get encoding() { return encoding; },
    uniformDepth: 0,
    get texture() { return texture; },
    get rangeOffset() { return rangeOffset; },
    get rangeScale() { return rangeScale; },
    width,
    height,
    sampleDepthCpu,
    isWetCpu: (x, z) =>
      x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ && sampleDepthCpu(x, z) > 0,
    configure,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (texture !== source) texture?.dispose();
      ownedSource?.dispose();
    },
  };
}

function makeDepthTexture(
  data: NonNullable<ConstructorParameters<typeof THREE.DataTexture>[0]>,
  width: number,
  height: number,
  format: THREE.PixelFormat,
  type: THREE.TextureDataType,
): THREE.DataTexture {
  const texture = new THREE.DataTexture(data, width, height, format, type);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  texture.name = "ReactiveWaterBathymetry";
  return texture;
}

export function buildFieldUvGlsl(bounds: ResolvedBounds): string {
  return `
  vec2 fieldUV(vec2 p) {
    return (p - vec2(${bounds.centerX.toExponential(12)}, ${bounds.centerZ.toExponential(12)}))
      / vec2(${bounds.spanX.toExponential(12)}, ${bounds.spanZ.toExponential(12)}) + 0.5;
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
    return uBathymetryRange.x + textureLod(uBathymetry, uv, 0.0).r * uBathymetryRange.y;
  }
`;
  }
  return `
  uniform sampler2D uBathymetry;
  float sampleBathymetry(vec2 uv) {
    return textureLod(uBathymetry, uv, 0.0).r;
  }
`;
}
