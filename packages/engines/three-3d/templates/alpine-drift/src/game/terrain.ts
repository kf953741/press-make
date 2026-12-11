import type { AlpineProp, JumpRamp, SkiRing } from "./types.js";

export const COURSE_LENGTH = 900;
export const SLOPE_HALF_WIDTH = 34;

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface RampSample {
  height: number;
  lift: number;
  progress: number;
  ramp: JumpRamp | null;
}

export interface CourseLayout {
  rings: SkiRing[];
  ramps: JumpRamp[];
  props: AlpineProp[];
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sweeping alpine valley centerline. Smoothly starts at x = 0 near spawn (z = 0)
 * and carves broad scenic S-turns down to z = -COURSE_LENGTH.
 */
export function centerX(z: number): number {
  const dist = Math.max(0, -z);
  const fade = smoothstep(0, 58, dist);
  return fade * (13.2 * Math.sin(dist * 0.0112) + 5.2 * Math.sin(dist * 0.0245 + 0.55));
}

export type AlpineSurface = "snow" | "grass" | "sand" | "ice" | "rock";

const MEADOWS = [
  [-29, -64, 33, 79],
  [23, -162, 36, 108],
  [-18, -304, 42, 127],
  [18, -488, 48, 152],
  [-13, -676, 37, 114],
  [3, -810, 54, 97],
] as const;

function patch(x: number, z: number, cx: number, cz: number, rx: number, rz: number): number {
  const nx = (x - cx) / rx;
  const nz = (z - cz) / rz;
  return 1 - smoothstep(0.62, 1.09, nx * nx + nz * nz);
}

export function terrainCover(x: number, z: number): { grass: number; sand: number } {
  const local = x - centerX(z);
  const wx = local + 4.2 * Math.sin(z * 0.037 + local * 0.11) + 2.5 * Math.sin(z * 0.073 - local * 0.16);
  const wz = z + 7 * Math.sin(local * 0.083 - z * 0.03);
  let grass = 0;
  for (const [cx, cz, rx, rz] of MEADOWS) {
    grass = Math.max(grass, patch(wx, wz, cx, cz, rx, rz));
  }
  const sand = Math.max(patch(wx, wz, 34, -384, 30, 91), patch(wx, wz, -32, -735, 24, 73));
  return { grass: grass * (1 - sand * 0.9), sand };
}

export function surfaceAt(x: number, z: number): AlpineSurface {
  const cover = terrainCover(x, z);
  return cover.sand > 0.55 ? "sand" : cover.grass > 0.46 ? "grass" : "snow";
}

/**
 * Procedural snow mountain heightfield.
 * Downhill proceeds from z = 0 toward z = -900 (dropping ~216m) with rolling snow
 * undulations and sculpted half-pipe valley walls beyond |x - centerX(z)| > 20.
 */
export function terrainHeight(x: number, z: number): number {
  const dist = Math.max(0, -z);
  const fade = smoothstep(0, 28, dist);
  const baseSlope = 0.24 * z;
  const pitchWave = fade * 3.1 * Math.sin(dist * 0.0175);

  const localX = x - centerX(z);
  const absX = Math.abs(localX);

  const mogulFade = smoothstep(10, 42, dist);
  const undulations =
    mogulFade *
    (0.68 * Math.sin(localX * 0.155 + z * 0.044) * Math.cos(z * 0.031) +
      0.36 * Math.cos(localX * 0.27 - z * 0.068));

  const innerBowl = 0.0036 * Math.min(absX, 20) * Math.min(absX, 20);
  const shoulder = 19.5 + 2.4 * Math.sin(z * 0.028 + (localX > 0 ? 0.6 : 2.2));
  const wallExcess = Math.max(0, absX - shoulder);
  const hillside = 0.061 * wallExcess * wallExcess / (1 + wallExcess * 0.057);

  return baseSlope + pitchWave + undulations + innerBowl + hillside;
}

/**
 * Finite-difference unit surface normal at (x, z).
 */
export function terrainNormal(x: number, z: number): Vec3Like {
  const eps = 0.35;
  const hx = (terrainHeight(x + eps, z) - terrainHeight(x - eps, z)) / (2 * eps);
  const hz = (terrainHeight(x, z + eps) - terrainHeight(x, z - eps)) / (2 * eps);
  const nx = -hx;
  const ny = 1;
  const nz = -hz;
  const invLen = 1 / Math.hypot(nx, ny, nz);
  return { x: nx * invLen, y: ny * invLen, z: nz * invLen };
}

/**
 * Evaluates ramp kicker elevation and normalized downhill progress [0..1] along a ramp.
 */
export function sampleRampSurface(x: number, z: number, ramps: readonly JumpRamp[]): RampSample {
  const baseY = terrainHeight(x, z);
  let bestHeight = baseY;
  let bestLift = 0;
  let bestProgress = 0;
  let bestRamp: JumpRamp | null = null;

  for (let i = 0; i < ramps.length; i++) {
    const ramp = ramps[i]!;
    const halfW = ramp.width * 0.5;
    const dx = Math.abs(x - ramp.x);
    if (dx > halfW) continue;
    const zEntry = ramp.z + ramp.length * 0.5;
    const zLip = ramp.z - ramp.length * 0.5;
    if (z > zEntry || z < zLip) continue;
    const u = clamp((zEntry - z) / ramp.length, 0, 1);
    const edgeFeather = 1 - smoothstep(0.84, 1.0, dx / halfW) * 0.22;
    const lift = ramp.height * (0.35 * u + 0.65 * u * u) * edgeFeather;
    const surfaceY = baseY + lift;
    if (surfaceY > bestHeight) {
      bestHeight = surfaceY;
      bestLift = lift;
      bestProgress = u;
      bestRamp = ramp;
    }
  }

  return { height: bestHeight, lift: bestLift, progress: bestProgress, ramp: bestRamp };
}

/**
 * Returns snow surface height including any snow jump ramp kicker at (x, z).
 */
export function sampleRampHeight(x: number, z: number, ramps: readonly JumpRamp[]): number {
  return sampleRampSurface(x, z, ramps).height;
}

/** Deterministic route dressing shared by the lightweight renderers. */
export function buildCourse(seed: number): CourseLayout {
  const rng = mulberry32(seed);
  const ramps: JumpRamp[] = [];
  const props: AlpineProp[] = [];
  const rampSites = [[-93, 2.5], [-205, -8], [-316, 4.5], [-462, -4], [-540, 10], [-683, -6], [-801, 3]];
  for (const [index, [siteZ, offset]] of rampSites.entries()) {
    const z = round3(siteZ! + (rng() - 0.5) * 5);
    const x = round3(centerX(z) + offset!);
    ramps.push({
      id: `ramp-${index + 1}`,
      x,
      y: round3(terrainHeight(x, z)),
      z,
      width: 7.2 + rng() * 1.6,
      length: 12 + rng() * 3,
      height: 2.05 + rng() * 0.55,
      boostImpulse: 12.8 + rng() * 2.2,
    });
  }

  let propSeq = 0;
  const pushProp = (kind: AlpineProp["kind"], x: number, z: number, scale: number, rotY: number) => {
    if (Math.hypot(x, z) < 12) return;
    propSeq++;
    props.push({
      id: `${kind}-${propSeq}`,
      kind,
      x: round3(x),
      y: round3(terrainHeight(x, z)),
      z: round3(z),
      scale: round3(scale),
      rotY: round3(rotY),
    });
  };

  // Start gate banners flanking the opening runway
  pushProp("banner", centerX(-14) - 11.5, -14, 1.2, 0.08);
  pushProp("banner", centerX(-14) + 11.5, -14, 1.2, -0.08);

  // Marker pairs announce bends and jump approaches at distinct intervals.
  for (const [z, side] of [[-121, -1], [-218, 1], [-367, -1], [-558, 1], [-734, -1]]) {
    pushProp("banner", centerX(z!) + side! * 14.2, z!, 1.15 + rng() * 0.24, side! * -0.18);
  }

  // Summit finish beacons flanking the final sprint (4)
  pushProp("beacon", centerX(-868) - 12.5, -868, 1.35, 0);
  pushProp("beacon", centerX(-868) + 12.5, -868, 1.35, 0);
  pushProp("beacon", centerX(-896) - 11.5, -896, 1.5, 0);
  pushProp("beacon", centerX(-896) + 11.5, -896, 1.5, 0);

  // Copses leave open views on alternating sides of the descent.
  const groves = [[-27, -48, 7], [23, -162, 12], [-25, -284, 10], [27, -444, 8], [-24, -635, 12], [24, -777, 9]];
  for (const [offset, middle, count] of groves) {
    for (let i = 0; i < count!; i++) {
      const z = middle! + (rng() - 0.5) * 52;
      const x = centerX(z) + offset! + (rng() - 0.5) * 12;
      pushProp("pine", x, z, 0.85 + rng() * rng() * 1.5, rng() * Math.PI * 2);
    }
  }

  // Sculpted alpine boulders along upper slopes (19)
  for (let i = 0; i < 19; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    const z = -34 - (i / 19) * (COURSE_LENGTH - 50) + (rng() - 0.5) * 14;
    const offset = 18.8 + rng() * 12.2;
    const x = centerX(z) + side * offset;
    pushProp("rock", x, z, 0.95 + rng() * 1.25, rng() * Math.PI * 2);
  }

  return { rings: [], ramps, props };
}
