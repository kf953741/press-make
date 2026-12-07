/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import { bakeRampTexture, clamp, ease, evalCurve, lerp, makeRampTexture, rng } from "./math.js";
import type { PathData } from "./path-data.js";
import { M_FS, M_VS, P_FS, P_VS, R_FS, R_VS } from "./shaders.js";
import type {
  VfxDaylightRole,
  VfxGradMapMode,
  VfxMeshLayerSpec,
  VfxMeshPrimitive,
  VfxNoiseType,
  VfxParticleLayerSpec,
  VfxRibbonFace,
  VfxRibbonLayerSpec,
  VfxSpriteShape,
  VfxSurfaceLayerProps,
} from "./types.js";

const TAU = Math.PI * 2;
const DEG2RAD = Math.PI / 180;
const RIBBON_SEGMENTS = 160;
const RIBBON_MAX_STRANDS = 24;

export const NOISE_TYPES: readonly VfxNoiseType[] = [
  "clouds",
  "flames",
  "cells",
  "sigil",
  "none",
  "streaks",
  "waves",
  "dots",
  "image",
  "hex",
];

export const DAYLIGHT_ROLES: readonly VfxDaylightRole[] = [
  "standard",
  "core",
  "ink",
  "comic",
  "shell",
];

function daylightRoleIndex(role: VfxDaylightRole | undefined): number {
  if (!role) return 0;
  const idx = DAYLIGHT_ROLES.indexOf(role);
  return idx >= 0 ? idx : 0;
}

export const GRAD_MAPS: readonly VfxGradMapMode[] = ["life", "noise", "v"];

export const SPRITES: readonly VfxSpriteShape[] = [
  "glow",
  "disc",
  "ring",
  "star",
  "streak",
  "smoke",
  "flame",
  "diamond",
  "shard",
  "cross",
  "crescent",
  "square",
  "image",
  "heart",
  "drop",
  "vein",
  "bang",
  "spiral",
];

export const FACES: readonly VfxRibbonFace[] = ["camera", "flat", "upright"];

const WRAPPED_PRIMS: Readonly<Record<VfxMeshPrimitive, boolean>> = {
  ring: true,
  disc: true,
  cylinder: true,
  sphere: true,
  dome: true,
  torus: true,
  plane: false,
  spikes: false,
  burst: false,
};

export interface VfxSurfaceRenderState {
  readonly daylight: number;
  readonly contrastBoost: number;
  readonly darkRim: number;
}

export interface VfxLayerContext {
  readonly paths: ReadonlyMap<string, PathData>;
  readonly nullPath: PathData;
  readonly blankTex: THREE.DataTexture;
  readonly up: THREE.Vector3;
  readonly qx90: THREE.Quaternion;
  readonly toneCompress: number;
  readonly surface: VfxSurfaceRenderState;
}

function createFxMaterial(params: THREE.ShaderMaterialParameters): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    ...params,
  });
}

function createSurfaceUniforms(
  ramp: THREE.DataTexture,
  blankTex: THREE.DataTexture,
  ctx: VfxLayerContext,
): Record<string, THREE.IUniform> {
  return {
    uRamp: { value: ramp },
    uTime: { value: 0 },
    uT: { value: 0 },
    uPer: { value: 64 },
    uPer2: { value: 64 },
    uDistort: { value: 0 },
    uCut: { value: 0 },
    uFill: { value: 0.3 },
    uSoft: { value: 0.03 },
    uEdgeBoost: { value: 0 },
    uEdgeW: { value: 0.1 },
    uCore: { value: 0 },
    uCoreThr: { value: 0.7 },
    uBands: { value: 0 },
    uIntensity: { value: 1 },
    uAdditive: { value: 1 },
    uAlpha: { value: 1 },
    uSkew: { value: 0 },
    uContrast: { value: 1.4 },
    uTile: { value: new THREE.Vector2(1, 1) },
    uScroll: { value: new THREE.Vector2(0, 0) },
    uTile2: { value: new THREE.Vector2(1, 1) },
    uScroll2: { value: new THREE.Vector2(0, 0) },
    uNoiseType: { value: 0 },
    uGradMap: { value: 0 },
    uTex: { value: blankTex },
    uTexColor: { value: 1 },
    uTexLuma: { value: 1 },
    uToneCompress: { value: ctx.toneCompress },
    uDaylight: { value: ctx.surface.daylight },
    uContrastBoost: { value: ctx.surface.contrastBoost },
    uDarkRim: { value: ctx.surface.darkRim },
    uDaylightRole: { value: 0 },
  };
}

function applySurfaceUniforms(
  u: Record<string, THREE.IUniform>,
  layer: VfxSurfaceLayerProps & {
    readonly additive: number;
    readonly intensity: number;
    readonly alpha: number;
    readonly daylightRole?: VfxDaylightRole;
  },
  wrapped: boolean,
  ctx: VfxLayerContext,
): void {
  u.uTex!.value = ctx.blankTex;
  u.uTexColor!.value = layer.texColor === false ? 0 : 1;
  u.uTexLuma!.value = layer.texLuma === false ? 0 : 1;
  const tx = wrapped ? Math.max(1, Math.round(layer.tile[0])) : layer.tile[0];
  const tx2 = wrapped ? Math.max(1, Math.round(layer.tile2[0])) : layer.tile2[0];
  (u.uTile!.value as THREE.Vector2).set(tx, layer.tile[1]);
  (u.uScroll!.value as THREE.Vector2).set(layer.scroll[0], layer.scroll[1]);
  (u.uTile2!.value as THREE.Vector2).set(tx2, layer.tile2[1]);
  (u.uScroll2!.value as THREE.Vector2).set(layer.scroll2[0], layer.scroll2[1]);
  u.uPer!.value = wrapped ? tx : 64;
  u.uPer2!.value = wrapped ? tx2 : 64;
  u.uDistort!.value = layer.distort;
  u.uCut!.value = layer.cut || 0;
  u.uFill!.value = layer.fill;
  u.uSoft!.value = Math.max(0.003, layer.soft);
  u.uEdgeBoost!.value = layer.edgeBoost;
  u.uEdgeW!.value = layer.edgeW;
  u.uCore!.value = layer.core;
  u.uCoreThr!.value = layer.coreThr;
  u.uBands!.value = layer.bands;
  u.uIntensity!.value = layer.intensity;
  u.uAdditive!.value = layer.additive;
  u.uAlpha!.value = layer.alpha;
  u.uSkew!.value = layer.skew || 0;
  u.uContrast!.value = Math.max(0.2, layer.contrast || 1.4);
  u.uNoiseType!.value = Math.max(0, NOISE_TYPES.indexOf(layer.noise));
  u.uGradMap!.value = Math.max(0, GRAD_MAPS.indexOf(layer.gradMap));
  u.uToneCompress!.value = ctx.toneCompress;
  u.uDaylight!.value = ctx.surface.daylight;
  u.uContrastBoost!.value = ctx.surface.contrastBoost;
  u.uDarkRim!.value = ctx.surface.darkRim;
  u.uDaylightRole!.value = daylightRoleIndex(layer.daylightRole);
}

/* ───────────────────────── Procedural Geometries ───────────────────────── */

export function surfGeo(
  fn: (u: number, v: number) => readonly [number, number, number],
  su: number,
  sv: number,
): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const e = 1e-3;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const n = new THREE.Vector3();
  const p = new THREE.Vector3();
  const evalFn = (u: number, v: number, out: THREE.Vector3): THREE.Vector3 => {
    const r = fn(u, v);
    return out.set(r[0], r[1], r[2]);
  };

  for (let j = 0; j <= sv; j++) {
    for (let i = 0; i <= su; i++) {
      const u = i / su;
      const v = j / sv;
      const v0 = Math.max(0, v - e);
      const v1 = Math.min(1, v + e);
      evalFn(u, v, p);
      evalFn(u + e, v, a).sub(evalFn(u - e, v, n));
      evalFn(u, v1, b).sub(evalFn(u, v0, n));
      n.crossVectors(a, b);
      if (n.lengthSq() < 1e-14) {
        n.copy(p);
        if (n.lengthSq() < 1e-10) n.set(0, 1, 0);
      }
      n.normalize();
      pos.push(p.x, p.y, p.z);
      nor.push(n.x, n.y, n.z);
      uv.push(u, v);
    }
  }

  for (let j = 0; j < sv; j++) {
    for (let i = 0; i < su; i++) {
      const k = j * (su + 1) + i;
      idx.push(k, k + 1, k + su + 1, k + 1, k + su + 2, k + su + 1);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

export function spikesGeo(count: number, inner: number, seed: number, flat: boolean): THREE.BufferGeometry {
  const R = rng(seed * 31 + 7);
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  const d = new THREE.Vector3();
  const s1 = new THREE.Vector3();
  const s2 = new THREE.Vector3();
  const up = new THREE.Vector3();
  const yAxis = new THREE.Vector3(0, 1, 0);

  for (let k = 0; k < count; k++) {
    if (flat) {
      const a = ((k + R() * 0.8) / count) * TAU;
      d.set(Math.cos(a), 0, Math.sin(a));
    } else {
      const z = R() * 2 - 1;
      const ph = R() * TAU;
      const s = Math.sqrt(Math.max(0, 1 - z * z));
      d.set(s * Math.cos(ph), z, s * Math.sin(ph));
    }
    const len = lerp(0.45, 1, R());
    const w = lerp(0.02, 0.07, R());
    // Consume PRNG draw to preserve deterministic spike directions across seeds.
    R();
    up.set(0, 1, 0);
    if (Math.abs(d.y) > 0.9) up.set(1, 0, 0);
    s1.crossVectors(d, up).normalize();
    s2.crossVectors(d, s1).normalize();
    const fins = flat ? [s1, yAxis] : [s1, s2];
    for (const s of fins) {
      const bx = d.x * inner;
      const by = d.y * inner;
      const bz = d.z * inner;
      const tl = inner + len * (1 - inner);
      pos.push(
        bx - s.x * w,
        by - s.y * w,
        bz - s.z * w,
        bx + s.x * w,
        by + s.y * w,
        bz + s.z * w,
        d.x * tl,
        d.y * tl,
        d.z * tl,
      );
      for (let q = 0; q < 3; q++) nor.push(d.x, d.y, d.z);
      // Encode per-spike interior coordinate in [k + 0.02, k + 0.98] for crisp side-edge masking & unique noise cells.
      uv.push(k + 0.02, 0, k + 0.98, 0, k + 0.5, 1);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

export function primGeometry(layer: Pick<VfxMeshLayerSpec, "prim" | "inner" | "taper" | "spikes" | "seed">): THREE.BufferGeometry {
  const inner = clamp(layer.inner, 0, 0.99);
  const tp = layer.taper;
  switch (layer.prim) {
    case "disc":
      return surfGeo((u, v) => [Math.cos(u * TAU) * v, 0, Math.sin(u * TAU) * v], 96, 24);
    case "cylinder":
      return surfGeo((u, v) => {
        const r = lerp(1, tp, v);
        return [Math.cos(u * TAU) * r, v, Math.sin(u * TAU) * r];
      }, 96, 40);
    case "sphere":
      return surfGeo((u, v) => {
        const s = Math.sin(v * Math.PI);
        return [Math.cos(u * TAU) * s, -Math.cos(v * Math.PI), Math.sin(u * TAU) * s];
      }, 72, 40);
    case "dome":
      return surfGeo((u, v) => {
        const c = Math.cos((v * Math.PI) / 2);
        return [Math.cos(u * TAU) * c, Math.sin((v * Math.PI) / 2), Math.sin(u * TAU) * c];
      }, 72, 28);
    case "torus": {
      const tr = Math.max(0.01, inner * 0.5);
      return surfGeo((u, v) => {
        const r = 1 + tr * Math.cos(v * TAU);
        return [Math.cos(u * TAU) * r, tr * Math.sin(v * TAU), Math.sin(u * TAU) * r];
      }, 120, 20);
    }
    case "plane":
      return surfGeo((u, v) => [u * 2 - 1, 0, v * 2 - 1], 24, 24);
    case "spikes":
      return spikesGeo(clamp(Math.round(layer.spikes), 3, 400), inner * 0.9, layer.seed | 0, false);
    case "burst":
      return spikesGeo(clamp(Math.round(layer.spikes), 3, 400), inner * 0.9, layer.seed | 0, true);
    case "ring":
    default:
      return surfGeo((u, v) => {
        const r = lerp(inner, 1, v);
        return [Math.cos(u * TAU) * r, 0, Math.sin(u * TAU) * r];
      }, 128, 12);
  }
}

export function ribbonGeometry(): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  const nV = (RIBBON_SEGMENTS + 1) * 2;
  const s = new Float32Array(nV);
  const side = new Float32Array(nV);
  const idx: number[] = [];
  for (let i = 0; i <= RIBBON_SEGMENTS; i++) {
    s[i * 2] = s[i * 2 + 1] = i / RIBBON_SEGMENTS;
    side[i * 2] = -1;
    side[i * 2 + 1] = 1;
  }
  for (let i = 0; i < RIBBON_SEGMENTS; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(nV * 3), 3));
  g.setAttribute("aS", new THREE.BufferAttribute(s, 1));
  g.setAttribute("aSide", new THREE.BufferAttribute(side, 1));
  const strands = new Float32Array(RIBBON_MAX_STRANDS);
  for (let i = 0; i < RIBBON_MAX_STRANDS; i++) strands[i] = i;
  g.setAttribute("aStrand", new THREE.InstancedBufferAttribute(strands, 1));
  g.setIndex(idx);
  return g;
}

/* ───────────────────────── ParticleFX ───────────────────────── */

interface ParticleAttrs {
  pos: THREE.InstancedBufferAttribute;
  vel: THREE.InstancedBufferAttribute;
  emit: THREE.InstancedBufferAttribute;
  path: THREE.InstancedBufferAttribute;
  bl: THREE.InstancedBufferAttribute;
  seed: THREE.InstancedBufferAttribute;
}

export class ParticleFX {
  readonly type = "particles" as const;
  readonly ramp: THREE.DataTexture;
  readonly mat: THREE.ShaderMaterial;
  readonly obj: THREE.Mesh;
  private count = -1;
  private attrs: ParticleAttrs | null = null;
  private readonly ctx: VfxLayerContext;

  constructor(ctx: VfxLayerContext) {
    this.ctx = ctx;
    this.ramp = makeRampTexture();
    this.mat = createFxMaterial({
      name: "PressMakeVfxLabParticleMat",
      vertexShader: P_VS,
      fragmentShader: P_FS,
      uniforms: {
        uPathTex: { value: ctx.nullPath.tex },
        uClosed: { value: 0 },
        uRamp: { value: this.ramp },
        uTime: { value: 0 },
        uLoop: { value: 0 },
        uDur: { value: 1 },
        uGravity: { value: 0 },
        uDrag: { value: 0 },
        uOrbit: { value: 0 },
        uConverge: { value: 0 },
        uTurbAmp: { value: 0 },
        uTurbFreq: { value: 1 },
        uTurbSpeed: { value: 0 },
        uStretch: { value: 0 },
        uSpin: { value: 0 },
        uRotRand: { value: 1 },
        uPathTravel: { value: 0 },
        uMotion: { value: 0 },
        uSize: { value: new THREE.Vector2(0.1, 0.2) },
        uOffset: { value: new THREE.Vector3() },
        uAxis: { value: new THREE.Vector3(0, 1, 0) },
        uShape: { value: 0 },
        uSoft: { value: 0.1 },
        uHalo: { value: 0 },
        uDissolve: { value: 0 },
        uCore: { value: 0 },
        uIntensity: { value: 1 },
        uAdditive: { value: 1 },
        uHueVar: { value: 0 },
        uFlicker: { value: 0 },
        uAlpha: { value: 1 },
        uShade: { value: 0 },
        uTex: { value: ctx.blankTex },
        uFlip: { value: new THREE.Vector2(1, 1) },
        uTexColor: { value: 1 },
        uTexLuma: { value: 0 },
        uFlipFps: { value: 0 },
        uToneCompress: { value: ctx.toneCompress },
        uDaylight: { value: ctx.surface.daylight },
        uContrastBoost: { value: ctx.surface.contrastBoost },
        uDarkRim: { value: ctx.surface.darkRim },
        uDaylightRole: { value: 0 },
      },
    });
    this.obj = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.obj.name = "VfxLabParticles";
    this.obj.frustumCulled = false;
    this.obj.userData.ignoreBounds = true;
  }

  private alloc(n: number): void {
    this.obj.geometry.dispose();
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3),
    );
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const makeAttr = (name: string, size: number) => {
      const attr = new THREE.InstancedBufferAttribute(new Float32Array(n * size), size);
      g.setAttribute(name, attr);
      return attr;
    };
    this.attrs = {
      pos: makeAttr("aPos", 3),
      vel: makeAttr("aVel", 3),
      emit: makeAttr("aEmit", 3),
      path: makeAttr("aPath", 3),
      bl: makeAttr("aBL", 2),
      seed: makeAttr("aSeed", 4),
    };
    g.instanceCount = n;
    this.obj.geometry = g;
    this.count = n;
  }

  recolor(layer: VfxParticleLayerSpec): void {
    bakeRampTexture(this.ramp, layer);
  }

  sync(layer: VfxParticleLayerSpec): void {
    const pd = layer.pathId ? this.ctx.paths.get(layer.pathId) ?? null : null;
    const u = this.mat.uniforms;
    const n = clamp(Math.round(layer.count), 1, 40000);
    if (n !== this.count || !this.attrs) this.alloc(n);
    bakeRampTexture(this.ramp, layer);

    const R = rng((layer.seed | 0) * 7919 + 13);
    const a = this.attrs!;
    const pos = a.pos.array as Float32Array;
    const vel = a.vel.array as Float32Array;
    const em = a.emit.array as Float32Array;
    const pa = a.path.array as Float32Array;
    const bl = a.bl.array as Float32Array;
    const sd = a.seed.array as Float32Array;

    const P = new THREE.Vector3();
    const Tn = new THREE.Vector3(0, 1, 0);
    const Nn = new THREE.Vector3(1, 0, 0);
    const B = new THREE.Vector3(0, 0, 1);
    const L = new THREE.Vector3();
    const V = new THREE.Vector3();
    const O = new THREE.Vector3();
    const D = new THREE.Vector3();
    const tmp = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();

    const rotQ = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(layer.rot[0] * DEG2RAD, layer.rot[1] * DEG2RAD, layer.rot[2] * DEG2RAD),
    );
    const dir = new THREE.Vector3(layer.dir[0], layer.dir[1], layer.dir[2]);
    if (dir.lengthSq() < 1e-6) dir.set(0, 1, 0);
    dir.normalize();
    e1.set(1, 0, 0);
    if (Math.abs(dir.x) > 0.9) e1.set(0, 0, 1);
    e1.addScaledVector(dir, -e1.dot(dir)).normalize();
    e2.crossVectors(dir, e1);

    const cosMax = Math.cos(clamp(layer.spread, 0, 180) * DEG2RAD);
    const burst = layer.emit === "burst";
    const dur = Math.max(1e-4, layer.dur);
    const inner = 1 - clamp(layer.thickness, 0, 1);

    for (let i = 0; i < n; i++) {
      const birth = burst ? R() * layer.burstSpread : ((i + R()) / n) * dur;
      const life = Math.max(0.02, lerp(layer.life[0], layer.life[1], R()));
      let uu = 0;
      P.set(0, 0, 0);
      if (pd) {
        uu =
          layer.emitMode === "along"
            ? lerp(layer.pathFrom, layer.pathTo, R())
            : lerp(layer.pathFrom, layer.pathTo, ease(layer.pathEase, birth / dur));
        pd.sample(uu, P, Tn, Nn);
        B.crossVectors(Tn, Nn);
      }

      const r1 = R();
      const r2 = R();
      const r3 = R();
      switch (layer.shape) {
        case "sphere": {
          const z = r1 * 2 - 1;
          const ph = r2 * TAU;
          const s = Math.sqrt(Math.max(0, 1 - z * z));
          const rr = Math.cbrt(lerp(inner * inner * inner, 1, r3));
          L.set(s * Math.cos(ph) * rr, z * rr, s * Math.sin(ph) * rr);
          break;
        }
        case "ring": {
          const ph = r1 * TAU;
          const rr = Math.sqrt(lerp(inner * inner, 1, r2));
          L.set(Math.cos(ph) * rr, 0, Math.sin(ph) * rr);
          break;
        }
        case "box":
          L.set(r1 * 2 - 1, r2 * 2 - 1, r3 * 2 - 1);
          break;
        case "line":
          L.set(r1 * 2 - 1, 0, 0);
          break;
        default:
          L.set(0, 0, 0);
      }

      L.x *= layer.radius * layer.shapeScale[0];
      L.y *= layer.radius * layer.shapeScale[1];
      L.z *= layer.radius * layer.shapeScale[2];

      if (L.lengthSq() > 1e-8) {
        O.copy(L).normalize();
      } else {
        const z = R() * 2 - 1;
        const ph = R() * TAU;
        const s = Math.sqrt(Math.max(0, 1 - z * z));
        O.set(s * Math.cos(ph), z, s * Math.sin(ph));
      }

      const ct = lerp(cosMax, 1, R());
      const st = Math.sqrt(Math.max(0, 1 - ct * ct));
      const ph2 = R() * TAU;
      D.copy(dir)
        .multiplyScalar(ct)
        .addScaledVector(e1, st * Math.cos(ph2))
        .addScaledVector(e2, st * Math.sin(ph2));
      V.copy(O)
        .multiplyScalar(lerp(layer.radial[0], layer.radial[1], R()))
        .addScaledVector(D, lerp(layer.speed[0], layer.speed[1], R()));

      const rad = Math.hypot(L.x, L.z);
      const ang = Math.atan2(L.z, L.x);
      L.applyQuaternion(rotQ);
      V.applyQuaternion(rotQ);

      if (pd && layer.alignPath) {
        tmp.set(0, 0, 0).addScaledVector(Nn, L.x).addScaledVector(Tn, L.y).addScaledVector(B, L.z);
        L.copy(tmp);
        tmp.set(0, 0, 0).addScaledVector(Nn, V.x).addScaledVector(Tn, V.y).addScaledVector(B, V.z);
        V.copy(tmp);
      }

      const j = i * 3;
      em[j] = P.x;
      em[j + 1] = P.y;
      em[j + 2] = P.z;
      pos[j] = P.x + L.x;
      pos[j + 1] = P.y + L.y;
      pos[j + 2] = P.z + L.z;
      vel[j] = V.x;
      vel[j + 1] = V.y;
      vel[j + 2] = V.z;
      pa[j] = uu;
      pa[j + 1] = rad;
      pa[j + 2] = ang;
      bl[i * 2] = birth;
      bl[i * 2 + 1] = life;
      sd[i * 4] = R();
      sd[i * 4 + 1] = R();
      sd[i * 4 + 2] = R();
      sd[i * 4 + 3] = R();
    }

    a.pos.needsUpdate = true;
    a.vel.needsUpdate = true;
    a.emit.needsUpdate = true;
    a.path.needsUpdate = true;
    a.bl.needsUpdate = true;
    a.seed.needsUpdate = true;

    u.uPathTex!.value = (pd ?? this.ctx.nullPath).tex;
    u.uClosed!.value = pd && pd.closed ? 1 : 0;
    u.uMotion!.value = pd && layer.motion === "path" ? 1 : 0;
    u.uPathTravel!.value = layer.pathTravel;
    u.uLoop!.value = layer.loop && !burst ? 1 : 0;
    u.uDur!.value = dur;
    u.uGravity!.value = layer.gravity;
    u.uDrag!.value = layer.drag;
    u.uOrbit!.value = layer.orbit;
    u.uConverge!.value = layer.converge;
    u.uTurbAmp!.value = layer.turbAmp;
    u.uTurbFreq!.value = layer.turbFreq;
    u.uTurbSpeed!.value = layer.turbSpeed;
    u.uStretch!.value = layer.stretch;
    u.uSpin!.value = layer.spin;
    u.uRotRand!.value = layer.rotRand;
    (u.uSize!.value as THREE.Vector2).set(layer.size[0], layer.size[1]);
    (u.uOffset!.value as THREE.Vector3).set(layer.pos[0], layer.pos[1], layer.pos[2]);
    (u.uAxis!.value as THREE.Vector3).copy(dir).applyQuaternion(rotQ);
    u.uShape!.value = Math.max(0, SPRITES.indexOf(layer.sprite));
    u.uSoft!.value = layer.soft;
    u.uHalo!.value = layer.halo;
    u.uDissolve!.value = layer.dissolve;
    u.uCore!.value = layer.core;
    u.uIntensity!.value = layer.intensity;
    u.uAdditive!.value = layer.additive;
    u.uHueVar!.value = layer.hueVar;
    u.uFlicker!.value = layer.flicker;
    u.uAlpha!.value = layer.alpha;
    u.uShade!.value = layer.shade;
    u.uTex!.value = this.ctx.blankTex;
    (u.uFlip!.value as THREE.Vector2).set(
      Math.max(1, Math.round(layer.flipCols || 1)),
      Math.max(1, Math.round(layer.flipRows || 1)),
    );
    u.uTexColor!.value = layer.texColor === false ? 0 : 1;
    u.uTexLuma!.value = layer.texLuma ? 1 : 0;
    u.uFlipFps!.value = layer.flipFps || 0;
    u.uToneCompress!.value = this.ctx.toneCompress;
    u.uDaylight!.value = this.ctx.surface.daylight;
    u.uContrastBoost!.value = this.ctx.surface.contrastBoost;
    u.uDarkRim!.value = this.ctx.surface.darkRim;
    u.uDaylightRole!.value = daylightRoleIndex(layer.daylightRole);
  }

  update(
    layer: VfxParticleLayerSpec,
    time: number,
    intensityScale: number,
    surface?: VfxSurfaceRenderState,
  ): number {
    const t = time - layer.start;
    const u = this.mat.uniforms;
    u.uTime!.value = t;
    u.uIntensity!.value = layer.intensity * intensityScale;
    if (surface) {
      u.uDaylight!.value = surface.daylight;
      u.uContrastBoost!.value = surface.contrastBoost;
      u.uDarkRim!.value = surface.darkRim;
    }
    const loop = (u.uLoop!.value as number) > 0.5;
    const end = (layer.emit === "burst" ? layer.burstSpread : layer.dur) + layer.life[1];
    this.obj.visible = layer.visible && t >= 0 && (loop || t <= end);
    return this.obj.visible ? Math.max(0, this.count) : 0;
  }

  dispose(): void {
    this.obj.geometry.dispose();
    this.mat.dispose();
    this.ramp.dispose();
  }
}

/* ───────────────────────── RibbonFX ───────────────────────── */

export class RibbonFX {
  readonly type = "ribbon" as const;
  readonly ramp: THREE.DataTexture;
  readonly mat: THREE.ShaderMaterial;
  readonly obj: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private hasPath = false;
  private readonly ctx: VfxLayerContext;

  constructor(ctx: VfxLayerContext) {
    this.ctx = ctx;
    this.ramp = makeRampTexture();
    const u = createSurfaceUniforms(this.ramp, ctx.blankTex, ctx);
    Object.assign(u, {
      uPathTex: { value: ctx.nullPath.tex },
      uClosed: { value: 0 },
      uFullMode: { value: 0 },
      uHead: { value: 0 },
      uTail: { value: 0 },
      uFrom: { value: 0 },
      uTo: { value: 1 },
      uLen: { value: 1 },
      uWidth: { value: 0.3 },
      uStrands: { value: 1 },
      uHelixR: { value: 0 },
      uHelixTurns: { value: 0 },
      uHelixSpin: { value: 0 },
      uJitAmp: { value: 0 },
      uJitFreq: { value: 6 },
      uJitRate: { value: 0 },
      uPin: { value: 0 },
      uStrandVar: { value: 0 },
      uFace: { value: 0 },
      uOffset: { value: new THREE.Vector3() },
      uEdgePow: { value: 2 },
      uBias: { value: 0 },
      uTailErode: { value: 0 },
      uAnchor: { value: 0 },
    });
    this.mat = createFxMaterial({
      name: "PressMakeVfxLabRibbonMat",
      vertexShader: R_VS,
      fragmentShader: R_FS,
      uniforms: u,
    });
    this.obj = new THREE.Mesh(ribbonGeometry(), this.mat);
    this.obj.name = "VfxLabRibbon";
    this.obj.frustumCulled = false;
    this.obj.userData.ignoreBounds = true;
  }

  recolor(layer: VfxRibbonLayerSpec): void {
    bakeRampTexture(this.ramp, layer);
  }

  sync(layer: VfxRibbonLayerSpec): void {
    const pd = layer.pathId ? this.ctx.paths.get(layer.pathId) ?? null : null;
    const u = this.mat.uniforms;
    this.hasPath = Boolean(pd);
    bakeRampTexture(this.ramp, layer);
    applySurfaceUniforms(u, layer, false, this.ctx);

    u.uPathTex!.value = (pd ?? this.ctx.nullPath).tex;
    u.uClosed!.value = pd && pd.closed ? 1 : 0;
    u.uFullMode!.value = layer.mode === "full" ? 1 : 0;
    u.uFrom!.value = Math.min(layer.pathFrom, layer.pathTo);
    u.uTo!.value = Math.max(layer.pathFrom, layer.pathTo);
    u.uLen!.value = layer.len;
    u.uWidth!.value = layer.width;
    const n = clamp(Math.round(layer.strands), 1, RIBBON_MAX_STRANDS);
    u.uStrands!.value = n;
    this.obj.geometry.instanceCount = n;
    u.uHelixR!.value = layer.helixR;
    u.uHelixTurns!.value = layer.helixTurns;
    u.uHelixSpin!.value = layer.helixSpin;
    u.uJitAmp!.value = layer.jitAmp;
    u.uJitFreq!.value = layer.jitFreq;
    u.uJitRate!.value = layer.jitRate;
    u.uPin!.value = layer.pin;
    u.uStrandVar!.value = layer.strandVar;
    u.uFace!.value = Math.max(0, FACES.indexOf(layer.face));
    (u.uOffset!.value as THREE.Vector3).set(layer.pos[0], layer.pos[1], layer.pos[2]);
    u.uEdgePow!.value = Math.max(0.2, layer.edgePow);
    u.uBias!.value = layer.bias;
    u.uTailErode!.value = layer.tailErode;
    u.uAnchor!.value = layer.anchor ? 1 : 0;
  }

  update(
    layer: VfxRibbonLayerSpec,
    time: number,
    intensityScale: number,
    surface?: VfxSurfaceRenderState,
  ): number {
    const t = time - layer.start;
    const u = this.mat.uniforms;
    const tn = clamp(t / Math.max(1e-4, layer.dur), 0, 1);
    this.obj.visible = layer.visible && this.hasPath && t >= 0 && t <= layer.dur;

    u.uTime!.value = t;
    u.uT!.value = tn;
    u.uIntensity!.value = layer.intensity * intensityScale;
    if (surface) {
      u.uDaylight!.value = surface.daylight;
      u.uContrastBoost!.value = surface.contrastBoost;
      u.uDarkRim!.value = surface.darkRim;
    }
    const from = u.uFrom!.value as number;
    const to = u.uTo!.value as number;
    if (layer.mode === "full") {
      u.uHead!.value = to;
      u.uTail!.value = from;
      u.uLen!.value = 1e3;
    } else {
      const tr = Math.max(0.01, layer.travel);
      u.uHead!.value = lerp(from, to, ease(layer.pathEase, tn / tr));
      u.uTail!.value =
        layer.tailDelay >= 1 ? from : lerp(from, to, ease(layer.pathEase, (tn - layer.tailDelay) / tr));
      u.uLen!.value = layer.len;
    }
    return 0;
  }

  dispose(): void {
    this.obj.geometry.dispose();
    this.mat.dispose();
    this.ramp.dispose();
  }
}

/* ───────────────────────── MeshFX ───────────────────────── */

export class MeshFX {
  readonly type = "mesh" as const;
  readonly ramp: THREE.DataTexture;
  readonly mat: THREE.ShaderMaterial;
  readonly obj: THREE.Mesh;
  private geoKey = "";
  private readonly ctx: VfxLayerContext;
  private readonly tmpP = new THREE.Vector3();
  private readonly tmpTn = new THREE.Vector3();
  private readonly tmpQ = new THREE.Quaternion();
  private readonly tmpQ2 = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpMat4 = new THREE.Matrix4();

  constructor(ctx: VfxLayerContext) {
    this.ctx = ctx;
    this.ramp = makeRampTexture();
    const u = createSurfaceUniforms(this.ramp, ctx.blankTex, ctx);
    Object.assign(u, {
      uTwist: { value: 0 },
      uWobble: { value: 0 },
      uWobTile: { value: 2 },
      uWobSpeed: { value: 1 },
      uWobPer: { value: 4 },
      uTimeV: { value: 0 },
      uBillboard: { value: 0 },
      uBillboardMat: { value: new THREE.Matrix3() },
      uBillboardScale: { value: new THREE.Vector3(1, 1, 1) },
      uFadeV0: { value: 0 },
      uFadeV1: { value: 0 },
      uFresnel: { value: 0 },
      uFresPow: { value: 2 },
      uPlaneMask: { value: 0 },
      uSpikeMask: { value: 0 },
    });
    this.mat = createFxMaterial({
      name: "PressMakeVfxLabMeshMat",
      vertexShader: M_VS,
      fragmentShader: M_FS,
      uniforms: u,
    });
    this.obj = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.obj.name = "VfxLabMesh";
    this.obj.frustumCulled = false;
    this.obj.userData.ignoreBounds = true;
  }

  recolor(layer: VfxMeshLayerSpec): void {
    bakeRampTexture(this.ramp, layer);
  }

  sync(layer: VfxMeshLayerSpec): void {
    const key = [layer.prim, layer.inner, layer.taper, layer.spikes, layer.seed].join("|");
    if (key !== this.geoKey) {
      this.obj.geometry.dispose();
      this.obj.geometry = primGeometry(layer);
      this.geoKey = key;
    }
    const u = this.mat.uniforms;
    bakeRampTexture(this.ramp, layer);
    applySurfaceUniforms(u, layer, WRAPPED_PRIMS[layer.prim], this.ctx);

    const wantDepthWrite = Boolean(layer.depthWrite);
    if (this.mat.depthWrite !== wantDepthWrite) {
      this.mat.depthWrite = wantDepthWrite;
      this.mat.needsUpdate = true;
    }

    u.uTwist!.value = layer.twist;
    u.uWobble!.value = layer.wobble;
    u.uWobTile!.value = layer.wobTile;
    u.uWobSpeed!.value = layer.wobSpeed;
    u.uWobPer!.value = Math.max(1, Math.round(layer.wobTile));
    u.uFadeV0!.value = layer.fadeV0;
    u.uFadeV1!.value = layer.fadeV1;
    u.uFresnel!.value = layer.fresnel;
    u.uFresPow!.value = layer.fresPow;
    u.uPlaneMask!.value = layer.prim === "plane" ? 1 : 0;
    u.uSpikeMask!.value = layer.prim === "spikes" || layer.prim === "burst" ? 1 : 0;
  }

  update(
    layer: VfxMeshLayerSpec,
    time: number,
    intensityScale: number,
    surface?: VfxSurfaceRenderState,
  ): number {
    const t = time - layer.start;
    const u = this.mat.uniforms;
    const tn = clamp(t / Math.max(1e-4, layer.dur), 0, 1);
    const o = this.obj;
    o.visible = layer.visible && t >= 0 && t <= layer.dur;
    u.uTime!.value = t;
    u.uTimeV!.value = t;
    u.uT!.value = tn;
    u.uIntensity!.value = layer.intensity * intensityScale;
    if (surface) {
      u.uDaylight!.value = surface.daylight;
      u.uContrastBoost!.value = surface.contrastBoost;
      u.uDarkRim!.value = surface.darkRim;
    }
    if (!o.visible) {
      o.position.set(0, 0, 0);
      o.quaternion.identity();
      o.scale.set(1, 1, 1);
      u.uBillboard!.value = 0;
      (u.uBillboardMat!.value as THREE.Matrix3).identity();
      (u.uBillboardScale!.value as THREE.Vector3).set(1, 1, 1);
      return 0;
    }

    const pd = layer.pathId ? this.ctx.paths.get(layer.pathId) ?? null : null;
    this.tmpQ.set(0, 0, 0, 1);
    o.position.set(layer.pos[0], layer.pos[1], layer.pos[2]);

    if (pd) {
      pd.sample(lerp(layer.pathFrom, layer.pathTo, ease(layer.pathEase, tn)), this.tmpP, this.tmpTn);
      o.position.add(this.tmpP);
      if (layer.alignPath && layer.facing !== "camera") {
        this.tmpQ.setFromUnitVectors(this.ctx.up, this.tmpTn);
      }
    }

    const s = Math.max(1e-4, evalCurve(layer.sizeCurve, tn));
    this.tmpQ2.setFromEuler(
      this.tmpEuler.set(layer.rot[0] * DEG2RAD, layer.rot[1] * DEG2RAD, layer.rot[2] * DEG2RAD),
    );

    if (layer.facing === "camera") {
      // View-space billboarding in M_VS: matches camera.quaternion * QX90 * rot * spin without touching the scene camera.
      this.tmpQ.copy(this.ctx.qx90).multiply(this.tmpQ2);
      this.tmpQ2.setFromAxisAngle(this.ctx.up, layer.spin * DEG2RAD * t);
      this.tmpQ.multiply(this.tmpQ2);
      this.tmpMat4.makeRotationFromQuaternion(this.tmpQ);
      (u.uBillboardMat!.value as THREE.Matrix3).setFromMatrix4(this.tmpMat4);
      (u.uBillboardScale!.value as THREE.Vector3).set(
        layer.size[0] * s,
        layer.size[1] * s,
        layer.size[2] * s,
      );
      u.uBillboard!.value = 1;
      o.quaternion.identity();
      o.scale.set(1, 1, 1);
    } else {
      u.uBillboard!.value = 0;
      this.tmpQ.multiply(this.tmpQ2);
      this.tmpQ2.setFromAxisAngle(this.ctx.up, layer.spin * DEG2RAD * t);
      this.tmpQ.multiply(this.tmpQ2);
      o.quaternion.copy(this.tmpQ);
      o.scale.set(layer.size[0] * s, layer.size[1] * s, layer.size[2] * s);
    }

    return 0;
  }

  dispose(): void {
    this.obj.geometry.dispose();
    this.mat.dispose();
    this.ramp.dispose();
  }
}

export type SpatialFxLayer = ParticleFX | RibbonFX | MeshFX;
