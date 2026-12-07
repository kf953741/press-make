/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import type {
  VfxBaseLayerSpec,
  VfxCurvePoint,
  VfxGradientStop,
  VfxLayerSpec,
  VfxMangaLayerSpec,
  VfxMeshLayerSpec,
  VfxParticleLayerSpec,
  VfxPathSpec,
  VfxPresetDefinition,
  VfxPresetId,
  VfxPresetMetadata,
  VfxRibbonLayerSpec,
  VfxScreenLayerSpec,
  VfxSurfaceLayerProps,
  VfxVec3Tuple,
} from "./types.js";

const D2R = Math.PI / 180;

function cv(...nums: number[]): readonly VfxCurvePoint[] {
  const out: VfxCurvePoint[] = [];
  for (let i = 0; i < nums.length; i += 2) {
    out.push({ t: nums[i]!, v: nums[i + 1]! });
  }
  return out;
}

function gr(...args: (string | number)[]): VfxGradientStop[] {
  if (typeof args[0] === "string") {
    const strs = args as string[];
    return strs.map((c, i) => ({ t: strs.length > 1 ? i / (strs.length - 1) : 0, c }));
  }
  const out: VfxGradientStop[] = [];
  for (let i = 0; i < args.length; i += 2) {
    out.push({ t: args[i] as number, c: args[i + 1] as string });
  }
  return out;
}

export const VFX_CURVES = {
  flat: cv(0, 1, 1, 1),
  up: cv(0, 0, 1, 1),
  down: cv(0, 1, 1, 0),
  bell: cv(0, 0, 0.3, 1, 1, 0),
  pop: cv(0, 0, 0.12, 1, 1, 0.85),
  fade: cv(0, 1, 0.55, 1, 1, 0),
  inOut: cv(0, 0, 0.15, 1, 0.8, 1, 1, 0),
  grow: cv(0, 0.15, 0.35, 0.8, 1, 1),
} as const;

const BASE_DEFAULTS: Omit<VfxBaseLayerSpec, "id" | "name"> = {
  visible: true,
  start: 0,
  dur: 1,
  pos: [0, 0, 0],
  pathId: null,
  pathFrom: 0,
  pathTo: 1,
  pathEase: "linear",
  additive: 1,
  intensity: 1.6,
  alpha: 1,
  grad: gr("#ffffff", "#59e0ff", "#2a5bff"),
  alphaCurve: VFX_CURVES.flat,
  sizeCurve: VFX_CURVES.flat,
  visCurve: VFX_CURVES.flat,
};

const SURF_DEFAULTS: VfxSurfaceLayerProps = {
  noise: "clouds",
  tile: [2, 1],
  scroll: [1, 0],
  contrast: 1.4,
  distort: 0,
  tile2: [1, 1],
  scroll2: [0.4, 0],
  skew: 0,
  cut: 0.1,
  fill: 0.3,
  soft: 0.03,
  edgeBoost: 0,
  edgeW: 0.1,
  core: 0,
  coreThr: 0.7,
  bands: 0,
  gradMap: "life",
  texColor: true,
  texLuma: true,
};

interface BuilderContext {
  path(name: string, points: readonly VfxVec3Tuple[], closed?: boolean): VfxPathSpec;
  particles(overrides: Partial<Omit<VfxParticleLayerSpec, "type">>): VfxParticleLayerSpec;
  ribbon(overrides: Partial<Omit<VfxRibbonLayerSpec, "type">>): VfxRibbonLayerSpec;
  mesh(overrides: Partial<Omit<VfxMeshLayerSpec, "type">>): VfxMeshLayerSpec;
  screen(overrides: Partial<Omit<VfxScreenLayerSpec, "type">>): VfxScreenLayerSpec;
  manga(overrides: Partial<Omit<VfxMangaLayerSpec, "type">>): VfxMangaLayerSpec;
}

function createBuilder(prefix: string): BuilderContext {
  let pid = 0;
  let lid = 0;
  const cloneGrad = (stops: readonly VfxGradientStop[]): VfxGradientStop[] =>
    stops.map((s) => ({ t: s.t, c: s.c }));
  const roundPt = (p: VfxVec3Tuple): VfxVec3Tuple => [
    Math.round(p[0] * 1000) / 1000,
    Math.round(p[1] * 1000) / 1000,
    Math.round(p[2] * 1000) / 1000,
  ];

  return {
    path(name, points, closed = false) {
      return {
        id: `${prefix}_p${pid++}`,
        name,
        points: points.map(roundPt),
        closed,
      };
    },
    particles(o) {
      return {
        ...BASE_DEFAULTS,
        pos: [...BASE_DEFAULTS.pos] as [number, number, number],
        grad: cloneGrad(BASE_DEFAULTS.grad),
        count: 240,
        emit: "stream",
        burstSpread: 0,
        loop: false,
        life: [0.6, 1.2],
        seed: 1,
        emitMode: "follow",
        alignPath: false,
        motion: "free",
        pathTravel: 0.3,
        shape: "point",
        radius: 0.3,
        thickness: 1,
        shapeScale: [1, 1, 1],
        rot: [0, 0, 0],
        speed: [1, 2.2],
        dir: [0, 1, 0],
        spread: 25,
        radial: [0, 0],
        gravity: 0,
        drag: 0,
        orbit: 0,
        converge: 0,
        turbAmp: 0,
        turbFreq: 1,
        turbSpeed: 0.6,
        size: [0.06, 0.14],
        stretch: 0,
        rotRand: 1,
        spin: 0,
        sprite: "glow",
        soft: 0.15,
        halo: 0,
        core: 0,
        dissolve: 0,
        shade: 0,
        hueVar: 0,
        flicker: 0,
        flipCols: 1,
        flipRows: 1,
        flipFps: 0,
        texColor: true,
        texLuma: false,
        alphaCurve: cv(0, 1, 0.7, 1, 1, 0),
        sizeCurve: cv(0, 0.2, 0.2, 1, 1, 0.3),
        intensity: 2.4,
        ...o,
        id: o.id ?? `${prefix}_l${lid++}`,
        name: o.name ?? "Particles",
        type: "particles",
      };
    },
    ribbon(o) {
      return {
        ...BASE_DEFAULTS,
        ...SURF_DEFAULTS,
        pos: [...BASE_DEFAULTS.pos] as [number, number, number],
        tile: [2, 1],
        scroll: [2, 0],
        tile2: [1, 1],
        scroll2: [0.4, 0],
        mode: "travel",
        travel: 0.6,
        tailDelay: 0.3,
        len: 4,
        width: 0.45,
        face: "camera",
        strands: 1,
        strandVar: 0,
        helixR: 0,
        helixTurns: 3,
        helixSpin: 0,
        jitAmp: 0,
        jitFreq: 7,
        jitRate: 18,
        pin: 0,
        anchor: false,
        edgePow: 2,
        bias: 0,
        tailErode: 0.5,
        pathEase: "inOut",
        noise: "flames",
        cut: 0.2,
        fill: 0.3,
        core: 0.6,
        edgeBoost: 0.8,
        gradMap: "noise",
        grad: gr("#2a2bd6", "#3d8bff", "#9ff3ff", "#ffffff"),
        sizeCurve: cv(0, 0.9, 0.15, 1, 1, 0),
        intensity: 2.2,
        ...o,
        id: o.id ?? `${prefix}_l${lid++}`,
        name: o.name ?? "Ribbon",
        type: "ribbon",
      };
    },
    mesh(o) {
      return {
        ...BASE_DEFAULTS,
        ...SURF_DEFAULTS,
        pos: [...BASE_DEFAULTS.pos] as [number, number, number],
        tile: [8, 1],
        scroll: [0, 0.6],
        tile2: [1, 1],
        scroll2: [0.4, 0],
        prim: "ring",
        inner: 0.78,
        taper: 1,
        spikes: 28,
        seed: 1,
        size: [2.4, 1, 2.4],
        rot: [0, 0, 0],
        spin: 0,
        facing: "none",
        alignPath: false,
        twist: 0,
        wobble: 0,
        wobTile: 3,
        wobSpeed: 1,
        fadeV0: 0.12,
        fadeV1: 0.3,
        fresnel: 0,
        fresPow: 2,
        dur: 0.7,
        cut: 0.2,
        fill: 0.4,
        core: 0.4,
        edgeBoost: 1,
        gradMap: "noise",
        grad: gr("#3b2bd6", "#59b6ff", "#d9fbff"),
        sizeCurve: cv(0, 0.1, 0.25, 0.75, 1, 1),
        visCurve: cv(0, 1, 0.3, 1, 1, 0),
        intensity: 2.4,
        ...o,
        id: o.id ?? `${prefix}_l${lid++}`,
        name: o.name ?? "Shader mesh",
        type: "mesh",
      };
    },
    screen(o) {
      return {
        visible: true,
        start: 0,
        dur: 0.25,
        flashColor: "#cfe9ff",
        flashAmt: 0.35,
        shakeAmp: 0.08,
        shakeFreq: 9,
        visCurve: cv(0, 1, 1, 0),
        ...o,
        id: o.id ?? `${prefix}_l${lid++}`,
        name: o.name ?? "Screen",
        type: "screen",
      };
    },
    manga(o) {
      return {
        visible: true,
        start: 0,
        dur: 1,
        mode: "focus",
        color: "#ffffff",
        color2: "#f3efe6",
        opacity: 1,
        density: 150,
        visCurve: VFX_CURVES.flat,
        ...o,
        id: o.id ?? `${prefix}_l${lid++}`,
        name: o.name ?? "Manga overlay",
        type: "manga",
      };
    },
  };
}

function finalizePreset(
  id: VfxPresetId,
  name: string,
  duration: number,
  swatch: readonly [string, string, string],
  paths: readonly VfxPathSpec[],
  layers: readonly VfxLayerSpec[],
): VfxPresetDefinition {
  return {
    id,
    name,
    duration,
    swatch,
    hasScreenCue: layers.some((l) => l.type === "screen"),
    hasMangaCue: layers.some((l) => l.type === "manga"),
    paths,
    layers,
  };
}

/* ───────────────────────── 26 Preset Builders ───────────────────────── */

function buildArcaneComet(): VfxPresetDefinition {
  const b = createBuilder("arcane_comet");
  const fl = b.path("Flight", [
    [-3.4, 0.5, 0.8],
    [-1.8, 1.9, -0.6],
    [0, 1.1, 0.9],
    [1.6, 2, -0.4],
    [3.2, 0.9, 0],
  ]);
  const pink = gr(0, "#2a12c9", 0.35, "#8a2bff", 0.7, "#ff4fd8", 1, "#fff1fb");
  const hit = { pathId: fl.id, pathFrom: 1, pathTo: 1, start: 1.2 };
  return finalizePreset("arcane-comet", "Arcane Comet", 2.4, ["#3a1cff", "#ff4fd8", "#fff1fb"], [fl], [
    b.ribbon({ name: "Tail", pathId: fl.id, start: 0, dur: 1.5, travel: 0.8, tailDelay: 0.2, pathEase: "inOut", width: 0.62, tile: [2.2, 1], scroll: [3, 0], distort: 0.35, tile2: [1.5, 1], scroll2: [1.2, 0.3], cut: 0.24, fill: 0.2, soft: 0.03, edgeBoost: 0.8, core: 0.7, coreThr: 0.72, grad: pink, sizeCurve: cv(0, 0, 0.1, 1, 1, 0), tailErode: 0.7, edgePow: 1.6, intensity: 2.3 }),
    b.ribbon({ name: "Helix threads", pathId: fl.id, start: 0, dur: 1.5, travel: 0.8, tailDelay: 0.16, pathEase: "inOut", width: 0.06, strands: 2, helixR: 0.24, helixTurns: 6, helixSpin: 7, noise: "none", fill: 1, core: 0.9, coreThr: 0.4, gradMap: "life", grad: gr("#ffffff", "#7fe9ff", "#5a6bff"), sizeCurve: cv(0, 0, 0.12, 1, 1, 0), tailErode: 0.2, intensity: 3.2 }),
    b.mesh({ name: "Core", prim: "sphere", pathId: fl.id, start: 0, dur: 1.2, pathEase: "inOut", size: [0.3, 0.3, 0.3], sizeCurve: cv(0, 0, 0.08, 1, 0.92, 1, 1, 1.4), visCurve: cv(0, 1, 0.9, 1, 1, 0), noise: "clouds", tile: [3, 2], scroll: [1.5, 0], cut: 0, fill: 0.8, fresnel: -0.5, fresPow: 1.5, core: 1, coreThr: 0.5, wobble: 0.12, wobTile: 3, wobSpeed: 3, gradMap: "noise", grad: gr("#ff4fd8", "#ffd0f4", "#ffffff"), fadeV0: 0, fadeV1: 0, intensity: 4 }),
    b.particles({ name: "Stardust", pathId: fl.id, start: 0, dur: 1.2, pathEase: "inOut", count: 320, life: [0.45, 1], speed: [0, 0], radial: [0.15, 0.9], drag: 2.2, turbAmp: 0.18, turbFreq: 1.4, size: [0.05, 0.15], sprite: "star", soft: 0.04, halo: 0.5, spin: 2.5, grad: gr("#ffffff", "#ff8be6", "#7a3bff"), sizeCurve: cv(0, 0, 0.15, 1, 1, 0), intensity: 3.2 }),
    b.particles({ name: "Smoke puffs", pathId: fl.id, start: 0.05, dur: 1.15, pathEase: "inOut", count: 46, life: [0.5, 0.9], speed: [0, 0], radial: [0.05, 0.3], size: [0.16, 0.34], sprite: "smoke", soft: 0.02, dissolve: 0.9, shade: 0.4, additive: 0.35, grad: gr("#ff9bea", "#8a3bff", "#2a1670"), alphaCurve: cv(0, 0.9, 0.6, 0.7, 1, 0), sizeCurve: cv(0, 0.3, 0.3, 1, 1, 1), intensity: 1.2 }),
    b.screen({ name: "Impact flash", flashColor: "#ffc4f1", flashAmt: 0.14, shakeAmp: 0.09, shakeFreq: 9, dur: 0.3, start: 1.2 }),
    b.mesh({ name: "Impact ring", prim: "ring", inner: 0.72, facing: "camera", size: [2.3, 1, 2.3], dur: 0.55, tile: [10, 1], scroll: [0, 1.2], cut: 0.22, fill: 0.4, soft: 0.03, core: 0.6, coreThr: 0.7, edgeBoost: 1, grad: pink, sizeCurve: cv(0, 0.05, 0.3, 0.8, 1, 1), visCurve: cv(0, 1, 0.25, 0.9, 1, 0), fadeV0: 0.5, fadeV1: 0.15, intensity: 3, ...hit }),
    b.mesh({ name: "Impact spikes", prim: "spikes", inner: 0.12, spikes: 34, size: [2.1, 2.1, 2.1], dur: 0.32, noise: "none", fill: 1, core: 0.8, coreThr: 0.2, gradMap: "v", grad: gr("#ffffff", "#ff7fe3", "#8a2bff"), sizeCurve: cv(0, 0.1, 0.3, 1, 1, 1.15), visCurve: cv(0, 1, 0.35, 1, 1, 0), fadeV0: 0, fadeV1: 0.6, intensity: 3.6, ...hit }),
    b.particles({ name: "Impact sparks", emit: "burst", count: 130, life: [0.35, 0.85], speed: [0, 0], radial: [2.5, 7.5], drag: 3.6, gravity: 2.5, size: [0.035, 0.09], stretch: 0.05, sprite: "streak", soft: 0.05, core: 0.6, grad: gr("#ffffff", "#ff8be6", "#6a2bff"), sizeCurve: VFX_CURVES.down, intensity: 4, dur: 0.1, ...hit }),
    b.particles({ name: "Afterglow", emit: "burst", count: 28, life: [0.5, 1.1], speed: [0, 0], radial: [0.3, 1.4], drag: 2, size: [0.08, 0.2], sprite: "star", soft: 0.04, halo: 0.6, spin: 2, flicker: 0.4, grad: gr("#ffffff", "#ffb1ef", "#8a2bff"), sizeCurve: VFX_CURVES.bell, intensity: 3, dur: 0.1, ...hit, start: 1.25 }),
  ]);
}

function buildCrescentSlash(): VfxPresetDefinition {
  const b = createBuilder("crescent_slash");
  const arc = b.path(
    "Swing",
    [-105, -70, -35, 0, 35, 70, 105].map((a): VfxVec3Tuple => [
      Math.sin(a * D2R) * 1.95,
      1.15 + Math.sin(a * D2R) * 0.5,
      Math.cos(a * D2R) * 1.95 - 0.4,
    ]),
  );
  const blue = gr(0, "#091568", 0.32, "#0d4dff", 0.68, "#18c8ff", 0.92, "#b5f6ff", 1, "#ffffff");
  const sw = { pathId: arc.id, start: 0.12, pathEase: "cubicOut" as const };
  return finalizePreset("crescent-slash", "Crescent Slash", 1.5, ["#0d22a8", "#18b8ff", "#e8fbff"], [arc], [
    b.ribbon({ name: "Blade", dur: 0.8, travel: 0.3, tailDelay: 0.52, width: 1.42, face: "flat", noise: "clouds", tile: [1.4, 2.4], scroll: [2.2, 0], contrast: 1.95, distort: 0.28, tile2: [1, 2], scroll2: [0.8, 0], cut: 0.12, fill: 0.68, soft: 0.015, edgeBoost: 0.9, edgeW: 0.1, core: 0.7, coreThr: 0.74, grad: blue, sizeCurve: cv(0, 0, 0.28, 1, 1, 0), visCurve: cv(0, 1, 0.4, 1, 1, 0), tailErode: 0.45, bias: 0.56, edgePow: 1.55, intensity: 2.2, additive: 0.9, ...sw }),
    b.ribbon({ name: "Edge line", dur: 0.62, travel: 0.38, tailDelay: 0.34, width: 0.13, face: "flat", noise: "none", fill: 1, core: 0.9, coreThr: 0.48, daylightRole: "core", gradMap: "life", grad: gr("#f0fdff", "#44e0ff", "#0d4dff"), sizeCurve: cv(0, 0, 0.25, 1, 1, 0), visCurve: VFX_CURVES.fade, tailErode: 0, intensity: 3.4, ...sw }),
    b.particles({ name: "Sparks", dur: 0.26, count: 240, alignPath: true, life: [0.25, 0.65], dir: [0, 1, 0], speed: [2, 7], spread: 38, radial: [0, 0.6], drag: 3.2, gravity: 1.5, size: [0.035, 0.08], stretch: 0.05, sprite: "streak", soft: 0.04, core: 0.65, grad: gr("#e8fbff", "#24c8ff", "#0b36c8"), sizeCurve: VFX_CURVES.down, intensity: 3.6, ...sw }),
    b.particles({ name: "Glints", pathId: arc.id, emitMode: "along", emit: "burst", burstSpread: 0.15, start: 0.22, dur: 0.2, count: 30, life: [0.3, 0.75], speed: [0, 0], radial: [0.2, 0.9], drag: 2, size: [0.08, 0.22], sprite: "star", soft: 0.03, halo: 0.45, spin: 3, flicker: 0.3, grad: gr("#ffffff", "#52e4ff", "#0f46d8"), sizeCurve: VFX_CURVES.bell, intensity: 3.2 }),
    b.particles({ name: "Mist shards", pathId: arc.id, emitMode: "along", emit: "burst", burstSpread: 0.1, start: 0.3, dur: 0.2, count: 40, life: [0.4, 0.9], speed: [0.2, 0.8], dir: [0, 1, 0], spread: 60, radial: [0.1, 0.5], drag: 1.5, size: [0.06, 0.14], sprite: "shard", soft: 0.02, spin: 4, grad: gr("#9ef2ff", "#1874ff", "#0b1a8a"), sizeCurve: VFX_CURVES.down, intensity: 2.3 }),
    b.screen({ name: "Hit flash", start: 0.12, dur: 0.22, flashColor: "#bfe8ff", flashAmt: 0.1, shakeAmp: 0.07, shakeFreq: 10 }),
  ]);
}

function buildFlamePillar(): VfxPresetDefinition {
  const b = createBuilder("flame_pillar");
  const fire = gr(0, "#8c0f04", 0.24, "#e02c06", 0.52, "#ff7a0c", 0.78, "#ffd426", 1, "#fff9c4");
  const life = cv(0, 0, 0.12, 1, 0.82, 1, 1, 0);
  return finalizePreset("flame-pillar", "Flame Pillar", 3.0, ["#9a0e04", "#ff6808", "#ffe470"], [], [
    b.mesh({ name: "Ground seal", prim: "disc", start: 0, dur: 3, pos: [0, 0.03, 0], size: [2.4, 1, 2.4], noise: "sigil", tile: [6, 1], scroll: [0.12, 0], fill: 0, soft: 0.07, core: 0.25, coreThr: 0.8, gradMap: "life", grad: gr("#a81e04", "#ff6808", "#ffd028"), sizeCurve: cv(0, 0.6, 0.1, 1, 1, 1), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 2.1 }),
    b.mesh({ name: "Outer flames", prim: "cylinder", taper: 1.12, start: 0, dur: 3, size: [1.05, 4.3, 1.05], noise: "clouds", tile: [5, 0.72], scroll: [0.22, 1.85], contrast: 1.35, distort: 0.82, tile2: [3, 1.15], scroll2: [-0.18, 1.15], skew: 0.36, twist: 0.48, wobble: 0.16, wobTile: 3, wobSpeed: 1.6, cut: 0.26, fill: 0, soft: 0.04, edgeBoost: 0.45, bands: 5, alpha: 0.92, grad: fire, sizeCurve: cv(0, 0.3, 0.15, 1, 1, 1), visCurve: life, fadeV0: 0.04, fadeV1: 0.78, intensity: 1.65, additive: 0.28 }),
    b.mesh({ name: "Inner core", prim: "cylinder", taper: 1.08, start: 0.05, dur: 2.9, size: [0.64, 3.65, 0.64], noise: "clouds", tile: [4, 0.78], scroll: [-0.32, 2.65], contrast: 1.35, distort: 0.56, tile2: [2, 1], scroll2: [0.24, 1.45], skew: -0.35, twist: -0.5, cut: 0.28, fill: 0, soft: 0.035, core: 0.58, coreThr: 0.66, bands: 4, daylightRole: "core", grad: gr("#e83804", "#ff9010", "#ffe438", "#fffbe0"), sizeCurve: cv(0, 0.3, 0.15, 1, 1, 1), visCurve: life, fadeV0: 0.04, fadeV1: 0.72, intensity: 1.7, additive: 0.38 }),
    b.particles({ name: "Embers", start: 0, dur: 3, loop: true, count: 260, life: [0.9, 1.8], shape: "ring", radius: 0.88, thickness: 0.6, dir: [0, 1, 0], speed: [1.6, 3.8], spread: 14, orbit: 2.6, turbAmp: 0.25, turbFreq: 1.2, size: [0.04, 0.095], sprite: "diamond", soft: 0.03, halo: 0.35, spin: 3, flicker: 0.25, grad: gr("#fff5b8", "#ff8814", "#b81404"), sizeCurve: cv(0, 0.3, 0.2, 1, 1, 0), intensity: 3.2 }),
    b.particles({ name: "Flame licks", start: 0, dur: 3, loop: true, count: 108, life: [0.6, 1.15], shape: "ring", radius: 0.74, dir: [0, 1, 0], speed: [1.8, 3.6], spread: 13, orbit: 3.1, size: [0.28, 0.54], sprite: "flame", soft: 0.035, dissolve: 0.78, rotRand: 0, grad: gr("#ffe86a", "#ff7208", "#a81804"), sizeCurve: cv(0, 0.4, 0.25, 1, 1, 0.3), intensity: 1.65, additive: 0.32 }),
    b.particles({ name: "Toon smoke", start: 0.15, dur: 2.7, count: 36, pos: [0, 2.15, 0], life: [1.1, 1.85], shape: "ring", radius: 0.74, dir: [0, 1, 0], speed: [0.55, 1.18], spread: 28, orbit: 1.1, size: [0.38, 0.74], sprite: "smoke", soft: 0.035, dissolve: 0.92, shade: 0.42, additive: 0, alpha: 0.58, grad: gr(0, "#d85818", 0.28, "#722e1c", 0.65, "#362022", 1, "#1e161c"), alphaCurve: cv(0, 0, 0.22, 0.9, 0.68, 0.72, 1, 0), sizeCurve: cv(0, 0.35, 0.45, 0.95, 1, 1.05), intensity: 1.05 }),
    b.mesh({ name: "Heat ring", prim: "ring", inner: 0.76, start: 0, dur: 0.75, pos: [0, 0.06, 0], size: [3.8, 1, 3.8], tile: [12, 1], scroll: [0, 1], cut: 0.2, fill: 0.42, core: 0.4, coreThr: 0.74, edgeBoost: 0.9, grad: fire, intensity: 2.1 }),
  ]);
}

function buildThunderStrike(): VfxPresetDefinition {
  const b = createBuilder("thunder_strike");
  const bolt = b.path("Bolt", [
    [1.1, 6.2, 0.35],
    [-0.35, 4.5, -0.35],
    [0.55, 3.0, 0.25],
    [-0.3, 1.5, -0.2],
    [0, 0.04, 0],
  ]);
  const elec = gr("#e8f8ff", "#4db8ff", "#1038c8");
  const hit = { pathId: bolt.id, pathFrom: 1, pathTo: 1, start: 0.3 };
  return finalizePreset("thunder-strike", "Thunder Strike", 1.9, ["#0c1a7a", "#2563eb", "#bfeaff"], [bolt], [
    b.ribbon({ name: "Leader", pathId: bolt.id, start: 0.04, dur: 0.26, mode: "travel", travel: 1, tailDelay: 0.35, pathEase: "in", width: 0.08, jitAmp: 0.16, jitFreq: 12, jitRate: 30, noise: "none", fill: 1, core: 0.8, coreThr: 0.48, daylightRole: "core", gradMap: "life", grad: elec, sizeCurve: cv(0, 0, 0.12, 1, 1, 0.15), intensity: 3.0 }),
    b.ribbon({ name: "Bolt aura", pathId: bolt.id, start: 0.3, dur: 0.56, mode: "full", width: 0.62, jitAmp: 0.3, jitFreq: 11, jitRate: 24, pin: 0.55, noise: "none", fill: 1, soft: 0.025, core: 0.22, coreThr: 0.78, edgeBoost: 0.7, gradMap: "life", grad: gr("#09166b", "#1d4ed8", "#0c228a"), sizeCurve: cv(0, 0.75, 0.45, 1, 1, 0.85), visCurve: cv(0, 1, 0.28, 0.65, 0.42, 1, 1, 0), edgePow: 1.5, intensity: 2.0, additive: 0.55 }),
    b.ribbon({ name: "Main bolt", pathId: bolt.id, start: 0.3, dur: 0.56, mode: "full", width: 0.28, jitAmp: 0.3, jitFreq: 11, jitRate: 24, pin: 0.55, noise: "none", fill: 1, soft: 0.03, core: 0.95, coreThr: 0.4, edgeBoost: 0.8, daylightRole: "core", gradMap: "life", grad: gr("#f5fcff", "#66d2ff", "#1d4ed8"), sizeCurve: cv(0, 0.7, 0.5, 1, 1, 0.8), visCurve: cv(0, 1, 0.28, 0.65, 0.42, 1, 1, 0), edgePow: 1.5, intensity: 3.8 }),
    b.ribbon({ name: "Branches", pathId: bolt.id, start: 0.3, dur: 0.5, mode: "full", width: 0.18, strands: 4, strandVar: 0.35, jitAmp: 0.64, jitFreq: 9, jitRate: 20, pin: 0.86, noise: "none", fill: 1, soft: 0.025, core: 0.9, coreThr: 0.36, daylightRole: "core", gradMap: "life", grad: gr("#f2fcff", "#3eb8ff", "#1542d8"), visCurve: cv(0, 1, 0.5, 0.85, 1, 0), edgePow: 1.9, intensity: 3.2 }),
    b.screen({ name: "Flash", start: 0.3, dur: 0.3, flashColor: "#cfe4ff", flashAmt: 0.3, shakeAmp: 0.16, shakeFreq: 9 }),
    b.mesh({ name: "Shockwave", prim: "ring", inner: 0.76, pos: [0, 0.05, 0], size: [4.2, 1, 4.2], dur: 0.65, tile: [14, 1], scroll: [0, 1.4], cut: 0.22, fill: 0.38, core: 0.45, coreThr: 0.74, edgeBoost: 0.9, grad: gr("#0b187a", "#1d63ff", "#7de3ff"), sizeCurve: cv(0, 0.05, 0.25, 0.7, 1, 1), visCurve: cv(0, 1, 0.3, 0.9, 1, 0), intensity: 2.4, ...hit }),
    b.mesh({ name: "Ground flash", prim: "dome", size: [1.45, 1.15, 1.45], dur: 0.34, noise: "flames", tile: [6, 1.5], scroll: [0, 2.4], cut: 0.24, fill: 0.22, fresnel: -0.25, core: 0.5, coreThr: 0.74, grad: gr("#0f2294", "#2884ff", "#a8ebff"), sizeCurve: cv(0, 0.2, 0.25, 1, 1, 1.2), visCurve: cv(0, 1, 0.3, 1, 1, 0), fadeV0: 0.05, fadeV1: 0.5, intensity: 2.0, ...hit }),
    b.mesh({ name: "Scorch seal", prim: "disc", pos: [0, 0.03, 0], size: [2.3, 1, 2.3], dur: 1.45, noise: "flames", tile: [14, 0.8], scroll: [0.15, 0.5], contrast: 2.6, cut: 0.32, fill: 0, soft: 0.025, additive: 0.25, gradMap: "noise", grad: gr("#0c1038", "#1e3a8a", "#38bdf8"), sizeCurve: cv(0, 0.5, 0.1, 1, 1, 1), visCurve: cv(0, 1, 0.25, 0.82, 1, 0), fadeV0: 0.08, fadeV1: 0.55, intensity: 2.1, ...hit }),
    b.particles({ name: "Ground sparks", emit: "burst", count: 170, dur: 0.1, life: [0.35, 0.95], dir: [0, 1, 0], speed: [1, 5], spread: 65, radial: [2, 6], gravity: 9, drag: 1.6, size: [0.035, 0.085], stretch: 0.045, sprite: "streak", core: 0.65, grad: elec, sizeCurve: VFX_CURVES.down, intensity: 3.6, ...hit }),
    b.particles({ name: "Static", emit: "stream", count: 60, dur: 0.9, life: [0.12, 0.3], shape: "sphere", radius: 1.3, shapeScale: [1, 0.5, 1], speed: [0, 0], size: [0.09, 0.24], sprite: "cross", soft: 0.02, spin: 0, flicker: 0.6, grad: elec, sizeCurve: cv(0, 1, 0.5, 0.4, 1, 0), intensity: 2.8, ...hit, pos: [0, 0.5, 0], start: 0.34 }),
  ]);
}

function buildMendingAura(): VfxPresetDefinition {
  const b = createBuilder("mending_aura");
  const rise = b.path("Rise", [[0, 0.1, 0], [0, 2.9, 0]]);
  const green = gr(0, "#0c7a4a", 0.5, "#3ddc84", 0.85, "#b8ffb0", 1, "#fbffe0");
  const life = cv(0, 0, 0.15, 1, 0.78, 1, 1, 0);
  return finalizePreset("mending-aura", "Mending Aura", 3.2, ["#0c7a4a", "#5dff9a", "#f4ffcf"], [rise], [
    b.mesh({ name: "Seal", prim: "disc", start: 0, dur: 3.2, pos: [0, 0.03, 0], size: [1.8, 1, 1.8], noise: "sigil", tile: [8, 1], scroll: [-0.1, 0], fill: 0, soft: 0.08, core: 0.4, coreThr: 0.8, gradMap: "life", grad: gr("#7dffb0", "#eaffb0"), sizeCurve: cv(0, 0.4, 0.12, 1, 1, 1), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 2.4 }),
    b.mesh({ name: "Light column", prim: "cylinder", taper: 1.15, start: 0.1, dur: 3, size: [1.25, 2.8, 1.25], noise: "clouds", tile: [14, 0.35], scroll: [0.15, 0.5], contrast: 1.8, fill: 0.12, soft: 0.25, gradMap: "noise", grad: green, visCurve: life, fadeV0: 0.02, fadeV1: 0.95, intensity: 0.9 }),
    b.ribbon({ name: "Spiral ribbons", pathId: rise.id, start: 0.15, dur: 2.6, travel: 0.62, tailDelay: 0.3, pathEase: "out", width: 0.13, strands: 3, helixR: 1.05, helixTurns: 1.6, helixSpin: 1.2, noise: "none", fill: 1, core: 0.7, coreThr: 0.4, gradMap: "life", grad: gr("#fbffe0", "#7dffb0", "#1fae6a"), sizeCurve: cv(0, 0, 0.2, 1, 1, 0), tailErode: 0.3, intensity: 2.8 }),
    b.particles({ name: "Plus signs", start: 0, dur: 3.2, loop: true, count: 46, life: [1.1, 1.9], shape: "ring", radius: 1.05, thickness: 0.8, dir: [0, 1, 0], speed: [0.6, 1.3], spread: 6, size: [0.07, 0.15], sprite: "cross", soft: 0.02, halo: 0.4, rotRand: 0, grad: gr("#fbffe0", "#8dffb5", "#2fd27e"), sizeCurve: VFX_CURVES.bell, intensity: 2.8 }),
    b.particles({ name: "Motes", start: 0, dur: 3.2, loop: true, count: 150, life: [1.2, 2.2], shape: "ring", radius: 1.25, thickness: 0.9, dir: [0, 1, 0], speed: [0.3, 1.1], spread: 10, orbit: 1.1, turbAmp: 0.12, size: [0.025, 0.06], sprite: "glow", soft: 0.3, flicker: 0.2, grad: gr("#ffffff", "#b8ffb0", "#3ddc84"), sizeCurve: VFX_CURVES.bell, intensity: 3.2 }),
    b.mesh({ name: "Pulse ring", prim: "ring", inner: 0.9, start: 0.1, dur: 1.1, pos: [0, 0.05, 0], size: [2.6, 1, 2.6], noise: "none", fill: 1, core: 0.5, coreThr: 0.5, gradMap: "life", grad: gr("#fbffe0", "#5dff9a"), sizeCurve: cv(0, 0.1, 0.4, 0.8, 1, 1), visCurve: cv(0, 1, 0.3, 0.8, 1, 0), fadeV0: 0.5, fadeV1: 0.3, intensity: 2.2 }),
  ]);
}

function buildToonBlast(): VfxPresetDefinition {
  const b = createBuilder("toon_blast");
  const fire = gr(0, "#420602", 0.28, "#cc1e06", 0.58, "#ff6e0c", 0.84, "#ffcc24", 1, "#fff6b0");
  const c: [number, number, number] = [0, 1.2, 0];
  return finalizePreset("toon-blast", "Toon Blast", 2.2, ["#7a0d04", "#ff7c14", "#ffe88a"], [], [
    b.screen({ name: "Flash + shake", start: 0.1, dur: 0.4, flashColor: "#fff0c2", flashAmt: 0.22, shakeAmp: 0.2, shakeFreq: 8 }),
    b.mesh({ name: "Shockwave", prim: "ring", inner: 0.78, start: 0.12, dur: 0.7, pos: [0, 0.06, 0], size: [5.0, 1, 5.0], tile: [16, 1], scroll: [0, 1.2], cut: 0.22, fill: 0.4, core: 0.45, coreThr: 0.74, edgeBoost: 0.9, grad: fire, sizeCurve: cv(0, 0.05, 0.25, 0.7, 1, 1), visCurve: cv(0, 1, 0.3, 0.9, 1, 0), intensity: 2.3 }),
    b.particles({ name: "Toon smoke", emit: "burst", burstSpread: 0.12, start: 0.16, dur: 0.2, count: 34, pos: c, life: [1, 1.8], shape: "sphere", radius: 0.75, speed: [0.2, 0.8], dir: [0, 1, 0], spread: 40, radial: [0.9, 2.5], drag: 1.8, size: [0.62, 1.22], sprite: "smoke", soft: 0.02, dissolve: 1, shade: 0.48, additive: 0, grad: gr(0, "#ffb454", 0.25, "#7a321a", 0.6, "#2c1c20", 1, "#141018"), alphaCurve: cv(0, 1, 0.65, 1, 1, 0), sizeCurve: cv(0, 0.3, 0.2, 0.9, 1, 1), intensity: 1 }),
    b.mesh({ name: "Fireball", prim: "sphere", start: 0.1, dur: 0.9, pos: c, size: [1.65, 1.65, 1.65], noise: "clouds", tile: [4, 2.5], scroll: [0.25, 0.8], contrast: 1.75, distort: 0.58, tile2: [3, 2], scroll2: [0, 0.8], cut: 0.16, fill: 0.18, soft: 0.02, edgeBoost: 0.8, edgeW: 0.08, bands: 4, wobble: 0.28, wobTile: 4, wobSpeed: 1.5, grad: gr(0, "#7a0c04", 0.24, "#e83408", 0.52, "#ff8810", 0.76, "#ffdc28", 1, "#fff8c0"), sizeCurve: cv(0, 0.1, 0.15, 0.85, 1, 1.15), visCurve: cv(0, 1, 0.22, 1, 0.85, 0, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 1.7, additive: 0.25 }),
    b.mesh({ name: "Hot core", prim: "sphere", start: 0.1, dur: 0.4, pos: c, size: [0.95, 0.95, 0.95], noise: "none", fill: 1, fresnel: -0.65, fresPow: 1.2, core: 0.65, coreThr: 0.62, daylightRole: "core", gradMap: "life", grad: gr("#fff4b0", "#ff9e18", "#d82806"), sizeCurve: cv(0, 0.2, 0.2, 1, 1, 0.6), visCurve: cv(0, 1, 0.3, 1, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 2.6 }),
    b.mesh({ name: "Impact spikes", prim: "spikes", inner: 0.06, spikes: 40, seed: 4, start: 0.1, dur: 0.4, pos: c, size: [3.4, 3.4, 3.4], noise: "none", fill: 1, core: 0.5, coreThr: 0.62, gradMap: "v", grad: gr("#fff2b0", "#ff7c14", "#a81404"), sizeCurve: cv(0, 0.1, 0.25, 0.9, 1, 1.1), visCurve: cv(0, 1, 0.3, 1, 1, 0), fadeV0: 0.1, fadeV1: 0.55, intensity: 2.5 }),
    b.particles({ name: "Debris", emit: "burst", start: 0.12, dur: 0.1, count: 180, pos: c, life: [0.4, 1.1], speed: [0, 3], dir: [0, 1, 0], spread: 50, radial: [4, 11], gravity: 7, drag: 2.2, size: [0.04, 0.1], stretch: 0.05, sprite: "streak", core: 0.55, grad: gr("#fff6b0", "#ff9214", "#b81a04"), sizeCurve: VFX_CURVES.down, intensity: 3.4 }),
    b.particles({ name: "Embers", emit: "burst", burstSpread: 0.3, start: 0.2, dur: 0.3, count: 90, pos: c, life: [0.9, 1.8], shape: "sphere", radius: 1.2, speed: [0.2, 1], dir: [0, 1, 0], spread: 30, radial: [0.2, 1.2], drag: 1, gravity: -0.4, turbAmp: 0.3, size: [0.035, 0.075], sprite: "diamond", halo: 0.35, flicker: 0.4, spin: 3, grad: gr("#fff5b0", "#ff7c14", "#9e1004"), sizeCurve: VFX_CURVES.bell, intensity: 3.0 }),
  ]);
}

function buildRiftPortal(): VfxPresetDefinition {
  const b = createBuilder("rift_portal");
  const hoop = b.path(
    "Rim",
    [0, 60, 120, 180, 240, 300].map((a): VfxVec3Tuple => [
      Math.cos(a * D2R) * 1.5,
      1.7 + Math.sin(a * D2R) * 1.5,
      0,
    ]),
    true,
  );
  const rift = gr(0, "#14083f", 0.35, "#5a1fd6", 0.65, "#9a5bff", 0.88, "#7ff3ff", 1, "#ffffff");
  const life = cv(0, 0, 0.12, 1, 0.85, 1, 1, 0);
  const c: [number, number, number] = [0, 1.7, 0];
  return finalizePreset("rift-portal", "Rift Portal", 4.0, ["#14083f", "#7a3bff", "#7ff3ff"], [hoop], [
    b.mesh({ name: "Back seal", prim: "disc", start: 0, dur: 4, pos: [0, 1.7, -0.15], rot: [90, 0, 0], size: [2.3, 1, 2.3], noise: "sigil", tile: [7, 1], scroll: [0.08, 0], fill: 0, soft: 0.08, gradMap: "life", grad: gr("#9a5bff", "#7ff3ff"), sizeCurve: cv(0, 0.7, 0.15, 1, 1, 1), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 1.5 }),
    b.mesh({ name: "Vortex", prim: "disc", start: 0, dur: 4, pos: c, rot: [90, 0, 0], size: [1.55, 1, 1.55], noise: "flames", tile: [5, 1.4], scroll: [0.35, -0.7], contrast: 1.5, distort: 0.5, tile2: [3, 1], scroll2: [-0.2, -0.4], skew: 2.2, cut: 0.2, fill: 0.1, soft: 0.04, edgeBoost: 0.6, bands: 6, grad: rift, sizeCurve: cv(0, 0, 0.18, 1, 0.85, 1, 1, 0), visCurve: life, fadeV0: 0.12, fadeV1: 0.18, intensity: 2.2, additive: 0.8 }),
    b.mesh({ name: "Rim", prim: "torus", inner: 0.09, start: 0, dur: 4, pos: c, rot: [90, 0, 0], size: [1.5, 1.5, 1.5], noise: "flames", tile: [9, 1], scroll: [1.2, 0.3], cut: 0.18, fill: 0.4, core: 0.7, coreThr: 0.7, edgeBoost: 0.8, grad: gr("#5a1fd6", "#7ff3ff", "#ffffff"), sizeCurve: cv(0, 0, 0.18, 1, 0.85, 1, 1, 0), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 2.8 }),
    b.ribbon({ name: "Arc lightning", pathId: hoop.id, start: 0.3, dur: 3.4, mode: "full", width: 0.05, strands: 3, strandVar: 0.4, jitAmp: 0.13, jitFreq: 16, jitRate: 16, noise: "none", fill: 1, core: 0.9, coreThr: 0.4, gradMap: "life", grad: gr("#ffffff", "#b89bff"), visCurve: life, intensity: 3 }),
    b.particles({ name: "Infall", start: 0, dur: 4, loop: true, count: 300, pos: c, rot: [90, 0, 0], life: [0.8, 1.6], shape: "ring", radius: 2.3, thickness: 0.35, speed: [0, 0], orbit: 3.2, converge: 0.92, size: [0.03, 0.09], stretch: 0.035, sprite: "streak", core: 0.5, grad: gr("#7a3bff", "#7ff3ff", "#ffffff"), alphaCurve: cv(0, 0, 0.2, 1, 1, 1), sizeCurve: cv(0, 0.4, 0.5, 1, 1, 0.2), intensity: 3.2 }),
    b.particles({ name: "Rim motes", pathId: hoop.id, emitMode: "along", motion: "path", pathTravel: 0.35, start: 0, dur: 4, loop: true, count: 90, life: [0.9, 1.7], shape: "ring", radius: 0.22, speed: [0, 0], orbit: 5, size: [0.04, 0.1], sprite: "star", soft: 0.04, halo: 0.5, spin: 2, grad: gr("#ffffff", "#c59bff", "#5a1fd6"), sizeCurve: VFX_CURVES.bell, intensity: 3 }),
  ]);
}

function buildSpiralWard(): VfxPresetDefinition {
  const b = createBuilder("spiral_ward");
  const rise = b.path("Axis", [[0, 0.1, 0], [0, 2.3, 0]]);
  const teal = gr(0, "#06323a", 0.4, "#12a594", 0.75, "#7ff3d8", 1, "#fff9e0");
  const life = cv(0, 0, 0.1, 1, 0.88, 1, 1, 0);
  return finalizePreset("spiral-ward", "Spiral Ward", 4.0, ["#06323a", "#2fd6c0", "#fff3c4"], [rise], [
    b.mesh({ name: "Seal", prim: "disc", start: 0, dur: 4, pos: [0, 0.03, 0], size: [1.9, 1, 1.9], noise: "sigil", tile: [9, 1], scroll: [0.1, 0], cut: 0, fill: 0, soft: 0.08, gradMap: "life", grad: gr("#7ff3d8", "#ffe9a8"), sizeCurve: cv(0, 0.5, 0.1, 1, 1, 1), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 2.2 }),
    b.mesh({ name: "Ward shell", prim: "sphere", start: 0, dur: 4, pos: [0, 1.05, 0], size: [1.35, 1.35, 1.35], spin: 30, noise: "cells", tile: [8, 4], scroll: [0.1, 0.15], contrast: 1.6, cut: 0.3, fill: 0.05, soft: 0.02, edgeBoost: 1, fresnel: 0.75, fresPow: 1.6, gradMap: "noise", grad: teal, visCurve: life, fadeV0: 0.05, fadeV1: 0.05, intensity: 1.8 }),
    b.ribbon({ name: "Orbit bands", pathId: rise.id, start: 0, dur: 4, mode: "full", width: 0.2, strands: 3, helixR: 1.02, helixTurns: 1.4, helixSpin: 2.6, noise: "flames", tile: [3, 1], scroll: [1.6, 0], cut: 0.18, fill: 0.3, soft: 0.03, core: 0.7, coreThr: 0.7, edgeBoost: 0.8, gradMap: "noise", grad: teal, sizeCurve: cv(0, 0, 0.5, 1, 1, 0), visCurve: life, tailErode: 0, intensity: 2.3 }),
    b.ribbon({ name: "Counter threads", pathId: rise.id, start: 0, dur: 4, mode: "full", width: 0.05, strands: 4, helixR: 1.25, helixTurns: -1.1, helixSpin: -3.4, noise: "none", cut: 0, fill: 1, core: 0.9, coreThr: 0.4, gradMap: "life", grad: gr("#ffffff", "#ffe9a8"), sizeCurve: cv(0, 0, 0.5, 1, 1, 0), visCurve: life, tailErode: 0, intensity: 3 }),
    b.particles({ name: "Orbiters", start: 0, dur: 4, loop: true, count: 150, pos: [0, 0.2, 0], life: [1.2, 2.2], shape: "ring", radius: 1.2, thickness: 0.25, dir: [0, 1, 0], speed: [0.35, 0.9], spread: 4, orbit: 2.4, size: [0.04, 0.11], sprite: "star", soft: 0.04, halo: 0.5, spin: 2, grad: gr("#ffffff", "#7ff3d8", "#12a594"), sizeCurve: VFX_CURVES.bell, intensity: 3 }),
  ]);
}

function buildFrostNova(): VfxPresetDefinition {
  const b = createBuilder("frost_nova");
  const ice = gr(0, "#0b2a6b", 0.4, "#2f8bff", 0.75, "#9fe8ff", 1, "#ffffff");
  const c: [number, number, number] = [0, 0.3, 0];
  return finalizePreset("frost-nova", "Frost Nova", 2.4, ["#0b2a6b", "#59c8ff", "#ffffff"], [], [
    b.screen({ name: "Flash", start: 0.1, dur: 0.3, flashColor: "#cfefff", flashAmt: 0.16, shakeAmp: 0.1, shakeFreq: 9 }),
    b.mesh({ name: "Frost ring", prim: "ring", inner: 0.8, start: 0.1, dur: 0.75, pos: [0, 0.05, 0], size: [5.2, 1, 5.2], noise: "cells", tile: [18, 1], scroll: [0, 0.8], contrast: 1.5, cut: 0.22, fill: 0.3, core: 0.6, edgeBoost: 1, grad: ice, sizeCurve: cv(0, 0.05, 0.25, 0.7, 1, 1), visCurve: cv(0, 1, 0.3, 0.9, 1, 0), intensity: 2.6 }),
    b.mesh({ name: "Rime", prim: "disc", start: 0.15, dur: 2.1, pos: [0, 0.03, 0], size: [2.6, 1, 2.6], noise: "cells", tile: [14, 3], scroll: [0, 0], contrast: 2.2, cut: 0.4, fill: 0, soft: 0.01, gradMap: "noise", grad: gr("#123a9a", "#59c8ff", "#e8fbff"), sizeCurve: cv(0, 0.2, 0.2, 1, 1, 1), visCurve: cv(0, 1, 0.6, 1, 1, 0), fadeV0: 0, fadeV1: 0.5, intensity: 1.8 }),
    b.particles({ name: "Cold mist", emit: "burst", burstSpread: 0.15, start: 0.15, dur: 0.2, count: 26, pos: c, life: [1, 1.7], shape: "ring", radius: 1.4, speed: [0, 0.3], radial: [0.6, 1.8], drag: 1.6, size: [0.5, 1], sprite: "smoke", soft: 0.04, dissolve: 0.8, shade: 0.3, additive: 0.3, grad: gr("#cfefff", "#5a8bd6", "#1b2a55"), alphaCurve: cv(0, 0.7, 0.5, 0.45, 1, 0), sizeCurve: cv(0, 0.3, 0.3, 1, 1, 1), intensity: 1 }),
    b.mesh({ name: "Ice crown", prim: "spikes", inner: 0.18, spikes: 46, seed: 7, start: 0.12, dur: 1.9, pos: [0, 0.1, 0], size: [2.3, 2.9, 2.3], noise: "cells", tile: [3, 2], scroll: [0, 0], contrast: 1.3, cut: 0.08, fill: 0.55, soft: 0.01, bands: 3, edgeBoost: 0.8, core: 0.5, coreThr: 0.8, gradMap: "v", grad: gr("#ffffff", "#9fe8ff", "#2f8bff"), sizeCurve: cv(0, 0, 0.1, 1.05, 0.2, 1, 1, 1), visCurve: cv(0, 1, 0.65, 1, 1, 0), fadeV0: 0, fadeV1: 0.25, additive: 0.55, intensity: 2 }),
    b.mesh({ name: "Core flash", prim: "dome", start: 0.1, dur: 0.4, size: [1.5, 1.2, 1.5], noise: "none", cut: 0, fill: 1, soft: 0.2, fresnel: -0.5, core: 1, coreThr: 0.5, gradMap: "life", grad: gr("#ffffff", "#9fe8ff"), sizeCurve: cv(0, 0.2, 0.3, 1, 1, 1.2), visCurve: VFX_CURVES.fade, fadeV0: 0, fadeV1: 0.2, intensity: 3.2 }),
    b.particles({ name: "Shards", emit: "burst", start: 0.12, dur: 0.1, count: 130, pos: c, life: [0.5, 1.2], dir: [0, 1, 0], speed: [0, 2.5], spread: 60, radial: [3, 8.5], gravity: 5, drag: 2.4, size: [0.05, 0.15], sprite: "shard", soft: 0.02, spin: 7, core: 0.3, grad: gr("#ffffff", "#9fe8ff", "#2f6bff"), sizeCurve: VFX_CURVES.down, intensity: 3 }),
    b.particles({ name: "Snow glints", emit: "burst", burstSpread: 0.5, start: 0.3, dur: 0.5, count: 150, pos: [0, 0.9, 0], life: [1, 1.9], shape: "sphere", radius: 2.3, shapeScale: [1, 0.45, 1], dir: [0, 1, 0], speed: [0.05, 0.4], spread: 180, turbAmp: 0.2, size: [0.03, 0.09], sprite: "star", soft: 0.04, halo: 0.4, spin: 2, flicker: 0.35, grad: gr("#ffffff", "#bfeeff", "#59a8ff"), sizeCurve: VFX_CURVES.bell, intensity: 3 }),
  ]);
}

function buildNovaBeam(): VfxPresetDefinition {
  const b = createBuilder("nova_beam");
  const beam = b.path("Beam", [[-3.4, 1.2, 0], [3.5, 1.2, 0]]);
  const en = gr(0, "#0b2fb8", 0.4, "#2f8bff", 0.75, "#8ff3ff", 1, "#ffffff");
  const at0 = { pathId: beam.id, pathFrom: 0, pathTo: 0 };
  const at1 = { pathId: beam.id, pathFrom: 1, pathTo: 1 };
  const fire = { pathId: beam.id, start: 1.15, dur: 1.6, travel: 0.1, tailDelay: 0.72, pathEase: "out" as const, len: 4 };
  return finalizePreset("nova-beam", "Nova Beam", 3.0, ["#0b2fb8", "#4fb8ff", "#ffffff"], [beam], [
    b.particles({ name: "Gather", start: 0, dur: 1.05, count: 240, life: [0.35, 0.65], shape: "sphere", radius: 1.7, thickness: 0.35, speed: [0, 0], converge: 1, size: [0.03, 0.075], stretch: 0.05, sprite: "streak", core: 0.5, grad: gr("#2f6bff", "#8ff3ff", "#ffffff"), alphaCurve: cv(0, 0, 0.3, 1, 1, 1), sizeCurve: VFX_CURVES.flat, intensity: 3, ...at0 }),
    b.mesh({ name: "Charge ring 1", prim: "ring", inner: 0.9, facing: "camera", start: 0.1, dur: 0.5, size: [2.3, 1, 2.3], noise: "none", cut: 0, fill: 1, core: 0.6, coreThr: 0.4, gradMap: "life", grad: gr("#8ff3ff", "#ffffff"), sizeCurve: cv(0, 1, 1, 0.08), visCurve: cv(0, 0, 0.25, 1, 1, 1), fadeV0: 0.4, fadeV1: 0.4, intensity: 2.6, ...at0 }),
    b.mesh({ name: "Charge ring 2", prim: "ring", inner: 0.9, facing: "camera", start: 0.55, dur: 0.5, size: [2.3, 1, 2.3], noise: "none", cut: 0, fill: 1, core: 0.6, coreThr: 0.4, gradMap: "life", grad: gr("#8ff3ff", "#ffffff"), sizeCurve: cv(0, 1, 1, 0.08), visCurve: cv(0, 0, 0.25, 1, 1, 1), fadeV0: 0.4, fadeV1: 0.4, intensity: 2.6, ...at0 }),
    b.mesh({ name: "Charge orb", prim: "sphere", start: 0, dur: 2.6, size: [0.52, 0.52, 0.52], noise: "clouds", tile: [3, 2], scroll: [2, 0], cut: 0, fill: 0.75, fresnel: -0.5, fresPow: 1.4, core: 1, coreThr: 0.5, wobble: 0.14, wobTile: 3, wobSpeed: 4, gradMap: "noise", grad: gr("#2f8bff", "#8ff3ff", "#ffffff"), sizeCurve: cv(0, 0.08, 0.4, 0.8, 0.47, 1.2, 0.9, 0.9, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 3.6, ...at0 }),
    b.screen({ name: "Release", start: 1.15, dur: 0.4, flashColor: "#cfe4ff", flashAmt: 0.22, shakeAmp: 0.14, shakeFreq: 11 }),
    b.ribbon({ name: "Outer sheath", width: 1.5, noise: "flames", tile: [2, 1], scroll: [5, 0], contrast: 1.5, distort: 0.4, cut: 0.3, fill: 0.04, soft: 0.04, edgeBoost: 0.5, core: 0, grad: gr("#0b2fb8", "#2f8bff", "#8ff3ff"), sizeCurve: cv(0, 0.5, 0.08, 1, 1, 0.8), visCurve: cv(0, 1, 0.75, 1, 1, 0), edgePow: 1.5, tailErode: 0.2, intensity: 1.5, ...fire }),
    b.ribbon({ name: "Beam core", width: 0.72, noise: "clouds", tile: [0.5, 5], scroll: [7, 0], contrast: 1.8, cut: 0.14, fill: 0.55, soft: 0.03, edgeBoost: 0.8, core: 1, coreThr: 0.45, grad: en, sizeCurve: cv(0, 0.5, 0.06, 1, 1, 0.85), visCurve: cv(0, 1, 0.78, 1, 1, 0), edgePow: 3, tailErode: 0.15, intensity: 2.7, ...fire }),
    b.ribbon({ name: "Beam helix", width: 0.07, strands: 3, helixR: 0.44, helixTurns: 5, helixSpin: 16, noise: "none", cut: 0, fill: 1, core: 0.9, coreThr: 0.4, gradMap: "life", grad: gr("#ffffff", "#8ff3ff"), sizeCurve: cv(0, 0, 0.08, 1, 1, 1), visCurve: cv(0, 1, 0.75, 1, 1, 0), tailErode: 0, intensity: 3, ...fire }),
    b.mesh({ name: "Muzzle ring", prim: "ring", inner: 0.82, alignPath: true, start: 1.15, dur: 0.45, size: [1.9, 1, 1.9], tile: [12, 1], scroll: [0, 1.5], cut: 0.2, fill: 0.45, core: 0.7, grad: en, sizeCurve: cv(0, 0.1, 0.3, 0.8, 1, 1), visCurve: cv(0, 1, 0.3, 1, 1, 0), intensity: 3, ...at0 }),
    b.mesh({ name: "Muzzle ring 2", prim: "ring", inner: 0.88, alignPath: true, start: 1.3, dur: 0.5, size: [2.8, 1, 2.8], tile: [12, 1], scroll: [0, 1.5], cut: 0.2, fill: 0.45, core: 0.5, grad: en, sizeCurve: cv(0, 0.1, 0.3, 0.8, 1, 1), visCurve: cv(0, 1, 0.3, 1, 1, 0), intensity: 2.4, pathId: beam.id, pathFrom: 0.12, pathTo: 0.12 }),
    b.particles({ name: "Beam sparks", pathId: beam.id, emitMode: "along", alignPath: true, start: 1.22, dur: 1.25, count: 280, life: [0.3, 0.65], dir: [0, 1, 0], speed: [2, 7], spread: 22, radial: [0.4, 2], drag: 2, size: [0.03, 0.07], stretch: 0.04, sprite: "streak", core: 0.6, grad: gr("#ffffff", "#8ff3ff", "#2f6bff"), sizeCurve: VFX_CURVES.down, intensity: 3.6 }),
    b.mesh({ name: "Impact burst", prim: "spikes", inner: 0.12, spikes: 36, seed: 5, start: 1.25, dur: 1.45, spin: 240, size: [1.9, 1.9, 1.9], noise: "none", cut: 0, fill: 1, core: 0.8, coreThr: 0.2, gradMap: "v", grad: gr("#ffffff", "#8ff3ff", "#2f6bff"), sizeCurve: cv(0, 0.3, 0.08, 1, 0.85, 0.85, 1, 0.2), visCurve: cv(0, 1, 0.85, 1, 1, 0), fadeV0: 0, fadeV1: 0.6, intensity: 3.4, ...at1 }),
    b.mesh({ name: "Impact glow", prim: "sphere", start: 1.25, dur: 1.45, size: [0.85, 0.85, 0.85], noise: "none", cut: 0, fill: 1, soft: 0.2, fresnel: -0.6, core: 1, coreThr: 0.5, gradMap: "life", grad: gr("#ffffff", "#8ff3ff"), sizeCurve: cv(0, 0.3, 0.1, 1, 0.85, 0.9, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 3.6, ...at1 }),
    b.particles({ name: "Impact spray", start: 1.25, dur: 1.3, count: 260, life: [0.3, 0.7], speed: [0, 0], radial: [2, 7], drag: 3.2, size: [0.03, 0.08], stretch: 0.045, sprite: "streak", core: 0.6, grad: gr("#ffffff", "#8ff3ff", "#2f6bff"), sizeCurve: VFX_CURVES.down, intensity: 3.8, ...at1 }),
  ]);
}

function buildMeteorStrike(): VfxPresetDefinition {
  const b = createBuilder("meteor_strike");
  const fall = b.path("Fall", [[4.6, 8, -1.6], [2.5, 4.2, -0.8], [0, 0.2, 0]]);
  const fire = gr(0, "#5a0d06", 0.3, "#d8300c", 0.58, "#ff8a1f", 0.82, "#ffd34d", 1, "#fffbe0");
  const hit = { pathId: fall.id, pathFrom: 1, pathTo: 1 };
  const T0 = 1.0;
  return finalizePreset("meteor-strike", "Meteor Strike", 3.2, ["#3a0d06", "#ff6a14", "#ffe9a8"], [fall], [
    b.mesh({ name: "Scorch", prim: "disc", start: T0, dur: 2.1, pos: [0, -0.15, 0], size: [2.4, 1, 2.4], noise: "flames", tile: [16, 0.8], scroll: [0.1, 0.3], contrast: 2.2, cut: 0.36, fill: 0, soft: 0.03, gradMap: "noise", grad: gr("#5a0d06", "#ff6a14", "#ffe9a8"), sizeCurve: cv(0, 0.4, 0.1, 1, 1, 1), visCurve: cv(0, 1, 0.25, 0.8, 1, 0), fadeV0: 0.05, fadeV1: 0.6, intensity: 2, ...hit }),
    b.ribbon({ name: "Smoke trail", pathId: fall.id, start: 0.25, dur: 2, travel: 0.39, tailDelay: 0.5, pathEase: "in", width: 1.7, noise: "clouds", tile: [3, 1], scroll: [0.4, 0], contrast: 1.3, distort: 0.5, cut: 0.3, fill: 0.08, soft: 0.06, bands: 3, core: 0, edgeBoost: 0, additive: 0, alpha: 0.85, grad: gr("#1c1518", "#4a3530", "#8a6550"), sizeCurve: cv(0, 0.4, 0.15, 1, 1, 0.7), visCurve: cv(0, 1, 0.45, 1, 1, 0), tailErode: 0.4, intensity: 1 }),
    b.ribbon({ name: "Fire tail", pathId: fall.id, start: 0.2, dur: 1.3, travel: 0.615, tailDelay: 0.3, pathEase: "in", width: 1.15, noise: "flames", tile: [2, 1], scroll: [3.2, 0], distort: 0.5, cut: 0.24, fill: 0.14, soft: 0.03, bands: 4, edgeBoost: 0.6, core: 0.5, coreThr: 0.8, additive: 0.7, grad: fire, sizeCurve: cv(0, 0.5, 0.1, 1, 1, 0), tailErode: 0.7, intensity: 2 }),
    b.particles({ name: "Trail embers", pathId: fall.id, start: 0.2, dur: 0.8, pathEase: "in", count: 220, life: [0.4, 1], speed: [0, 0], radial: [0.3, 1.6], drag: 1.6, gravity: -0.5, size: [0.03, 0.085], sprite: "diamond", halo: 0.4, spin: 3, flicker: 0.3, grad: gr("#fffbe0", "#ff9a1f", "#b3160a"), sizeCurve: cv(0, 0.3, 0.2, 1, 1, 0), intensity: 3.4 }),
    b.mesh({ name: "Rock", prim: "sphere", pathId: fall.id, start: 0.2, dur: 0.8, pathEase: "in", size: [0.45, 0.45, 0.45], spin: 300, noise: "cells", tile: [5, 3], scroll: [0.4, 0], contrast: 1.2, cut: 0.06, fill: 0.6, soft: 0.02, bands: 3, edgeBoost: 0.8, wobble: 0.2, wobTile: 4, wobSpeed: 0, additive: 0.2, gradMap: "noise", grad: gr("#3a1a10", "#ff7a1f", "#ffe9a8"), fadeV0: 0, fadeV1: 0, intensity: 2.4 }),
    b.screen({ name: "Impact", start: T0, dur: 0.5, flashColor: "#ffe9c2", flashAmt: 0.28, shakeAmp: 0.26, shakeFreq: 8 }),
    b.mesh({ name: "Shockwave", prim: "ring", inner: 0.84, start: T0, dur: 0.85, pos: [0, -0.1, 0], size: [6.8, 1, 6.8], tile: [18, 1], scroll: [0, 1.2], cut: 0.25, fill: 0.38, core: 0.6, edgeBoost: 1, grad: fire, sizeCurve: cv(0, 0.05, 0.25, 0.7, 1, 1), visCurve: cv(0, 1, 0.3, 0.9, 1, 0), intensity: 2.8, ...hit }),
    b.particles({ name: "Dust", emit: "burst", burstSpread: 0.1, start: T0 + 0.05, dur: 0.2, count: 32, pos: [0, 0.3, 0], life: [1.2, 2], shape: "ring", radius: 1.1, speed: [0.2, 1], dir: [0, 1, 0], spread: 40, radial: [1.5, 4.2], drag: 2, size: [0.7, 1.4], sprite: "smoke", soft: 0.02, dissolve: 1, shade: 0.45, additive: 0, grad: gr(0, "#c98a52", 0.3, "#6a4530", 1, "#221a1c"), alphaCurve: cv(0, 0.9, 0.6, 0.8, 1, 0), sizeCurve: cv(0, 0.3, 0.25, 0.9, 1, 1), intensity: 1, ...hit }),
    b.mesh({ name: "Fire dome", prim: "dome", start: T0, dur: 0.95, pos: [0, -0.15, 0], size: [2.3, 1.9, 2.3], noise: "clouds", tile: [5, 2], scroll: [0.2, 1], contrast: 1.3, distort: 0.5, cut: 0.25, fill: 0.22, soft: 0.03, bands: 4, edgeBoost: 1, wobble: 0.22, wobTile: 4, wobSpeed: 1.5, additive: 0.5, grad: fire, sizeCurve: cv(0, 0.2, 0.2, 0.9, 1, 1.1), visCurve: cv(0, 1, 0.28, 1, 1, 0), fadeV0: 0.02, fadeV1: 0.1, intensity: 1.9, ...hit }),
    b.mesh({ name: "Fire plume", prim: "cylinder", taper: 1.7, start: T0, dur: 0.9, pos: [0, -0.15, 0], size: [0.9, 3.6, 0.9], noise: "clouds", tile: [6, 0.8], scroll: [0.3, 2.6], contrast: 1.15, distort: 0.6, tile2: [3, 1], scroll2: [0, 1.4], cut: 0.3, fill: 0, soft: 0.025, bands: 5, edgeBoost: 0.4, additive: 0.4, grad: fire, sizeCurve: cv(0, 0.3, 0.2, 1, 1, 1), visCurve: cv(0, 1, 0.35, 1, 1, 0), fadeV0: 0.04, fadeV1: 0.95, intensity: 1.5, ...hit }),
    b.mesh({ name: "Impact spikes", prim: "spikes", inner: 0.1, spikes: 40, seed: 9, start: T0, dur: 0.4, pos: [0, 0.5, 0], size: [4.2, 4.2, 4.2], noise: "none", cut: 0, fill: 1, core: 0.8, coreThr: 0.2, gradMap: "v", grad: gr("#ffffff", "#ffd34d", "#ff6a14"), sizeCurve: cv(0, 0.1, 0.25, 0.9, 1, 1.1), visCurve: cv(0, 1, 0.3, 1, 1, 0), fadeV0: 0, fadeV1: 0.6, intensity: 3.6, ...hit }),
    b.particles({ name: "Debris", emit: "burst", start: T0, dur: 0.1, count: 210, pos: [0, 0.2, 0], life: [0.5, 1.3], dir: [0, 1, 0], speed: [2, 8], spread: 55, radial: [3, 10], gravity: 9, drag: 1.3, size: [0.035, 0.1], stretch: 0.045, sprite: "streak", core: 0.6, grad: gr("#fffbe0", "#ffb02e", "#d8300c"), sizeCurve: VFX_CURVES.down, intensity: 4, ...hit }),
    b.particles({ name: "Rocks", emit: "burst", start: T0, dur: 0.1, count: 44, pos: [0, 0.2, 0], life: [0.9, 1.6], dir: [0, 1, 0], speed: [3, 8], spread: 50, radial: [1, 4.5], gravity: 9.5, drag: 0.5, size: [0.08, 0.22], sprite: "shard", soft: 0.01, spin: 9, shade: 0.45, additive: 0, grad: gr("#8a5a3a", "#4a2a1e", "#2a1c18"), alphaCurve: cv(0, 1, 0.85, 1, 1, 0), sizeCurve: VFX_CURVES.flat, intensity: 1.1, ...hit }),
  ]);
}

function buildPetalStorm(): VfxPresetDefinition {
  const b = createBuilder("petal_storm");
  const gust = b.path(
    "Gust",
    Array.from({ length: 15 }, (_, i): VfxVec3Tuple => {
      const a = i * 52 * D2R;
      const r = 1.7 - i * 0.06;
      return [Math.cos(a) * r, 0.25 + i * 0.21, Math.sin(a) * r];
    }),
  );
  const sak = gr("#ffffff", "#ffc2dd", "#ff7ab6", "#d6457f");
  const life = cv(0, 0, 0.12, 1, 0.85, 1, 1, 0);
  return finalizePreset("petal-storm", "Petal Storm", 4.0, ["#d6457f", "#ffb7d8", "#ffffff"], [gust], [
    b.mesh({ name: "Bloom ring", prim: "disc", start: 0, dur: 4, pos: [0, 0.03, 0], size: [2.2, 1, 2.2], noise: "waves", tile: [6, 1.5], scroll: [0.08, -0.25], contrast: 1.6, cut: 0.34, fill: 0, soft: 0.05, gradMap: "noise", grad: gr("#d6457f", "#ffb7d8", "#ffffff"), visCurve: life, fadeV0: 0.1, fadeV1: 0.5, intensity: 1.3 }),
    b.ribbon({ name: "Soft gust", pathId: gust.id, start: 0, dur: 3.7, travel: 0.72, tailDelay: 0.26, len: 0.5, pathEase: "inOut", width: 0.6, noise: "clouds", tile: [0.6, 6], scroll: [2, 0], contrast: 1.8, cut: 0.4, fill: 0, soft: 0.05, core: 0, edgeBoost: 0, gradMap: "noise", grad: gr("#ff7ab6", "#ffd6e8", "#ffffff"), sizeCurve: cv(0, 0, 0.2, 1, 1, 0), tailErode: 0.5, alpha: 0.6, intensity: 1.3 }),
    b.ribbon({ name: "Wind lines", pathId: gust.id, start: 0, dur: 3.7, travel: 0.72, tailDelay: 0.22, len: 0.45, pathEase: "inOut", width: 0.045, strands: 3, strandVar: 0.4, helixR: 0.28, helixTurns: 3, helixSpin: 2, noise: "none", cut: 0, fill: 1, core: 0.6, coreThr: 0.4, gradMap: "life", grad: gr("#ffffff", "#ffc2dd"), sizeCurve: cv(0, 0, 0.2, 1, 1, 0), tailErode: 0.3, alpha: 0.8, intensity: 1.8 }),
    b.particles({ name: "Petals", pathId: gust.id, emitMode: "along", motion: "path", pathTravel: 0.42, start: 0, dur: 4, loop: true, count: 280, life: [1.6, 2.8], shape: "ring", radius: 0.55, speed: [0, 0], orbit: 2, turbAmp: 0.25, turbFreq: 1.2, size: [0.06, 0.14], sprite: "crescent", soft: 0.02, spin: 4, shade: 0.25, hueVar: 0.03, additive: 0.15, grad: sak, alphaCurve: cv(0, 0, 0.15, 1, 0.8, 1, 1, 0), sizeCurve: cv(0, 0.6, 0.3, 1, 1, 0.8), intensity: 1.35 }),
    b.particles({ name: "Falling petals", start: 0, dur: 4, loop: true, count: 70, pos: [0, 3.6, 0], life: [2.2, 3.4], shape: "box", radius: 2.4, shapeScale: [1, 0.1, 1], dir: [0, -1, 0], speed: [0.3, 0.8], spread: 25, turbAmp: 0.45, turbFreq: 0.8, size: [0.05, 0.11], sprite: "crescent", soft: 0.02, spin: 3, additive: 0.15, grad: sak, alphaCurve: cv(0, 0, 0.15, 1, 0.8, 1, 1, 0), intensity: 1.3 }),
    b.particles({ name: "Glints", pathId: gust.id, emitMode: "along", start: 0, dur: 4, loop: true, count: 60, life: [0.6, 1.3], shape: "sphere", radius: 0.6, speed: [0, 0.3], size: [0.04, 0.1], sprite: "star", soft: 0.04, halo: 0.5, spin: 2, flicker: 0.3, grad: gr("#ffffff", "#ffd6e8"), sizeCurve: VFX_CURVES.bell, intensity: 2.6 }),
  ]);
}

function buildHolySmite(): VfxPresetDefinition {
  const b = createBuilder("holy_smite");
  const sky = b.path("Sky", [[0, 9, 0], [0, 0, 0]]);
  const holy = gr(0, "#b86404", 0.32, "#f5a614", 0.68, "#ffe248", 0.92, "#fff7c8", 1, "#ffffff");
  const T0 = 0.6;
  return finalizePreset("holy-smite", "Holy Smite", 2.8, ["#9a5204", "#f5b018", "#38bdf8"], [sky], [
    b.mesh({ name: "Judgement seal", prim: "disc", start: 0, dur: 2.7, pos: [0, 0.03, 0], size: [2.6, 1, 2.6], spin: 25, noise: "sigil", tile: [8, 1], scroll: [0, 0], cut: 0, fill: 0, soft: 0.07, core: 0.25, coreThr: 0.8, gradMap: "life", grad: gr("#b85a04", "#f5a814", "#ffe47a"), sizeCurve: cv(0, 0.3, 0.15, 1, 1, 1), visCurve: cv(0, 0, 0.12, 1, 0.85, 1, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 2.2 }),
    b.ribbon({ name: "Descending ray", pathId: sky.id, start: 0.32, dur: 0.3, mode: "travel", travel: 1, tailDelay: 0.4, pathEase: "in", width: 0.12, noise: "none", cut: 0, fill: 1, core: 0.85, coreThr: 0.5, daylightRole: "core", gradMap: "life", grad: gr("#fff8d6", "#ffbe28", "#b85206"), sizeCurve: cv(0, 0, 0.15, 1, 1, 0.1), intensity: 3.2 }),
    b.screen({ name: "Flash", start: T0, dur: 0.4, flashColor: "#fff3c4", flashAmt: 0.26, shakeAmp: 0.12, shakeFreq: 9 }),
    b.mesh({ name: "Light pillar", prim: "cylinder", taper: 1.08, start: T0, dur: 1.4, size: [1.34, 8.6, 1.34], noise: "clouds", tile: [5, 0.09], scroll: [0.08, -1.6], contrast: 1.2, distort: 0.14, tile2: [3, 0.08], scroll2: [-0.05, -0.9], cut: 0.06, fill: 0.44, soft: 0.28, edgeBoost: 0.2, core: 0.35, coreThr: 0.72, fresnel: -1.0, fresPow: 1.45, daylightRole: "shell", alpha: 0.92, gradMap: "noise", grad: gr(0, "#b85604", 0.32, "#eb8e08", 0.68, "#ffd22e", 0.92, "#fff3b0", 1, "#ffffff"), sizeCurve: cv(0, 0.25, 0.08, 1, 0.7, 1, 1, 0.9), visCurve: cv(0, 1, 0.6, 1, 1, 0), fadeV0: 0, fadeV1: 0.32, intensity: 1.65, additive: 0.78 }),
    b.mesh({ name: "Inner beam", prim: "cylinder", taper: 1.02, start: T0, dur: 1.15, size: [0.82, 8.6, 0.82], noise: "clouds", tile: [3, 0.07], scroll: [-0.06, -2.1], contrast: 1.05, cut: 0.08, fill: 0.66, soft: 0.36, core: 0.75, coreThr: 0.56, fresnel: -1.0, fresPow: 1.15, daylightRole: "shell", alpha: 0.92, gradMap: "noise", grad: gr(0, "#e88a08", 0.38, "#ffcf28", 0.76, "#fff5b8", 1, "#ffffff"), sizeCurve: cv(0, 0.3, 0.08, 1, 0.75, 1, 1, 0.6), visCurve: cv(0, 1, 0.7, 1, 1, 0), fadeV0: 0, fadeV1: 0.3, intensity: 2.2, additive: 0.92 }),
    b.mesh({ name: "Ground burst", prim: "ring", inner: 0.76, start: T0, dur: 0.75, pos: [0, 0.05, 0], size: [5.4, 1, 5.4], tile: [16, 1], scroll: [0, 1.2], cut: 0.22, fill: 0.4, core: 0.45, coreThr: 0.72, edgeBoost: 0.9, grad: holy, sizeCurve: cv(0, 0.05, 0.25, 0.7, 1, 1), visCurve: cv(0, 1, 0.3, 0.9, 1, 0), intensity: 2.3 }),
    b.mesh({ name: "Halo low", prim: "ring", inner: 0.84, start: T0 + 0.08, dur: 0.75, pos: [0, 1.4, 0], size: [2.3, 1, 2.3], noise: "none", cut: 0, fill: 1, core: 0.5, coreThr: 0.6, gradMap: "life", grad: gr("#0b4db8", "#22b8f5", "#ffe878"), sizeCurve: cv(0, 0.2, 0.35, 0.85, 1, 1), visCurve: cv(0, 1, 0.4, 0.9, 1, 0), fadeV0: 0.35, fadeV1: 0.35, intensity: 2.3 }),
    b.mesh({ name: "Halo high", prim: "ring", inner: 0.84, start: T0 + 0.2, dur: 0.75, pos: [0, 3.2, 0], size: [1.85, 1, 1.85], noise: "none", cut: 0, fill: 1, core: 0.5, coreThr: 0.6, gradMap: "life", grad: gr("#0b4db8", "#22b8f5", "#ffe878"), sizeCurve: cv(0, 0.2, 0.35, 0.85, 1, 1), visCurve: cv(0, 1, 0.4, 0.9, 1, 0), fadeV0: 0.35, fadeV1: 0.35, intensity: 2.3 }),
    b.particles({ name: "Ground sparks", emit: "burst", start: T0, dur: 0.1, count: 150, pos: [0, 0.15, 0], life: [0.4, 1], dir: [0, 1, 0], speed: [1, 5], spread: 65, radial: [2, 6], gravity: 6, drag: 1.8, size: [0.035, 0.085], stretch: 0.045, sprite: "streak", core: 0.55, grad: gr("#fff8c8", "#ffc420", "#b84e04"), sizeCurve: VFX_CURVES.down, intensity: 3.4 }),
    b.particles({ name: "Blessing", start: T0 + 0.05, dur: 1.3, count: 130, life: [0.7, 1.4], shape: "ring", radius: 1.15, dir: [0, 1, 0], speed: [1, 3.2], spread: 8, orbit: 1.2, size: [0.055, 0.14], sprite: "star", soft: 0.04, halo: 0.45, spin: 2, flicker: 0.25, grad: gr("#fff8d0", "#ffd038", "#c86408"), sizeCurve: VFX_CURVES.bell, intensity: 2.8 }),
    b.particles({ name: "Crosses", start: T0 + 0.1, dur: 1.1, count: 26, life: [0.8, 1.4], shape: "ring", radius: 0.9, dir: [0, 1, 0], speed: [0.8, 1.8], spread: 5, size: [0.11, 0.21], sprite: "cross", soft: 0.02, halo: 0.35, rotRand: 0, grad: gr("#fff6c0", "#ffb820"), sizeCurve: VFX_CURVES.bell, intensity: 2.4 }),
  ]);
}

function buildHexBarrier(): VfxPresetDefinition {
  const b = createBuilder("hex_barrier");
  const lift = b.path("Lift", [[0, 0.08, 0], [0, 1.75, 0]]);
  const sh = gr("#061e6b", "#0ea5e9", "#7de8ff", "#e8fbff");
  const life = cv(0, 0, 0.1, 1, 0.88, 1, 1, 0);
  const hitP: [number, number, number] = [0.95, 1.15, 1.2];
  const scan = (st: number) =>
    b.mesh({ name: "Scan ring", prim: "torus", inner: 0.032, pathId: lift.id, start: st, dur: 1.5, pathEase: "linear", size: [1.74, 1.74, 1.74], noise: "none", cut: 0, fill: 1, core: 0.7, coreThr: 0.5, daylightRole: "core", gradMap: "life", grad: gr("#e8fbff", "#38bdf8", "#0740a8"), sizeCurve: cv(0, 1, 0.5, 0.87, 0.8, 0.6, 1, 0.12), visCurve: cv(0, 0, 0.1, 1, 0.9, 1, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 2.4 });
  const hit = (st: number): VfxLayerSpec[] => [
    b.mesh({ name: "Hit ripple", prim: "ring", inner: 0.76, facing: "camera", start: st, dur: 0.5, pos: hitP, size: [1.1, 1, 1.1], noise: "none", cut: 0, fill: 1, core: 0.6, coreThr: 0.55, gradMap: "life", grad: gr("#e8fbff", "#38bdf8", "#0b3a8a"), sizeCurve: cv(0, 0.1, 0.35, 0.8, 1, 1), visCurve: cv(0, 1, 0.4, 0.9, 1, 0), fadeV0: 0.35, fadeV1: 0.35, intensity: 2.6 }),
    b.particles({ name: "Hit sparks", emit: "burst", start: st, dur: 0.1, count: 60, pos: hitP, life: [0.25, 0.6], speed: [0, 0], radial: [1.5, 5], drag: 3.5, size: [0.035, 0.075], stretch: 0.04, sprite: "streak", core: 0.55, grad: gr("#e8fbff", "#38bdf8", "#0b3a8a"), sizeCurve: VFX_CURVES.down, intensity: 3.2 }),
  ];
  return finalizePreset("hex-barrier", "Hex Barrier", 3.4, ["#061e6b", "#0ea5e9", "#bff3ff"], [lift], [
    b.mesh({ name: "Base seal", prim: "disc", start: 0, dur: 3.4, pos: [0, 0.03, 0], size: [1.98, 1, 1.98], noise: "sigil", tile: [6, 1], scroll: [0.06, 0], cut: 0, fill: 0, soft: 0.07, gradMap: "life", grad: gr("#0d47b8", "#38bdf8", "#a8efff"), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 1.9 }),
    b.mesh({ name: "Shell glow", prim: "dome", start: 0, dur: 3.4, size: [1.76, 1.96, 1.76], noise: "none", cut: 0, fill: 1, soft: 0.22, fresnel: 0.92, fresPow: 2.2, daylightRole: "shell", alpha: 0.62, gradMap: "life", grad: gr("#082b88", "#0ea5e9"), sizeCurve: cv(0, 0, 0.12, 1.04, 0.2, 1, 1, 1), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 1.05 }),
    b.mesh({ name: "Hex shell", prim: "dome", start: 0, dur: 3.4, size: [1.74, 1.94, 1.74], spin: 12, noise: "hex", tile: [16, 4.5], scroll: [0, 0.1], contrast: 1.5, cut: 0.18, fill: 0, soft: 0.014, edgeBoost: 1.1, core: 0.45, coreThr: 0.76, fresnel: 0.35, fresPow: 1.3, gradMap: "noise", grad: sh, sizeCurve: cv(0, 0, 0.12, 1.04, 0.2, 1, 1, 1), visCurve: life, fadeV0: 0.02, fadeV1: 0.06, intensity: 1.9, additive: 0.55 }),
    b.mesh({ name: "Base ring", prim: "ring", inner: 0.9, start: 0, dur: 3.4, pos: [0, 0.05, 0], size: [1.82, 1, 1.82], noise: "none", cut: 0, fill: 1, core: 0.55, coreThr: 0.55, gradMap: "life", grad: gr("#0b3a8a", "#38bdf8", "#e8fbff"), sizeCurve: cv(0, 0, 0.12, 1.04, 0.2, 1, 1, 1), visCurve: life, fadeV0: 0.35, fadeV1: 0.35, intensity: 2.3 }),
    scan(0.15),
    scan(1.75),
    b.particles({ name: "Shell motes", start: 0, dur: 3.4, loop: true, count: 120, life: [0.8, 1.6], shape: "sphere", radius: 1.78, thickness: 0, shapeScale: [1, 1.1, 1], speed: [0, 0], orbit: 0.7, size: [0.03, 0.065], sprite: "diamond", halo: 0.35, flicker: 0.5, grad: gr("#e8fbff", "#38bdf8", "#0b3a8a"), sizeCurve: VFX_CURVES.bell, intensity: 2.8 }),
    ...hit(1),
    ...hit(2.2),
  ]);
}

function buildToxicCloud(): VfxPresetDefinition {
  const b = createBuilder("toxic_cloud");
  const life = cv(0, 0, 0.12, 1, 0.85, 1, 1, 0);
  return finalizePreset("toxic-cloud", "Toxic Cloud", 3.6, ["#123d14", "#6fd62f", "#eaff8a"], [], [
    b.mesh({ name: "Puddle", prim: "disc", start: 0, dur: 3.6, pos: [0, 0.03, 0], size: [2, 1, 2], noise: "waves", tile: [6, 2], scroll: [0.05, -0.25], contrast: 1.6, distort: 0.4, cut: 0.28, fill: 0.15, soft: 0.02, bands: 4, edgeBoost: 0.6, additive: 0.5, gradMap: "noise", grad: gr("#123d14", "#4fae2a", "#b8f24a"), sizeCurve: cv(0, 0.3, 0.15, 1, 1, 1), visCurve: life, fadeV0: 0, fadeV1: 0.3, intensity: 1.5 }),
    b.mesh({ name: "Warning ring", prim: "ring", inner: 0.93, start: 0, dur: 3.6, pos: [0, 0.05, 0], size: [2.15, 1, 2.15], spin: -30, noise: "dots", tile: [24, 1], scroll: [0, 0], contrast: 1.2, cut: 0.2, fill: 0.2, core: 0.4, gradMap: "life", grad: gr("#eaff8a", "#8ae234"), visCurve: life, fadeV0: 0.2, fadeV1: 0.2, intensity: 2.2 }),
    b.mesh({ name: "Fume column", prim: "cylinder", taper: 1.5, start: 0.1, dur: 3.4, size: [1.1, 2.6, 1.1], noise: "clouds", tile: [5, 1], scroll: [0.15, 0.55], contrast: 1.2, distort: 0.6, cut: 0.4, fill: 0, soft: 0.08, additive: 0.7, gradMap: "noise", grad: gr("#1d5a22", "#6fd62f", "#eaff8a"), visCurve: life, fadeV0: 0.05, fadeV1: 0.9, twist: 0.6, intensity: 0.9 }),
    b.particles({ name: "Gas", start: 0, dur: 3.6, loop: true, count: 42, pos: [0, 0.5, 0], life: [1.6, 2.6], shape: "ring", radius: 1.2, dir: [0, 1, 0], speed: [0.15, 0.55], spread: 40, radial: [0.1, 0.5], turbAmp: 0.2, size: [0.45, 0.9], sprite: "smoke", soft: 0.02, dissolve: 0.9, shade: 0.42, additive: 0.1, grad: gr("#b8f24a", "#4fae2a", "#1d5a22"), alphaCurve: cv(0, 0, 0.2, 0.85, 0.7, 0.7, 1, 0), sizeCurve: cv(0, 0.4, 0.5, 1, 1, 1), intensity: 1.1 }),
    b.particles({ name: "Bubbles", start: 0, dur: 3.6, loop: true, count: 54, pos: [0, 0.1, 0], life: [0.8, 1.7], shape: "ring", radius: 1.3, dir: [0, 1, 0], speed: [0.5, 1.4], spread: 10, turbAmp: 0.15, size: [0.06, 0.17], sprite: "ring", soft: 0.03, rotRand: 0, grad: gr("#eaff8a", "#8ae234"), alphaCurve: cv(0, 0, 0.15, 1, 0.9, 1, 1, 0), sizeCurve: cv(0, 0.3, 0.85, 1, 1, 1.0), intensity: 2.1 }),
    b.particles({ name: "Spores", start: 0, dur: 3.6, loop: true, count: 110, pos: [0, 0.4, 0], life: [1.2, 2.2], shape: "sphere", radius: 1.5, shapeScale: [1, 0.6, 1], dir: [0, 1, 0], speed: [0.1, 0.6], spread: 60, orbit: 0.5, turbAmp: 0.3, size: [0.02, 0.055], sprite: "glow", soft: 0.3, flicker: 0.3, grad: gr("#ffffff", "#eaff8a", "#6fd62f"), sizeCurve: VFX_CURVES.bell, intensity: 3 }),
  ]);
}

function buildTripleSlash(): VfxPresetDefinition {
  const b = createBuilder("triple_slash");
  const red = gr(0, "#6e0218", 0.3, "#d81232", 0.62, "#ff5538", 0.84, "#ffb878", 1, "#fff8eb");
  const makeArc = (name: string, tilt: number, flip: number, radius: number, yCenter: number, zOffset: number) =>
    b.path(
      name,
      [-104, -69, -35, 0, 35, 69, 104].map((a): VfxVec3Tuple => {
        const x = Math.sin(a * D2R) * radius * flip;
        const z = Math.cos(a * D2R) * (radius * 0.88) - 0.35 + zOffset;
        return [x * Math.cos(tilt * D2R), yCenter + x * Math.sin(tilt * D2R), z];
      }),
    );
  const arcs = [
    makeArc("Cut 1", -42, 1, 2.05, 1.72, -0.15),
    makeArc("Cut 2", 42, -1, 2.05, 1.58, 0.12),
    makeArc("Cut 3", 0, 1, 2.26, 0.82, 0.42),
  ];
  const starts = [0.08, 0.24, 0.44];
  const layers: VfxLayerSpec[] = [];
  arcs.forEach((a, i) => {
    const big = i === 2;
    const sw = { pathId: a.id, start: starts[i]!, pathEase: "cubicOut" as const };
    layers.push(
      b.ribbon({ name: `Blade ${i + 1}`, dur: big ? 1.02 : 0.96, travel: 0.24, tailDelay: 0.72, width: big ? 1.24 : 0.96, face: "flat", noise: "clouds", tile: [1.8, 3.0], scroll: [2.4, 0], contrast: 1.8, distort: 0.3, tile2: [1.2, 2.0], scroll2: [0.9, 0], cut: 0.16, fill: 0.48, soft: 0.045, edgeBoost: 0.85, core: 0.72, coreThr: 0.68, alpha: 0.86, grad: red, sizeCurve: cv(0, 0, 0.26, 1, 0.72, 0.68, 1, 0), visCurve: cv(0, 1, 0.58, 1, 1, 0), tailErode: 0.58, bias: 0.52, edgePow: 1.75, intensity: 2.25, additive: 0.85, ...sw }),
      b.ribbon({ name: `Edge ${i + 1}`, dur: big ? 0.86 : 0.8, travel: 0.28, tailDelay: 0.62, width: big ? 0.16 : 0.12, face: "flat", noise: "none", cut: 0, fill: 1, soft: 0.03, core: 0.92, coreThr: 0.44, daylightRole: "core", gradMap: "life", grad: gr("#fff7eb", "#ff8458", "#c8102e"), sizeCurve: cv(0, 0, 0.24, 1, 1, 0), visCurve: cv(0, 1, 0.58, 1, 1, 0), tailErode: 0.15, intensity: 3.4, ...sw }),
      b.particles({ name: `Sparks ${i + 1}`, dur: 0.22, count: big ? 240 : 150, alignPath: true, life: [0.25, 0.6], dir: [0, 1, 0], speed: [2, 7], spread: 38, radial: [0, 0.6], drag: 3.2, gravity: 1.5, size: [0.035, 0.08], stretch: 0.05, sprite: "streak", core: 0.6, grad: gr("#fff4e4", "#ff6248", "#a80820"), sizeCurve: VFX_CURVES.down, intensity: 3.5, ...sw }),
      b.screen({ name: `Hit ${i + 1}`, start: starts[i]!, dur: 0.2, flashColor: "#ffd0d0", flashAmt: big ? 0.14 : 0.07, shakeAmp: big ? 0.11 : 0.06, shakeFreq: 10 }),
    );
  });
  layers.push(
    b.mesh({ name: "Finisher burst", prim: "spikes", inner: 0.04, spikes: 28, seed: 2, start: 0.64, dur: 0.38, pos: [0, 1.05, 1.3], size: [1.8, 1.8, 1.8], noise: "none", cut: 0, fill: 1, core: 0.55, coreThr: 0.58, gradMap: "v", grad: gr("#fff2d6", "#ff5a3c", "#9e0820"), sizeCurve: cv(0, 0.1, 0.3, 1, 1, 1.1), visCurve: cv(0, 1, 0.35, 1, 1, 0), fadeV0: 0.12, fadeV1: 0.55, intensity: 2.8 }),
    b.particles({ name: "Glints", emit: "burst", burstSpread: 0.2, start: 0.58, dur: 0.3, count: 40, pos: [0, 1.15, 0.95], life: [0.35, 0.85], shape: "sphere", radius: 1.6, shapeScale: [1, 0.6, 0.4], speed: [0, 0], radial: [0.2, 1], drag: 2, size: [0.08, 0.22], sprite: "star", soft: 0.03, halo: 0.45, spin: 3, flicker: 0.3, grad: gr("#fff2e8", "#ff6870", "#c80828"), sizeCurve: VFX_CURVES.bell, intensity: 3.2 }),
  );
  return finalizePreset("triple-slash", "Triple Slash", 1.9, ["#6e0218", "#e8283a", "#ffd8b8"], arcs, layers);
}

function buildLevelUp(): VfxPresetDefinition {
  const b = createBuilder("level_up");
  const rise = b.path("Rise", [[0, 0.1, 0], [0, 2.7, 0]]);
  const gold = gr(0, "#b8700a", 0.45, "#ffc23d", 0.8, "#fff1b8", 1, "#ffffff");
  const top: [number, number, number] = [0, 2.5, 0];
  const T0 = 1.05;
  const ring = (i: number, st: number) =>
    b.mesh({ name: `Rising ring ${i}`, prim: "ring", inner: 0.88, pathId: rise.id, start: st, dur: 1, pathEase: "out", size: [1.25, 1, 1.25], noise: "none", cut: 0, fill: 1, core: 0.6, coreThr: 0.4, gradMap: "life", grad: gr("#ffffff", "#ffd34d"), sizeCurve: cv(0, 0.7, 0.4, 1, 1, 0.5), visCurve: cv(0, 0, 0.15, 1, 0.75, 1, 1, 0), fadeV0: 0.4, fadeV1: 0.4, intensity: 2.6 });
  return finalizePreset("level-up", "Level Up", 2.8, ["#8a5a06", "#ffd34d", "#ffffff"], [rise], [
    b.mesh({ name: "Seal", prim: "disc", start: 0, dur: 2.6, pos: [0, 0.03, 0], size: [1.7, 1, 1.7], spin: 40, noise: "sigil", tile: [5, 1], scroll: [0, 0], cut: 0, fill: 0, soft: 0.08, gradMap: "life", grad: gr("#fff1b8", "#ffc23d"), sizeCurve: cv(0, 0.3, 0.15, 1, 1, 1), visCurve: cv(0, 0, 0.1, 1, 0.8, 1, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 2.2 }),
    b.mesh({ name: "Light column", prim: "cylinder", taper: 1.05, start: 0, dur: 2.2, size: [1.1, 3.1, 1.1], noise: "streaks", tile: [12, 0.4], scroll: [0.1, 1.6], contrast: 1.5, cut: 0.14, fill: 0.15, soft: 0.15, gradMap: "noise", grad: gold, visCurve: cv(0, 0, 0.15, 1, 0.7, 1, 1, 0), fadeV0: 0.02, fadeV1: 0.9, intensity: 1.2 }),
    ring(1, 0),
    ring(2, 0.22),
    ring(3, 0.44),
    b.particles({ name: "Rising sparkles", start: 0, dur: 1.3, count: 110, life: [0.7, 1.3], shape: "ring", radius: 1.05, dir: [0, 1, 0], speed: [1.2, 3], spread: 6, orbit: 2, size: [0.04, 0.1], sprite: "star", soft: 0.04, halo: 0.5, spin: 2, grad: gr("#ffffff", "#fff1b8", "#ffc23d"), sizeCurve: VFX_CURVES.bell, intensity: 3 }),
    b.screen({ name: "Pop", start: T0, dur: 0.3, flashColor: "#fff3c4", flashAmt: 0.12, shakeAmp: 0.04, shakeFreq: 10 }),
    b.mesh({ name: "Pop ring", prim: "ring", inner: 0.8, facing: "camera", start: T0, dur: 0.55, pos: top, size: [2.3, 1, 2.3], tile: [12, 1], scroll: [0, 1], cut: 0.2, fill: 0.45, core: 0.6, grad: gold, sizeCurve: cv(0, 0.05, 0.3, 0.8, 1, 1), visCurve: cv(0, 1, 0.3, 0.9, 1, 0), intensity: 2.8 }),
    b.mesh({ name: "Pop rays", prim: "spikes", inner: 0.14, spikes: 26, seed: 6, start: T0, dur: 0.4, pos: top, size: [2, 2, 2], noise: "none", cut: 0, fill: 1, core: 0.8, coreThr: 0.2, gradMap: "v", grad: gr("#ffffff", "#ffd34d", "#ff9a1f"), sizeCurve: cv(0, 0.1, 0.3, 1, 1, 1.1), visCurve: cv(0, 1, 0.35, 1, 1, 0), fadeV0: 0, fadeV1: 0.6, intensity: 3.2 }),
    b.particles({ name: "Star burst", emit: "burst", start: T0, dur: 0.1, count: 44, pos: top, life: [0.6, 1.2], speed: [0, 0], radial: [2, 5.5], drag: 3, gravity: 1, size: [0.1, 0.28], sprite: "star", soft: 0.03, halo: 0.5, spin: 4, grad: gr("#ffffff", "#fff1b8", "#ffc23d"), sizeCurve: cv(0, 0.3, 0.2, 1, 1, 0), intensity: 3.2 }),
    b.particles({ name: "Confetti", emit: "burst", burstSpread: 0.08, start: T0, dur: 0.1, count: 150, pos: top, life: [1, 1.7], dir: [0, 1, 0], speed: [1.5, 5], spread: 55, radial: [0.5, 2.6], gravity: 4.5, drag: 1.6, turbAmp: 0.2, size: [0.04, 0.09], sprite: "square", soft: 0.01, spin: 9, hueVar: 0.5, additive: 0.1, grad: gr("#ff4d7e", "#ff4d7e"), alphaCurve: cv(0, 1, 0.8, 1, 1, 0), sizeCurve: VFX_CURVES.flat, intensity: 1.5 }),
  ]);
}

function buildBlackHole(): VfxPresetDefinition {
  const b = createBuilder("black_hole");
  const c: [number, number, number] = [0, 1.6, 0];
  const tilt: [number, number, number] = [16, 0, 9];
  const life = cv(0, 0, 0.12, 1, 0.86, 1, 1, 0);
  const acc = gr(0, "#3a0a00", 0.35, "#d84a0c", 0.7, "#ffb02e", 1, "#fff3c4");
  const jet = (name: string, rot: [number, number, number]) =>
    b.mesh({ name, prim: "cylinder", taper: 0.15, start: 0.2, dur: 3.6, pos: c, rot, size: [0.11, 2.5, 0.11], noise: "streaks", tile: [4, 0.5], scroll: [0, 3], contrast: 1.4, cut: 0.1, fill: 0.5, soft: 0.1, core: 0.8, coreThr: 0.5, gradMap: "noise", grad: gr("#2f4bff", "#8fc8ff", "#ffffff"), visCurve: life, fadeV0: 0.1, fadeV1: 0.7, intensity: 2.2 });
  return finalizePreset("black-hole", "Black Hole", 4.0, ["#000000", "#d84a0c", "#fff3c4"], [], [
    b.mesh({ name: "Event horizon", prim: "sphere", start: 0, dur: 4, pos: c, size: [0.34, 0.34, 0.34], noise: "none", cut: 0, fill: 1, soft: 0.005, core: 0, edgeBoost: 0, additive: 0, alpha: 1, depthWrite: true, gradMap: "life", grad: gr("#040308", "#040308"), sizeCurve: cv(0, 0, 0.15, 1, 0.86, 1, 1, 0), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 1 }),
    b.mesh({ name: "Lensing halo", prim: "sphere", start: 0, dur: 4, pos: c, size: [1.3, 1.3, 1.3], noise: "none", cut: 0, fill: 1, soft: 0.3, fresnel: 0.97, fresPow: 3.5, daylightRole: "shell", gradMap: "life", grad: gr("#ff8a1f", "#ffb02e"), visCurve: life, fadeV0: 0, fadeV1: 0, intensity: 0.5 }),
    jet("Jet up", tilt),
    jet("Jet down", [tilt[0] + 180, 0, -tilt[2]]),
    b.mesh({ name: "Accretion disc", prim: "disc", start: 0, dur: 4, pos: c, rot: tilt, size: [2.5, 1, 2.5], noise: "flames", tile: [4, 1.2], scroll: [0.55, -0.45], contrast: 1.5, distort: 0.5, tile2: [3, 1], scroll2: [-0.2, -0.3], skew: 3, cut: 0.24, fill: 0.05, soft: 0.03, bands: 5, edgeBoost: 0.6, grad: acc, sizeCurve: cv(0, 0, 0.15, 1, 0.86, 1, 1, 0), visCurve: life, fadeV0: 0.32, fadeV1: 0.2, intensity: 2.1, additive: 0.85 }),
    b.particles({ name: "Infall", start: 0, dur: 4, loop: true, count: 280, pos: c, rot: tilt, life: [0.8, 1.6], shape: "ring", radius: 2.8, thickness: 0.3, speed: [0, 0], orbit: 3.6, converge: 0.93, size: [0.03, 0.085], stretch: 0.035, sprite: "streak", core: 0.5, grad: gr("#d84a0c", "#ffb02e", "#ffffff"), alphaCurve: cv(0, 0, 0.2, 1, 1, 1), sizeCurve: cv(0, 0.4, 0.5, 1, 1, 0.2), intensity: 3.2 }),
    b.mesh({ name: "Photon ring", prim: "ring", inner: 0.84, facing: "camera", start: 0, dur: 4, pos: c, size: [0.43, 1, 0.43], noise: "none", cut: 0, fill: 1, soft: 0.1, core: 0.9, coreThr: 0.3, gradMap: "life", grad: gr("#fff3c4", "#ffb02e"), sizeCurve: cv(0, 0, 0.15, 1, 0.86, 1, 1, 0), visCurve: life, fadeV0: 0.45, fadeV1: 0.45, intensity: 3.2 }),
  ]);
}

function buildDashTrail(): VfxPresetDefinition {
  const b = createBuilder("dash_trail");
  const dash = b.path("Dash", [[-3.6, 1, 0.4], [0, 1, 0], [3.4, 1, -0.3]]);
  const aq = gr(0, "#05226e", 0.35, "#0088c8", 0.72, "#22e6dc", 1, "#e8fffd");
  const sw = { pathId: dash.id, start: 0.15, pathEase: "expoOut" as const };
  const edge = (y: number) =>
    b.ribbon({ name: y > 0 ? "Top edge" : "Low edge", dur: 0.8, travel: 0.3, tailDelay: 0.28, pos: [0, y, 0], width: 0.11, noise: "none", cut: 0, fill: 1, soft: 0.045, core: 0.65, coreThr: 0.56, daylightRole: "core", gradMap: "life", grad: gr("#d4fffb", "#18c8dc", "#073c96"), sizeCurve: cv(0, 0, 0.16, 1, 1, 0), tailErode: 0.22, edgePow: 1.8, intensity: 2.6, ...sw });
  return finalizePreset("dash-trail", "Dash Trail", 1.7, ["#05226e", "#14c8d8", "#d8fffc"], [dash], [
    b.particles({ name: "Dust kick", emit: "burst", burstSpread: 0.08, start: 0.15, dur: 0.1, count: 16, pos: [-3.5, 0.25, 0.4], life: [0.7, 1.2], shape: "ring", radius: 0.4, dir: [-1, 0.4, 0], speed: [0.5, 2], spread: 40, radial: [0.3, 1.2], drag: 2.5, size: [0.35, 0.7], sprite: "smoke", soft: 0.02, dissolve: 1, shade: 0.4, additive: 0, grad: gr("#c9d6e0", "#6a7a8a", "#2a3038"), alphaCurve: cv(0, 0.9, 0.6, 0.7, 1, 0), sizeCurve: cv(0, 0.3, 0.3, 1, 1, 1), intensity: 1 }),
    b.ribbon({ name: "Afterimage", dur: 0.95, travel: 0.24, tailDelay: 0.36, width: 1.48, face: "camera", noise: "clouds", tile: [2.2, 1.5], scroll: [3.4, 0], contrast: 1.55, distort: 0.18, tile2: [1.5, 1.2], scroll2: [1.4, 0], cut: 0.22, fill: 0.36, soft: 0.065, edgeBoost: 0.55, core: 0.48, coreThr: 0.72, alpha: 0.88, gradMap: "noise", grad: aq, sizeCurve: cv(0, 0, 0.16, 1, 0.64, 0.74, 1, 0), visCurve: cv(0, 1, 0.5, 1, 1, 0), tailErode: 0.55, edgePow: 2.1, intensity: 2.1, ...sw }),
    b.ribbon({ name: "Core streak", dur: 0.8, travel: 0.28, tailDelay: 0.3, width: 0.32, noise: "none", cut: 0, fill: 1, soft: 0.05, core: 0.82, coreThr: 0.5, daylightRole: "core", gradMap: "life", grad: gr("#e4fffd", "#18d4d8", "#074099"), sizeCurve: cv(0, 0, 0.14, 1, 0.55, 0.65, 1, 0), tailErode: 0.2, edgePow: 1.8, intensity: 3.0, ...sw }),
    edge(0.62),
    edge(-0.62),
    b.mesh({ name: "Launch ring", prim: "ring", inner: 0.66, alignPath: true, pathId: dash.id, pathFrom: 0.03, pathTo: 0.03, start: 0.15, dur: 0.45, size: [2.05, 1, 2.05], tile: [12, 1], scroll: [0, 1.4], cut: 0.16, fill: 0.55, soft: 0.06, core: 0.48, coreThr: 0.7, alpha: 0.9, grad: aq, sizeCurve: cv(0, 0.1, 0.3, 0.8, 1, 1), visCurve: cv(0, 1, 0.3, 1, 1, 0), fadeV0: 0.24, fadeV1: 0.34, intensity: 2.4 }),
    b.mesh({ name: "Mid ring", prim: "ring", inner: 0.72, alignPath: true, pathId: dash.id, pathFrom: 0.45, pathTo: 0.45, start: 0.2, dur: 0.45, size: [1.58, 1, 1.58], noise: "none", cut: 0, fill: 1, soft: 0.09, core: 0.55, coreThr: 0.58, alpha: 0.88, daylightRole: "core", gradMap: "life", grad: gr("#0842a8", "#18d4e0", "#e4fffd"), sizeCurve: cv(0, 0.1, 0.3, 0.8, 1, 1), visCurve: cv(0, 1, 0.3, 1, 1, 0), fadeV0: 0.32, fadeV1: 0.32, intensity: 2.3 }),
    b.particles({ name: "Speed sparks", dur: 0.3, count: 200, alignPath: true, life: [0.25, 0.6], dir: [0, -1, 0], speed: [1, 5], spread: 25, radial: [0.2, 1.4], drag: 3, size: [0.035, 0.075], stretch: 0.05, sprite: "streak", core: 0.55, grad: gr("#d8fffc", "#18d4d8", "#0740a8"), sizeCurve: VFX_CURVES.down, intensity: 3.2, ...sw }),
    b.screen({ name: "Kick", start: 0.15, dur: 0.2, flashColor: "#cffff8", flashAmt: 0.06, shakeAmp: 0.07, shakeFreq: 11 }),
    b.mesh({ name: "Arrival burst", prim: "spikes", inner: 0.1, spikes: 22, seed: 3, pathId: dash.id, pathFrom: 1, pathTo: 1, start: 0.4, dur: 0.35, size: [1.55, 1.55, 1.55], noise: "none", cut: 0, fill: 1, core: 0.55, coreThr: 0.58, gradMap: "v", grad: gr("#d8fffc", "#18d4d8", "#0740a8"), sizeCurve: cv(0, 0.1, 0.3, 1, 1, 1.1), visCurve: cv(0, 1, 0.35, 1, 1, 0), fadeV0: 0.1, fadeV1: 0.55, intensity: 2.8 }),
    b.particles({ name: "Arrival glints", pathId: dash.id, pathFrom: 1, pathTo: 1, emit: "burst", burstSpread: 0.1, start: 0.42, dur: 0.1, count: 22, life: [0.4, 0.9], speed: [0, 0], radial: [0.4, 1.6], drag: 2, size: [0.08, 0.2], sprite: "star", soft: 0.03, halo: 0.45, spin: 3, flicker: 0.3, grad: gr("#e8fffd", "#22e6dc", "#0740a8"), sizeCurve: VFX_CURVES.bell, intensity: 3.0 }),
  ]);
}

function buildTidalGeyser(): VfxPresetDefinition {
  const b = createBuilder("tidal_geyser");
  const wa = gr(0, "#0b3a8a", 0.4, "#1fa3d8", 0.75, "#9ff3ff", 1, "#ffffff");
  const ripple = (i: number, st: number) =>
    b.mesh({ name: `Ripple ${i}`, prim: "ring", inner: 0.9, start: st, dur: 0.9, pos: [0, 0.05, 0], size: [4, 1, 4], noise: "none", cut: 0, fill: 1, core: 0.5, coreThr: 0.5, gradMap: "life", grad: gr("#ffffff", "#59c8ff"), sizeCurve: cv(0, 0.1, 0.4, 0.75, 1, 1), visCurve: cv(0, 1, 0.3, 0.8, 1, 0), fadeV0: 0.45, fadeV1: 0.45, intensity: 2 });
  return finalizePreset("tidal-geyser", "Tidal Geyser", 3.2, ["#0b3a8a", "#1fa3d8", "#dffbff"], [], [
    b.mesh({ name: "Pool", prim: "disc", start: 0, dur: 3.2, pos: [0, 0.03, 0], size: [2.3, 1, 2.3], noise: "waves", tile: [6, 2.5], scroll: [0.06, -0.5], contrast: 1.7, distort: 0.3, cut: 0.3, fill: 0.1, soft: 0.02, bands: 4, additive: 0.6, gradMap: "noise", grad: wa, sizeCurve: cv(0, 0.3, 0.12, 1, 1, 1), visCurve: cv(0, 0, 0.08, 1, 0.82, 1, 1, 0), fadeV0: 0, fadeV1: 0.35, intensity: 1.5 }),
    ripple(1, 0.2),
    ripple(2, 0.6),
    ripple(3, 1.2),
    b.mesh({ name: "Water column", prim: "cylinder", taper: 0.7, start: 0.2, dur: 2.7, size: [0.75, 4.3, 0.75], noise: "waves", tile: [4, 1.5], scroll: [0.3, 2.4], contrast: 1.6, distort: 0.45, tile2: [3, 1], scroll2: [0, 1.6], cut: 0.28, fill: 0.16, soft: 0.025, bands: 4, edgeBoost: 0.6, core: 0.45, coreThr: 0.8, twist: 0.8, wobble: 0.1, wobTile: 3, wobSpeed: 2, additive: 0.5, gradMap: "noise", grad: wa, sizeCurve: cv(0, 0.12, 0.18, 1, 0.75, 1, 1, 0.25), visCurve: cv(0, 1, 0.72, 1, 1, 0), fadeV0: 0.03, fadeV1: 0.45, intensity: 1.6 }),
    b.mesh({ name: "Inner jet", prim: "cylinder", taper: 0.5, start: 0.22, dur: 2.5, size: [0.36, 4.5, 0.36], noise: "streaks", tile: [6, 0.5], scroll: [0, 3.5], contrast: 1.5, cut: 0.12, fill: 0.4, soft: 0.06, core: 0.8, coreThr: 0.55, gradMap: "noise", grad: gr("#59c8ff", "#dffbff", "#ffffff"), sizeCurve: cv(0, 0.12, 0.18, 1, 0.75, 1, 1, 0.25), visCurve: cv(0, 1, 0.72, 1, 1, 0), fadeV0: 0.02, fadeV1: 0.5, intensity: 1.8 }),
    b.mesh({ name: "Crown splash", prim: "cylinder", taper: 2.3, start: 0.2, dur: 0.95, size: [0.95, 1.2, 0.95], noise: "waves", tile: [8, 1], scroll: [0.2, 1.6], contrast: 1.5, distort: 0.4, cut: 0.32, fill: 0.05, soft: 0.025, bands: 4, core: 0.4, coreThr: 0.8, additive: 0.5, gradMap: "noise", grad: wa, sizeCurve: cv(0, 0.2, 0.3, 1, 1, 1.15), visCurve: cv(0, 1, 0.35, 1, 1, 0), fadeV0: 0.03, fadeV1: 0.7, intensity: 1.6 }),
    b.particles({ name: "Base foam", start: 0.2, dur: 2.4, count: 44, pos: [0, 0.25, 0], life: [0.7, 1.2], shape: "ring", radius: 0.9, dir: [0, 1, 0], speed: [0.2, 0.8], spread: 50, radial: [0.6, 1.8], drag: 2, size: [0.3, 0.6], sprite: "smoke", soft: 0.03, dissolve: 0.9, shade: 0.25, additive: 0.35, grad: gr("#ffffff", "#9fdcff", "#2f6bb8"), alphaCurve: cv(0, 0.8, 0.5, 0.6, 1, 0), sizeCurve: cv(0, 0.3, 0.3, 1, 1, 1), intensity: 1.1 }),
    b.particles({ name: "Droplets", start: 0.35, dur: 2.1, count: 300, pos: [0, 3.9, 0], life: [0.7, 1.4], shape: "ring", radius: 0.4, dir: [0, 1, 0], speed: [1, 3.6], spread: 50, radial: [0.3, 1.6], gravity: 8.5, drag: 0.3, size: [0.035, 0.1], stretch: 0.025, sprite: "disc", soft: 0.05, core: 0.6, grad: gr("#ffffff", "#9ff3ff", "#1fa3d8"), sizeCurve: cv(0, 0.6, 0.2, 1, 1, 0.4), intensity: 2.6 }),
    b.particles({ name: "Mist", start: 0.3, dur: 2.2, count: 90, pos: [0, 3.6, 0], life: [0.8, 1.5], shape: "sphere", radius: 0.7, speed: [0.1, 0.8], dir: [0, 1, 0], spread: 90, turbAmp: 0.3, size: [0.05, 0.14], sprite: "glow", soft: 0.5, grad: gr("#ffffff", "#bfeeff"), alphaCurve: cv(0, 0, 0.2, 0.7, 1, 0), sizeCurve: cv(0, 0.4, 1, 1), intensity: 1.6 }),
  ]);
}

function buildMangaImpact(): VfxPresetDefinition {
  const b = createBuilder("manga_impact");
  const c: [number, number, number] = [0, 1.2, 0];
  const T0 = 0.3;
  const wh = gr("#ffffff", "#ffffff");
  const INK = "#15131c";
  return finalizePreset("manga-impact", "Manga Impact", 1.9, ["#15131c", "#8a8578", "#efe6d2"], [], [
    b.particles({ name: "Wind-up", start: 0, dur: 0.28, count: 130, pos: c, life: [0.16, 0.28], shape: "sphere", radius: 2.4, thickness: 0.3, speed: [0, 0], converge: 1, size: [0.035, 0.075], stretch: 0.05, sprite: "streak", daylightRole: "comic", grad: wh, alphaCurve: cv(0, 0, 0.3, 1, 1, 1), sizeCurve: VFX_CURVES.flat, intensity: 2 }),
    b.screen({ name: "Shake", start: T0, dur: 0.5, flashColor: "#ffffff", flashAmt: 0, shakeAmp: 0.26, shakeFreq: 9 }),
    b.particles({ name: "Dust puffs", emit: "burst", burstSpread: 0.06, start: T0 + 0.04, dur: 0.1, count: 16, pos: [0, 0.9, 0], life: [0.9, 1.4], shape: "sphere", radius: 0.5, speed: [0, 0.4], radial: [1, 2.6], drag: 2.2, size: [0.4, 0.8], sprite: "smoke", soft: 0.01, dissolve: 1, shade: 0.5, additive: 0, grad: gr("#d8d8d8", "#9a9a9a", "#5a5a5a"), alphaCurve: cv(0, 1, 0.7, 1, 1, 0), sizeCurve: cv(0, 0.3, 0.25, 1, 1, 1), intensity: 1 }),
    b.mesh({ name: "Shock ring", prim: "ring", inner: 0.94, facing: "camera", start: T0, dur: 0.5, pos: c, size: [3.8, 1, 3.8], noise: "none", cut: 0, fill: 1, soft: 0.005, daylightRole: "comic", gradMap: "life", grad: wh, sizeCurve: cv(0, 0.1, 0.35, 0.8, 1, 1), visCurve: cv(0, 1, 0.5, 1, 1, 0), fadeV0: 0.45, fadeV1: 0.45, intensity: 2 }),
    b.mesh({ name: "Comic star", prim: "burst", inner: 0.3, spikes: 13, seed: 4, facing: "camera", start: T0, dur: 1, pos: c, size: [2.3, 1, 2.3], noise: "none", cut: 0, fill: 1, soft: 0.004, daylightRole: "comic", gradMap: "life", grad: wh, sizeCurve: cv(0, 0.2, 0.1, 1.1, 0.22, 1, 1, 1), visCurve: cv(0, 1, 0.7, 1, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 2 }),
    b.mesh({ name: "Burst spikes", prim: "spikes", inner: 0.14, spikes: 34, seed: 8, start: T0, dur: 0.6, pos: c, size: [3.6, 3.6, 3.6], noise: "none", cut: 0, fill: 1, soft: 0.004, daylightRole: "comic", gradMap: "life", grad: wh, sizeCurve: cv(0, 0.2, 0.14, 1, 1, 1.08), visCurve: cv(0, 1, 0.45, 1, 1, 0), fadeV0: 0.1, fadeV1: 0.3, intensity: 2 }),
    b.particles({ name: "Chips", emit: "burst", start: T0, dur: 0.1, count: 70, pos: c, life: [0.5, 1.1], speed: [0, 2], dir: [0, 1, 0], spread: 60, radial: [3, 9], gravity: 6, drag: 2, size: [0.055, 0.15], sprite: "shard", soft: 0.005, spin: 8, daylightRole: "comic", grad: wh, sizeCurve: VFX_CURVES.down, intensity: 2 }),
    b.particles({ name: "Streaks", emit: "burst", start: T0, dur: 0.1, count: 90, pos: c, life: [0.3, 0.6], speed: [0, 0], radial: [5, 12], drag: 3, size: [0.035, 0.065], stretch: 0.06, sprite: "streak", daylightRole: "comic", grad: wh, sizeCurve: VFX_CURVES.down, intensity: 2 }),
    b.manga({ name: "Screentone", mode: "tone", start: T0, dur: 1.5, color: INK, opacity: 0.55, visCurve: cv(0, 1, 0.7, 1, 1, 0) }),
    b.manga({ name: "Focus lines", mode: "focus", start: T0, dur: 1.5, color: INK, density: 170, visCurve: cv(0, 1, 0.7, 1, 1, 0) }),
    b.manga({ name: "Impact frame", mode: "impact", start: T0, dur: 0.1, color: "#0c0b10", color2: "#f3efe6" }),
  ]);
}

function buildSpeedRush(): VfxPresetDefinition {
  const b = createBuilder("speed_rush");
  const dash = b.path("Dash", [[-3.6, 1, 0.3], [0, 1.05, 0], [3.4, 1, -0.3]]);
  const wh = gr("#ffffff", "#ffffff");
  const INK = "#1b1a22";
  const layers: VfxLayerSpec[] = [
    b.manga({ name: "Speed lines", mode: "speed", start: 0, dur: 2, color: INK, opacity: 0.9, density: 46, visCurve: cv(0, 0, 0.08, 1, 0.9, 1, 1, 0) }),
  ];
  [0.15, 1.05].forEach((st, i) => {
    const sw = { pathId: dash.id, start: st, pathEase: "expoOut" as const };
    layers.push(
      b.particles({ name: `Dust kick ${i + 1}`, emit: "burst", burstSpread: 0.06, start: st, dur: 0.1, count: 12, pos: [-3.5, 0.3, 0.3], life: [0.6, 1], shape: "ring", radius: 0.4, dir: [-1, 0.4, 0], speed: [0.5, 2], spread: 40, radial: [0.3, 1.2], drag: 2.5, size: [0.35, 0.7], sprite: "smoke", soft: 0.01, dissolve: 1, shade: 0.5, additive: 0, grad: gr("#d8d8d8", "#8a8a8a", "#505050"), alphaCurve: cv(0, 1, 0.7, 1, 1, 0), sizeCurve: cv(0, 0.3, 0.3, 1, 1, 1), intensity: 1 }),
      b.ribbon({ name: `Brush trail ${i + 1}`, dur: 0.8, travel: 0.26, tailDelay: 0.36, width: 1.4, face: "camera", noise: "clouds", tile: [0.7, 5], scroll: [3, 0], contrast: 2, cut: 0.3, fill: 0.18, soft: 0.008, core: 0, edgeBoost: 0, daylightRole: "comic", gradMap: "life", grad: wh, sizeCurve: cv(0, 0, 0.14, 1, 0.6, 0.78, 1, 0), visCurve: cv(0, 1, 0.5, 1, 1, 0), tailErode: 0.65, edgePow: 1.75, intensity: 2, ...sw }),
      b.ribbon({ name: `Core line ${i + 1}`, dur: 0.7, travel: 0.3, tailDelay: 0.3, width: 0.2, noise: "none", cut: 0, fill: 1, soft: 0.008, daylightRole: "comic", gradMap: "life", grad: wh, sizeCurve: cv(0, 0, 0.12, 1, 1, 0), tailErode: 0.2, intensity: 2, ...sw }),
      b.particles({ name: `Flecks ${i + 1}`, dur: 0.3, count: 110, alignPath: true, life: [0.25, 0.55], dir: [0, -1, 0], speed: [1, 5], spread: 25, radial: [0.2, 1.4], drag: 3, size: [0.035, 0.075], stretch: 0.05, sprite: "streak", daylightRole: "comic", grad: wh, sizeCurve: VFX_CURVES.down, intensity: 2, ...sw }),
      b.mesh({ name: `Arrival star ${i + 1}`, prim: "burst", inner: 0.3, spikes: 11, seed: 2 + i, facing: "camera", pathId: dash.id, pathFrom: 1, pathTo: 1, start: st + 0.24, dur: 0.4, size: [1.3, 1, 1.3], noise: "none", cut: 0, fill: 1, soft: 0.004, daylightRole: "comic", gradMap: "life", grad: wh, sizeCurve: cv(0, 0.2, 0.2, 1.1, 0.4, 1, 1, 1), visCurve: cv(0, 1, 0.6, 1, 1, 0), fadeV0: 0, fadeV1: 0, intensity: 2 }),
    );
  });
  return finalizePreset("speed-rush", "Speed Rush", 2.0, ["#1b1a22", "#9a968c", "#f3efe6"], [dash], layers);
}

function buildMenaceAura(): VfxPresetDefinition {
  const b = createBuilder("menace_aura");
  const life = cv(0, 0, 0.1, 1, 0.88, 1, 1, 0);
  const wh = gr("#ffffff", "#ffffff");
  const INK = "#1b1a22";
  return finalizePreset("menace-aura", "Menace Aura", 3.6, ["#0c0b10", "#5a5866", "#f3efe6"], [], [
    b.manga({ name: "Dread tone", mode: "tone", start: 0, dur: 3.6, color: INK, opacity: 0.6, visCurve: life }),
    b.manga({ name: "Rising lines", mode: "speed", start: 0, dur: 3.6, color: INK, opacity: 0.4, density: 34, visCurve: life }),
    b.screen({ name: "Rumble", start: 0.1, dur: 3.4, flashColor: "#ffffff", flashAmt: 0, shakeAmp: 0.03, shakeFreq: 13, visCurve: cv(0, 0, 0.15, 1, 0.85, 1, 1, 0) }),
    b.mesh({ name: "Ground cracks", prim: "disc", start: 0, dur: 3.6, pos: [0, 0.03, 0], size: [2.2, 1, 2.2], noise: "flames", tile: [10, 1], scroll: [0.04, 0.1], contrast: 2.4, cut: 0.42, fill: 0, soft: 0.01, daylightRole: "ink", gradMap: "life", grad: wh, sizeCurve: cv(0, 0.3, 0.2, 1, 1, 1), visCurve: life, fadeV0: 0.1, fadeV1: 0.4, intensity: 1.8 }),
    b.mesh({ name: "Aura flames", prim: "cylinder", taper: 1.35, start: 0, dur: 3.6, size: [0.95, 3.2, 0.95], noise: "clouds", tile: [6, 0.8], scroll: [0.25, 1.3], contrast: 1.2, distort: 0.7, tile2: [3, 1], scroll2: [-0.2, 0.9], twist: 0.8, cut: 0.32, fill: 0, soft: 0.01, bands: 3, edgeBoost: 0, gradMap: "noise", grad: gr("#4a4a4a", "#8a8a8a", "#d0d0d0"), sizeCurve: cv(0, 0.3, 0.15, 1, 1, 1), visCurve: life, fadeV0: 0.03, fadeV1: 0.65, additive: 0.3, intensity: 0.9 }),
    b.particles({ name: "Floating rubble", start: 0, dur: 3.6, loop: true, count: 26, pos: [0, 0.1, 0], life: [1.6, 2.6], shape: "ring", radius: 1.6, thickness: 0.6, dir: [0, 1, 0], speed: [0.3, 0.9], spread: 6, turbAmp: 0.1, size: [0.06, 0.17], sprite: "shard", soft: 0.005, spin: 2, daylightRole: "ink", grad: wh, alphaCurve: cv(0, 0, 0.15, 1, 0.8, 1, 1, 0), sizeCurve: VFX_CURVES.flat, intensity: 1.8 }),
    b.particles({ name: "Flecks", start: 0, dur: 3.6, loop: true, count: 90, pos: [0, 0.2, 0], life: [0.8, 1.6], shape: "ring", radius: 1.1, dir: [0, 1, 0], speed: [1, 2.8], spread: 8, orbit: 1, size: [0.025, 0.055], stretch: 0.04, sprite: "streak", daylightRole: "ink", grad: wh, sizeCurve: VFX_CURVES.bell, intensity: 2 }),
  ]);
}

function buildInkSlash(): VfxPresetDefinition {
  const b = createBuilder("ink_slash");
  const arc = b.path(
    "Stroke",
    [-105, -70, -35, 0, 35, 70, 105].map((a): VfxVec3Tuple => [
      Math.sin(a * D2R) * 1.95,
      1.15 + Math.sin(a * D2R) * 0.5,
      Math.cos(a * D2R) * 1.95 - 0.4,
    ]),
  );
  const wh = gr("#ffffff", "#ffffff");
  const sw = { pathId: arc.id, start: 0.14, pathEase: "cubicOut" as const };
  const INK = "#15131c";
  return finalizePreset("ink-slash", "Ink Slash", 1.7, ["#15131c", "#6a6558", "#efe6d2"], [arc], [
    b.ribbon({ name: "Dry brush", dur: 1.2, travel: 0.26, tailDelay: 0.62, width: 1.8, face: "flat", noise: "clouds", tile: [0.6, 9], scroll: [0.6, 0], contrast: 2.2, cut: 0.48, fill: 0, soft: 0.006, core: 0, edgeBoost: 0, daylightRole: "ink", gradMap: "life", grad: wh, sizeCurve: cv(0, 0, 0.3, 1, 1, 0.15), visCurve: cv(0, 1, 0.55, 1, 1, 0), tailErode: 0.5, bias: 0.3, edgePow: 2.2, intensity: 1.6, ...sw }),
    b.ribbon({ name: "Brush stroke", dur: 1.2, travel: 0.26, tailDelay: 0.62, width: 1.15, face: "flat", noise: "clouds", tile: [1.2, 3], scroll: [0.8, 0], contrast: 2, cut: 0.18, fill: 0.58, soft: 0.006, core: 0, edgeBoost: 0, daylightRole: "ink", gradMap: "life", grad: wh, sizeCurve: cv(0, 0, 0.25, 1, 1, 0.1), visCurve: cv(0, 1, 0.55, 1, 1, 0), tailErode: 0.65, bias: 0.4, edgePow: 1.6, intensity: 2, ...sw }),
    b.particles({ name: "Ink splatter", dur: 0.24, count: 110, alignPath: true, life: [0.5, 1.1], dir: [0, 1, 0], speed: [1, 5.5], spread: 42, radial: [0.3, 2.2], gravity: 4.5, drag: 1.6, size: [0.03, 0.13], sprite: "disc", soft: 0.005, daylightRole: "ink", grad: wh, sizeCurve: cv(0, 1, 0.7, 1, 1, 0.5), intensity: 2, ...sw }),
    b.particles({ name: "Drips", pathId: arc.id, emitMode: "along", emit: "burst", burstSpread: 0.15, start: 0.3, dur: 0.2, count: 18, life: [0.6, 1.1], speed: [0, 0], gravity: 5, drag: 0.5, size: [0.04, 0.1], sprite: "drop", soft: 0.005, rotRand: 0, daylightRole: "ink", grad: wh, sizeCurve: cv(0, 0.5, 0.2, 1, 1, 0.6), intensity: 2 }),
    b.screen({ name: "Shake", start: 0.14, dur: 0.3, flashColor: "#ffffff", flashAmt: 0, shakeAmp: 0.12, shakeFreq: 10 }),
    b.manga({ name: "Cut lines", mode: "speed", start: 0.14, dur: 0.6, color: INK, opacity: 0.85, density: 60, visCurve: cv(0, 1, 0.5, 1, 1, 0) }),
    b.manga({ name: "Impact frame", mode: "impact", start: 0.14, dur: 0.08, color: "#0c0b10", color2: "#f3efe6" }),
  ]);
}

function buildFuryMark(): VfxPresetDefinition {
  const b = createBuilder("fury_mark");
  const wh = gr("#ffffff", "#ffffff");
  const INK = "#1b1a22";
  const head: [number, number, number] = [0, 1.75, 0];
  const pulse = cv(0, 0, 0.06, 1, 0.2, 0.78, 0.32, 1, 0.46, 0.78, 0.58, 1, 0.72, 0.78, 0.86, 1, 1, 0);
  return finalizePreset("fury-mark", "Fury Mark", 2.8, ["#1b1a22", "#b8423a", "#f3efe6"], [], [
    b.manga({ name: "Tension lines", mode: "focus", start: 0.15, dur: 2.5, color: INK, opacity: 0.9, density: 170, visCurve: cv(0, 0, 0.08, 1, 0.85, 1, 1, 0) }),
    b.screen({ name: "Tremble", start: 0.2, dur: 2.3, flashColor: "#ffffff", flashAmt: 0, shakeAmp: 0.02, shakeFreq: 16, visCurve: cv(0, 0, 0.1, 1, 0.85, 1, 1, 0) }),
    b.particles({ name: "Steam", start: 0.3, dur: 2.2, count: 16, pos: [0, 1.95, 0], life: [0.6, 1], shape: "ring", radius: 0.12, dir: [0, 1, 0], speed: [0.9, 1.8], spread: 38, size: [0.16, 0.32], sprite: "smoke", soft: 0.01, dissolve: 0.9, shade: 0.4, additive: 0, grad: gr("#e8e8e8", "#b0b0b0", "#7a7a7a"), alphaCurve: cv(0, 1, 0.6, 1, 1, 0), sizeCurve: cv(0, 0.3, 0.4, 1, 1, 1), intensity: 1 }),
    b.particles({ name: "Anger vein", emit: "burst", start: 0.2, dur: 0.1, count: 1, pos: [0.5, 1.95, 0.3], life: [2.3, 2.3], speed: [0, 0], size: [0.36, 0.36], sprite: "vein", soft: 0.005, rotRand: 0, daylightRole: "ink", grad: wh, sizeCurve: pulse, intensity: 2.2 }),
    b.particles({ name: "Second vein", emit: "burst", start: 0.7, dur: 0.1, count: 1, pos: [-0.48, 1.6, 0.35], life: [1.8, 1.8], speed: [0, 0], size: [0.24, 0.24], sprite: "vein", soft: 0.005, rotRand: 0.12, seed: 3, daylightRole: "ink", grad: wh, sizeCurve: pulse, intensity: 2.2 }),
    b.particles({ name: "Sparks", start: 0.3, dur: 2, count: 30, pos: head, life: [0.3, 0.55], shape: "sphere", radius: 0.5, thickness: 0, speed: [0, 0], radial: [1, 2.6], drag: 3, size: [0.035, 0.065], stretch: 0.05, sprite: "streak", daylightRole: "comic", grad: wh, sizeCurve: VFX_CURVES.down, intensity: 2 }),
  ]);
}

function buildHeartFlutter(): VfxPresetDefinition {
  const b = createBuilder("heart_flutter");
  const pink = gr("#ffffff", "#ffb7d8", "#ff5c9d");
  const life = cv(0, 0, 0.1, 1, 0.88, 1, 1, 0);
  return finalizePreset("heart-flutter", "Heart Flutter", 3.2, ["#d6457f", "#ff9cc8", "#fff1f6"], [], [
    b.manga({ name: "Sunburst", mode: "burst", start: 0, dur: 3.2, color: "#ff9cc8", opacity: 0.12, density: 14, visCurve: life }),
    b.manga({ name: "Pink tone", mode: "tone", start: 0, dur: 3.2, color: "#ff7ab6", opacity: 0.35, visCurve: life }),
    b.mesh({ name: "Glow ring", prim: "disc", start: 0, dur: 3.2, pos: [0, 0.03, 0], size: [1.6, 1, 1.6], noise: "waves", tile: [5, 1.5], scroll: [0.08, -0.25], contrast: 1.6, cut: 0.34, fill: 0, soft: 0.05, gradMap: "noise", grad: gr("#d6457f", "#ffb7d8", "#ffffff"), visCurve: life, fadeV0: 0.1, fadeV1: 0.5, intensity: 1.3 }),
    b.particles({ name: "Hearts", start: 0, dur: 3.2, loop: true, count: 26, pos: [0, 1.1, 0], life: [1.4, 2.3], shape: "ring", radius: 0.95, thickness: 0.7, dir: [0, 1, 0], speed: [0.4, 1], spread: 18, turbAmp: 0.15, size: [0.12, 0.3], sprite: "heart", soft: 0.02, halo: 0.3, core: 0.15, rotRand: 0.12, additive: 0.2, grad: pink, alphaCurve: cv(0, 0, 0.15, 1, 0.8, 1, 1, 0), sizeCurve: cv(0, 0, 0.15, 1.0, 0.3, 0.85, 1, 0.9), intensity: 1.7 }),
    b.particles({ name: "Bubbles", start: 0, dur: 3.2, loop: true, count: 24, pos: [0, 0.8, 0], life: [1.2, 2], shape: "ring", radius: 1.2, dir: [0, 1, 0], speed: [0.3, 0.8], spread: 15, turbAmp: 0.1, size: [0.06, 0.15], sprite: "ring", soft: 0.04, rotRand: 0, grad: gr("#ffffff", "#ffc2dd"), alphaCurve: cv(0, 0, 0.2, 0.8, 0.8, 0.8, 1, 0), intensity: 1.6 }),
    b.particles({ name: "Sparkles", start: 0, dur: 3.2, loop: true, count: 60, pos: [0, 1.5, 0], life: [0.6, 1.3], shape: "sphere", radius: 1.5, speed: [0, 0.3], size: [0.04, 0.12], sprite: "star", soft: 0.04, halo: 0.5, spin: 2, flicker: 0.3, grad: gr("#ffffff", "#ffd6e8"), sizeCurve: VFX_CURVES.bell, intensity: 2.6 }),
  ]);
}

export const VFX_PRESET_REGISTRY: Readonly<Record<VfxPresetId, VfxPresetDefinition>> = {
  "arcane-comet": buildArcaneComet(),
  "crescent-slash": buildCrescentSlash(),
  "flame-pillar": buildFlamePillar(),
  "thunder-strike": buildThunderStrike(),
  "mending-aura": buildMendingAura(),
  "toon-blast": buildToonBlast(),
  "rift-portal": buildRiftPortal(),
  "spiral-ward": buildSpiralWard(),
  "frost-nova": buildFrostNova(),
  "nova-beam": buildNovaBeam(),
  "meteor-strike": buildMeteorStrike(),
  "petal-storm": buildPetalStorm(),
  "holy-smite": buildHolySmite(),
  "hex-barrier": buildHexBarrier(),
  "toxic-cloud": buildToxicCloud(),
  "triple-slash": buildTripleSlash(),
  "level-up": buildLevelUp(),
  "black-hole": buildBlackHole(),
  "dash-trail": buildDashTrail(),
  "tidal-geyser": buildTidalGeyser(),
  "manga-impact": buildMangaImpact(),
  "speed-rush": buildSpeedRush(),
  "menace-aura": buildMenaceAura(),
  "ink-slash": buildInkSlash(),
  "fury-mark": buildFuryMark(),
  "heart-flutter": buildHeartFlutter(),
};

export const VFX_PRESET_METADATA: readonly VfxPresetMetadata[] = Object.values(VFX_PRESET_REGISTRY).map(
  ({ id, name, duration, swatch, hasScreenCue, hasMangaCue }) => ({
    id,
    name,
    duration,
    swatch,
    hasScreenCue,
    hasMangaCue,
  }),
);

export function getVfxPreset(id: VfxPresetId): VfxPresetDefinition {
  if (!Object.hasOwn(VFX_PRESET_REGISTRY, id)) {
    throw new Error(`Unknown VFX Lab preset: "${String(id)}"`);
  }
  return VFX_PRESET_REGISTRY[id];
}

export function listVfxPresets(): readonly VfxPresetMetadata[] {
  return VFX_PRESET_METADATA;
}
