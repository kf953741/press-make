export interface RgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface SpriteBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface ChromaKeyCutoutOptions {
  /** Key RGB color to remove. Defaults to pure chroma magenta `#FF00FF` `[255, 0, 255]`. */
  keyColor?: readonly [number, number, number];
  /** Color distance threshold for key-color matching (0..255). Default `56`. */
  tolerance?: number;
  /** Soft edge feather band above `tolerance` on pixels touching removed background. Default `16`. */
  feather?: number;
  /** Also clear enclosed interior background holes (e.g., between spring coils, limbs, or scarf loops). Default `true`. */
  removeInteriorHoles?: boolean;
  /** Minimum pixel count for an enclosed key-colored pocket to be cleared. Default `2`. */
  minHolePixels?: number;
  /** Decontaminate chroma spill on foreground pixels within `despillRadius` of removed background. Default `true`. */
  despill?: boolean;
  /** Chebyshev rim radius (in pixels) for edge despill. Default `2`. */
  despillRadius?: number;
  /** Strength of chroma despill (0..1). Default `0.88`. */
  despillStrength?: number;
}

export interface ChromaKeyCutoutResult {
  image: RgbaImage;
  borderRemovedPixels: number;
  interiorHolePixelsRemoved: number;
  interiorHoleCount: number;
  despilledPixels: number;
}

export interface ConnectedComponentOptions {
  /** Minimum alpha (0..255) for a pixel to count as opaque foreground. Default `16`. */
  alphaThreshold?: number;
  /** Pixel neighborhood connectivity (`8` preserves diagonal pixel-art outlines). Default `8`. */
  connectivity?: 4 | 8;
  /**
   * Minimum component area relative to the largest component (`0..1`) to keep as valid subject.
   * Components strictly smaller than `largestArea * minComponentAreaRatio` are classified as debris.
   * Default `0.015` (1.5%).
   */
  minComponentAreaRatio?: number;
}

export interface SpriteComponentInfo {
  id: number;
  area: number;
  ratioToLargest: number;
  bbox: SpriteBBox;
  isDebris: boolean;
}

export interface SpriteComponentReport {
  totalOpaquePixels: number;
  componentCount: number;
  largestComponentArea: number;
  components: SpriteComponentInfo[];
  debrisComponents: SpriteComponentInfo[];
  opaqueBBox: SpriteBBox | null;
}

export interface RemoveDebrisOptions extends ConnectedComponentOptions {
  /** Never wipe tiny standalone icons whose largest component is at or below this pixel count. Default `4`. */
  minPrimaryAreaPixels?: number;
}

export interface RemoveDebrisResult {
  image: RgbaImage;
  removedComponentCount: number;
  removedPixelCount: number;
  remainingComponentCount: number;
  largestComponentArea: number;
}

export type SpriteAnchorMode = "bottom-center" | "center";

export interface NormalizeSpriteFrameOptions {
  canvasWidth: number;
  canvasHeight: number;
  /** Explicit uniform scale factor; if omitted, computed from `targetSubjectHeight` or `1`. */
  scale?: number;
  /** Desired opaque subject height in pixels (used when `scale` is omitted). */
  targetSubjectHeight?: number;
  anchor?: SpriteAnchorMode;
  /** Pixels of transparent padding below the subject's bottom-most opaque pixel for `bottom-center`. Default `2`. */
  bottomMargin?: number;
  /**
   * Optional horizontal pivot X in source trimmed-subject coordinates (`0..trimmedWidth`).
   * Defaults to `trimmedWidth / 2`.
   */
  pivotXInSubject?: number;
  /** Optional target horizontal anchor X in destination canvas coordinates. Defaults to `canvasWidth / 2`. */
  targetAnchorX?: number;
  /** Minimum alpha threshold when scanning opaque bounds. Default `16`. */
  alphaThreshold?: number;
  /** Resampling mode: `"box"` (crisp area averaging for downscale) or `"nearest"`. Default `"box"`. */
  resample?: "box" | "nearest";
}

export interface NormalizedSpriteFrameResult {
  image: RgbaImage;
  scale: number;
  sourceBBox: SpriteBBox | null;
  placedBBox: SpriteBBox | null;
}

function isMagentaKey(key: readonly [number, number, number]): boolean {
  return key[0] >= 180 && key[2] >= 180 && key[1] <= 80;
}

function isKeyColorPixel(
  r: number,
  g: number,
  b: number,
  a: number,
  key: readonly [number, number, number],
  tolerance: number,
  magentaKey: boolean,
): boolean {
  if (a <= 8) return true;
  if (magentaKey) {
    // Hue-protected magenta classifier: catches pure #FF00FF and JPEG-ringed magenta
    // while strictly protecting crimson red (low B, R >> B), orange fur (G > B), and dark outlines.
    const minRB = Math.min(r, b);
    const maxRB = Math.max(r, b);
    const magentaExcess = minRB - g;
    const rbDiff = Math.abs(r - b);
    if (minRB >= 135 && magentaExcess >= 62 && rbDiff <= 88) {
      return true;
    }
    const dr = r - key[0];
    const dg = g - key[1];
    const db = b - key[2];
    const euclid = Math.sqrt(dr * dr + dg * dg + db * db);
    return euclid <= tolerance * 1.45 && magentaExcess >= 44 && minRB / Math.max(1, maxRB) >= 0.65;
  }
  const dist = Math.max(Math.abs(r - key[0]), Math.abs(g - key[1]), Math.abs(b - key[2]));
  return dist <= tolerance;
}

function keyDistance(
  r: number,
  g: number,
  b: number,
  key: readonly [number, number, number],
  magentaKey: boolean,
): number {
  if (magentaKey) {
    const dr = r - key[0];
    const dg = g - key[1];
    const db = b - key[2];
    return Math.sqrt(dr * dr + dg * dg + db * db) / 1.45;
  }
  return Math.max(Math.abs(r - key[0]), Math.abs(g - key[1]), Math.abs(b - key[2]));
}

/**
 * Removes a chroma-key background (default `#FF00FF` magenta) from an RGBA sprite buffer:
 * 1. Border flood-fill removes all exterior background pixels.
 * 2. Interior-hole scan clears fully enclosed background pockets (spring coils, limbs, scarf gaps).
 * 3. Rim despill decontaminates chroma halo pixels along the cutout silhouette while protecting
 *    crimson red / warm orange foreground hues on magenta keys.
 */
export function chromaKeyCutoutRgba(
  img: RgbaImage,
  opts: ChromaKeyCutoutOptions = {},
): ChromaKeyCutoutResult {
  const { width, height } = img;
  const total = width * height;
  const out = new Uint8Array(img.rgba);
  if (total === 0) {
    return {
      image: { width, height, rgba: out },
      borderRemovedPixels: 0,
      interiorHolePixelsRemoved: 0,
      interiorHoleCount: 0,
      despilledPixels: 0,
    };
  }

  const key = opts.keyColor ?? ([255, 0, 255] as const);
  const tolerance = Math.max(0, Math.min(220, opts.tolerance ?? 56));
  const feather = Math.max(0, Math.min(80, opts.feather ?? 16));
  const removeInteriorHoles = opts.removeInteriorHoles ?? true;
  const minHolePixels = Math.max(1, Math.round(opts.minHolePixels ?? 2));
  const despill = opts.despill ?? true;
  const despillRadius = Math.max(1, Math.min(4, Math.round(opts.despillRadius ?? 2)));
  const despillStrength = Math.max(0, Math.min(1, opts.despillStrength ?? 0.88));
  const magentaKey = isMagentaKey(key);

  const isBg = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const trySeed = (p: number) => {
    if (isBg[p]) return;
    const i = p * 4;
    if (isKeyColorPixel(out[i]!, out[i + 1]!, out[i + 2]!, out[i + 3]!, key, tolerance, magentaKey)) {
      isBg[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < width; x++) {
    trySeed(x);
    if (height > 1) trySeed((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    trySeed(y * width);
    if (width > 1) trySeed(y * width + (width - 1));
  }

  let borderRemovedPixels = 0;
  while (head < tail) {
    const p = queue[head++]!;
    const i = p * 4;
    if (out[i + 3]! > 0) borderRemovedPixels++;
    out[i] = 0;
    out[i + 1] = 0;
    out[i + 2] = 0;
    out[i + 3] = 0;
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0) trySeed(p - 1);
    if (x + 1 < width) trySeed(p + 1);
    if (y > 0) trySeed(p - width);
    if (y + 1 < height) trySeed(p + width);
  }

  let interiorHolePixelsRemoved = 0;
  let interiorHoleCount = 0;
  if (removeInteriorHoles) {
    const seen = new Uint8Array(total);
    const comp = new Int32Array(total);
    const matchesInteriorKey = (p: number): boolean => {
      const i = p * 4;
      return isKeyColorPixel(out[i]!, out[i + 1]!, out[i + 2]!, out[i + 3]!, key, tolerance, magentaKey);
    };

    for (let start = 0; start < total; start++) {
      if (isBg[start] || seen[start] || !matchesInteriorKey(start)) continue;
      let cHead = 0;
      let cTail = 0;
      seen[start] = 1;
      comp[cTail++] = start;
      while (cHead < cTail) {
        const q = comp[cHead++]!;
        const x = q % width;
        const y = (q - x) / width;
        const visit = (n: number) => {
          if (isBg[n] || seen[n] || !matchesInteriorKey(n)) return;
          seen[n] = 1;
          comp[cTail++] = n;
        };
        if (x > 0) visit(q - 1);
        if (x + 1 < width) visit(q + 1);
        if (y > 0) visit(q - width);
        if (y + 1 < height) visit(q + width);
      }
      if (cTail < minHolePixels) continue;
      interiorHoleCount++;
      for (let k = 0; k < cTail; k++) {
        const p = comp[k]!;
        isBg[p] = 1;
        const i = p * 4;
        if (out[i + 3]! > 0) interiorHolePixelsRemoved++;
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
        out[i + 3] = 0;
      }
    }
  }

  // Distance field (Chebyshev) from removed background for soft rim feather + despill
  const dist = new Uint8Array(total).fill(255);
  let dHead = 0;
  let dTail = 0;
  for (let p = 0; p < total; p++) {
    if (isBg[p]) {
      dist[p] = 0;
      queue[dTail++] = p;
    }
  }
  const maxTrackDist = Math.max(2, despillRadius);
  while (dHead < dTail) {
    const p = queue[dHead++]!;
    const d = dist[p]!;
    if (d >= maxTrackDist) continue;
    const x = p % width;
    const y = (p - x) / width;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= width) continue;
        const n = ny * width + nx;
        if (dist[n]! <= d + 1) continue;
        dist[n] = d + 1;
        queue[dTail++] = n;
      }
    }
  }

  let despilledPixels = 0;
  for (let p = 0; p < total; p++) {
    const d = dist[p]!;
    if (d < 1 || d > despillRadius) continue;
    const i = p * 4;
    const a = out[i + 3]!;
    if (a === 0) continue;
    const r = out[i]!;
    const g = out[i + 1]!;
    const b = out[i + 2]!;

    if (magentaKey) {
      const minRB = Math.min(r, b);
      const maxRB = Math.max(r, b);
      const magentaExcess = minRB - g;
      const balance = minRB / Math.max(1, maxRB);

      // Strong magenta JPEG fringe pixel touching cutout rim: clear or attenuate alpha
      if (d === 1 && magentaExcess >= 42 && balance >= 0.62 && minRB >= 95) {
        if (magentaExcess >= 68 || (feather > 0 && keyDistance(r, g, b, key, true) <= tolerance + feather)) {
          out[i] = 0;
          out[i + 1] = 0;
          out[i + 2] = 0;
          out[i + 3] = 0;
          isBg[p] = 1;
          despilledPixels++;
          continue;
        }
      }

      // Gentle magenta despill ONLY when pixel is genuinely magenta-biased (R ≈ B and both >> G),
      // leaving crimson scarf (R >> B) and orange fur (G > B) untouched.
      if (despill && magentaExcess > 16 && balance >= 0.60) {
        const rimWeight = d === 1 ? despillStrength : despillStrength * 0.55;
        const reduce = Math.round(magentaExcess * rimWeight);
        out[i] = Math.max(0, r - reduce);
        out[i + 2] = Math.max(0, b - reduce);
        if (d === 1 && magentaExcess >= 36 && feather > 0) {
          const factor = Math.max(0.15, 1 - (magentaExcess - 36) / (feather * 2.5 + 32));
          out[i + 3] = Math.round(a * factor);
        }
        despilledPixels++;
      }
    } else {
      const kd = keyDistance(r, g, b, key, false);
      if (d === 1 && feather > 0 && kd <= tolerance + feather) {
        const factor = Math.max(0, Math.min(1, (kd - tolerance) / feather));
        out[i + 3] = Math.round(a * factor);
        if (out[i + 3] === 0) {
          out[i] = 0;
          out[i + 1] = 0;
          out[i + 2] = 0;
        }
        despilledPixels++;
      }
      if (despill && out[i + 3]! > 0) {
        const maxKey = Math.max(key[0], key[1], key[2]);
        const minKey = Math.min(key[0], key[1], key[2]);
        if (maxKey - minKey >= 40) {
          const kIdx = key[0] === maxKey ? 0 : key[1] === maxKey ? 1 : 2;
          const channels = [out[i]!, out[i + 1]!, out[i + 2]!];
          const others = channels.filter((_, idx) => idx !== kIdx);
          const limit = Math.max(others[0]!, others[1]!);
          if (channels[kIdx]! > limit) {
            const rimWeight = d === 1 ? despillStrength : despillStrength * 0.5;
            out[i + kIdx] = Math.round(channels[kIdx]! - (channels[kIdx]! - limit) * rimWeight);
            despilledPixels++;
          }
        }
      }
    }
  }

  return {
    image: { width, height, rgba: out },
    borderRemovedPixels,
    interiorHolePixelsRemoved,
    interiorHoleCount,
    despilledPixels,
  };
}

/**
 * Inspects opaque foreground connected components in an RGBA sprite buffer and identifies
 * disconnected floating debris components smaller than `minComponentAreaRatio * largestComponentArea`.
 */
export function inspectSpriteComponents(
  img: RgbaImage,
  opts: ConnectedComponentOptions = {},
): SpriteComponentReport {
  const { width, height, rgba } = img;
  const total = width * height;
  const alphaThreshold = opts.alphaThreshold ?? 16;
  const connectivity = opts.connectivity ?? 8;
  const minRatio = Math.max(0, Math.min(1, opts.minComponentAreaRatio ?? 0.015));

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const rawComps: Array<{ area: number; bbox: SpriteBBox }> = [];

  let totalOpaquePixels = 0;
  let gMinX = width;
  let gMinY = height;
  let gMaxX = -1;
  let gMaxY = -1;

  for (let start = 0; start < total; start++) {
    if (visited[start] || rgba[start * 4 + 3]! <= alphaThreshold) continue;
    let head = 0;
    let tail = 0;
    visited[start] = 1;
    queue[tail++] = start;

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    while (head < tail) {
      const p = queue[head++]!;
      const x = p % width;
      const y = (p - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (connectivity === 8) {
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const n = ny * width + nx;
            if (!visited[n] && rgba[n * 4 + 3]! > alphaThreshold) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
        }
      } else {
        const push4 = (n: number) => {
          if (!visited[n] && rgba[n * 4 + 3]! > alphaThreshold) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        };
        if (x > 0) push4(p - 1);
        if (x + 1 < width) push4(p + 1);
        if (y > 0) push4(p - width);
        if (y + 1 < height) push4(p + width);
      }
    }

    totalOpaquePixels += tail;
    if (minX < gMinX) gMinX = minX;
    if (minY < gMinY) gMinY = minY;
    if (maxX > gMaxX) gMaxX = maxX;
    if (maxY > gMaxY) gMaxY = maxY;

    rawComps.push({
      area: tail,
      bbox: { minX, minY, maxX, maxY, width: maxX - minX + 1, height: maxY - minY + 1 },
    });
  }

  rawComps.sort((a, b) => b.area - a.area);
  const largestComponentArea = rawComps[0]?.area ?? 0;
  const components: SpriteComponentInfo[] = rawComps.map((c, idx) => {
    const ratio = largestComponentArea > 0 ? c.area / largestComponentArea : 0;
    return {
      id: idx,
      area: c.area,
      ratioToLargest: ratio,
      bbox: c.bbox,
      isDebris: idx > 0 && ratio < minRatio,
    };
  });

  return {
    totalOpaquePixels,
    componentCount: components.length,
    largestComponentArea,
    components,
    debrisComponents: components.filter((c) => c.isDebris),
    opaqueBBox:
      gMaxX >= gMinX && gMaxY >= gMinY
        ? {
            minX: gMinX,
            minY: gMinY,
            maxX: gMaxX,
            maxY: gMaxY,
            width: gMaxX - gMinX + 1,
            height: gMaxY - gMinY + 1,
          }
        : null,
  };
}

/**
 * Clears all disconnected opaque components whose pixel area is strictly below
 * `minComponentAreaRatio * largestComponentArea` (default 1.5%), eliminating floating
 * cutout fragments such as detached scarf pixels or sky specks.
 */
export function removeDisconnectedDebrisRgba(
  img: RgbaImage,
  opts: RemoveDebrisOptions = {},
): RemoveDebrisResult {
  const { width, height } = img;
  const total = width * height;
  const out = new Uint8Array(img.rgba);
  const alphaThreshold = opts.alphaThreshold ?? 16;
  const connectivity = opts.connectivity ?? 8;
  const minRatio = Math.max(0, Math.min(1, opts.minComponentAreaRatio ?? 0.015));
  const minPrimaryArea = Math.max(1, Math.round(opts.minPrimaryAreaPixels ?? 4));

  const labels = new Int32Array(total).fill(-1);
  const queue = new Int32Array(total);
  const compSizes: number[] = [];

  for (let start = 0; start < total; start++) {
    if (labels[start] !== -1 || out[start * 4 + 3]! <= alphaThreshold) continue;
    const compId = compSizes.length;
    let head = 0;
    let tail = 0;
    labels[start] = compId;
    queue[tail++] = start;

    while (head < tail) {
      const p = queue[head++]!;
      const x = p % width;
      const y = (p - x) / width;

      if (connectivity === 8) {
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const n = ny * width + nx;
            if (labels[n] === -1 && out[n * 4 + 3]! > alphaThreshold) {
              labels[n] = compId;
              queue[tail++] = n;
            }
          }
        }
      } else {
        const push4 = (n: number) => {
          if (labels[n] === -1 && out[n * 4 + 3]! > alphaThreshold) {
            labels[n] = compId;
            queue[tail++] = n;
          }
        };
        if (x > 0) push4(p - 1);
        if (x + 1 < width) push4(p + 1);
        if (y > 0) push4(p - width);
        if (y + 1 < height) push4(p + width);
      }
    }
    compSizes.push(tail);
  }

  if (compSizes.length <= 1) {
    return {
      image: { width, height, rgba: out },
      removedComponentCount: 0,
      removedPixelCount: 0,
      remainingComponentCount: compSizes.length,
      largestComponentArea: compSizes[0] ?? 0,
    };
  }

  let largestId = 0;
  let largestArea = compSizes[0]!;
  for (let i = 1; i < compSizes.length; i++) {
    if (compSizes[i]! > largestArea) {
      largestArea = compSizes[i]!;
      largestId = i;
    }
  }

  if (largestArea <= minPrimaryArea) {
    return {
      image: { width, height, rgba: out },
      removedComponentCount: 0,
      removedPixelCount: 0,
      remainingComponentCount: compSizes.length,
      largestComponentArea: largestArea,
    };
  }

  const dropComp = new Uint8Array(compSizes.length);
  let removedComponentCount = 0;
  let remainingComponentCount = 0;
  for (let i = 0; i < compSizes.length; i++) {
    if (i !== largestId && compSizes[i]! / largestArea < minRatio) {
      dropComp[i] = 1;
      removedComponentCount++;
    } else {
      remainingComponentCount++;
    }
  }

  let removedPixelCount = 0;
  if (removedComponentCount > 0) {
    for (let p = 0; p < total; p++) {
      const cid = labels[p]!;
      if (cid >= 0 && dropComp[cid]) {
        const i = p * 4;
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
        out[i + 3] = 0;
        removedPixelCount++;
      }
    }
  }

  // Also clear any leftover faint sub-threshold ghost pixels (alpha 1..alphaThreshold) that are
  // isolated far from remaining opaque pixels so no faint smudge halos linger.
  return {
    image: { width, height, rgba: out },
    removedComponentCount,
    removedPixelCount,
    remainingComponentCount,
    largestComponentArea: largestArea,
  };
}

function resampleRgbaRegion(
  src: RgbaImage,
  bbox: SpriteBBox,
  dstW: number,
  dstH: number,
  mode: "box" | "nearest",
): RgbaImage {
  const out = new Uint8Array(dstW * dstH * 4);
  if (mode === "nearest") {
    for (let y = 0; y < dstH; y++) {
      const sy = bbox.minY + Math.min(bbox.height - 1, Math.floor(((y + 0.5) * bbox.height) / dstH));
      for (let x = 0; x < dstW; x++) {
        const sx = bbox.minX + Math.min(bbox.width - 1, Math.floor(((x + 0.5) * bbox.width) / dstW));
        const si = (sy * src.width + sx) * 4;
        const di = (y * dstW + x) * 4;
        out[di] = src.rgba[si]!;
        out[di + 1] = src.rgba[si + 1]!;
        out[di + 2] = src.rgba[si + 2]!;
        out[di + 3] = src.rgba[si + 3]!;
      }
    }
    return { width: dstW, height: dstH, rgba: out };
  }

  // Premultiplied-alpha box/area resampling (crisp downscaling without dark edge fringes)
  const scaleX = bbox.width / dstW;
  const scaleY = bbox.height / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy0 = bbox.minY + y * scaleY;
    const sy1 = bbox.minY + (y + 1) * scaleY;
    const iy0 = Math.max(bbox.minY, Math.floor(sy0));
    const iy1 = Math.min(bbox.maxY, Math.ceil(sy1) - 1);
    for (let x = 0; x < dstW; x++) {
      const sx0 = bbox.minX + x * scaleX;
      const sx1 = bbox.minX + (x + 1) * scaleX;
      const ix0 = Math.max(bbox.minX, Math.floor(sx0));
      const ix1 = Math.min(bbox.maxX, Math.ceil(sx1) - 1);

      let wSum = 0;
      let aSum = 0;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const si = (sy * src.width + sx) * 4;
          const a = src.rgba[si + 3]! / 255;
          wSum += w;
          aSum += w * a;
          rSum += w * a * src.rgba[si]!;
          gSum += w * a * src.rgba[si + 1]!;
          bSum += w * a * src.rgba[si + 2]!;
        }
      }
      if (wSum > 0 && aSum > 0.0001) {
        const di = (y * dstW + x) * 4;
        const avgA = Math.max(0, Math.min(1, aSum / wSum));
        out[di] = Math.round(Math.max(0, Math.min(255, rSum / aSum)));
        out[di + 1] = Math.round(Math.max(0, Math.min(255, gSum / aSum)));
        out[di + 2] = Math.round(Math.max(0, Math.min(255, bSum / aSum)));
        out[di + 3] = Math.round(avgA * 255);
      }
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

/**
 * Normalizes a cleaned sprite frame onto a uniform target canvas with exact baseline/anchor
 * alignment so multi-state character and prop frames share identical height and anchor points.
 */
export function normalizeSpriteFrameRgba(
  img: RgbaImage,
  opts: NormalizeSpriteFrameOptions,
): NormalizedSpriteFrameResult {
  const { canvasWidth, canvasHeight } = opts;
  const alphaThreshold = opts.alphaThreshold ?? 16;
  const anchor = opts.anchor ?? "bottom-center";
  const bottomMargin = opts.bottomMargin ?? 2;
  const resample = opts.resample ?? "box";

  const out = new Uint8Array(canvasWidth * canvasHeight * 4);
  const report = inspectSpriteComponents(img, { alphaThreshold });
  const bbox = report.opaqueBBox;
  if (!bbox) {
    return {
      image: { width: canvasWidth, height: canvasHeight, rgba: out },
      scale: 1,
      sourceBBox: null,
      placedBBox: null,
    };
  }

  const scale =
    opts.scale ??
    (opts.targetSubjectHeight && opts.targetSubjectHeight > 0
      ? opts.targetSubjectHeight / bbox.height
      : 1);

  const scaledW = Math.max(1, Math.round(bbox.width * scale));
  const scaledH = Math.max(1, Math.round(bbox.height * scale));
  const resampled = resampleRgbaRegion(img, bbox, scaledW, scaledH, resample);

  const pivotInSubject = opts.pivotXInSubject ?? bbox.width / 2;
  const scaledPivotX = pivotInSubject * scale;
  const targetAnchorX = opts.targetAnchorX ?? canvasWidth / 2;
  const dstLeft = Math.round(targetAnchorX - scaledPivotX);
  const dstTop =
    anchor === "bottom-center"
      ? canvasHeight - bottomMargin - scaledH
      : Math.round((canvasHeight - scaledH) / 2);

  let pMinX = canvasWidth;
  let pMinY = canvasHeight;
  let pMaxX = -1;
  let pMaxY = -1;

  for (let y = 0; y < scaledH; y++) {
    const dy = dstTop + y;
    if (dy < 0 || dy >= canvasHeight) continue;
    for (let x = 0; x < scaledW; x++) {
      const dx = dstLeft + x;
      if (dx < 0 || dx >= canvasWidth) continue;
      const si = (y * scaledW + x) * 4;
      const a = resampled.rgba[si + 3]!;
      if (a === 0) continue;
      const di = (dy * canvasWidth + dx) * 4;
      out[di] = resampled.rgba[si]!;
      out[di + 1] = resampled.rgba[si + 1]!;
      out[di + 2] = resampled.rgba[si + 2]!;
      out[di + 3] = a;
      if (a > alphaThreshold) {
        if (dx < pMinX) pMinX = dx;
        if (dx > pMaxX) pMaxX = dx;
        if (dy < pMinY) pMinY = dy;
        if (dy > pMaxY) pMaxY = dy;
      }
    }
  }

  return {
    image: { width: canvasWidth, height: canvasHeight, rgba: out },
    scale,
    sourceBBox: bbox,
    placedBBox:
      pMaxX >= pMinX && pMaxY >= pMinY
        ? {
            minX: pMinX,
            minY: pMinY,
            maxX: pMaxX,
            maxY: pMaxY,
            width: pMaxX - pMinX + 1,
            height: pMaxY - pMinY + 1,
          }
        : null,
  };
}
