/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import type {
  VfxCurvePoint,
  VfxEaseName,
  VfxGradientStop,
  VfxLayerSpec,
  VfxPaletteId,
  VfxPaletteInput,
  VfxPaletteSpec,
} from "./types.js";

export const RAMP_WIDTH = 64;

export const VFX_PALETTES: Readonly<Record<VfxPaletteId, VfxPaletteSpec>> = {
  blood: { id: "blood", name: "Blood", hue: 355, sat: 1.05 },
  ember: { id: "ember", name: "Ember", hue: 18, sat: 1.05 },
  gold: { id: "gold", name: "Gold", hue: 44, sat: 1.0 },
  toxic: { id: "toxic", name: "Toxic", hue: 95, sat: 1.05 },
  jade: { id: "jade", name: "Jade", hue: 150, sat: 1.0 },
  frost: { id: "frost", name: "Frost", hue: 192, sat: 0.9 },
  azure: { id: "azure", name: "Azure", hue: 220, sat: 1.0 },
  arcane: { id: "arcane", name: "Arcane", hue: 268, sat: 1.0 },
  rose: { id: "rose", name: "Rose", hue: 325, sat: 1.0 },
  ash: { id: "ash", name: "Ash", hue: 220, sat: 0.12 },
};

/** Deterministic Mulberry32 PRNG matching upstream vfx.lab. */
export function rng(seed: number): () => number {
  let a = (Math.imul((seed | 0) + 1, 2654435761) >>> 0) || 1;
  return (): number => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(x: number, min: number, max: number): number {
  return x < min ? min : x > max ? max : x;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export const EASE: Readonly<Record<VfxEaseName, (t: number) => number>> = {
  linear: (t) => t,
  in: (t) => t * t,
  out: (t) => 1 - (1 - t) * (1 - t),
  inOut: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
  cubicIn: (t) => t * t * t,
  cubicOut: (t) => 1 - Math.pow(1 - t, 3),
  expoIn: (t) => (t <= 0 ? 0 : Math.pow(2, 10 * t - 10)),
  expoOut: (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)),
  backOut: (t) => {
    const c = 1.70158;
    return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2);
  },
};

export function ease(name: VfxEaseName | string | undefined, t: number): number {
  const fn = name && name in EASE ? EASE[name as VfxEaseName] : EASE.linear;
  return fn(clamp(t, 0, 1));
}

/** Monotone cubic Hermite interpolation through `[{ t, v }]` control points. */
export function evalCurve(pts: readonly VfxCurvePoint[] | undefined, t: number): number {
  const n = pts ? pts.length : 0;
  if (!n || !pts) return 1;
  const first = pts[0]!;
  if (n === 1 || t <= first.t) return first.v;
  const last = pts[n - 1]!;
  if (t >= last.t) return last.v;

  let i = 0;
  while (i < n - 2 && t > pts[i + 1]!.t) i++;
  const p0 = pts[i]!;
  const p1 = pts[i + 1]!;
  const h = p1.t - p0.t;
  if (h < 1e-6) return p1.v;

  const d = (p1.v - p0.v) / h;
  const dP = i > 0 ? (p0.v - pts[i - 1]!.v) / Math.max(1e-6, p0.t - pts[i - 1]!.t) : d;
  const dN = i < n - 2 ? (pts[i + 2]!.v - p1.v) / Math.max(1e-6, pts[i + 2]!.t - p1.t) : d;

  let m0 = dP * d <= 0 ? 0 : (dP + d) / 2;
  let m1 = dN * d <= 0 ? 0 : (d + dN) / 2;
  if (i === 0) m0 = d;
  if (i === n - 2) m1 = d;
  if (d === 0) {
    m0 = 0;
    m1 = 0;
  } else {
    const a = m0 / d;
    const b = m1 / d;
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      m0 = k * a * d;
      m1 = k * b * d;
    }
  }

  const x = (t - p0.t) / h;
  const x2 = x * x;
  const x3 = x2 * x;
  return (
    (2 * x3 - 3 * x2 + 1) * p0.v +
    (x3 - 2 * x2 + x) * h * m0 +
    (-2 * x3 + 3 * x2) * p1.v +
    (x3 - x2) * h * m1
  );
}

export function hexToRgb(hex: string | undefined): [number, number, number] {
  let h = (hex || "#ffffff").trim().replace(/^#/, "");
  if (h.length === 3) {
    h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
  }
  const n = Number.parseInt(h, 16);
  if (!Number.isFinite(n)) return [1, 1, 1];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex(rgb: readonly [number, number, number]): string {
  const c = (v: number) =>
    Math.round(clamp(v, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${c(rgb[0])}${c(rgb[1])}${c(rgb[2])}`;
}

export function hexToHsl(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb(hex);
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  let hh = 0;
  let ss = 0;
  if (d > 1e-5) {
    ss = d / (1 - Math.abs(2 * l - 1) + 1e-6);
    hh =
      mx === r
        ? ((g - b) / d) % 6
        : mx === g
          ? (b - r) / d + 2
          : (r - g) / d + 4;
    hh *= 60;
    if (hh < 0) hh += 360;
  }
  return [hh, Math.min(1, ss), l];
}

export function hslToHex(hh: number, ss: number, l: number): string {
  const hNorm = ((hh % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * ss;
  const x = c * (1 - Math.abs(((hNorm / 60) % 2) - 1));
  const m = l - c / 2;
  const i = Math.floor(hNorm / 60) % 6;
  const table: readonly [number, number, number][] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ];
  const base = table[i] ?? [0, 0, 0];
  return rgbToHex([base[0] + m, base[1] + m, base[2] + m]);
}

export function evalGradient(
  stops: readonly VfxGradientStop[] | undefined,
  t: number,
): [number, number, number] {
  const n = stops ? stops.length : 0;
  if (!n || !stops) return [1, 1, 1];
  if (t <= stops[0]!.t) return hexToRgb(stops[0]!.c);
  if (t >= stops[n - 1]!.t) return hexToRgb(stops[n - 1]!.c);
  let i = 0;
  while (i < n - 2 && t > stops[i + 1]!.t) i++;
  const a = hexToRgb(stops[i]!.c);
  const b = hexToRgb(stops[i + 1]!.c);
  const f = clamp((t - stops[i]!.t) / Math.max(1e-6, stops[i + 1]!.t - stops[i]!.t), 0, 1);
  return [lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f)];
}

/**
 * Allocates a 64×2 RGBA8 DataTexture for Three.js r174:
 * - Row 0 (v = 0.25): gradient RGB + alphaCurve in A
 * - Row 1 (v = 0.75): sizeCurve in R + visCurve in G
 * Uses LinearSRGBColorSpace to keep scalar curve channels and RGB ramp lookup exact with zero sRGB hardware decode distortion.
 */
export function makeRampTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    new Uint8Array(RAMP_WIDTH * 2 * 4),
    RAMP_WIDTH,
    2,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  return tex;
}

export interface VfxRampSource {
  readonly grad: readonly VfxGradientStop[];
  readonly alphaCurve: readonly VfxCurvePoint[];
  readonly sizeCurve: readonly VfxCurvePoint[];
  readonly visCurve: readonly VfxCurvePoint[];
}

export function bakeRampTexture(tex: THREE.DataTexture, layer: VfxRampSource): void {
  const data = tex.image.data as Uint8Array;
  const g = layer.grad.slice().sort((a, b) => a.t - b.t);
  for (let i = 0; i < RAMP_WIDTH; i++) {
    const t = i / (RAMP_WIDTH - 1);
    const c = evalGradient(g, t);
    const r0 = i * 4;
    data[r0] = Math.round(clamp(c[0], 0, 1) * 255);
    data[r0 + 1] = Math.round(clamp(c[1], 0, 1) * 255);
    data[r0 + 2] = Math.round(clamp(c[2], 0, 1) * 255);
    data[r0 + 3] = Math.round(clamp(evalCurve(layer.alphaCurve, t), 0, 1) * 255);
    const r1 = (RAMP_WIDTH + i) * 4;
    data[r1] = Math.round(clamp(evalCurve(layer.sizeCurve, t), 0, 1) * 255);
    data[r1 + 1] = Math.round(clamp(evalCurve(layer.visCurve, t), 0, 1) * 255);
    data[r1 + 2] = 0;
    data[r1 + 3] = 255;
  }
  tex.needsUpdate = true;
}

function lumaOf(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function applyHuePaletteToLayers(layers: VfxLayerSpec[], hue: number, sat: number): void {
  let sx = 0;
  let sy = 0;
  let sw = 0;
  let ssum = 0;
  let n = 0;

  const visit = (fn: (hex: string) => string) => {
    for (const l of layers) {
      if (l.type === "screen") {
        l.flashColor = fn(l.flashColor);
      } else if (l.type === "manga") {
        l.color = fn(l.color);
      } else {
        for (const st of l.grad) {
          st.c = fn(st.c);
        }
      }
    }
  };

  visit((hex) => {
    const [hh, ss, l] = hexToHsl(hex);
    const w = ss * (1 - Math.abs(2 * l - 1));
    sx += Math.cos((hh * Math.PI) / 180) * w;
    sy += Math.sin((hh * Math.PI) / 180) * w;
    sw += w;
    ssum += ss;
    n++;
    return hex;
  });

  if (!n) return;
  const dom = sw > 1e-3 ? (Math.atan2(sy, sx) * 180) / Math.PI : hue;
  const d = hue - dom;
  const grey = ssum / n < 0.2 && sat > 0.5;

  visit((hex) => {
    let [hh, ss, l] = hexToHsl(hex);
    if (grey) {
      ss = 0.9 * (1 - Math.pow(Math.abs(2 * l - 1), 3));
      hh = hue;
    } else {
      hh = (((hh + d) % 360) + 360) % 360;
      ss = Math.min(1, ss * sat);
    }
    return hslToHex(hh, ss, l);
  });
}

function cloneLayerForRecolor(l: VfxLayerSpec): VfxLayerSpec {
  if (l.type === "screen" || l.type === "manga") {
    return { ...l };
  }
  return {
    ...l,
    grad: l.grad.map((st) => ({ t: st.t, c: st.c })),
  };
}

/**
 * Produces a canonical cache key for a palette input so pooled VFX instances
 * only re-bake ramp textures when the palette actually changes.
 */
export function paletteCacheKey(palette: VfxPaletteInput | undefined): string {
  if (!palette) return "default";
  if (typeof palette === "string") return `preset:${palette}`;
  return `custom:${palette.map((c) => c.trim().toLowerCase()).join(",")}`;
}

/**
 * Recolors a preset's layers using either one of the 10 named palettes (dominant-hue rotation)
 * or a custom hex color array (per-layer gradient remapping preserving luminance polarity).
 */
export function recolorLayers(
  sourceLayers: readonly VfxLayerSpec[],
  palette: VfxPaletteInput | undefined,
): VfxLayerSpec[] {
  const cloned = sourceLayers.map(cloneLayerForRecolor);
  if (!palette) return cloned;

  if (typeof palette === "string") {
    if (Object.hasOwn(VFX_PALETTES, palette)) {
      const spec = VFX_PALETTES[palette];
      applyHuePaletteToLayers(cloned, spec.hue, spec.sat);
    }
    return cloned;
  }

  const hexList = palette.filter((c) => typeof c === "string" && c.trim().length > 0);
  if (hexList.length === 0) return cloned;

  if (hexList.length === 1) {
    const [hh, ss] = hexToHsl(hexList[0]!);
    applyHuePaletteToLayers(cloned, hh, Math.max(0.25, ss));
    return cloned;
  }

  const firstLum = lumaOf(hexList[0]!);
  const lastLum = lumaOf(hexList[hexList.length - 1]!);
  const customHasPolarity = Math.abs(lastLum - firstLum) > 0.15;
  const customAscending = lastLum > firstLum;
  const forwardStops: VfxGradientStop[] = hexList.map((c, i) => ({
    t: i / (hexList.length - 1),
    c,
  }));
  const reverseStops: VfxGradientStop[] = hexList
    .slice()
    .reverse()
    .map((c, i) => ({ t: i / (hexList.length - 1), c }));

  let brightestHex = hexList[0]!;
  let brightestLum = firstLum;
  for (const hex of hexList) {
    const lm = lumaOf(hex);
    if (lm > brightestLum) {
      brightestLum = lm;
      brightestHex = hex;
    }
  }

  for (const l of cloned) {
    if (l.type === "screen") {
      l.flashColor = brightestHex;
      continue;
    }
    if (l.type === "manga") {
      l.color = hexList[0]!;
      continue;
    }
    const orig = l.grad;
    if (orig.length === 0) continue;
    const origFirstLum = lumaOf(orig[0]!.c);
    const origLastLum = lumaOf(orig[orig.length - 1]!.c);
    const origHasPolarity = Math.abs(origLastLum - origFirstLum) > 0.15;
    const origAscending = origLastLum > origFirstLum;

    const useReverse = customHasPolarity && origHasPolarity && customAscending !== origAscending;
    const sampleSource = useReverse ? reverseStops : forwardStops;
    l.grad = orig.map((st) => ({
      t: st.t,
      c: rgbToHex(evalGradient(sampleSource, st.t)),
    }));
  }

  return cloned;
}
