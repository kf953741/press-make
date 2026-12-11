import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AssetsManifestSchema,
  AssetSlotEntrySchema,
  INFLATE_3D_LIMITS,
  INFLATE_3D_PRESET_SPECS,
  INFLATE_3D_PROVIDER,
  InflateImageTo3DConfigSchema,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  assertInflate3DModelsOutputPath,
  assertTrackedSourcePath,
  type AssetProvenance,
  type AssetsManifest,
  type GlbRuntimeIntake,
  type Inflate3DBackMode,
  type Inflate3DBackgroundMode,
  type Inflate3DOrientation,
  type Inflate3DPresetId,
  type Inflate3DProfile,
  type InflateImageTo3DConfig,
} from "@pressmake/protocol";
import { CHUNK_TYPE_BIN, CHUNK_TYPE_JSON, GLB_MAGIC, GLB_VERSION_2, sha256Hex } from "@pressmake/protocol/node";
import { inspectGlbBuffer, type GlbInspectionReport } from "./glb.js";
import { findModel3dSlotsAtPath } from "./glb-generator.js";
import { assessGlbRuntimeIntake } from "./glb-runtime-intake.js";
import { MAX_IMAGE_PIXELS, probeImageBytes } from "./image-probe.js";
import { readRegularFileBounded, type RestrictedWorkspaceOps } from "./sandbox.js";

// ============================================================================
// Sharp Loader (matches glb-wasm-optimizer.ts for dev + packaged Electron apps)
// ============================================================================

interface SharpRawInfo {
  width: number;
  height: number;
  channels: number;
}

interface SharpPipelineLike {
  rotate(): SharpPipelineLike;
  resize(opts: {
    width?: number;
    height?: number;
    fit?: "inside" | "fill" | "contain" | "cover";
    withoutEnlargement?: boolean;
    kernel?: string;
  }): SharpPipelineLike;
  ensureAlpha(): SharpPipelineLike;
  removeAlpha(): SharpPipelineLike;
  raw(): SharpPipelineLike;
  png(opts?: { compressionLevel?: number }): SharpPipelineLike;
  toBuffer(opts: { resolveWithObject: true }): Promise<{ data: Buffer; info: SharpRawInfo }>;
  toBuffer(): Promise<Buffer>;
}

interface SharpFactoryLike {
  (
    input: Buffer | Uint8Array,
    opts?: {
      limitInputPixels?: number;
      raw?: { width: number; height: number; channels: number };
    },
  ): SharpPipelineLike;
  kernel?: { lanczos3?: string };
}

const inflateRequire = createRequire(import.meta.url);
const SHARP_PACKAGE_NAME = "sharp";
let cachedSharpLookup: { loaded: boolean; fn: SharpFactoryLike | null } | null = null;

function resolveSharpModuleCandidates(): string[] {
  const candidates: string[] = [SHARP_PACKAGE_NAME];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "pressmake-runtime", "sharp", "node_modules", SHARP_PACKAGE_NAME));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "../sharp/node_modules", SHARP_PACKAGE_NAME));
    candidates.push(path.resolve(here, "../extra-runtime/sharp/node_modules", SHARP_PACKAGE_NAME));
    candidates.push(path.resolve(here, "../../extra-runtime/sharp/node_modules", SHARP_PACKAGE_NAME));
  } catch {
    // ignore
  }
  return candidates;
}

function loadSharpModule(): SharpFactoryLike {
  if (!cachedSharpLookup) {
    let found: SharpFactoryLike | null = null;
    for (const candidate of resolveSharpModuleCandidates()) {
      if (candidate !== SHARP_PACKAGE_NAME && !existsSync(candidate)) continue;
      try {
        const mod = inflateRequire(candidate) as SharpFactoryLike | { default?: SharpFactoryLike };
        const fn = typeof mod === "function" ? mod : mod?.default;
        if (typeof fn === "function") {
          found = fn;
          break;
        }
      } catch {
        // try next candidate
      }
    }
    cachedSharpLookup = { loaded: true, fn: found };
  }
  if (!cachedSharpLookup.fn) {
    throw new Error("sharp native module is required for 2D-to-3D image inflation");
  }
  return cachedSharpLookup.fn;
}

// ============================================================================
// Public Types
// ============================================================================

export interface InflateImageTo3DOptions extends InflateImageTo3DConfig {
  readonly signal?: AbortSignal;
}

export interface InflateImageTo3DResult {
  readonly glbBuffer: Buffer;
  readonly report: GlbInspectionReport;
  readonly intake: GlbRuntimeIntake;
  readonly triangleCount: number;
  readonly vertexCount: number;
  readonly dimensionsMeters: { readonly x: number; readonly y: number; readonly z: number };
  readonly signedVolumeCubicMeters: number;
  readonly preset: Inflate3DPresetId;
  readonly profile: Inflate3DProfile;
  readonly orient: Inflate3DOrientation;
  readonly back: Inflate3DBackMode;
  readonly backScale: number;
  readonly backgroundModeResolved: "alpha" | "corner" | "none";
  readonly textureDimensions: { readonly width: number; readonly height: number };
  readonly bytes: number;
}

export interface WriteInflated3DPropOptions {
  readonly outputPath: string;
  readonly inputPath?: string;
  readonly inputSha256?: string;
  readonly slotId?: string;
  readonly label?: string;
  readonly updateManifest?: boolean;
  readonly signal?: AbortSignal;
}

export interface WriteInflated3DPropResult {
  readonly outputPath: string;
  readonly adoptedHash: string;
  readonly slotId: string;
  readonly label: string;
  readonly manifestUpdated: boolean;
  readonly intake: GlbRuntimeIntake;
  readonly provenance: AssetProvenance;
}

// ============================================================================
// Math & Geometry Primitives (Pure TypeScript)
// ============================================================================

interface Pt2 {
  readonly x: number;
  readonly y: number;
}

type Tri2 = [number, number, number];

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function orient2d(a: Pt2, b: Pt2, c: Pt2): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function distSq2d(a: Pt2, b: Pt2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function signedArea2D(ring: readonly Pt2[]): number {
  let area2 = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 * 0.5;
}

function pointInRing(px: number, py: number, ring: readonly Pt2[]): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if ((a.y > py) !== (b.y > py)) {
      const intersectX = a.x + ((py - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (px < intersectX) inside = !inside;
    }
  }
  return inside;
}

function pointInLoops(px: number, py: number, loops: readonly (readonly Pt2[])[]): boolean {
  let parity = false;
  for (const loop of loops) {
    if (pointInRing(px, py, loop)) parity = !parity;
  }
  return parity;
}

function pointInTriangleInclusive(p: Pt2, a: Pt2, b: Pt2, c: Pt2, eps = 1e-10): boolean {
  const o1 = orient2d(a, b, p);
  const o2 = orient2d(b, c, p);
  const o3 = orient2d(c, a, p);
  return o1 >= -eps && o2 >= -eps && o3 >= -eps;
}

function segmentsProperlyIntersect(a: Pt2, b: Pt2, c: Pt2, d: Pt2, eps = 1e-10): boolean {
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
    ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps));
}

function pointStrictlyOnSegment(p: Pt2, a: Pt2, b: Pt2, eps = 1e-8): boolean {
  if (Math.abs(orient2d(a, b, p)) > eps * Math.hypot(b.x - a.x, b.y - a.y)) return false;
  const minX = Math.min(a.x, b.x) + eps;
  const maxX = Math.max(a.x, b.x) - eps;
  const minY = Math.min(a.y, b.y) + eps;
  const maxY = Math.max(a.y, b.y) - eps;
  return (p.x >= minX && p.x <= maxX) || (p.y >= minY && p.y <= maxY);
}

function ringSelfIntersects(ring: readonly Pt2[]): boolean {
  const n = ring.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = ring[j]!;
      const d = ring[(j + 1) % n]!;
      if (segmentsProperlyIntersect(a, b, c, d, 1e-8)) return true;
    }
  }
  return false;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToLinearRgba(hex: string): [number, number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return [
    Number(srgbToLinear(r).toFixed(4)),
    Number(srgbToLinear(g).toFixed(4)),
    Number(srgbToLinear(b).toFixed(4)),
    1,
  ];
}

function rgbBytesToHex(r: number, g: number, b: number): string {
  const h = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0").toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

// ============================================================================
// Stage 1: Segmentation, Flood-Fill Background Removal & Connected Components
// ============================================================================

function medianUint8(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1]!;
}

function medianNumber(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1]!;
}

interface SegmentedMask {
  readonly workW: number;
  readonly workH: number;
  readonly pad: number;
  readonly gridW: number;
  readonly gridH: number;
  /** Padded binary mask: 1 = foreground, 0 = background. */
  readonly paddedMask: Uint8Array;
  /** Unpadded working binary mask (workW * workH). */
  readonly workMask: Uint8Array;
  readonly backgroundModeResolved: "alpha" | "corner" | "none";
  readonly bgMedianRgb?: readonly [number, number, number];
  readonly bgTolerance?: number;
}

function buildCornerFloodMask(
  rgba: Uint8Array,
  w: number,
  h: number,
): {
  mask: Uint8Array;
  fgCount: number;
  borderConsistentRatio: number;
  bgMedianRgb: [number, number, number];
  bgTolerance: number;
} {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const sampleBorder = (x: number, y: number) => {
    const off = (y * w + x) * 4;
    if (rgba[off + 3]! >= 128) {
      rs.push(rgba[off]!);
      gs.push(rgba[off + 1]!);
      bs.push(rgba[off + 2]!);
    }
  };
  for (let x = 0; x < w; x++) {
    sampleBorder(x, 0);
    if (h > 1) sampleBorder(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    sampleBorder(0, y);
    if (w > 1) sampleBorder(w - 1, y);
  }
  const bgR = medianUint8(rs);
  const bgG = medianUint8(gs);
  const bgB = medianUint8(bs);

  const dists: number[] = [];
  let consistent = 0;
  for (let i = 0; i < rs.length; i++) {
    const d = Math.hypot(rs[i]! - bgR, gs[i]! - bgG, bs[i]! - bgB);
    dists.push(d);
    if (d <= 36) consistent++;
  }
  const borderConsistentRatio = rs.length > 0 ? consistent / rs.length : 0;
  const mad = medianNumber(dists);
  const tol = clamp(24 + 2.5 * mad, 24, 54);
  const tolSq = tol * tol;

  const isBg = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const tryEnqueue = (x: number, y: number) => {
    const idx = y * w + x;
    if (isBg[idx]) return;
    const off = idx * 4;
    const a = rgba[off + 3]!;
    if (a < 128) {
      isBg[idx] = 1;
      queue[tail++] = idx;
      return;
    }
    const dr = rgba[off]! - bgR;
    const dg = rgba[off + 1]! - bgG;
    const db = rgba[off + 2]! - bgB;
    if (dr * dr + dg * dg + db * db <= tolSq) {
      isBg[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    tryEnqueue(x, 0);
    if (h > 1) tryEnqueue(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    tryEnqueue(0, y);
    if (w > 1) tryEnqueue(w - 1, y);
  }

  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % w;
    const y = (idx - x) / w;
    if (x > 0) tryEnqueue(x - 1, y);
    if (x + 1 < w) tryEnqueue(x + 1, y);
    if (y > 0) tryEnqueue(x, y - 1);
    if (y + 1 < h) tryEnqueue(x, y + 1);
  }

  const mask = new Uint8Array(w * h);
  let fgCount = 0;
  for (let i = 0; i < w * h; i++) {
    if (!isBg[i]) {
      mask[i] = 1;
      fgCount++;
    }
  }
  return {
    mask,
    fgCount,
    borderConsistentRatio,
    bgMedianRgb: [bgR, bgG, bgB],
    bgTolerance: tol,
  };
}

function cleanMaskComponents(mask: Uint8Array, w: number, h: number): void {
  const n = w * h;
  const labels = new Int32Array(n);
  const areas: number[] = [0];
  const queue = new Int32Array(n);
  let totalFg = 0;
  let nextLabel = 1;

  for (let i = 0; i < n; i++) {
    if (mask[i] !== 1 || labels[i] !== 0) continue;
    const label = nextLabel++;
    let head = 0;
    let tail = 0;
    labels[i] = label;
    queue[tail++] = i;
    while (head < tail) {
      const cur = queue[head++]!;
      const x = cur % w;
      const y = (cur - x) / w;
      const push = (ni: number) => {
        if (mask[ni] === 1 && labels[ni] === 0) {
          labels[ni] = label;
          queue[tail++] = ni;
        }
      };
      if (x > 0) push(cur - 1);
      if (x + 1 < w) push(cur + 1);
      if (y > 0) push(cur - w);
      if (y + 1 < h) push(cur + w);
    }
    areas.push(tail);
    totalFg += tail;
  }

  if (totalFg === 0) return;
  let largestLabel = 1;
  for (let l = 2; l < areas.length; l++) {
    if (areas[l]! > areas[largestLabel]!) largestLabel = l;
  }
  const minKeepArea = Math.max(12, Math.floor(totalFg * 0.005));
  for (let i = 0; i < n; i++) {
    const l = labels[i]!;
    if (l > 0 && l !== largestLabel && areas[l]! < minKeepArea) {
      mask[i] = 0;
    }
  }

  // Fill tiny interior pinholes (4-connected background components not touching the border).
  const bgLabels = new Int32Array(n);
  let nextBgLabel = 1;
  const minHoleArea = Math.max(12, Math.floor(totalFg * 0.003));
  for (let i = 0; i < n; i++) {
    if (mask[i] !== 0 || bgLabels[i] !== 0) continue;
    const label = nextBgLabel++;
    let head = 0;
    let tail = 0;
    let touchesBorder = false;
    bgLabels[i] = label;
    queue[tail++] = i;
    while (head < tail) {
      const cur = queue[head++]!;
      const x = cur % w;
      const y = (cur - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesBorder = true;
      const push = (ni: number) => {
        if (mask[ni] === 0 && bgLabels[ni] === 0) {
          bgLabels[ni] = label;
          queue[tail++] = ni;
        }
      };
      if (x > 0) push(cur - 1);
      if (x + 1 < w) push(cur + 1);
      if (y > 0) push(cur - w);
      if (y + 1 < h) push(cur + w);
    }
    if (!touchesBorder && tail < minHoleArea) {
      for (let q = 0; q < tail; q++) {
        mask[queue[q]!] = 1;
      }
    }
  }
}

function segmentWorkingImage(
  workRgba: Uint8Array,
  workW: number,
  workH: number,
  requestedMode: Inflate3DBackgroundMode,
): SegmentedMask {
  const total = workW * workH;
  let workMask: Uint8Array = new Uint8Array(total);
  let resolved: "alpha" | "corner" | "none" = "none";
  let bgMedianRgb: [number, number, number] | undefined;
  let bgTolerance: number | undefined;

  if (requestedMode === "none") {
    workMask.fill(1);
    resolved = "none";
  } else if (requestedMode === "alpha") {
    let fgCount = 0;
    for (let i = 0; i < total; i++) {
      if (workRgba[i * 4 + 3]! >= 128) {
        workMask[i] = 1;
        fgCount++;
      }
    }
    if (fgCount === 0) {
      throw new Error("Image contains no opaque foreground pixels (alpha >= 128) for backgroundMode=\"alpha\"");
    }
    resolved = "alpha";
  } else if (requestedMode === "corner") {
    const corner = buildCornerFloodMask(workRgba, workW, workH);
    if (corner.fgCount === 0) {
      throw new Error("No foreground pixels detected after corner background flood-fill (backgroundMode=\"corner\")");
    }
    workMask = corner.mask;
    bgMedianRgb = corner.bgMedianRgb;
    bgTolerance = corner.bgTolerance;
    resolved = "corner";
  } else {
    // auto: prefer alpha when meaningful transparency exists; else try consistent corner flood-fill; else full rect.
    let transparentCount = 0;
    let opaqueCount = 0;
    for (let i = 0; i < total; i++) {
      if (workRgba[i * 4 + 3]! < 128) transparentCount++;
      else opaqueCount++;
    }
    if (transparentCount >= Math.max(4, Math.floor(total * 0.005)) && opaqueCount >= Math.max(4, Math.floor(total * 0.002))) {
      for (let i = 0; i < total; i++) {
        if (workRgba[i * 4 + 3]! >= 128) workMask[i] = 1;
      }
      resolved = "alpha";
    } else if (opaqueCount === 0) {
      throw new Error("Image is completely transparent and contains no foreground pixels");
    } else {
      const corner = buildCornerFloodMask(workRgba, workW, workH);
      if (
        corner.borderConsistentRatio >= 0.6 &&
        corner.fgCount >= Math.max(16, Math.floor(total * 0.005)) &&
        corner.fgCount <= Math.floor(total * 0.99)
      ) {
        workMask = corner.mask;
        bgMedianRgb = corner.bgMedianRgb;
        bgTolerance = corner.bgTolerance;
        resolved = "corner";
      } else {
        workMask.fill(1);
        resolved = "none";
      }
    }
  }

  if (resolved !== "none") {
    cleanMaskComponents(workMask, workW, workH);
  }

  let finalFg = 0;
  for (let i = 0; i < total; i++) if (workMask[i] === 1) finalFg++;
  if (finalFg < 4) {
    throw new Error("Foreground mask is too small (< 4 pixels) to inflate into a 3D mesh");
  }

  const pad = 2;
  const gridW = workW + pad * 2;
  const gridH = workH + pad * 2;
  const paddedMask = new Uint8Array(gridW * gridH);
  for (let y = 0; y < workH; y++) {
    const srcRow = y * workW;
    const dstRow = (y + pad) * gridW + pad;
    paddedMask.set(workMask.subarray(srcRow, srcRow + workW), dstRow);
  }

  return {
    workW,
    workH,
    pad,
    gridW,
    gridH,
    paddedMask,
    workMask,
    backgroundModeResolved: resolved,
    ...(bgMedianRgb ? { bgMedianRgb } : {}),
    ...(bgTolerance !== undefined ? { bgTolerance } : {}),
  };
}

// ============================================================================
// Stage 2: Exact 2D Euclidean Distance Transform (Felzenszwalb-Huttenlocher O(W*H))
// ============================================================================

function dt1d(
  f: Float64Array,
  n: number,
  out: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    const fq = f[q]!;
    let s = ((fq + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * (q - v[k]!));
    while (k > 0 && s <= z[k]!) {
      k--;
      s = ((fq + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * (q - v[k]!));
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const d = q - v[k]!;
    out[q] = d * d + f[v[k]!]!;
  }
}

function computeExactEdt2D(
  mask: Uint8Array,
  w: number,
  h: number,
  smoothPasses: number,
): { edt: Float32Array; maxDist: number; rawEdt: Float32Array; maxRawDist: number } {
  const INF = 1e20;
  const maxDim = Math.max(w, h);
  const f = new Float64Array(maxDim);
  const out = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);
  const colDistSq = new Float64Array(w * h);

  // Column pass
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      f[y] = mask[y * w + x] === 1 ? INF : 0;
    }
    dt1d(f, h, out, v, z);
    for (let y = 0; y < h; y++) {
      colDistSq[y * w + x] = out[y]!;
    }
  }

  // Row pass
  const rawEdt = new Float32Array(w * h);
  let maxRawDist = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      f[x] = colDistSq[row + x]!;
    }
    dt1d(f, w, out, v, z);
    for (let x = 0; x < w; x++) {
      // Subtract 0.5 so distance smoothly reaches 0 at the half-pixel Marching Squares contour.
      const d = mask[row + x] === 1 ? Math.max(0, Math.sqrt(out[x]!) - 0.5) : 0;
      rawEdt[row + x] = d;
      if (d > maxRawDist) maxRawDist = d;
    }
  }
  if (maxRawDist < 0.5) maxRawDist = 0.5;

  let cur = new Float32Array(rawEdt);
  let nxt = new Float32Array(w * h);
  for (let pass = 0; pass < smoothPasses; pass++) {
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (mask[idx] !== 1) {
          nxt[idx] = 0;
          continue;
        }
        const sum =
          cur[idx - w - 1]! + 2 * cur[idx - w]! + cur[idx - w + 1]! +
          2 * cur[idx - 1]! + 4 * cur[idx]! + 2 * cur[idx + 1]! +
          cur[idx + w - 1]! + 2 * cur[idx + w]! + cur[idx + w + 1]!;
        nxt[idx] = sum / 16;
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
  }

  let maxDist = 0;
  for (let i = 0; i < cur.length; i++) {
    if (cur[i]! > maxDist) maxDist = cur[i]!;
  }
  if (maxDist < 0.5) maxDist = 0.5;

  return { edt: cur, maxDist, rawEdt, maxRawDist };
}

function sampleFieldBilinear(field: Float32Array, w: number, h: number, gx: number, gy: number): number {
  const cx = clamp(gx, 0, w - 1.0001);
  const cy = clamp(gy, 0, h - 1.0001);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const v00 = field[y0 * w + x0]!;
  const v10 = field[y0 * w + x1]!;
  const v01 = field[y1 * w + x0]!;
  const v11 = field[y1 * w + x1]!;
  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

// ============================================================================
// Stage 3: Marching Squares Contour Extraction + Douglas-Peucker Simplification
// ============================================================================

/**
 * Extracts closed, simple, non-intersecting contour loops in Y-up coordinates `(x = gx, y = gridH - gy)`.
 * Outer boundaries are guaranteed CCW (signed area > 0); holes are guaranteed CW (signed area < 0).
 */
function extractMarchingSquaresLoops(mask: Uint8Array, w: number, h: number): Pt2[][] {
  // Represent edge midpoints as exact doubled integer keys `(kx = 2*gx, ky = 2*gy)` so every vertex
  // has exact in-degree = 1 and out-degree = 1 (zero floating-point key drift).
  const stride = w * 2 + 4;
  const nextEdge = new Map<number, number>();
  const keyToPt = (key: number): Pt2 => {
    const kx = key % stride;
    const ky = (key - kx) / stride;
    return { x: kx * 0.5, y: h - ky * 0.5 };
  };
  const makeKey = (kx: number, ky: number): number => ky * stride + kx;

  for (let r = 0; r < h - 1; r++) {
    const row0 = r * w;
    const row1 = (r + 1) * w;
    for (let c = 0; c < w - 1; c++) {
      const tl = mask[row0 + c]!;
      const tr = mask[row0 + c + 1]!;
      const br = mask[row1 + c + 1]!;
      const bl = mask[row1 + c]!;
      const code = (tl << 3) | (tr << 2) | (br << 1) | bl;
      if (code === 0 || code === 15) continue;

      const T = makeKey(2 * c + 1, 2 * r);
      const R = makeKey(2 * c + 2, 2 * r + 1);
      const B = makeKey(2 * c + 1, 2 * r + 2);
      const L = makeKey(2 * c, 2 * r + 1);

      switch (code) {
        case 1: nextEdge.set(B, L); break;
        case 2: nextEdge.set(R, B); break;
        case 3: nextEdge.set(R, L); break;
        case 4: nextEdge.set(T, R); break;
        case 5: nextEdge.set(T, R); nextEdge.set(B, L); break;
        case 6: nextEdge.set(T, B); break;
        case 7: nextEdge.set(T, L); break;
        case 8: nextEdge.set(L, T); break;
        case 9: nextEdge.set(B, T); break;
        case 10: nextEdge.set(L, T); nextEdge.set(R, B); break;
        case 11: nextEdge.set(R, T); break;
        case 12: nextEdge.set(L, R); break;
        case 13: nextEdge.set(B, R); break;
        case 14: nextEdge.set(L, B); break;
      }
    }
  }

  const visited = new Set<number>();
  const loops: Pt2[][] = [];
  for (const startKey of nextEdge.keys()) {
    if (visited.has(startKey)) continue;
    const loop: Pt2[] = [];
    let cur: number | undefined = startKey;
    while (cur !== undefined && !visited.has(cur)) {
      visited.add(cur);
      loop.push(keyToPt(cur));
      cur = nextEdge.get(cur);
    }
    if (loop.length >= 3) {
      loops.push(loop);
    }
  }
  return loops;
}

function pointSegmentDistSq(p: Pt2, a: Pt2, b: Pt2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-18) return distSq2d(p, a);
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  const ex = p.x - px;
  const ey = p.y - py;
  return ex * ex + ey * ey;
}

function douglasPeuckerOpen(pts: readonly Pt2[], epsilon: number): Pt2[] {
  const n = pts.length;
  if (n <= 2) return [...pts];
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const epsSq = epsilon * epsilon;
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let maxDistSq = -1;
    let maxIdx = -1;
    const a = pts[start]!;
    const b = pts[end]!;
    for (let i = start + 1; i < end; i++) {
      const d = pointSegmentDistSq(pts[i]!, a, b);
      if (d > maxDistSq) {
        maxDistSq = d;
        maxIdx = i;
      }
    }
    if (maxIdx > start && maxDistSq > epsSq) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }
  const out: Pt2[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(pts[i]!);
  }
  return out;
}

function pruneCollinearAndDuplicate(ring: readonly Pt2[], minLen = 1e-3): Pt2[] {
  const minLenSq = minLen * minLen;
  const dedup: Pt2[] = [];
  for (const p of ring) {
    if (dedup.length === 0 || distSq2d(dedup[dedup.length - 1]!, p) > minLenSq) {
      dedup.push(p);
    }
  }
  while (dedup.length > 1 && distSq2d(dedup[0]!, dedup[dedup.length - 1]!) <= minLenSq) {
    dedup.pop();
  }
  if (dedup.length < 3) return dedup;

  let cur = dedup;
  let changed = true;
  while (changed && cur.length > 3) {
    changed = false;
    const next: Pt2[] = [];
    const n = cur.length;
    for (let i = 0; i < n; i++) {
      const prev = cur[(i - 1 + n) % n]!;
      const p = cur[i]!;
      const nxt = cur[(i + 1) % n]!;
      const len1 = Math.hypot(p.x - prev.x, p.y - prev.y);
      const len2 = Math.hypot(nxt.x - p.x, nxt.y - p.y);
      if (len1 < minLen || len2 < minLen) {
        changed = true;
        continue;
      }
      const sinTheta = Math.abs(orient2d(prev, p, nxt)) / (len1 * len2);
      const dot = ((p.x - prev.x) * (nxt.x - p.x) + (p.y - prev.y) * (nxt.y - p.y)) / (len1 * len2);
      // Drop straight collinear points (dot > 0, sinTheta ~ 0).
      if (dot > 0.9995 && sinTheta < 1e-3) {
        changed = true;
        continue;
      }
      next.push(p);
    }
    cur = next;
  }
  return cur;
}

function smoothClosedLoopGentle(ring: readonly Pt2[], passes: number): Pt2[] {
  let cur: Pt2[] = [...ring];
  const n = cur.length;
  if (n < 6 || passes <= 0) return cur;
  for (let p = 0; p < passes; p++) {
    const next: Pt2[] = new Array<Pt2>(n);
    for (let i = 0; i < n; i++) {
      const prev = cur[(i - 1 + n) % n]!;
      const self = cur[i]!;
      const nxt = cur[(i + 1) % n]!;
      next[i] = {
        x: self.x * 0.5 + (prev.x + nxt.x) * 0.25,
        y: self.y * 0.5 + (prev.y + nxt.y) * 0.25,
      };
    }
    if (!ringSelfIntersects(next)) {
      cur = next;
    } else {
      break;
    }
  }
  return cur;
}

function simplifyClosedLoopDP(ring: readonly Pt2[], epsilon: number): Pt2[] {
  const n = ring.length;
  if (n <= 4) return pruneCollinearAndDuplicate(ring);
  const targetSign = Math.sign(signedArea2D(ring));

  // Find antipodal vertices to split the closed ring cleanly and deterministically.
  let i0 = 0;
  for (let i = 1; i < n; i++) {
    if (ring[i]!.x < ring[i0]!.x || (ring[i]!.x === ring[i0]!.x && ring[i]!.y < ring[i0]!.y)) {
      i0 = i;
    }
  }
  let i1 = i0;
  let maxD = -1;
  for (let i = 0; i < n; i++) {
    const d = distSq2d(ring[i0]!, ring[i]!);
    if (d > maxD) {
      maxD = d;
      i1 = i;
    }
  }
  // Refine i0 as farthest from i1 for better symmetry.
  let refined0 = i0;
  maxD = -1;
  for (let i = 0; i < n; i++) {
    const d = distSq2d(ring[i1]!, ring[i]!);
    if (d > maxD) {
      maxD = d;
      refined0 = i;
    }
  }
  i0 = refined0;
  if (i0 === i1) i1 = (i0 + Math.floor(n / 2)) % n;

  const arcA: Pt2[] = [];
  for (let idx = i0; ; idx = (idx + 1) % n) {
    arcA.push(ring[idx]!);
    if (idx === i1) break;
  }
  const arcB: Pt2[] = [];
  for (let idx = i1; ; idx = (idx + 1) % n) {
    arcB.push(ring[idx]!);
    if (idx === i0) break;
  }

  let eps = epsilon;
  for (let attempt = 0; attempt < 6; attempt++) {
    const sA = douglasPeuckerOpen(arcA, eps);
    const sB = douglasPeuckerOpen(arcB, eps);
    const merged = [...sA.slice(0, -1), ...sB.slice(0, -1)];
    const cleaned = pruneCollinearAndDuplicate(merged);
    if (
      cleaned.length >= 3 &&
      Math.sign(signedArea2D(cleaned)) === targetSign &&
      !ringSelfIntersects(cleaned)
    ) {
      return cleaned;
    }
    eps *= 0.5;
  }
  return pruneCollinearAndDuplicate(ring);
}

function subdivideLoopEdges(ring: readonly Pt2[], maxEdgeLen: number): Pt2[] {
  if (!Number.isFinite(maxEdgeLen) || maxEdgeLen <= 0) return [...ring];
  const out: Pt2[] = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    out.push(a);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > maxEdgeLen) {
      const steps = Math.ceil(len / maxEdgeLen);
      for (let s = 1; s < steps; s++) {
        const f = s / steps;
        out.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });
      }
    }
  }
  return out;
}

// ============================================================================
// Stage 4a: Ear-Clipping Triangulator with Hole Bridging (Pure TS)
// ============================================================================

interface EarNode {
  id: number;
  x: number;
  y: number;
  prev: EarNode;
  next: EarNode;
}

function createCircularRing(pts: readonly Pt2[], ids: readonly number[]): EarNode {
  const nodes: EarNode[] = pts.map((p, i) => ({
    id: ids[i]!,
    x: p.x,
    y: p.y,
    prev: null as unknown as EarNode,
    next: null as unknown as EarNode,
  }));
  const n = nodes.length;
  for (let i = 0; i < n; i++) {
    nodes[i]!.prev = nodes[(i - 1 + n) % n]!;
    nodes[i]!.next = nodes[(i + 1) % n]!;
  }
  return nodes[0]!;
}

function findHoleBridge(holeNode: EarNode, outerHead: EarNode): EarNode {
  const hx = holeNode.x;
  const hy = holeNode.y;
  let qx = Infinity;
  let m: EarNode | null = null;

  // Cast +X ray from hole's rightmost vertex to find closest intersection with outer ring.
  let p = outerHead;
  do {
    const nxt = p.next;
    if ((hy <= p.y && hy >= nxt.y) || (hy >= p.y && hy <= nxt.y)) {
      if (p.y === nxt.y) {
        if (p.y === hy) {
          const minEdgeX = Math.min(p.x, nxt.x);
          if (minEdgeX >= hx && minEdgeX < qx) {
            qx = minEdgeX;
            m = p.x < nxt.x ? p : nxt;
          }
        }
      } else {
        const x = p.x + ((hy - p.y) * (nxt.x - p.x)) / (nxt.y - p.y);
        if (x >= hx - 1e-9 && x < qx) {
          qx = x;
          m = p.x >= nxt.x ? p : nxt;
        }
      }
    }
    p = nxt;
  } while (p !== outerHead);

  if (!m) return outerHead;
  if (Math.abs(hx - m.x) < 1e-9 && Math.abs(hy - m.y) < 1e-9) return m;

  // Check for reflex vertices inside triangle (holeNode, (qx, hy), m).
  const stop = m;
  let best = m;
  let tanMin = Infinity;
  const mx = m.x;
  const my = m.y;
  const triA: Pt2 = { x: hx, y: hy };
  const triB: Pt2 = hy < my ? { x: qx, y: hy } : { x: mx, y: my };
  const triC: Pt2 = hy < my ? { x: mx, y: my } : { x: qx, y: hy };

  p = outerHead;
  do {
    if (
      p !== stop &&
      p.x >= hx - 1e-9 &&
      p.x <= mx + 1e-9 &&
      orient2d(p.prev, p, p.next) < 0 && // reflex
      pointInTriangleInclusive(p, triA, triB, triC, 1e-9)
    ) {
      const tan = Math.abs(hy - p.y) / Math.max(1e-12, p.x - hx);
      if (tan < tanMin || (Math.abs(tan - tanMin) <= 1e-9 && distSq2d(p, triA) < distSq2d(best, triA))) {
        tanMin = tan;
        best = p;
      }
    }
    p = p.next;
  } while (p !== outerHead);

  return best;
}

function linkHoleIntoOuter(holeHead: EarNode, outerHead: EarNode): EarNode {
  // Find rightmost vertex of hole (tie-break by smallest y).
  let rightmost = holeHead;
  let cur = holeHead.next;
  while (cur !== holeHead) {
    if (cur.x > rightmost.x || (cur.x === rightmost.x && cur.y < rightmost.y)) {
      rightmost = cur;
    }
    cur = cur.next;
  }

  const bridge = findHoleBridge(rightmost, outerHead);

  // Splice two bridge nodes: bridge -> rightmost ... rightmostClone -> bridgeClone -> bridge.next
  const bridgeClone: EarNode = {
    id: bridge.id,
    x: bridge.x,
    y: bridge.y,
    prev: null as unknown as EarNode,
    next: bridge.next,
  };
  const holeClone: EarNode = {
    id: rightmost.id,
    x: rightmost.x,
    y: rightmost.y,
    prev: rightmost.prev,
    next: bridgeClone,
  };

  bridge.next.prev = bridgeClone;
  bridgeClone.prev = holeClone;
  rightmost.prev.next = holeClone;
  bridge.next = rightmost;
  rightmost.prev = bridge;

  return outerHead;
}

function earClipLinkedList(head: EarNode): Tri2[] {
  const tris: Tri2[] = [];
  let remaining = 0;
  {
    let c = head;
    do {
      remaining++;
      c = c.next;
    } while (c !== head);
  }

  const isEar = (ear: EarNode, allowZeroArea: boolean): boolean => {
    const a = ear.prev;
    const b = ear;
    const c = ear.next;
    const area2 = orient2d(a, b, c);
    if (allowZeroArea ? area2 < -1e-9 : area2 <= 1e-10) return false;
    let p = c.next;
    while (p !== a) {
      const sameCoord =
        (Math.abs(p.x - a.x) <= 1e-9 && Math.abs(p.y - a.y) <= 1e-9) ||
        (Math.abs(p.x - b.x) <= 1e-9 && Math.abs(p.y - b.y) <= 1e-9) ||
        (Math.abs(p.x - c.x) <= 1e-9 && Math.abs(p.y - c.y) <= 1e-9);
      if (!sameCoord && pointInTriangleInclusive(p, a, b, c, 1e-10)) {
        return false;
      }
      p = p.next;
    }
    return true;
  };

  let cur = head;
  let guard = remaining * remaining + 32;
  let passCount = 0;

  while (remaining > 3 && guard-- > 0) {
    if (isEar(cur, false)) {
      const a = cur.prev;
      const b = cur;
      const c = cur.next;
      if (a.id !== b.id && b.id !== c.id && c.id !== a.id && orient2d(a, b, c) > 1e-10) {
        tris.push([a.id, b.id, c.id]);
      }
      a.next = c;
      c.prev = a;
      cur = c;
      remaining--;
      passCount = 0;
      continue;
    }

    cur = cur.next;
    passCount++;
    if (passCount >= remaining) {
      // Relax once to clear collinear/bridge vertices without leaving leftover triangles.
      let clippedRelaxed = false;
      let scan = cur;
      for (let i = 0; i < remaining; i++) {
        if (isEar(scan, true)) {
          const a = scan.prev;
          const b = scan;
          const c = scan.next;
          if (a.id !== b.id && b.id !== c.id && c.id !== a.id && orient2d(a, b, c) > 1e-10) {
            tris.push([a.id, b.id, c.id]);
          }
          a.next = c;
          c.prev = a;
          cur = c;
          remaining--;
          passCount = 0;
          clippedRelaxed = true;
          break;
        }
        scan = scan.next;
      }
      if (!clippedRelaxed) {
        // Last resort: clip the best positively oriented corner to guarantee termination.
        let best = cur;
        let bestArea = -Infinity;
        let scan2 = cur;
        for (let i = 0; i < remaining; i++) {
          const a2 = orient2d(scan2.prev, scan2, scan2.next);
          if (a2 > bestArea) {
            bestArea = a2;
            best = scan2;
          }
          scan2 = scan2.next;
        }
        const a = best.prev;
        const b = best;
        const c = best.next;
        if (a.id !== b.id && b.id !== c.id && c.id !== a.id && orient2d(a, b, c) > 1e-10) {
          tris.push([a.id, b.id, c.id]);
        }
        a.next = c;
        c.prev = a;
        cur = c;
        remaining--;
        passCount = 0;
      }
    }
  }

  if (remaining === 3) {
    const a = cur.prev;
    const b = cur;
    const c = cur.next;
    if (a.id !== b.id && b.id !== c.id && c.id !== a.id && orient2d(a, b, c) > 1e-10) {
      tris.push([a.id, b.id, c.id]);
    }
  }
  return tris;
}

function earClipSimplePolygon(pts: readonly Pt2[], ids: readonly number[]): Tri2[] {
  if (pts.length < 3) return [];
  const head = createCircularRing(pts, ids);
  return earClipLinkedList(head);
}

interface LoopWithIds {
  readonly pts: readonly Pt2[];
  readonly ids: readonly number[];
  readonly area: number;
}

function earClipLoopsWithHoles(loops: readonly LoopWithIds[]): Tri2[] {
  const outers = loops.filter((l) => l.area > 0);
  const holes = loops.filter((l) => l.area < 0);

  const holesByOuter = new Map<LoopWithIds, LoopWithIds[]>();
  for (const outer of outers) holesByOuter.set(outer, []);

  for (const hole of holes) {
    const probe = hole.pts[0]!;
    let parent: LoopWithIds | null = null;
    for (const outer of outers) {
      if (pointInRing(probe.x, probe.y, outer.pts)) {
        if (!parent || outer.area < parent.area) {
          parent = outer;
        }
      }
    }
    if (parent) {
      holesByOuter.get(parent)!.push(hole);
    }
  }

  const allTris: Tri2[] = [];
  for (const outer of outers) {
    let outerHead = createCircularRing(outer.pts, outer.ids);
    const attached = holesByOuter.get(outer)!;
    // Sort holes by max X descending per standard hole-bridging order.
    attached.sort((hA, hB) => {
      const maxA = Math.max(...hA.pts.map((p) => p.x));
      const maxB = Math.max(...hB.pts.map((p) => p.x));
      return maxB - maxA;
    });
    for (const hole of attached) {
      const holeHead = createCircularRing(hole.pts, hole.ids);
      outerHead = linkHoleIntoOuter(holeHead, outerHead);
    }
    allTris.push(...earClipLinkedList(outerHead));
  }
  return allTris;
}

// ============================================================================
// Stage 4b: Bowyer-Watson Delaunay + Constrained Edge Recovery (CDT, Pure TS)
// ============================================================================

interface DelaunayTri {
  a: number;
  b: number;
  c: number;
  cx: number;
  cy: number;
  r2: number;
  maxX: number;
}

function makeDelaunayTri(pts: readonly Pt2[], a: number, b: number, c: number): DelaunayTri | null {
  const pa = pts[a]!;
  const pb = pts[b]!;
  const pc = pts[c]!;
  const cross = orient2d(pa, pb, pc);
  if (Math.abs(cross) <= 1e-14) return null;
  // Ensure CCW orientation.
  let ia = a;
  let ib = b;
  let ic = c;
  let ax = pa.x, ay = pa.y;
  let bx = pb.x, by = pb.y;
  let cxp = pc.x, cyp = pc.y;
  if (cross < 0) {
    ib = c;
    ic = b;
    bx = pc.x; by = pc.y;
    cxp = pb.x; cyp = pb.y;
  }

  const d = 2 * (ax * (by - cyp) + bx * (cyp - ay) + cxp * (ay - by));
  if (Math.abs(d) <= 1e-16) return null;
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cxp * cxp + cyp * cyp;
  const ux = (a2 * (by - cyp) + b2 * (cyp - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cxp - bx) + b2 * (ax - cxp) + c2 * (bx - ax)) / d;
  const dx = ax - ux;
  const dy = ay - uy;
  const r2 = dx * dx + dy * dy;
  const r = Math.sqrt(r2);
  return { a: ia, b: ib, c: ic, cx: ux, cy: uy, r2, maxX: ux + r + 1e-8 };
}

function bowyerWatsonDelaunay(inputPts: readonly Pt2[]): Tri2[] {
  const n = inputPts.length;
  if (n < 3) return [];

  // Normalize coordinates into [-1, 1] for crisp Float64 circumcircle precision.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of inputPts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const midX = (minX + maxX) * 0.5;
  const midY = (minY + maxY) * 0.5;
  const span = Math.max(maxX - minX, maxY - minY, 1e-6);
  const invSpan = 2 / span;

  const normPts: Pt2[] = new Array<Pt2>(n + 3);
  for (let i = 0; i < n; i++) {
    const p = inputPts[i]!;
    normPts[i] = { x: (p.x - midX) * invSpan, y: (p.y - midY) * invSpan };
  }
  // Super-triangle vertices at indices n, n+1, n+2 enclosing [-1, 1]^2 with wide margin.
  const s0 = n;
  const s1 = n + 1;
  const s2 = n + 2;
  normPts[s0] = { x: -40, y: -20 };
  normPts[s1] = { x: 40, y: -20 };
  normPts[s2] = { x: 0, y: 60 };

  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((i, j) => {
    const dx = normPts[i]!.x - normPts[j]!.x;
    return dx !== 0 ? dx : normPts[i]!.y - normPts[j]!.y;
  });

  const superTri = makeDelaunayTri(normPts, s0, s1, s2)!;
  let active: DelaunayTri[] = [superTri];
  const completed: DelaunayTri[] = [];
  const stride = n + 4;

  for (const pi of order) {
    const p = normPts[pi]!;
    const bad: DelaunayTri[] = [];
    const nextActive: DelaunayTri[] = [];

    for (let i = 0; i < active.length; i++) {
      const t = active[i]!;
      if (t.maxX < p.x) {
        completed.push(t);
        continue;
      }
      const dx = p.x - t.cx;
      const dy = p.y - t.cy;
      if (dx * dx + dy * dy <= t.r2 * (1 + 1e-9) + 1e-12) {
        bad.push(t);
      } else {
        nextActive.push(t);
      }
    }

    // Collect directed boundary edges of the star-shaped cavity (edges whose twin is NOT in bad).
    const directedCounts = new Map<number, [number, number]>();
    const edgeKey = (u: number, v: number) => u * stride + v;
    for (const t of bad) {
      const edges: Array<[number, number]> = [[t.a, t.b], [t.b, t.c], [t.c, t.a]];
      for (const [u, v] of edges) {
        const revKey = edgeKey(v, u);
        if (directedCounts.has(revKey)) {
          directedCounts.delete(revKey);
        } else {
          directedCounts.set(edgeKey(u, v), [u, v]);
        }
      }
    }

    for (const [u, v] of directedCounts.values()) {
      const tri = makeDelaunayTri(normPts, u, v, pi);
      if (tri) nextActive.push(tri);
    }
    active = nextActive;
  }

  const result: Tri2[] = [];
  for (const list of [completed, active]) {
    for (const t of list) {
      if (t.a >= n || t.b >= n || t.c >= n) continue;
      if (orient2d(inputPts[t.a]!, inputPts[t.b]!, inputPts[t.c]!) > 1e-10) {
        result.push([t.a, t.b, t.c]);
      }
    }
  }
  return result;
}

function recoverConstraintEdges(
  pts: readonly Pt2[],
  initialTris: readonly Tri2[],
  constraints: readonly [number, number][],
): Tri2[] | null {
  let tris: Tri2[] = initialTris.map((t) => [t[0], t[1], t[2]]);
  const stride = pts.length + 2;
  const undirKey = (u: number, v: number) => (u < v ? u * stride + v : v * stride + u);
  const dirKey = (u: number, v: number) => u * stride + v;

  const hasEdge = (u: number, v: number): boolean => {
    const target = undirKey(u, v);
    for (const [a, b, c] of tris) {
      if (undirKey(a, b) === target || undirKey(b, c) === target || undirKey(c, a) === target) {
        return true;
      }
    }
    return false;
  };

  for (const [u, v] of constraints) {
    if (hasEdge(u, v)) continue;
    const pu = pts[u]!;
    const pv = pts[v]!;

    // Abort CDT recovery if any unrelated vertex sits collinearly inside open segment (u, v).
    for (let k = 0; k < pts.length; k++) {
      if (k === u || k === v) continue;
      if (pointStrictlyOnSegment(pts[k]!, pu, pv, 1e-7)) {
        return null;
      }
    }

    const cavityIndices: number[] = [];
    for (let ti = 0; ti < tris.length; ti++) {
      const [a, b, c] = tris[ti]!;
      const edges: Array<[number, number]> = [[a, b], [b, c], [c, a]];
      let crosses = false;
      for (const [p, q] of edges) {
        if (p === u || p === v || q === u || q === v) continue;
        if (segmentsProperlyIntersect(pu, pv, pts[p]!, pts[q]!, 1e-10)) {
          crosses = true;
          break;
        }
      }
      if (crosses) cavityIndices.push(ti);
    }

    if (cavityIndices.length === 0) return null;

    // Extract single CCW boundary cycle of the cavity union.
    const boundaryEdges = new Map<number, [number, number]>();
    for (const ti of cavityIndices) {
      const [a, b, c] = tris[ti]!;
      const edges: Array<[number, number]> = [[a, b], [b, c], [c, a]];
      for (const [p, q] of edges) {
        const rev = dirKey(q, p);
        if (boundaryEdges.has(rev)) {
          boundaryEdges.delete(rev);
        } else {
          boundaryEdges.set(dirKey(p, q), [p, q]);
        }
      }
    }

    const nextMap = new Map<number, number>();
    for (const [p, q] of boundaryEdges.values()) {
      if (nextMap.has(p)) return null; // non-simple cavity
      nextMap.set(p, q);
    }
    if (!nextMap.has(u) || !nextMap.has(v)) return null;

    const poly1Ids: number[] = [];
    {
      let cur: number | undefined = u;
      let steps = 0;
      while (cur !== undefined && steps <= boundaryEdges.size + 1) {
        poly1Ids.push(cur);
        if (cur === v) break;
        cur = nextMap.get(cur);
        steps++;
      }
      if (poly1Ids[poly1Ids.length - 1] !== v) return null;
    }

    const poly2Ids: number[] = [];
    {
      let cur: number | undefined = v;
      let steps = 0;
      while (cur !== undefined && steps <= boundaryEdges.size + 1) {
        poly2Ids.push(cur);
        if (cur === u) break;
        cur = nextMap.get(cur);
        steps++;
      }
      if (poly2Ids[poly2Ids.length - 1] !== u) return null;
    }

    const poly1Pts = poly1Ids.map((id) => pts[id]!);
    const poly2Pts = poly2Ids.map((id) => pts[id]!);
    if (poly1Ids.length < 3 || poly2Ids.length < 3) return null;
    if (signedArea2D(poly1Pts) <= 1e-10 || signedArea2D(poly2Pts) <= 1e-10) return null;

    const newTris1 = earClipSimplePolygon(poly1Pts, poly1Ids);
    const newTris2 = earClipSimplePolygon(poly2Pts, poly2Ids);
    if (newTris1.length !== poly1Ids.length - 2 || newTris2.length !== poly2Ids.length - 2) {
      return null;
    }

    const removed = new Set(cavityIndices);
    const rebuilt: Tri2[] = [];
    for (let ti = 0; ti < tris.length; ti++) {
      if (!removed.has(ti)) rebuilt.push(tris[ti]!);
    }
    rebuilt.push(...newTris1, ...newTris2);
    tris = rebuilt;
  }

  return tris;
}

function verify2DManifoldBoundary(
  tris: readonly Tri2[],
  constraints: readonly [number, number][],
  numPts: number,
): boolean {
  if (tris.length === 0) return false;
  const stride = numPts + 2;
  const dirKey = (u: number, v: number) => u * stride + v;
  const halfEdges = new Map<number, number>();
  for (const [a, b, c] of tris) {
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
      const k = dirKey(u, v);
      const next = (halfEdges.get(k) ?? 0) + 1;
      if (next > 1) return false; // duplicate half-edge -> non-manifold
      halfEdges.set(k, next);
    }
  }
  const constraintSet = new Set<number>();
  for (const [u, v] of constraints) {
    const k = dirKey(u, v);
    constraintSet.add(k);
    if (halfEdges.get(k) !== 1) return false; // missing required boundary edge
    if (halfEdges.has(dirKey(v, u))) return false; // boundary edge cannot have triangle outside
  }
  for (const [k] of halfEdges) {
    if (constraintSet.has(k)) continue;
    const v = k % stride;
    const u = (k - v) / stride;
    if (!halfEdges.has(dirKey(v, u))) return false; // unmatched interior open edge
  }
  return true;
}

// ============================================================================
// Stage 5: 2D Triangulation Builder (Flat Ear-Clip vs Bulged CDT + Budget Cap)
// ============================================================================

interface Triangulation2DResult {
  readonly pts: Pt2[];
  readonly isBoundary: boolean[];
  readonly boundaryLoops: number[][];
  readonly constraintEdges: Array<[number, number]>;
  readonly tris: Tri2[];
}

function buildFlatTriangulation(
  rawLoops: readonly Pt2[][],
  maxTriangles: number,
): Triangulation2DResult {
  let epsilon = 0.85;
  let bestResult: Triangulation2DResult | null = null;

  for (let attempt = 0; attempt < 14; attempt++) {
    let simplifiedLoops = rawLoops
      .map((loop) => simplifyClosedLoopDP(loop, epsilon))
      .filter((loop) => loop.length >= 3 && Math.abs(signedArea2D(loop)) > 1e-2);

    if (simplifiedLoops.length === 0 || !simplifiedLoops.some((l) => signedArea2D(l) > 0)) {
      const largestOuter = [...rawLoops]
        .filter((l) => signedArea2D(l) > 0)
        .sort((a, b) => signedArea2D(b) - signedArea2D(a))[0];
      if (!largestOuter) {
        throw new Error("Could not extract any valid outer contour loop from image");
      }
      simplifiedLoops = [simplifyClosedLoopDP(largestOuter, Math.max(1.0, epsilon * 0.5))];
    }

    const pts: Pt2[] = [];
    const isBoundary: boolean[] = [];
    const boundaryLoops: number[][] = [];
    const constraintEdges: Array<[number, number]> = [];
    const loopsWithIds: LoopWithIds[] = [];

    for (const loop of simplifiedLoops) {
      const ids: number[] = [];
      for (const p of loop) {
        ids.push(pts.length);
        pts.push(p);
        isBoundary.push(true);
      }
      for (let i = 0; i < ids.length; i++) {
        constraintEdges.push([ids[i]!, ids[(i + 1) % ids.length]!]);
      }
      boundaryLoops.push(ids);
      loopsWithIds.push({ pts: loop, ids, area: signedArea2D(loop) });
    }

    const tris = earClipLoopsWithHoles(loopsWithIds);
    const total3dTris = tris.length * 2 + constraintEdges.length * 2;
    bestResult = { pts, isBoundary, boundaryLoops, constraintEdges, tris };
    if (total3dTris <= maxTriangles) {
      return bestResult;
    }
    epsilon *= 1.4;
  }

  return bestResult!;
}

/**
 * Eliminates every interior chord connecting two boundary vertices via conforming 1-to-2 / 1-to-3 / 1-to-4
 * edge-midpoint subdivision (and splits any standalone all-boundary triangle at its centroid).
 * Guarantees that zero-rim welded 3D shells NEVER have 4-triangle pinch edges across narrow necks or star tips.
 */
function eliminateBoundaryChords(
  pts: Pt2[],
  isBoundary: boolean[],
  constraintEdges: readonly [number, number][],
  tris: readonly Tri2[],
): Tri2[] {
  const stride = pts.length + 4;
  const undirKey = (u: number, v: number) => (u < v ? u * stride + v : v * stride + u);
  const boundaryEdgeSet = new Set<number>();
  for (const [u, v] of constraintEdges) {
    boundaryEdgeSet.add(undirKey(u, v));
  }

  // Create one shared interior midpoint vertex per interior chord joining two boundary vertices.
  const chordMidpoints = new Map<number, number>();
  for (const [a, b, c] of tris) {
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
      if (!isBoundary[u] || !isBoundary[v]) continue;
      const key = undirKey(u, v);
      if (boundaryEdgeSet.has(key) || chordMidpoints.has(key)) continue;
      const pu = pts[u]!;
      const pv = pts[v]!;
      const midId = pts.length;
      pts.push({ x: (pu.x + pv.x) * 0.5, y: (pu.y + pv.y) * 0.5 });
      isBoundary.push(false);
      chordMidpoints.set(key, midId);
    }
  }

  const out: Tri2[] = [];
  for (const [a, b, c] of tris) {
    const mAB = chordMidpoints.get(undirKey(a, b));
    const mBC = chordMidpoints.get(undirKey(b, c));
    const mCA = chordMidpoints.get(undirKey(c, a));
    const count = (mAB !== undefined ? 1 : 0) + (mBC !== undefined ? 1 : 0) + (mCA !== undefined ? 1 : 0);

    if (count === 0) {
      if (isBoundary[a] && isBoundary[b] && isBoundary[c]) {
        // Standalone 3-vertex island triangle (all 3 edges are boundary): split at centroid so it inflates.
        const pa = pts[a]!, pb = pts[b]!, pc = pts[c]!;
        const centerId = pts.length;
        pts.push({ x: (pa.x + pb.x + pc.x) / 3, y: (pa.y + pb.y + pc.y) / 3 });
        isBoundary.push(false);
        out.push([a, b, centerId], [b, c, centerId], [c, a, centerId]);
      } else {
        out.push([a, b, c]);
      }
    } else if (count === 1) {
      // Rotate so marked edge is (v0, v1) with midpoint m01.
      const [v0, v1, v2, m01] =
        mAB !== undefined ? [a, b, c, mAB]
          : mBC !== undefined ? [b, c, a, mBC]
            : [c, a, b, mCA!];
      out.push([v0, m01, v2], [m01, v1, v2]);
    } else if (count === 2) {
      // Rotate so the two marked edges are (v0, v1) and (v1, v2) meeting at v1.
      const [v0, v1, v2, m01, m12] =
        mCA === undefined ? [a, b, c, mAB!, mBC!]
          : mAB === undefined ? [b, c, a, mBC!, mCA!]
            : [c, a, b, mCA!, mAB!];
      out.push([m01, v1, m12], [v0, m01, m12], [v0, m12, v2]);
    } else {
      // All 3 edges marked -> conforming 1-to-4 split.
      out.push([a, mAB!, mCA!], [mAB!, b, mBC!], [mCA!, mBC!, c], [mAB!, mBC!, mCA!]);
    }
  }
  return out;
}

function buildBulgedTriangulation(
  rawLoops: readonly Pt2[][],
  seg: SegmentedMask,
  rawEdt: Float32Array,
  maxTriangles: number,
  hasSideWall: boolean,
): Triangulation2DResult {
  // Compute foreground area in working pixels^2 to choose hexagonal lattice spacing.
  let fgArea = 0;
  for (let i = 0; i < seg.workMask.length; i++) if (seg.workMask[i] === 1) fgArea++;

  const targetFrontTris = Math.max(8, Math.floor(maxTriangles * (hasSideWall ? 0.40 : 0.46)));
  const targetInteriorPts = Math.max(4, Math.floor(targetFrontTris * 0.36));
  let spacing = Math.max(3.0, Math.sqrt(fgArea / (targetInteriorPts * 0.8660254)));
  let epsilon = Math.max(0.85, spacing * 0.14);

  const smoothRawLoops = rawLoops.map((loop) =>
    seg.backgroundModeResolved === "none" ? [...loop] : smoothClosedLoopGentle(loop, 2),
  );

  for (let attempt = 0; attempt < 8; attempt++) {
    const simplified = smoothRawLoops
      .map((loop) => simplifyClosedLoopDP(loop, epsilon))
      .filter((loop) => loop.length >= 3 && Math.abs(signedArea2D(loop)) > 1e-2);

    if (!simplified.some((l) => signedArea2D(l) > 0)) {
      epsilon *= 0.6;
      continue;
    }

    const subdivided = simplified.map((loop) => subdivideLoopEdges(loop, spacing * 1.25));
    const pts: Pt2[] = [];
    const isBoundary: boolean[] = [];
    const boundaryLoops: number[][] = [];
    const constraintEdges: Array<[number, number]> = [];
    const loopsWithIds: LoopWithIds[] = [];

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const loop of subdivided) {
      const ids: number[] = [];
      for (const p of loop) {
        ids.push(pts.length);
        pts.push(p);
        isBoundary.push(true);
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      for (let i = 0; i < ids.length; i++) {
        constraintEdges.push([ids[i]!, ids[(i + 1) % ids.length]!]);
      }
      boundaryLoops.push(ids);
      loopsWithIds.push({ pts: loop, ids, area: signedArea2D(loop) });
    }

    // Sample interior hexagonal lattice points safely inside the simplified loops.
    const rowStep = spacing * 0.8660254;
    const minBoundaryClearance = spacing * 0.52;
    const minBoundaryClearanceSq = minBoundaryClearance * minBoundaryClearance;
    const numBoundary = pts.length;

    let rowIdx = 0;
    for (let y = minY + rowStep * 0.5; y <= maxY - rowStep * 0.25; y += rowStep, rowIdx++) {
      const xOff = (rowIdx & 1) ? spacing * 0.5 : 0;
      for (let x = minX + spacing * 0.5 + xOff; x <= maxX - spacing * 0.25; x += spacing) {
        const gx = x;
        const gy = seg.gridH - y;
        const edtDist = sampleFieldBilinear(rawEdt, seg.gridW, seg.gridH, gx, gy);
        if (edtDist < minBoundaryClearance * 0.85) continue;
        if (!pointInLoops(x, y, subdivided)) continue;

        // Verify clearance from every simplified boundary segment so no point sits on/near an edge.
        const candidate: Pt2 = { x, y };
        let tooClose = false;
        for (const [u, v] of constraintEdges) {
          if (pointSegmentDistSq(candidate, pts[u]!, pts[v]!) < minBoundaryClearanceSq) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
        pts.push(candidate);
        isBoundary.push(false);
      }
    }

    // Try Bowyer-Watson Delaunay + Constrained Edge Recovery.
    let tris: Tri2[] | null = null;
    const delaunay = bowyerWatsonDelaunay(pts);
    const recovered = recoverConstraintEdges(pts, delaunay, constraintEdges);
    if (recovered) {
      const filtered: Tri2[] = [];
      for (const tri of recovered) {
        const a = pts[tri[0]]!;
        const b = pts[tri[1]]!;
        const c = pts[tri[2]]!;
        const cx = (a.x + b.x + c.x) / 3;
        const cy = (a.y + b.y + c.y) / 3;
        if (pointInLoops(cx, cy, subdivided)) {
          filtered.push(tri);
        }
      }
      if (verify2DManifoldBoundary(filtered, constraintEdges, pts.length)) {
        tris = filtered;
      }
    }

    // Guaranteed watertight fallback if CDT ever rejects a degenerate configuration.
    if (!tris) {
      pts.length = numBoundary;
      isBoundary.length = numBoundary;
      tris = earClipLoopsWithHoles(loopsWithIds);
    }

    // Eliminate every interior boundary-to-boundary chord so narrow necks & star tips stay
    // puffed open with strictly 2-manifold topology (zero 4-triangle pinch edges).
    const manifoldTris = eliminateBoundaryChords(pts, isBoundary, constraintEdges, tris);
    const wallTris = hasSideWall ? constraintEdges.length * 2 : 0;
    const total3dTris = manifoldTris.length * 2 + wallTris;
    if (total3dTris <= maxTriangles) {
      return { pts, isBoundary, boundaryLoops, constraintEdges, tris: manifoldTris };
    }

    // Exceeded triangle budget -> coarsen spacing and DP epsilon and retry.
    spacing *= 1.35;
    epsilon = Math.max(epsilon * 1.35, spacing * 0.16);
  }

  // Final guaranteed fallback under strict budget: flat silhouette + chord elimination if room allows.
  const flatFallback = buildFlatTriangulation(rawLoops, maxTriangles);
  const ptsCopy = [...flatFallback.pts];
  const isBoundCopy = [...flatFallback.isBoundary];
  const manifoldFallback = eliminateBoundaryChords(ptsCopy, isBoundCopy, flatFallback.constraintEdges, flatFallback.tris);
  const fallbackTotal = manifoldFallback.length * 2 + (hasSideWall ? flatFallback.constraintEdges.length * 2 : 0);
  if (fallbackTotal <= maxTriangles) {
    return { ...flatFallback, pts: ptsCopy, isBoundary: isBoundCopy, tris: manifoldFallback };
  }
  return flatFallback;
}

// ============================================================================
// Stage 6: Height Curve & 3D Closed Manifold Mesh Assembly
// ============================================================================

function evaluateHeightCurve(profile: Inflate3DProfile, t: number): number {
  const c = clamp(t, 0, 1);
  switch (profile) {
    case "round":
      return Math.sqrt(Math.max(0, 1 - (1 - c) * (1 - c)));
    case "soft":
      return Math.sin(c * Math.PI * 0.5);
    case "pillow":
      return 1 - Math.pow(1 - c, 3);
    case "cone":
      return c;
    case "flat":
      return 1;
  }
}

interface MeshPrimitiveBuilder {
  readonly materialIndex: 0 | 1;
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

function accumulateTriangleNormals(
  positions: readonly number[],
  indices: readonly number[],
  normals: Float64Array,
): void {
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]!;
    const i1 = indices[i + 1]!;
    const i2 = indices[i + 2]!;
    const ax = positions[i0 * 3]!, ay = positions[i0 * 3 + 1]!, az = positions[i0 * 3 + 2]!;
    const bx = positions[i1 * 3]!, by = positions[i1 * 3 + 1]!, bz = positions[i1 * 3 + 2]!;
    const cx = positions[i2 * 3]!, cy = positions[i2 * 3 + 1]!, cz = positions[i2 * 3 + 2]!;
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    normals[i0 * 3] = normals[i0 * 3]! + nx;
    normals[i0 * 3 + 1] = normals[i0 * 3 + 1]! + ny;
    normals[i0 * 3 + 2] = normals[i0 * 3 + 2]! + nz;
    normals[i1 * 3] = normals[i1 * 3]! + nx;
    normals[i1 * 3 + 1] = normals[i1 * 3 + 1]! + ny;
    normals[i1 * 3 + 2] = normals[i1 * 3 + 2]! + nz;
    normals[i2 * 3] = normals[i2 * 3]! + nx;
    normals[i2 * 3 + 1] = normals[i2 * 3 + 1]! + ny;
    normals[i2 * 3 + 2] = normals[i2 * 3 + 2]! + nz;
  }
}

function normalizeNormalArray(normals: Float64Array, fallback: [number, number, number]): number[] {
  const count = normals.length / 3;
  const out = new Array<number>(normals.length);
  for (let i = 0; i < count; i++) {
    const nx = normals[i * 3]!;
    const ny = normals[i * 3 + 1]!;
    const nz = normals[i * 3 + 2]!;
    const len = Math.hypot(nx, ny, nz);
    if (Number.isFinite(len) && len > 1e-12) {
      out[i * 3] = nx / len;
      out[i * 3 + 1] = ny / len;
      out[i * 3 + 2] = nz / len;
    } else {
      out[i * 3] = fallback[0];
      out[i * 3 + 1] = fallback[1];
      out[i * 3 + 2] = fallback[2];
    }
  }
  return out;
}

function buildInflatedPrimitives(params: {
  tri2d: Triangulation2DResult;
  seg: SegmentedMask;
  edt: Float32Array;
  maxEdt: number;
  profile: Inflate3DProfile;
  rim: number;
  frontAmplitude: number;
  backScale: number;
  backMode: Inflate3DBackMode;
  orient: Inflate3DOrientation;
  metersPerGridUnit: number;
}): {
  primitives: MeshPrimitiveBuilder[];
  dimensionsMeters: { x: number; y: number; z: number };
  signedVolumeCubicMeters: number;
} {
  const { tri2d, seg, edt, maxEdt, profile, rim, frontAmplitude, backScale, backMode, orient, metersPerGridUnit } = params;
  const n2d = tri2d.pts.length;

  // Compute metric 2D positions, UVs, and front/back Z elevations for every 2D vertex.
  const xs = new Float64Array(n2d);
  const ys = new Float64Array(n2d);
  const us = new Float64Array(n2d);
  const vs = new Float64Array(n2d);
  const zFront = new Float64Array(n2d);
  const zBack = new Float64Array(n2d);
  const effectiveRim = profile === "flat" ? 1 : rim;

  for (let i = 0; i < n2d; i++) {
    const p = tri2d.pts[i]!;
    xs[i] = p.x * metersPerGridUnit;
    ys[i] = p.y * metersPerGridUnit;
    const gx = p.x;
    const gy = seg.gridH - p.y;
    us[i] = clamp((gx - (seg.pad - 0.5)) / seg.workW, 0, 1);
    vs[i] = clamp((gy - (seg.pad - 0.5)) / seg.workH, 0, 1);

    let t = 0;
    if (profile === "flat") {
      t = 1;
    } else if (!tri2d.isBoundary[i]) {
      const sampled = sampleFieldBilinear(edt, seg.gridW, seg.gridH, gx, gy);
      t = clamp(sampled / maxEdt, 0.04, 1);
    }
    const h = effectiveRim + (1 - effectiveRim) * evaluateHeightCurve(profile, t);
    zFront[i] = frontAmplitude * h;
    zBack[i] = -frontAmplitude * backScale * h;
  }

  const hasSideWall = profile === "flat" || effectiveRim > 0;
  const frontPrim: MeshPrimitiveBuilder = { materialIndex: 0, positions: [], normals: [], uvs: [], indices: [] };
  const backPrim: MeshPrimitiveBuilder = {
    materialIndex: backMode === "color" ? 1 : 0,
    positions: [],
    normals: [],
    uvs: [],
    indices: [],
  };
  const useSingleSharedSurface = !hasSideWall && backMode === "mirror" && backScale > 0;

  if (useSingleSharedSurface) {
    // Seamless single-primitive welded closed shell along the zero-rim contour equator.
    const pos: number[] = [];
    const uv: number[] = [];
    const frontIdxMap = new Int32Array(n2d);
    const backIdxMap = new Int32Array(n2d);

    for (let i = 0; i < n2d; i++) {
      frontIdxMap[i] = pos.length / 3;
      pos.push(xs[i]!, ys[i]!, zFront[i]!);
      uv.push(us[i]!, vs[i]!);
    }
    for (let i = 0; i < n2d; i++) {
      if (tri2d.isBoundary[i]) {
        backIdxMap[i] = frontIdxMap[i]!;
      } else {
        backIdxMap[i] = pos.length / 3;
        pos.push(xs[i]!, ys[i]!, zBack[i]!);
        uv.push(us[i]!, vs[i]!);
      }
    }

    const indices: number[] = [];
    for (const [a, b, c] of tri2d.tris) {
      indices.push(frontIdxMap[a]!, frontIdxMap[b]!, frontIdxMap[c]!);
    }
    for (const [a, b, c] of tri2d.tris) {
      // Reversed winding for outward -Z back face.
      indices.push(backIdxMap[a]!, backIdxMap[c]!, backIdxMap[b]!);
    }

    const accum = new Float64Array(pos.length);
    accumulateTriangleNormals(pos, indices, accum);
    frontPrim.positions = pos;
    frontPrim.normals = normalizeNormalArray(accum, [0, 0, 1]);
    frontPrim.uvs = uv;
    frontPrim.indices = indices;
  } else {
    // Separate front and back vertex sets (supports flat shading, rim side walls, flat back, or solid-color back).
    const fPos: number[] = [];
    const fUv: number[] = [];
    const fIdx: number[] = [];
    const bPos: number[] = [];
    const bUv: number[] = [];
    const bIdx: number[] = [];

    for (let i = 0; i < n2d; i++) {
      fPos.push(xs[i]!, ys[i]!, zFront[i]!);
      fUv.push(us[i]!, vs[i]!);
      bPos.push(xs[i]!, ys[i]!, zBack[i]!);
      bUv.push(us[i]!, vs[i]!);
    }
    for (const [a, b, c] of tri2d.tris) {
      fIdx.push(a, b, c);
      bIdx.push(a, c, b);
    }

    let fNorms: number[];
    let bNorms: number[];
    if (profile === "flat") {
      fNorms = new Array<number>(fPos.length);
      bNorms = new Array<number>(bPos.length);
      for (let i = 0; i < n2d; i++) {
        fNorms[i * 3] = 0; fNorms[i * 3 + 1] = 0; fNorms[i * 3 + 2] = 1;
        bNorms[i * 3] = 0; bNorms[i * 3 + 1] = 0; bNorms[i * 3 + 2] = -1;
      }
    } else {
      const fAccum = new Float64Array(fPos.length);
      accumulateTriangleNormals(fPos, fIdx, fAccum);
      const bAccum = new Float64Array(bPos.length);
      accumulateTriangleNormals(bPos, bIdx, bAccum);
      if (!hasSideWall && backScale > 0) {
        // Blend boundary normals across front/back so solid-color backs have zero silhouette crease.
        for (let i = 0; i < n2d; i++) {
          if (!tri2d.isBoundary[i]) continue;
          const sx = fAccum[i * 3]! + bAccum[i * 3]!;
          const sy = fAccum[i * 3 + 1]! + bAccum[i * 3 + 1]!;
          const sz = fAccum[i * 3 + 2]! + bAccum[i * 3 + 2]!;
          fAccum[i * 3] = sx; fAccum[i * 3 + 1] = sy; fAccum[i * 3 + 2] = sz;
          bAccum[i * 3] = sx; bAccum[i * 3 + 1] = sy; bAccum[i * 3 + 2] = sz;
        }
      }
      fNorms = normalizeNormalArray(fAccum, [0, 0, 1]);
      if (backScale === 0) {
        bNorms = new Array<number>(bPos.length);
        for (let i = 0; i < n2d; i++) {
          bNorms[i * 3] = 0; bNorms[i * 3 + 1] = 0; bNorms[i * 3 + 2] = -1;
        }
      } else {
        bNorms = normalizeNormalArray(bAccum, [0, 0, -1]);
      }
    }

    frontPrim.positions.push(...fPos);
    frontPrim.normals.push(...fNorms);
    frontPrim.uvs.push(...fUv);
    frontPrim.indices.push(...fIdx);

    const targetBack = backMode === "color" ? backPrim : frontPrim;
    const backBase = targetBack.positions.length / 3;
    targetBack.positions.push(...bPos);
    targetBack.normals.push(...bNorms);
    targetBack.uvs.push(...bUv);
    for (const idx of bIdx) targetBack.indices.push(backBase + idx);

    // Build outward-wound side walls along every contour loop when rim > 0 or profile === "flat".
    if (hasSideWall) {
      const wallTarget = backMode === "color" ? backPrim : frontPrim;
      const creaseCos = Math.cos((35 * Math.PI) / 180);

      for (const loopIds of tri2d.boundaryLoops) {
        const m = loopIds.length;
        if (m < 3) continue;
        // Precompute per-edge outward normals (dy, -dx) in XY plane (valid for both CCW outer and CW hole loops).
        const edgeNx = new Float64Array(m);
        const edgeNy = new Float64Array(m);
        for (let i = 0; i < m; i++) {
          const i0 = loopIds[i]!;
          const i1 = loopIds[(i + 1) % m]!;
          const dx = xs[i1]! - xs[i0]!;
          const dy = ys[i1]! - ys[i0]!;
          const len = Math.hypot(dx, dy) || 1;
          edgeNx[i] = dy / len;
          edgeNy[i] = -dx / len;
        }

        for (let i = 0; i < m; i++) {
          const prevEdge = (i - 1 + m) % m;
          const nextEdge = (i + 1) % m;
          const i0 = loopIds[i]!;
          const i1 = loopIds[nextEdge]!;

          // Crease-aware smooth normals at start and end of this wall segment.
          let n0x = edgeNx[i]!;
          let n0y = edgeNy[i]!;
          if (edgeNx[prevEdge]! * n0x + edgeNy[prevEdge]! * n0y >= creaseCos) {
            const ax = edgeNx[prevEdge]! + n0x;
            const ay = edgeNy[prevEdge]! + n0y;
            const al = Math.hypot(ax, ay) || 1;
            n0x = ax / al;
            n0y = ay / al;
          }

          let n1x = edgeNx[i]!;
          let n1y = edgeNy[i]!;
          if (edgeNx[nextEdge]! * n1x + edgeNy[nextEdge]! * n1y >= creaseCos) {
            const ax = edgeNx[nextEdge]! + n1x;
            const ay = edgeNy[nextEdge]! + n1y;
            const al = Math.hypot(ax, ay) || 1;
            n1x = ax / al;
            n1y = ay / al;
          }

          const base = wallTarget.positions.length / 3;
          // 0: f0, 1: b0, 2: b1, 3: f1
          wallTarget.positions.push(
            xs[i0]!, ys[i0]!, zFront[i0]!,
            xs[i0]!, ys[i0]!, zBack[i0]!,
            xs[i1]!, ys[i1]!, zBack[i1]!,
            xs[i1]!, ys[i1]!, zFront[i1]!,
          );
          wallTarget.normals.push(
            n0x, n0y, 0,
            n0x, n0y, 0,
            n1x, n1y, 0,
            n1x, n1y, 0,
          );
          wallTarget.uvs.push(
            us[i0]!, vs[i0]!,
            us[i0]!, vs[i0]!,
            us[i1]!, vs[i1]!,
            us[i1]!, vs[i1]!,
          );
          // Outward CCW: (f0, b0, b1) and (f0, b1, f1)
          wallTarget.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
        }
      }
    }
  }

  const activePrimitives = [frontPrim, backPrim].filter((p) => p.indices.length > 0);

  // Apply orient === "flat" via proper rigid rotation Rx(-90 deg): (x, y, z) -> (x, z, -y).
  if (orient === "flat") {
    for (const prim of activePrimitives) {
      const count = prim.positions.length / 3;
      for (let i = 0; i < count; i++) {
        const py = prim.positions[i * 3 + 1]!;
        const pz = prim.positions[i * 3 + 2]!;
        prim.positions[i * 3 + 1] = pz;
        prim.positions[i * 3 + 2] = -py;

        const ny = prim.normals[i * 3 + 1]!;
        const nz = prim.normals[i * 3 + 2]!;
        prim.normals[i * 3 + 1] = nz;
        prim.normals[i * 3 + 2] = -ny;
      }
    }
  }

  // Compute global bounds and translate so minY = 0 and X/Z are centered at 0.
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const prim of activePrimitives) {
    const count = prim.positions.length / 3;
    for (let i = 0; i < count; i++) {
      const x = prim.positions[i * 3]!;
      const y = prim.positions[i * 3 + 1]!;
      const z = prim.positions[i * 3 + 2]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  }
  const shiftX = -(minX + maxX) * 0.5;
  const shiftY = -minY;
  const shiftZ = -(minZ + maxZ) * 0.5;

  let signedVolume6 = 0;
  let fMinX = Infinity, fMinY = Infinity, fMinZ = Infinity;
  let fMaxX = -Infinity, fMaxY = -Infinity, fMaxZ = -Infinity;

  for (const prim of activePrimitives) {
    const count = prim.positions.length / 3;
    for (let i = 0; i < count; i++) {
      let x = Math.fround(prim.positions[i * 3]! + shiftX);
      let y = Math.fround(prim.positions[i * 3 + 1]! + shiftY);
      let z = Math.fround(prim.positions[i * 3 + 2]! + shiftZ);
      if (Math.abs(y) < 1e-7) y = 0;
      prim.positions[i * 3] = x;
      prim.positions[i * 3 + 1] = y;
      prim.positions[i * 3 + 2] = z;
      if (x < fMinX) fMinX = x;
      if (y < fMinY) fMinY = y;
      if (z < fMinZ) fMinZ = z;
      if (x > fMaxX) fMaxX = x;
      if (y > fMaxY) fMaxY = y;
      if (z > fMaxZ) fMaxZ = z;
    }

    for (let i = 0; i < prim.indices.length; i += 3) {
      const i0 = prim.indices[i]!;
      const i1 = prim.indices[i + 1]!;
      const i2 = prim.indices[i + 2]!;
      const ax = prim.positions[i0 * 3]!, ay = prim.positions[i0 * 3 + 1]!, az = prim.positions[i0 * 3 + 2]!;
      const bx = prim.positions[i1 * 3]!, by = prim.positions[i1 * 3 + 1]!, bz = prim.positions[i1 * 3 + 2]!;
      const cx = prim.positions[i2 * 3]!, cy = prim.positions[i2 * 3 + 1]!, cz = prim.positions[i2 * 3 + 2]!;
      const crossX = by * cz - bz * cy;
      const crossY = bz * cx - bx * cz;
      const crossZ = bx * cy - by * cx;
      signedVolume6 += ax * crossX + ay * crossY + az * crossZ;
    }
  }

  return {
    primitives: activePrimitives,
    dimensionsMeters: {
      x: Number((fMaxX - fMinX).toFixed(4)),
      y: Number((fMaxY - fMinY).toFixed(4)),
      z: Number((fMaxZ - fMinZ).toFixed(4)),
    },
    signedVolumeCubicMeters: signedVolume6 / 6,
  };
}

// ============================================================================
// Stage 7: 8px Edge Bleed Texture Generation & Dominant Back Color
// ============================================================================

function computeDominantForegroundHex(rgba: Uint8Array, validMask: Uint8Array): string {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let i = 0; i < validMask.length; i++) {
    if (validMask[i] !== 1) continue;
    const off = i * 4;
    sumR += rgba[off]!;
    sumG += rgba[off + 1]!;
    sumB += rgba[off + 2]!;
    count++;
  }
  if (count === 0) return "#E2E8F0";
  return rgbBytesToHex(sumR / count, sumG / count, sumB / count);
}

/**
 * Dilates valid foreground RGB outward by `bleedPx` pixels (default 8px) using weighted 8-neighbor
 * BFS waves so mipmaps and linear texture sampling never produce dark/white fringes along silhouettes.
 */
function buildEdgeBledRgbTexture(
  texRgba: Uint8Array,
  texW: number,
  texH: number,
  seg: SegmentedMask,
  bleedPx = INFLATE_3D_LIMITS.edgeBleedPx,
): { rgb: Uint8Array; dominantHex: string } {
  const n = texW * texH;
  const valid = new Uint8Array(n);

  if (seg.backgroundModeResolved === "none") {
    valid.fill(1);
  } else if (seg.backgroundModeResolved === "alpha") {
    // Prefer strongly opaque source pixels (>= 200) to avoid bleeding semi-transparent halo fringes.
    let strongCount = 0;
    for (let i = 0; i < n; i++) {
      if (texRgba[i * 4 + 3]! >= 200) {
        valid[i] = 1;
        strongCount++;
      }
    }
    if (strongCount === 0) {
      for (let i = 0; i < n; i++) {
        if (texRgba[i * 4 + 3]! >= 128) valid[i] = 1;
      }
    }
  } else {
    // Corner-keyed opaque background: project working mask to texture resolution with 1px inner erosion
    // so edge anti-aliasing pixels against the removed backdrop don't bleed back into the silhouette.
    const rawFg = new Uint8Array(n);
    for (let y = 0; y < texH; y++) {
      const wy = Math.min(seg.workH - 1, Math.floor(((y + 0.5) * seg.workH) / texH));
      const srcRow = wy * seg.workW;
      const dstRow = y * texW;
      for (let x = 0; x < texW; x++) {
        const wx = Math.min(seg.workW - 1, Math.floor(((x + 0.5) * seg.workW) / texW));
        rawFg[dstRow + x] = seg.workMask[srcRow + wx]!;
      }
    }
    let erodedCount = 0;
    for (let y = 0; y < texH; y++) {
      const row = y * texW;
      for (let x = 0; x < texW; x++) {
        const idx = row + x;
        if (rawFg[idx] !== 1) continue;
        const inner =
          x > 0 && x + 1 < texW && y > 0 && y + 1 < texH &&
          rawFg[idx - 1] === 1 && rawFg[idx + 1] === 1 &&
          rawFg[idx - texW] === 1 && rawFg[idx + texW] === 1;
        if (inner) {
          valid[idx] = 1;
          erodedCount++;
        }
      }
    }
    if (erodedCount < 16) {
      valid.set(rawFg);
    }
  }

  const dominantHex = computeDominantForegroundHex(texRgba, valid);
  const outRgb = new Uint8Array(n * 3);

  // Fill foreground pixels and compute fallback average RGB for far-away background pixels.
  let sumR = 0, sumG = 0, sumB = 0, fgCount = 0;
  for (let i = 0; i < n; i++) {
    if (valid[i] === 1) {
      const r = texRgba[i * 4]!;
      const g = texRgba[i * 4 + 1]!;
      const b = texRgba[i * 4 + 2]!;
      outRgb[i * 3] = r;
      outRgb[i * 3 + 1] = g;
      outRgb[i * 3 + 2] = b;
      sumR += r;
      sumG += g;
      sumB += b;
      fgCount++;
    }
  }
  const avgR = fgCount > 0 ? Math.round(sumR / fgCount) : 220;
  const avgG = fgCount > 0 ? Math.round(sumG / fgCount) : 220;
  const avgB = fgCount > 0 ? Math.round(sumB / fgCount) : 220;

  if (seg.backgroundModeResolved !== "none" && fgCount < n) {
    // Collect initial frontier: invalid pixels adjacent to at least one valid pixel.
    const inQueue = new Uint8Array(n);
    let frontier: number[] = [];
    const dirs: ReadonlyArray<[number, number, number]> = [
      [-1, 0, 2], [1, 0, 2], [0, -1, 2], [0, 1, 2],
      [-1, -1, 1], [1, -1, 1], [-1, 1, 1], [1, 1, 1],
    ];

    for (let y = 0; y < texH; y++) {
      const row = y * texW;
      for (let x = 0; x < texW; x++) {
        const idx = row + x;
        if (valid[idx] === 1) continue;
        let touchesValid = false;
        for (const [dx, dy] of dirs) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && nx < texW && ny >= 0 && ny < texH && valid[ny * texW + nx] === 1) {
            touchesValid = true;
            break;
          }
        }
        if (touchesValid) {
          inQueue[idx] = 1;
          frontier.push(idx);
        }
      }
    }

    // Expand frontier outward by `bleedPx` rings (weighted average of valid 8-neighbors).
    const writeR = new Uint8Array(n);
    const writeG = new Uint8Array(n);
    const writeB = new Uint8Array(n);
    for (let step = 0; step < bleedPx && frontier.length > 0; step++) {
      for (const idx of frontier) {
        const x = idx % texW;
        const y = (idx - x) / texW;
        let wr = 0, wg = 0, wb = 0, wSum = 0;
        for (const [dx, dy, weight] of dirs) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= texW || ny < 0 || ny >= texH) continue;
          const ni = ny * texW + nx;
          if (valid[ni] !== 1) continue;
          wr += outRgb[ni * 3]! * weight;
          wg += outRgb[ni * 3 + 1]! * weight;
          wb += outRgb[ni * 3 + 2]! * weight;
          wSum += weight;
        }
        if (wSum > 0) {
          writeR[idx] = Math.round(wr / wSum);
          writeG[idx] = Math.round(wg / wSum);
          writeB[idx] = Math.round(wb / wSum);
        } else {
          writeR[idx] = avgR;
          writeG[idx] = avgG;
          writeB[idx] = avgB;
        }
      }

      const nextFrontier: number[] = [];
      for (const idx of frontier) {
        outRgb[idx * 3] = writeR[idx]!;
        outRgb[idx * 3 + 1] = writeG[idx]!;
        outRgb[idx * 3 + 2] = writeB[idx]!;
        valid[idx] = 1;
      }
      if (step + 1 < bleedPx) {
        for (const idx of frontier) {
          const x = idx % texW;
          const y = (idx - x) / texW;
          for (const [dx, dy] of dirs) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx >= texW || ny < 0 || ny >= texH) continue;
            const ni = ny * texW + nx;
            if (valid[ni] === 0 && inQueue[ni] === 0) {
              inQueue[ni] = 1;
              nextFrontier.push(ni);
            }
          }
        }
      }
      frontier = nextFrontier;
    }

    // Fill remaining far-exterior pixels with dominant average color to keep coarse mipmaps fringe-free.
    for (let i = 0; i < n; i++) {
      if (valid[i] === 0) {
        outRgb[i * 3] = avgR;
        outRgb[i * 3 + 1] = avgG;
        outRgb[i * 3 + 2] = avgB;
      }
    }
  }

  return { rgb: outRgb, dominantHex };
}

// ============================================================================
// Stage 8: Self-Contained glTF 2.0 Binary (.glb) Packer
// ============================================================================

function packInflatedGlb(params: {
  name: string;
  primitives: readonly MeshPrimitiveBuilder[];
  texturePng: Buffer;
  roughnessFactor: number;
  metallicFactor: number;
  backColorHex?: string;
}): Buffer {
  const { name, primitives, texturePng, roughnessFactor, metallicFactor, backColorHex } = params;
  const binChunks: Buffer[] = [];
  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const gltfPrimitives: Array<Record<string, unknown>> = [];

  let byteOffset = 0;
  const appendAlignedBuffer = (raw: Buffer, target?: number): number => {
    const viewIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: raw.byteLength,
      ...(target !== undefined ? { target } : {}),
    });
    binChunks.push(raw);
    byteOffset += raw.byteLength;
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) {
      binChunks.push(Buffer.alloc(pad, 0));
      byteOffset += pad;
    }
    return viewIndex;
  };

  for (const prim of primitives) {
    const vertCount = prim.positions.length / 3;
    const posBuf = Buffer.alloc(vertCount * 3 * 4);
    const normBuf = Buffer.alloc(vertCount * 3 * 4);
    const uvBuf = Buffer.alloc(vertCount * 2 * 4);
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (let i = 0; i < vertCount; i++) {
      const rawPx = Math.fround(prim.positions[i * 3]!);
      const rawPy = Math.fround(prim.positions[i * 3 + 1]!);
      const rawPz = Math.fround(prim.positions[i * 3 + 2]!);
      const px = rawPx === 0 ? 0 : rawPx;
      const py = rawPy === 0 ? 0 : rawPy;
      const pz = rawPz === 0 ? 0 : rawPz;
      posBuf.writeFloatLE(px, i * 12);
      posBuf.writeFloatLE(py, i * 12 + 4);
      posBuf.writeFloatLE(pz, i * 12 + 8);
      if (px < min[0]) min[0] = px;
      if (py < min[1]) min[1] = py;
      if (pz < min[2]) min[2] = pz;
      if (px > max[0]) max[0] = px;
      if (py > max[1]) max[1] = py;
      if (pz > max[2]) max[2] = pz;

      const nx = Math.fround(prim.normals[i * 3]!);
      const ny = Math.fround(prim.normals[i * 3 + 1]!);
      const nz = Math.fround(prim.normals[i * 3 + 2]!);
      normBuf.writeFloatLE(nx === 0 ? 0 : nx, i * 12);
      normBuf.writeFloatLE(ny === 0 ? 0 : ny, i * 12 + 4);
      normBuf.writeFloatLE(nz === 0 ? 0 : nz, i * 12 + 8);

      const u = Math.fround(clamp(prim.uvs[i * 2]!, 0, 1));
      const v = Math.fround(clamp(prim.uvs[i * 2 + 1]!, 0, 1));
      uvBuf.writeFloatLE(u === 0 ? 0 : u, i * 8);
      uvBuf.writeFloatLE(v === 0 ? 0 : v, i * 8 + 4);
    }

    const useUint32 = vertCount > 65535;
    const idxBuf = Buffer.alloc(prim.indices.length * (useUint32 ? 4 : 2));
    for (let i = 0; i < prim.indices.length; i++) {
      if (useUint32) idxBuf.writeUInt32LE(prim.indices[i]!, i * 4);
      else idxBuf.writeUInt16LE(prim.indices[i]!, i * 2);
    }

    const posView = appendAlignedBuffer(posBuf, 34962);
    const normView = appendAlignedBuffer(normBuf, 34962);
    const uvView = appendAlignedBuffer(uvBuf, 34962);
    const idxView = appendAlignedBuffer(idxBuf, 34963);

    const posAcc = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: vertCount, type: "VEC3", min, max });
    const normAcc = accessors.length;
    accessors.push({ bufferView: normView, componentType: 5126, count: vertCount, type: "VEC3" });
    const uvAcc = accessors.length;
    accessors.push({ bufferView: uvView, componentType: 5126, count: vertCount, type: "VEC2" });
    const idxAcc = accessors.length;
    accessors.push({
      bufferView: idxView,
      componentType: useUint32 ? 5125 : 5123,
      count: prim.indices.length,
      type: "SCALAR",
    });

    gltfPrimitives.push({
      attributes: { POSITION: posAcc, NORMAL: normAcc, TEXCOORD_0: uvAcc },
      indices: idxAcc,
      material: prim.materialIndex,
      mode: 4,
    });
  }

  // Embed PNG texture directly inside BIN chunk (zero target on image bufferView per glTF 2.0 spec).
  const imageView = appendAlignedBuffer(texturePng);
  const materials: Array<Record<string, unknown>> = [
    {
      name: `${name}-front`,
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        baseColorTexture: { index: 0 },
        metallicFactor,
        roughnessFactor,
      },
    },
  ];
  const usesBackMaterial = primitives.some((p) => p.materialIndex === 1);
  if (usesBackMaterial) {
    materials.push({
      name: `${name}-back`,
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgba(backColorHex ?? "#E2E8F0"),
        metallicFactor,
        roughnessFactor: clamp(roughnessFactor + 0.08, 0, 1),
      },
    });
  }

  const binChunk = Buffer.concat(binChunks);
  const gltf = {
    asset: {
      version: "2.0",
      generator: "Press Make 3D Inflate",
    },
    scene: 0,
    scenes: [{ name: `${name}-scene`, nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [{ name, primitives: gltfPrimitives }],
    samplers: [
      {
        magFilter: 9729, // LINEAR
        minFilter: 9987, // LINEAR_MIPMAP_LINEAR
        wrapS: 33071, // CLAMP_TO_EDGE
        wrapT: 33071, // CLAMP_TO_EDGE
      },
    ],
    images: [{ name: `${name}-albedo`, bufferView: imageView, mimeType: "image/png" }],
    textures: [{ name: `${name}-albedo-tex`, sampler: 0, source: 0 }],
    materials,
    buffers: [{ byteLength: binChunk.byteLength }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunk = jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + binChunk.byteLength;
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION_2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonChunk.byteLength, 12);
  out.writeUInt32LE(CHUNK_TYPE_JSON, 16);
  jsonChunk.copy(out, 20);
  const binOff = 20 + jsonChunk.byteLength;
  out.writeUInt32LE(binChunk.byteLength, binOff);
  out.writeUInt32LE(CHUNK_TYPE_BIN, binOff + 4);
  binChunk.copy(out, binOff + 8);
  return out;
}

// ============================================================================
// Public Entry Point
// ============================================================================

/**
 * Pure-TypeScript, zero-Python, zero-Blender 2D image -> inflated 3D GLB prop generator.
 * Accepts PNG / WebP / JPEG bytes (`Buffer` / `Uint8Array`) or a local file path.
 */
export async function inflateImageToGlb(
  input: Buffer | Uint8Array | string,
  options: InflateImageTo3DOptions = {},
): Promise<InflateImageTo3DResult> {
  const { signal, ...rawConfig } = options;
  signal?.throwIfAborted();
  const cfg = InflateImageTo3DConfigSchema.parse(rawConfig);

  let rawBytes: Buffer;
  let derivedName = cfg.name;
  if (typeof input === "string") {
    const filePath = input.trim();
    if (!filePath) throw new Error("input file path must be non-empty");
    rawBytes = await readRegularFileBounded(filePath, MAX_MEDIA_FILE_BYTES, signal);
    if (!derivedName) {
      derivedName = path.basename(filePath, path.extname(filePath)) || "inflated-prop";
    }
  } else {
    rawBytes = Buffer.isBuffer(input)
      ? input
      : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  signal?.throwIfAborted();

  // Validate image bytes via bounded header + stream validator before invoking sharp.
  probeImageBytes(rawBytes, { stillOnly: true });

  const preset = cfg.preset ?? INFLATE_3D_LIMITS.defaultPreset;
  const spec = INFLATE_3D_PRESET_SPECS[preset];
  const profile = cfg.profile ?? spec.profile;
  const backMode = cfg.back ?? spec.back;
  const backScale = cfg.backScale ?? spec.backScale;
  const orient = cfg.orient ?? "upright";
  const backgroundMode = cfg.backgroundMode ?? "auto";
  const maxTriangles = cfg.maxTriangles ?? INFLATE_3D_LIMITS.defaultMaxTriangles;
  const textureSize = cfg.textureSize ?? spec.textureSize;
  const rim = profile === "flat" ? 1.0 : spec.rim;
  const meshName = (derivedName?.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || `inflated-${preset}`).slice(0, 64);

  const sharpFn = loadSharpModule();
  const sharpInputOpts = { limitInputPixels: MAX_IMAGE_PIXELS };

  // Decode high-res texture (clamped to textureSize, never upsampling small inputs).
  const texDecoded = await sharpFn(rawBytes, sharpInputOpts)
    .rotate()
    .resize({
      width: textureSize,
      height: textureSize,
      fit: "inside",
      withoutEnlargement: true,
      ...(sharpFn.kernel?.lanczos3 ? { kernel: sharpFn.kernel.lanczos3 } : {}),
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  signal?.throwIfAborted();

  const texW = texDecoded.info.width;
  const texH = texDecoded.info.height;
  const texRgba = new Uint8Array(texDecoded.data.buffer, texDecoded.data.byteOffset, texDecoded.data.byteLength);

  // Decode working-resolution RGBA image (long edge in [128, 320]) for fast, smooth contours & EDT.
  const longEdge = Math.max(texW, texH);
  const targetWorkLong = clamp(longEdge, INFLATE_3D_LIMITS.minWorkDimension, INFLATE_3D_LIMITS.maxWorkDimension);
  const workScale = targetWorkLong / longEdge;
  const workW = Math.max(8, Math.round(texW * workScale));
  const workH = Math.max(8, Math.round(texH * workScale));

  const workDecoded = await sharpFn(texDecoded.data, {
    limitInputPixels: MAX_IMAGE_PIXELS,
    raw: { width: texW, height: texH, channels: 4 },
  })
    .resize({ width: workW, height: workH, fit: "fill" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  signal?.throwIfAborted();

  const workRgba = new Uint8Array(workDecoded.data.buffer, workDecoded.data.byteOffset, workDecoded.data.byteLength);

  // 1. Segment foreground mask.
  const seg = segmentWorkingImage(workRgba, workW, workH, backgroundMode);

  // 2. Exact 2D Euclidean Distance Transform (smooth passes for organic profiles, sharp for cone).
  const smoothPasses = profile === "round" || profile === "soft" || profile === "pillow" ? 2 : 0;
  const { edt, maxDist, rawEdt, maxRawDist } = computeExactEdt2D(seg.paddedMask, seg.gridW, seg.gridH, smoothPasses);

  // 3. Extract simple oriented Marching Squares contour loops (CCW outer, CW holes).
  const rawLoops = extractMarchingSquaresLoops(seg.paddedMask, seg.gridW, seg.gridH);
  if (rawLoops.length === 0) {
    throw new Error("Could not extract contour loops from image foreground");
  }

  // 4. 2D Triangulation strictly under maxTriangles budget.
  const hasSideWall = profile === "flat" || rim > 0;
  const tri2d = profile === "flat"
    ? buildFlatTriangulation(rawLoops, maxTriangles)
    : buildBulgedTriangulation(rawLoops, seg, rawEdt, maxTriangles, hasSideWall);

  // Compute foreground contour 2D bounding span for isotropic metric scaling.
  let cMinX = Infinity, cMaxX = -Infinity, cMinY = Infinity, cMaxY = -Infinity;
  for (let i = 0; i < tri2d.pts.length; i++) {
    if (!tri2d.isBoundary[i]) continue;
    const p = tri2d.pts[i]!;
    if (p.x < cMinX) cMinX = p.x;
    if (p.x > cMaxX) cMaxX = p.x;
    if (p.y < cMinY) cMinY = p.y;
    if (p.y > cMaxY) cMaxY = p.y;
  }
  const spanX = Math.max(1e-3, cMaxX - cMinX);
  const spanY = Math.max(1e-3, cMaxY - cMinY);
  const metersPerGridUnit = cfg.widthMeters !== undefined
    ? cfg.widthMeters / spanX
    : (cfg.heightMeters ?? INFLATE_3D_LIMITS.defaultHeightMeters) / spanY;

  // Compute physical depth amplitude.
  let totalSymThickness: number;
  if (cfg.thicknessMeters !== undefined) {
    totalSymThickness = cfg.thicknessMeters;
  } else if (cfg.relativeThickness !== undefined) {
    totalSymThickness = cfg.relativeThickness * (2 * maxRawDist * metersPerGridUnit);
  } else if (spec.thicknessMeters !== undefined) {
    totalSymThickness = spec.thicknessMeters;
  } else {
    totalSymThickness = (spec.relativeThickness ?? 0.5) * (2 * maxRawDist * metersPerGridUnit);
  }
  const frontAmplitude = Math.max(0.0005, totalSymThickness * 0.5);

  // 5. Assemble closed 3D manifold mesh with grounded minY = 0 & centered X/Z.
  const { primitives, dimensionsMeters, signedVolumeCubicMeters } = buildInflatedPrimitives({
    tri2d,
    seg,
    edt,
    maxEdt: maxDist,
    profile,
    rim,
    frontAmplitude,
    backScale,
    backMode,
    orient,
    metersPerGridUnit,
  });
  signal?.throwIfAborted();

  // 6. Generate 8px edge-bled opaque PNG texture + resolve back solid color if needed.
  const { rgb: bledRgb, dominantHex } = buildEdgeBledRgbTexture(texRgba, texW, texH, seg, INFLATE_3D_LIMITS.edgeBleedPx);
  const texturePng = await sharpFn(Buffer.from(bledRgb.buffer, bledRgb.byteOffset, bledRgb.byteLength), {
    limitInputPixels: MAX_IMAGE_PIXELS,
    raw: { width: texW, height: texH, channels: 3 },
  })
    .png({ compressionLevel: 6 })
    .toBuffer();
  signal?.throwIfAborted();

  const resolvedBackHex = cfg.backColorHex
    ? (cfg.backColorHex.startsWith("#") ? cfg.backColorHex.toUpperCase() : `#${cfg.backColorHex.toUpperCase()}`)
    : dominantHex;

  // 7. Pack glTF 2.0 binary GLB and verify via inspectGlbBuffer & assessGlbRuntimeIntake.
  const glbBuffer = packInflatedGlb({
    name: meshName,
    primitives,
    texturePng,
    roughnessFactor: spec.roughnessFactor,
    metallicFactor: spec.metallicFactor,
    ...(backMode === "color" ? { backColorHex: resolvedBackHex } : {}),
  });

  const report = inspectGlbBuffer(glbBuffer, {
    strictGeometry: { maxTriangles: Math.max(maxTriangles, INFLATE_3D_LIMITS.maxTriangles), maxVertices: 500_000 },
  });
  const intake = assessGlbRuntimeIntake(glbBuffer, {
    profile: "static",
    role: "environment_prop",
    inspection: report,
  });

  return {
    glbBuffer,
    report,
    intake,
    triangleCount: report.triangleCount,
    vertexCount: report.vertexCount,
    dimensionsMeters,
    signedVolumeCubicMeters,
    preset,
    profile,
    orient,
    back: backMode,
    backScale,
    backgroundModeResolved: seg.backgroundModeResolved,
    textureDimensions: { width: texW, height: texH },
    bytes: glbBuffer.byteLength,
  };
}

// ============================================================================
// Provenance & Workspace Manifest Registration Helpers
// ============================================================================

export function inflateImageTo3DProvenance(
  result: Pick<InflateImageTo3DResult, "preset" | "profile" | "orient" | "dimensionsMeters">,
  opts?: { readonly inputPath?: string; readonly inputSha256?: string },
): AssetProvenance {
  const parts = [
    `preset:${result.preset}`,
    `profile:${result.profile}`,
    `orient:${result.orient}`,
    `size:${result.dimensionsMeters.x}x${result.dimensionsMeters.y}x${result.dimensionsMeters.z}m`,
    ...(opts?.inputPath ? [`from:${opts.inputPath}`] : []),
  ];
  return {
    source: "procedural",
    license: "cc0-procedural",
    provider: INFLATE_3D_PROVIDER,
    prompt: parts.join(" "),
    ...(opts?.inputSha256 ? { referenceHash: opts.inputSha256 } : {}),
  };
}

function deriveInflateSlotId(outputPath: string, explicitSlotId?: string): string {
  const trimmed = explicitSlotId?.trim();
  if (trimmed) return trimmed;
  const stem = path.posix.basename(outputPath, path.posix.extname(outputPath));
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "inflated-prop";
}

function deriveInflateSlotLabel(outputPath: string, preset: Inflate3DPresetId, explicitLabel?: string): string {
  const trimmed = explicitLabel?.trim();
  if (trimmed) return trimmed;
  const stem = path.posix.basename(outputPath, path.posix.extname(outputPath));
  const clean = stem.replace(/[_-]+/g, " ").trim() || "Inflated Prop";
  return `${clean} (${preset})`;
}

const ASSET_MANIFEST_PATH = "src/assets.manifest.json";

/**
 * Atomically writes an inflated 3D GLB strictly inside `assets/models/*.glb`, verifies runtime intake,
 * and registers/updates its `model3d` slot in `src/assets.manifest.json`.
 */
export async function writeInflated3DPropToWorkspace(
  ops: Pick<RestrictedWorkspaceOps, "readBytes" | "writeBytes" | "deleteFile" | "statFile" | "withWriteLocks">,
  result: InflateImageTo3DResult,
  opts: WriteInflated3DPropOptions,
): Promise<WriteInflated3DPropResult> {
  const safeOutputPath = assertTrackedSourcePath(assertInflate3DModelsOutputPath(opts.outputPath));
  const intake = assessGlbRuntimeIntake(result.glbBuffer, {
    profile: "static",
    role: "environment_prop",
    outputPath: safeOutputPath,
    inspection: result.report,
  });
  if (intake.status !== "eligible-for-scene-review" || intake.issues.length > 0) {
    throw new Error(
      `Inflated GLB failed runtime intake check (${intake.status}): ${intake.issues.join(", ") || "invalid GLB"}`,
    );
  }

  const adoptedHash = sha256Hex(result.glbBuffer);
  const slotId = deriveInflateSlotId(safeOutputPath, opts.slotId);
  const label = deriveInflateSlotLabel(safeOutputPath, result.preset, opts.label);
  const provenance = inflateImageTo3DProvenance(result, {
    ...(opts.inputPath ? { inputPath: opts.inputPath } : {}),
    ...(opts.inputSha256 ? { inputSha256: opts.inputSha256 } : {}),
  });
  const updateManifest = opts.updateManifest !== false;

  const commitFiles = async (
    fileOps: Pick<RestrictedWorkspaceOps, "readBytes" | "writeBytes" | "deleteFile">,
  ): Promise<WriteInflated3DPropResult> => {
    const readOpts = { maxFileBytes: MAX_MODEL3D_FILE_BYTES, ...(opts.signal ? { signal: opts.signal } : {}) };
    const readPrevious = async (relPath: string): Promise<Buffer | null> => {
      try {
        return await fileOps.readBytes(relPath, readOpts);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    };

    const previousGlb = await readPrevious(safeOutputPath);
    const previousManifest = updateManifest ? await readPrevious(ASSET_MANIFEST_PATH) : null;

    let nextManifestBytes: Buffer | null = null;
    if (updateManifest) {
      const manifest: AssetsManifest = AssetsManifestSchema.parse(
        previousManifest
          ? JSON.parse(previousManifest.toString("utf8"))
          : { schemaVersion: 1, slots: [] },
      );

      // Write GLB first so statFile (if matching case-folded paths) sees the live inode.
      opts.signal?.throwIfAborted();
      await fileOps.writeBytes(safeOutputPath, result.glbBuffer, {
        ...readOpts,
        expectedBaseHash: previousGlb ? sha256Hex(previousGlb) : null,
      });

      try {
        const matchedAtPath = new Set(await findModel3dSlotsAtPath(ops, manifest.slots, safeOutputPath));
        const bySlotId = manifest.slots.find((slot) => slot.slotId === slotId);
        if (bySlotId && bySlotId.kind !== "model3d") {
          throw new Error(`Manifest slot "${slotId}" already exists with kind "${bySlotId.kind}" (expected "model3d")`);
        }

        const nextSlots = [...manifest.slots];
        if (bySlotId) {
          matchedAtPath.add(bySlotId);
        }
        if (matchedAtPath.size > 0) {
          for (let i = 0; i < nextSlots.length; i++) {
            const slot = nextSlots[i]!;
            if (!matchedAtPath.has(slot)) continue;
            nextSlots[i] = {
              ...slot,
              adoptedPath: safeOutputPath,
              adoptedHash,
              provenance,
              ...(opts.label?.trim() ? { label } : {}),
            };
          }
        } else {
          nextSlots.push(
            AssetSlotEntrySchema.parse({
              slotId,
              kind: "model3d",
              label,
              adoptedPath: safeOutputPath,
              adoptedHash,
              provenance,
            }),
          );
        }

        const validated = AssetsManifestSchema.parse({ ...manifest, slots: nextSlots });
        nextManifestBytes = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
        opts.signal?.throwIfAborted();
        await fileOps.writeBytes(ASSET_MANIFEST_PATH, nextManifestBytes, {
          maxFileBytes: 2 * 1024 * 1024,
          ...(opts.signal ? { signal: opts.signal } : {}),
          expectedBaseHash: previousManifest ? sha256Hex(previousManifest) : null,
        });
      } catch (err) {
        // Roll back GLB write if manifest registration fails.
        try {
          if (previousGlb) {
            await fileOps.writeBytes(safeOutputPath, previousGlb, {
              maxFileBytes: MAX_MODEL3D_FILE_BYTES,
              expectedBaseHash: adoptedHash,
            });
          } else {
            await fileOps.deleteFile(safeOutputPath, adoptedHash);
          }
        } catch {
          // best-effort rollback
        }
        throw err;
      }
    } else {
      opts.signal?.throwIfAborted();
      await fileOps.writeBytes(safeOutputPath, result.glbBuffer, {
        ...readOpts,
        expectedBaseHash: previousGlb ? sha256Hex(previousGlb) : null,
      });
    }

    return {
      outputPath: safeOutputPath,
      adoptedHash,
      slotId,
      label,
      manifestUpdated: updateManifest,
      intake,
      provenance,
    };
  };

  const lockPaths = updateManifest ? [safeOutputPath, ASSET_MANIFEST_PATH] : [safeOutputPath];
  return ops.withWriteLocks
    ? ops.withWriteLocks(lockPaths, (locked) => commitFiles(locked))
    : commitFiles(ops);
}
