/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import { MeshFX, ParticleFX, RibbonFX, type SpatialFxLayer, type VfxLayerContext } from "./layers.js";
import { clamp, evalCurve, hexToRgb, paletteCacheKey, recolorLayers } from "./math.js";
import { PathData } from "./path-data.js";
import { getVfxPreset } from "./presets.js";
import {
  VFX_PRESET_IDS,
  type VfxInstanceHandle,
  type VfxLabManager,
  type VfxLabManagerOptions,
  type VfxLabStats,
  type VfxLayerSpec,
  type VfxMangaLayerSpec,
  type VfxMeshLayerSpec,
  type VfxParticleLayerSpec,
  type VfxPresetDefinition,
  type VfxPresetId,
  type VfxRibbonLayerSpec,
  type VfxScreenCue,
  type VfxScreenLayerSpec,
  type VfxSpawnOptions,
  type VfxVec3Like,
} from "./types.js";

const DEFAULT_MAX_ACTIVE_INSTANCES = 32;
const DEFAULT_BASE_RENDER_ORDER = 10;

interface BoundSpatialLayer {
  readonly fx: SpatialFxLayer;
  layer: VfxParticleLayerSpec | VfxRibbonLayerSpec | VfxMeshLayerSpec;
}

interface InternalVfxInstance {
  readonly presetId: VfxPresetId;
  readonly preset: VfxPresetDefinition;
  readonly root: THREE.Group;
  readonly paths: Map<string, PathData>;
  readonly spatialLayers: BoundSpatialLayer[];
  screenLayers: VfxScreenLayerSpec[];
  mangaLayers: VfxMangaLayerSpec[];
  paletteKey: string;

  active: boolean;
  generation: number;
  instanceId: number;
  startTime: number;
  durationScale: number;
  loop: boolean;
  intensityScale: number;
  onScreenCue: ((cue: VfxScreenCue) => void) | undefined;
}

function readVec3(input: VfxVec3Like, out: THREE.Vector3): void {
  if (Array.isArray(input)) {
    out.set(input[0] ?? 0, input[1] ?? 0, input[2] ?? 0);
  } else {
    const v = input as { readonly x: number; readonly y: number; readonly z: number };
    out.set(v.x, v.y, v.z);
  }
}

function applyScale(target: THREE.Object3D, scale: number | VfxVec3Like): void {
  if (typeof scale === "number") {
    const s = Math.max(1e-4, scale);
    target.scale.set(s, s, s);
  } else if (Array.isArray(scale)) {
    target.scale.set(
      Math.max(1e-4, scale[0] ?? 1),
      Math.max(1e-4, scale[1] ?? 1),
      Math.max(1e-4, scale[2] ?? 1),
    );
  } else {
    const v = scale as { readonly x: number; readonly y: number; readonly z: number };
    target.scale.set(Math.max(1e-4, v.x), Math.max(1e-4, v.y), Math.max(1e-4, v.z));
  }
}

export function createVfxLabManager(
  scene: THREE.Scene,
  options?: VfxLabManagerOptions,
): VfxLabManager {
  const maxActiveInstances = Math.max(
    1,
    Math.floor(options?.maxActiveInstances ?? DEFAULT_MAX_ACTIVE_INSTANCES),
  );
  const managerIntensityScale = options?.intensityScale ?? 1.0;
  const toneCompress = options?.toneCompress === false ? 0 : 1;
  const baseRenderOrder = options?.baseRenderOrder ?? DEFAULT_BASE_RENDER_ORDER;
  const managerOnScreenCue = options?.onScreenCue;

  const root = new THREE.Group();
  root.name = "PressMakeVfxLabRoot";
  root.userData.ignoreBounds = true;
  scene.add(root);

  const nullPath = new PathData();
  nullPath.update({
    id: "__null__",
    name: "Null",
    points: [
      [0, 0, 0],
      [0, 1, 0],
    ],
  });

  const blankTex = new THREE.DataTexture(
    new Uint8Array([255, 255, 255, 255]),
    1,
    1,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  blankTex.colorSpace = THREE.LinearSRGBColorSpace;
  blankTex.needsUpdate = true;

  const up = new THREE.Vector3(0, 1, 0);
  const qx90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
  const tmpVec = new THREE.Vector3();

  const pool = new Map<VfxPresetId, InternalVfxInstance[]>();
  const activeList: InternalVfxInstance[] = [];

  let disposed = false;
  let nextInstanceId = 0;
  let totalAllocated = 0;
  let poolHits = 0;
  let poolMisses = 0;
  let recycledOnOverflow = 0;
  let activeParticles = 0;
  let lastSimTime = 0;

  function allocateInstance(presetId: VfxPresetId): InternalVfxInstance {
    const preset = getVfxPreset(presetId);
    const instRoot = new THREE.Group();
    instRoot.name = `VfxLab_${presetId}`;
    instRoot.userData.ignoreBounds = true;
    instRoot.visible = false;
    root.add(instRoot);

    const paths = new Map<string, PathData>();
    for (const p of preset.paths) {
      const pd = new PathData();
      pd.update(p);
      paths.set(p.id, pd);
    }

    const ctx: VfxLayerContext = {
      paths,
      nullPath,
      blankTex,
      up,
      qx90,
      toneCompress,
    };

    const spatialLayers: BoundSpatialLayer[] = [];
    const screenLayers: VfxScreenLayerSpec[] = [];
    const mangaLayers: VfxMangaLayerSpec[] = [];

    preset.layers.forEach((rawLayer: VfxLayerSpec, idx: number) => {
      if (rawLayer.type === "screen") {
        screenLayers.push({ ...rawLayer });
        return;
      }
      if (rawLayer.type === "manga") {
        mangaLayers.push({ ...rawLayer });
        return;
      }

      if (rawLayer.type === "particles") {
        const fx = new ParticleFX(ctx);
        fx.sync(rawLayer);
        fx.obj.renderOrder = baseRenderOrder + idx + 1;
        fx.obj.userData.ignoreBounds = true;
        fx.obj.frustumCulled = false;
        instRoot.add(fx.obj);
        spatialLayers.push({ fx, layer: rawLayer });
      } else if (rawLayer.type === "ribbon") {
        const fx = new RibbonFX(ctx);
        fx.sync(rawLayer);
        fx.obj.renderOrder = baseRenderOrder + idx + 1;
        fx.obj.userData.ignoreBounds = true;
        fx.obj.frustumCulled = false;
        instRoot.add(fx.obj);
        spatialLayers.push({ fx, layer: rawLayer });
      } else if (rawLayer.type === "mesh") {
        const fx = new MeshFX(ctx);
        fx.sync(rawLayer);
        fx.obj.renderOrder = baseRenderOrder + idx + 1;
        fx.obj.userData.ignoreBounds = true;
        fx.obj.frustumCulled = false;
        instRoot.add(fx.obj);
        spatialLayers.push({ fx, layer: rawLayer });
      }
    });

    totalAllocated += 1;
    return {
      presetId,
      preset,
      root: instRoot,
      paths,
      spatialLayers,
      screenLayers,
      mangaLayers,
      paletteKey: "default",
      active: false,
      generation: 0,
      instanceId: -1,
      startTime: 0,
      durationScale: 1,
      loop: false,
      intensityScale: managerIntensityScale,
      onScreenCue: undefined,
    };
  }

  function applyPaletteIfNeeded(inst: InternalVfxInstance, spawnOpts?: VfxSpawnOptions): void {
    const targetKey = paletteCacheKey(spawnOpts?.palette);
    if (inst.paletteKey === targetKey) return;

    const layers = recolorLayers(inst.preset.layers, spawnOpts?.palette);
    let spatialIdx = 0;
    const nextScreen: VfxScreenLayerSpec[] = [];
    const nextManga: VfxMangaLayerSpec[] = [];

    for (const l of layers) {
      if (l.type === "screen") {
        nextScreen.push(l);
      } else if (l.type === "manga") {
        nextManga.push(l);
      } else {
        const bound = inst.spatialLayers[spatialIdx++];
        if (!bound) continue;
        if (bound.fx.type === "particles" && l.type === "particles") {
          bound.layer = l;
          bound.fx.recolor(l);
        } else if (bound.fx.type === "ribbon" && l.type === "ribbon") {
          bound.layer = l;
          bound.fx.recolor(l);
        } else if (bound.fx.type === "mesh" && l.type === "mesh") {
          bound.layer = l;
          bound.fx.recolor(l);
        }
      }
    }

    inst.screenLayers = nextScreen;
    inst.mangaLayers = nextManga;
    inst.paletteKey = targetKey;
  }

  function releaseInstance(inst: InternalVfxInstance): void {
    if (!inst.active) return;
    inst.active = false;
    inst.generation += 1;
    inst.onScreenCue = undefined;
    inst.root.visible = false;
    inst.root.position.set(0, 0, 0);
    inst.root.rotation.set(0, 0, 0);
    inst.root.scale.set(1, 1, 1);
    for (const bound of inst.spatialLayers) {
      bound.fx.obj.visible = false;
    }
    if (inst.root.parent !== root) {
      root.add(inst.root);
    }

    const idx = activeList.indexOf(inst);
    if (idx !== -1) activeList.splice(idx, 1);

    let bucket = pool.get(inst.presetId);
    if (!bucket) {
      bucket = [];
      pool.set(inst.presetId, bucket);
    }
    bucket.push(inst);
  }

  function evaluateSpatial(inst: InternalVfxInstance, localTime: number): number {
    let particles = 0;
    for (const bound of inst.spatialLayers) {
      if (bound.fx.type === "particles") {
        particles += bound.fx.update(bound.layer as VfxParticleLayerSpec, localTime, inst.intensityScale);
      } else if (bound.fx.type === "ribbon") {
        bound.fx.update(bound.layer as VfxRibbonLayerSpec, localTime, inst.intensityScale);
      } else {
        bound.fx.update(bound.layer as VfxMeshLayerSpec, localTime, inst.intensityScale);
      }
    }
    return particles;
  }

  function emitScreenCues(inst: InternalVfxInstance, simTime: number, localTime: number): void {
    const instCb = inst.onScreenCue;
    const mgrCb = managerOnScreenCue;
    if (!instCb && !mgrCb) return;

    const dispatch = (cue: VfxScreenCue) => {
      if (instCb) instCb(cue);
      if (mgrCb && mgrCb !== instCb) mgrCb(cue);
    };

    for (const l of inst.screenLayers) {
      if (!l.visible) continue;
      const t = localTime - l.start;
      if (t < 0 || t > l.dur) continue;
      const progress = clamp(t / Math.max(1e-4, l.dur), 0, 1);
      const k = clamp(evalCurve(l.visCurve, progress), 0, 1);
      const baseRgb = hexToRgb(l.flashColor);
      const flashAmount = k * l.flashAmt;
      const shakeAmp = l.shakeAmp * k;
      const f = l.shakeFreq;
      const shakeX = shakeAmp * (Math.sin(t * f * 6.2831853) * 0.6 + Math.sin(t * f * 15.7 + 1.3) * 0.4);
      const shakeY = shakeAmp * (Math.cos(t * f * 5.1 + 0.7) * 0.6 + Math.sin(t * f * 13.1 + 2.1) * 0.4);
      dispatch({
        instanceId: inst.instanceId,
        presetId: inst.presetId,
        simTime,
        localTime,
        progress,
        flashRgb: [baseRgb[0] * flashAmount, baseRgb[1] * flashAmount, baseRgb[2] * flashAmount],
        flashColor: l.flashColor,
        flashAmount,
        shakeAmp,
        shakeX,
        shakeY,
        shakeFreq: f,
      });
    }

    for (const l of inst.mangaLayers) {
      if (!l.visible) continue;
      const t = localTime - l.start;
      if (t < 0 || t > l.dur) continue;
      const progress = clamp(t / Math.max(1e-4, l.dur), 0, 1);
      const opacity = clamp(evalCurve(l.visCurve, progress), 0, 1) * l.opacity;
      if (opacity <= 0) continue;
      const baseRgb = hexToRgb(l.color);
      const flashAmount = l.mode === "impact" ? opacity * 0.35 : 0;
      dispatch({
        instanceId: inst.instanceId,
        presetId: inst.presetId,
        simTime,
        localTime,
        progress,
        flashRgb: [baseRgb[0] * flashAmount, baseRgb[1] * flashAmount, baseRgb[2] * flashAmount],
        flashColor: l.color,
        flashAmount,
        shakeAmp: 0,
        shakeX: 0,
        shakeY: 0,
        shakeFreq: 0,
        manga: {
          mode: l.mode,
          color: l.color,
          opacity,
          density: l.density,
        },
      });
    }
  }

  function createInactiveHandle(presetId: VfxPresetId): VfxInstanceHandle {
    const dummy = new THREE.Group();
    dummy.userData.ignoreBounds = true;
    return {
      id: -1,
      presetId,
      root: dummy,
      duration: 0,
      loop: false,
      isActive: () => false,
      setPosition: () => {},
      setRotationY: () => {},
      setScale: () => {},
      stop: () => {},
    };
  }

  function spawn(presetId: VfxPresetId, spawnOpts?: VfxSpawnOptions): VfxInstanceHandle {
    if (disposed) return createInactiveHandle(presetId);

    if (activeList.length >= maxActiveInstances) {
      const oldest = activeList[0];
      if (oldest) {
        releaseInstance(oldest);
        recycledOnOverflow += 1;
      }
    }

    const bucket = pool.get(presetId);
    let inst: InternalVfxInstance;
    if (bucket && bucket.length > 0) {
      inst = bucket.pop()!;
      poolHits += 1;
    } else {
      inst = allocateInstance(presetId);
      poolMisses += 1;
    }

    applyPaletteIfNeeded(inst, spawnOpts);

    inst.active = true;
    inst.generation += 1;
    inst.instanceId = ++nextInstanceId;
    inst.startTime = spawnOpts?.startTime ?? lastSimTime;
    inst.durationScale = Math.max(0.05, spawnOpts?.durationScale ?? 1);
    inst.loop = Boolean(spawnOpts?.loop);
    inst.intensityScale = (spawnOpts?.intensityScale ?? 1) * managerIntensityScale;
    inst.onScreenCue = spawnOpts?.onScreenCue;

    const targetParent = spawnOpts?.attachTo ?? root;
    if (inst.root.parent !== targetParent) {
      targetParent.add(inst.root);
    }

    inst.root.position.set(0, 0, 0);
    if (spawnOpts?.position) {
      readVec3(spawnOpts.position, tmpVec);
      inst.root.position.copy(tmpVec);
    }

    inst.root.rotation.set(0, 0, 0);
    if (spawnOpts?.rotation) {
      readVec3(spawnOpts.rotation, tmpVec);
      inst.root.rotation.set(tmpVec.x, tmpVec.y, tmpVec.z);
    }
    if (typeof spawnOpts?.rotationY === "number") {
      inst.root.rotation.y = spawnOpts.rotationY;
    }

    inst.root.scale.set(1, 1, 1);
    if (spawnOpts?.scale !== undefined) {
      applyScale(inst.root, spawnOpts.scale);
    }

    inst.root.visible = true;
    evaluateSpatial(inst, 0);
    activeList.push(inst);

    const expectedGen = inst.generation;
    const duration = inst.preset.duration * inst.durationScale;
    const loop = inst.loop;

    return {
      id: inst.instanceId,
      presetId,
      root: inst.root,
      duration,
      loop,
      isActive: () => !disposed && inst.active && inst.generation === expectedGen,
      setPosition(position: VfxVec3Like) {
        if (disposed || !inst.active || inst.generation !== expectedGen) return;
        readVec3(position, tmpVec);
        inst.root.position.copy(tmpVec);
      },
      setRotationY(rotationY: number) {
        if (disposed || !inst.active || inst.generation !== expectedGen) return;
        inst.root.rotation.y = rotationY;
      },
      setScale(scale: number | VfxVec3Like) {
        if (disposed || !inst.active || inst.generation !== expectedGen) return;
        applyScale(inst.root, scale);
      },
      stop() {
        if (disposed || !inst.active || inst.generation !== expectedGen) return;
        releaseInstance(inst);
      },
    };
  }

  function update(simTime: number): void {
    if (disposed) return;
    lastSimTime = simTime;
    let totalParticles = 0;

    for (let i = activeList.length - 1; i >= 0; i--) {
      const inst = activeList[i]!;
      const elapsed = (simTime - inst.startTime) / inst.durationScale;
      if (elapsed < 0) {
        inst.root.visible = false;
        continue;
      }
      const clipDuration = Math.max(1e-4, inst.preset.duration);
      if (!inst.loop && elapsed > clipDuration) {
        releaseInstance(inst);
        continue;
      }

      const localTime = inst.loop
        ? ((elapsed % clipDuration) + clipDuration) % clipDuration
        : elapsed;
      inst.root.visible = true;
      totalParticles += evaluateSpatial(inst, localTime);
      emitScreenCues(inst, simTime, localTime);
    }

    activeParticles = totalParticles;
  }

  function warmup(presetIds?: readonly VfxPresetId[]): void {
    if (disposed) return;
    const ids = presetIds ?? VFX_PRESET_IDS;
    for (const id of ids) {
      const inst = allocateInstance(id);
      let bucket = pool.get(id);
      if (!bucket) {
        bucket = [];
        pool.set(id, bucket);
      }
      bucket.push(inst);
    }
  }

  function reset(): void {
    if (disposed) return;
    while (activeList.length > 0) {
      releaseInstance(activeList[activeList.length - 1]!);
    }
    lastSimTime = 0;
    activeParticles = 0;
    nextInstanceId = 0;
    recycledOnOverflow = 0;
  }

  function getActiveCount(): number {
    return activeList.length;
  }

  function getStats(): VfxLabStats {
    let pooledCount = 0;
    for (const bucket of pool.values()) {
      pooledCount += bucket.length;
    }
    return {
      activeCount: activeList.length,
      pooledCount,
      totalAllocated,
      maxActiveInstances,
      poolHits,
      poolMisses,
      recycledOnOverflow,
      activeParticles,
      lastSimTime,
    };
  }

  function disposeInstance(inst: InternalVfxInstance): void {
    inst.active = false;
    inst.generation += 1;
    inst.onScreenCue = undefined;
    for (const bound of inst.spatialLayers) {
      inst.root.remove(bound.fx.obj);
      bound.fx.dispose();
    }
    for (const pd of inst.paths.values()) {
      pd.dispose();
    }
    inst.paths.clear();
    if (inst.root.parent) {
      inst.root.parent.remove(inst.root);
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const inst of activeList.splice(0, activeList.length)) {
      disposeInstance(inst);
    }
    for (const bucket of pool.values()) {
      for (const inst of bucket) {
        disposeInstance(inst);
      }
    }
    pool.clear();
    nullPath.dispose();
    blankTex.dispose();
    if (root.parent) {
      root.parent.remove(root);
    }
    activeParticles = 0;
  }

  if (options?.warmup && options.warmup.length > 0) {
    warmup(options.warmup);
  }

  return {
    root,
    spawn,
    update,
    warmup,
    reset,
    getActiveCount,
    getStats,
    dispose,
  };
}
