import type { UiMaterialWashStyle } from "./tokens.js";

export interface ProceduralSurfaceTextureOptions {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  readonly dpr?: number;
  readonly style: Exclude<UiMaterialWashStyle, "none">;
  readonly baseColor?: readonly [number, number, number];
  readonly tintColor?: readonly [number, number, number];
  /** Grain/wash contrast intensity (0..1). Default 0.35. */
  readonly intensity?: number;
  /** Optional Document factory to materialize an HTMLCanvasElement when running in browser. */
  readonly documentRef?: Document | null;
}

export interface ProceduralSurfaceTextureResult {
  readonly cacheKey: string;
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly dpr: number;
  readonly style: Exclude<UiMaterialWashStyle, "none">;
  readonly pixels: Uint8ClampedArray;
  readonly canvas?: HTMLCanvasElement;
  readonly dataUrl?: string;
}

const MAX_TEXTURE_CACHE_ENTRIES = 24;
const textureCache = new Map<string, ProceduralSurfaceTextureResult>();

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

export function buildProceduralTextureCacheKey(opts: ProceduralSurfaceTextureOptions): string {
  const dpr = Math.max(1, Math.min(3, Number.isFinite(opts.dpr) ? Number(opts.dpr) : 1));
  const w = Math.max(8, Math.min(512, Math.round(opts.width)));
  const h = Math.max(8, Math.min(512, Math.round(opts.height)));
  const base = opts.baseColor ?? [24, 28, 36];
  const tint = opts.tintColor ?? [216, 198, 162];
  const intensity = Math.max(0, Math.min(1, opts.intensity ?? 0.35));
  return [
    Math.trunc(opts.seed),
    w,
    h,
    dpr,
    opts.style,
    `${base[0]},${base[1]},${base[2]}`,
    `${tint[0]},${tint[1]},${tint[2]}`,
    intensity,
  ].join("|");
}

/**
 * Generates and caches a deterministic seeded procedural wash / paper / brushed-metal / lacquer
 * surface texture keyed by `(seed, width, height, dpr, style, colors, intensity)`.
 * Runs cleanly in both browser Canvas2D and headless Node test environments.
 */
export function createProceduralSurfaceTexture(
  opts: ProceduralSurfaceTextureOptions,
): ProceduralSurfaceTextureResult {
  const cacheKey = buildProceduralTextureCacheKey(opts);
  const doc = opts.documentRef !== undefined ? opts.documentRef : typeof document !== "undefined" ? document : null;
  const existing = textureCache.get(cacheKey);
  if (existing && (doc ? existing.canvas?.ownerDocument === doc : !existing.canvas)) {
    // Refresh LRU order
    textureCache.delete(cacheKey);
    textureCache.set(cacheKey, existing);
    return existing;
  }

  const dpr = Math.max(1, Math.min(3, Number.isFinite(opts.dpr) ? Number(opts.dpr) : 1));
  const width = Math.max(8, Math.min(512, Math.round(opts.width)));
  const height = Math.max(8, Math.min(512, Math.round(opts.height)));
  const widthPx = Math.max(8, Math.min(1024, Math.round(width * dpr)));
  const heightPx = Math.max(8, Math.min(1024, Math.round(height * dpr)));
  const base = opts.baseColor ?? [24, 28, 36];
  const tint = opts.tintColor ?? [216, 198, 162];
  const intensity = Math.max(0, Math.min(1, opts.intensity ?? 0.35));
  const rng = mulberry32(Math.trunc(opts.seed) ^ (widthPx * 31) ^ (heightPx * 131));

  const pixels = new Uint8ClampedArray(widthPx * heightPx * 4);

  // Precompute subtle directional bands for brushed-metal / paper fiber
  const rowBias = new Float32Array(heightPx);
  const colBias = new Float32Array(widthPx);
  for (let y = 0; y < heightPx; y++) rowBias[y] = (rng() - 0.5) * 2;
  for (let x = 0; x < widthPx; x++) colBias[x] = (rng() - 0.5) * 2;

  for (let y = 0; y < heightPx; y++) {
    const ny = y / Math.max(1, heightPx - 1);
    for (let x = 0; x < widthPx; x++) {
      const nx = x / Math.max(1, widthPx - 1);
      const n = rng() - 0.5;
      let delta = 0;
      let tintBlend = 0;

      switch (opts.style) {
        case "brushed-metal": {
          const streak = rowBias[y]! * 0.72 + n * 0.28;
          const sheen = Math.sin((nx * 1.4 + ny * 0.35) * Math.PI) * 0.35;
          delta = (streak * 22 + sheen * 18) * intensity;
          tintBlend = Math.max(0, sheen * 0.22 * intensity);
          break;
        }
        case "paper": {
          const fiber = (rowBias[y]! * 0.25 + colBias[x]! * 0.25 + n * 0.85);
          const vignette = Math.hypot(nx - 0.5, ny - 0.5);
          delta = (fiber * 18 - vignette * 12) * intensity;
          tintBlend = Math.max(0, (0.5 - vignette) * 0.18 * intensity);
          break;
        }
        case "lacquer": {
          const grad = (1 - ny) * 0.65 + (1 - nx) * 0.15;
          const microSpeck = rng() > 0.985 ? 28 : n * 6;
          delta = (grad * 20 + microSpeck) * intensity;
          tintBlend = grad * 0.16 * intensity;
          break;
        }
        case "canvas-grain": {
          const weave = ((x & 1) === (y & 1) ? 1 : -1) * 0.35 + n * 0.65;
          delta = weave * 14 * intensity;
          tintBlend = Math.max(0, (n + 0.5) * 0.08 * intensity);
          break;
        }
        case "wash": {
          const wave = Math.sin(nx * Math.PI * 2.1 + ny * 1.3) * 0.5 + 0.5;
          delta = ((wave - 0.5) * 24 + n * 10) * intensity;
          tintBlend = wave * 0.28 * intensity;
          break;
        }
      }

      const idx = (y * widthPx + x) * 4;
      pixels[idx] = clampByte(base[0] * (1 - tintBlend) + tint[0] * tintBlend + delta);
      pixels[idx + 1] = clampByte(base[1] * (1 - tintBlend) + tint[1] * tintBlend + delta);
      pixels[idx + 2] = clampByte(base[2] * (1 - tintBlend) + tint[2] * tintBlend + delta);
      pixels[idx + 3] = 255;
    }
  }

  let canvas: HTMLCanvasElement | undefined;
  let dataUrl: string | undefined;

  if (doc && typeof doc.createElement === "function") {
    try {
      const c = doc.createElement("canvas");
      c.width = widthPx;
      c.height = heightPx;
      const ctx = c.getContext?.("2d");
      if (ctx && typeof ctx.createImageData === "function" && typeof ctx.putImageData === "function") {
        const imgData = ctx.createImageData(widthPx, heightPx);
        imgData.data.set(pixels);
        ctx.putImageData(imgData, 0, 0);
        canvas = c;
        if (typeof c.toDataURL === "function") {
          dataUrl = c.toDataURL("image/png");
        }
      }
    } catch {
      // Headless or mocked DOM without full 2D canvas support — keep raw pixels intact.
    }
  }

  const result: ProceduralSurfaceTextureResult = {
    cacheKey,
    seed: Math.trunc(opts.seed),
    width,
    height,
    widthPx,
    heightPx,
    dpr,
    style: opts.style,
    pixels,
    ...(canvas ? { canvas } : {}),
    ...(dataUrl ? { dataUrl } : {}),
  };

  if (textureCache.size >= MAX_TEXTURE_CACHE_ENTRIES) {
    const oldestKey = textureCache.keys().next().value;
    if (oldestKey !== undefined) textureCache.delete(oldestKey);
  }
  textureCache.set(cacheKey, result);
  return result;
}

export function getProceduralTextureCacheSize(): number {
  return textureCache.size;
}

export function clearProceduralTextureCache(): void {
  textureCache.clear();
}
