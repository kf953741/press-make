/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import {
  MeshFX,
  ParticleFX,
  RibbonFX,
  type SpatialFxLayer,
  type VfxLayerContext,
  type VfxSurfaceRenderState,
} from "./layers.js";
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
  type VfxPaletteInput,
  type VfxParticleLayerSpec,
  type VfxPresetDefinition,
  type VfxPresetId,
  type VfxRibbonLayerSpec,
  type VfxScreenCue,
  type VfxScreenLayerSpec,
  type VfxSpawnOptions,
  type VfxSurfaceMode,
  type VfxVec3Like,
} from "./types.js";

const DEFAULT_MAX_ACTIVE_INSTANCES = 32;
const DEFAULT_BASE_RENDER_ORDER = 10;

interface BoundSpatialLayer {
  readonly fx: SpatialFxLayer;
  layer: VfxParticleLayerSpec | VfxRibbonLayerSpec | VfxMeshLayerSpec;
}

interface PooledVfxResources {
  readonly preset: VfxPresetDefinition;
  readonly paths: Map<string, PathData>;
  readonly spatialLayers: BoundSpatialLayer[];
  screenLayers: VfxScreenLayerSpec[];
  mangaLayers: VfxMangaLayerSpec[];
  paletteKey: string;
}

interface ActiveVfxInstance {
  readonly root: THREE.Group;
  readonly instanceId: number;
  readonly startTime: number;
  readonly durationScale: number;
  readonly loop: boolean;
  readonly intensityScale: number;
  readonly surface: VfxSurfaceRenderState;
  resources: PooledVfxResources | undefined;
  particles: number;
  onScreenCue: ((cue: VfxScreenCue) => void) | undefined;
}

interface PendingScreenCue {
  readonly instance: ActiveVfxInstance;
  readonly cue: VfxScreenCue;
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

function resolveSurfaceState(
  mode: VfxSurfaceMode,
  contrastBoostInput: number | undefined,
  darkRimInput: number | undefined,
): VfxSurfaceRenderState {
  const daylight = mode === "dark" ? 0 : 1;
  const rawContrast = contrastBoostInput ?? 1.0;
  const contrastBoost = Number.isFinite(rawContrast) ? clamp(rawContrast, 0.5, 2.0) : 1.0;
  const defaultRim = daylight > 0.5 ? 1.0 : 0.0;
  const rawRim = darkRimInput ?? defaultRim;
  const darkRim = Number.isFinite(rawRim) ? clamp(rawRim, 0.0, 2.0) : defaultRim;
  return { daylight, contrastBoost, darkRim };
}

export function createVfxLabManager(
  scene: THREE.Scene,
  options?: VfxLabManagerOptions,
): VfxLabManager {
  const limit = options?.maxActiveInstances ?? DEFAULT_MAX_ACTIVE_INSTANCES;
  const maxActiveInstances = Number.isFinite(limit)
    ? Math.max(1, Math.floor(limit))
    : DEFAULT_MAX_ACTIVE_INSTANCES;
  const managerIntensityScale = options?.intensityScale ?? 1.0;
  const toneCompress = options?.toneCompress === false ? 0 : 1;
  const managerSurfaceMode: VfxSurfaceMode = options?.surfaceMode === "dark" ? "dark" : "daylight";
  const managerSurface = resolveSurfaceState(
    managerSurfaceMode,
    options?.contrastBoost,
    options?.darkRim,
  );
  const baseRenderOrder = options?.baseRenderOrder ?? DEFAULT_BASE_RENDER_ORDER;
  const managerOnScreenCue = options?.onScreenCue;

  const root = new THREE.Group();
  root.name = "PressMakeVfxLabRoot";
  root.userData.ignoreBounds = true;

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

  const pool = new Map<VfxPresetId, PooledVfxResources[]>();
  const activeList: ActiveVfxInstance[] = [];

  let disposed = false;
  let nextInstanceId = 0;
  let totalAllocated = 0;
  let poolHits = 0;
  let poolMisses = 0;
  let recycledOnOverflow = 0;
  let activeParticles = 0;
  let lastSimTime = 0;

  function allocateResources(preset: VfxPresetDefinition): PooledVfxResources {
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
      surface: managerSurface,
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
        spatialLayers.push({ fx, layer: rawLayer });
      } else if (rawLayer.type === "ribbon") {
        const fx = new RibbonFX(ctx);
        fx.sync(rawLayer);
        fx.obj.renderOrder = baseRenderOrder + idx + 1;
        spatialLayers.push({ fx, layer: rawLayer });
      } else if (rawLayer.type === "mesh") {
        const fx = new MeshFX(ctx);
        fx.sync(rawLayer);
        fx.obj.renderOrder = baseRenderOrder + idx + 1;
        spatialLayers.push({ fx, layer: rawLayer });
      }
    });

    totalAllocated += 1;
    return {
      preset,
      paths,
      spatialLayers,
      screenLayers,
      mangaLayers,
      paletteKey: "default",
    };
  }

  function applyPaletteIfNeeded(
    resources: PooledVfxResources,
    palette: VfxPaletteInput | undefined,
    targetKey: string,
  ): void {
    if (resources.paletteKey === targetKey) return;

    const layers = recolorLayers(resources.preset.layers, palette);
    let spatialIdx = 0;
    const nextScreen: VfxScreenLayerSpec[] = [];
    const nextManga: VfxMangaLayerSpec[] = [];

    for (const l of layers) {
      if (l.type === "screen") {
        nextScreen.push(l);
      } else if (l.type === "manga") {
        nextManga.push(l);
      } else {
        const bound = resources.spatialLayers[spatialIdx++];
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

    resources.screenLayers = nextScreen;
    resources.mangaLayers = nextManga;
    resources.paletteKey = targetKey;
  }

  function poolResources(resources: PooledVfxResources): void {
    const id = resources.preset.id;
    let bucket = pool.get(id);
    if (!bucket) {
      bucket = [];
      pool.set(id, bucket);
    }
    bucket.push(resources);
  }

  function releaseInstance(inst: ActiveVfxInstance): void {
    const resources = inst.resources;
    if (!resources) return;
    inst.resources = undefined;
    inst.onScreenCue = undefined;

    activeList.splice(activeList.indexOf(inst), 1);
    activeParticles -= inst.particles;
    inst.particles = 0;
    inst.root.visible = false;
    inst.root.position.set(0, 0, 0);
    inst.root.rotation.set(0, 0, 0);
    inst.root.scale.set(1, 1, 1);
    for (const bound of resources.spatialLayers) {
      bound.fx.obj.visible = false;
      bound.fx.obj.removeFromParent();
    }
    inst.root.removeFromParent();

    if (disposed) disposeResources(resources);
    else poolResources(resources);
  }

  function getLocalTime(inst: ActiveVfxInstance, clipDuration: number, simTime: number): number {
    const elapsed = (simTime - inst.startTime) / inst.durationScale;
    return inst.loop && elapsed >= 0 ? elapsed % clipDuration : elapsed;
  }

  function evaluateSpatial(inst: ActiveVfxInstance, resources: PooledVfxResources, localTime: number): void {
    inst.root.visible = localTime >= 0 && localTime <= resources.preset.duration;
    let particles = 0;
    for (const bound of resources.spatialLayers) {
      if (bound.fx.type === "particles") {
        particles += bound.fx.update(
          bound.layer as VfxParticleLayerSpec,
          localTime,
          inst.intensityScale,
          inst.surface,
        );
      } else if (bound.fx.type === "ribbon") {
        bound.fx.update(bound.layer as VfxRibbonLayerSpec, localTime, inst.intensityScale, inst.surface);
      } else {
        bound.fx.update(bound.layer as VfxMeshLayerSpec, localTime, inst.intensityScale, inst.surface);
      }
    }
    const visibleParticles = inst.root.visible ? particles : 0;
    activeParticles += visibleParticles - inst.particles;
    inst.particles = visibleParticles;
  }

  function collectScreenCues(
    inst: ActiveVfxInstance,
    resources: PooledVfxResources,
    simTime: number,
    localTime: number,
    pending: PendingScreenCue[],
  ): void {
    if (!inst.onScreenCue && !managerOnScreenCue) return;
    const enqueue = (cue: VfxScreenCue) => {
      pending.push({ instance: inst, cue });
    };

    for (const l of resources.screenLayers) {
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
      enqueue({
        instanceId: inst.instanceId,
        presetId: resources.preset.id,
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

    for (const l of resources.mangaLayers) {
      if (!l.visible) continue;
      const t = localTime - l.start;
      if (t < 0 || t > l.dur) continue;
      const progress = clamp(t / Math.max(1e-4, l.dur), 0, 1);
      const opacity = clamp(evalCurve(l.visCurve, progress), 0, 1) * l.opacity;
      if (opacity <= 0) continue;
      const baseRgb = hexToRgb(l.color);
      const flashAmount = l.mode === "impact" ? opacity * 0.35 : 0;
      enqueue({
        instanceId: inst.instanceId,
        presetId: resources.preset.id,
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
    dummy.visible = false;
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
    const preset = getVfxPreset(presetId);
    const palette = spawnOpts?.palette;
    const paletteKey = paletteCacheKey(palette);

    // The public transform belongs to this spawn. Only the render resources are recycled.
    const instanceRoot = new THREE.Group();
    instanceRoot.name = `VfxLab_${presetId}`;
    instanceRoot.userData.ignoreBounds = true;
    if (spawnOpts?.position) {
      readVec3(spawnOpts.position, tmpVec);
      instanceRoot.position.copy(tmpVec);
    }

    if (spawnOpts?.rotation) {
      readVec3(spawnOpts.rotation, tmpVec);
      instanceRoot.rotation.set(tmpVec.x, tmpVec.y, tmpVec.z);
    }
    if (typeof spawnOpts?.rotationY === "number") {
      instanceRoot.rotation.y = spawnOpts.rotationY;
    }

    if (spawnOpts?.scale !== undefined) {
      applyScale(instanceRoot, spawnOpts.scale);
    }

    while (activeList.length >= maxActiveInstances) {
      releaseInstance(activeList[0]!);
      if (disposed) return createInactiveHandle(presetId);
      recycledOnOverflow += 1;
    }

    const bucket = pool.get(presetId);
    const cached = bucket?.at(-1);
    const resources = cached ?? allocateResources(preset);
    applyPaletteIfNeeded(resources, palette, paletteKey);
    if (cached) {
      bucket!.pop();
      poolHits += 1;
    } else {
      poolMisses += 1;
    }
    for (const bound of resources.spatialLayers) {
      instanceRoot.add(bound.fx.obj);
    }

    const startTime = spawnOpts?.startTime ?? lastSimTime;
    const durationScale = spawnOpts?.durationScale ?? 1;
    const spawnSurfaceMode = spawnOpts?.surfaceMode ?? managerSurfaceMode;
    const spawnSurface =
      spawnOpts?.surfaceMode !== undefined ||
      spawnOpts?.contrastBoost !== undefined ||
      spawnOpts?.darkRim !== undefined
        ? resolveSurfaceState(
            spawnSurfaceMode,
            spawnOpts?.contrastBoost ?? (spawnSurfaceMode === managerSurfaceMode ? managerSurface.contrastBoost : undefined),
            spawnOpts?.darkRim ?? (spawnSurfaceMode === managerSurfaceMode ? managerSurface.darkRim : undefined),
          )
        : managerSurface;
    const inst: ActiveVfxInstance = {
      root: instanceRoot,
      instanceId: ++nextInstanceId,
      startTime: Number.isFinite(startTime) ? startTime : lastSimTime,
      durationScale: Number.isFinite(durationScale) ? Math.max(0.05, durationScale) : 1,
      loop: Boolean(spawnOpts?.loop),
      intensityScale: (spawnOpts?.intensityScale ?? 1) * managerIntensityScale,
      surface: spawnSurface,
      resources,
      particles: 0,
      onScreenCue: spawnOpts?.onScreenCue,
    };
    evaluateSpatial(inst, resources, getLocalTime(inst, preset.duration, lastSimTime));
    activeList.push(inst);
    (spawnOpts?.attachTo ?? root).add(instanceRoot);

    return {
      id: inst.instanceId,
      presetId,
      root: instanceRoot,
      duration: preset.duration * inst.durationScale,
      loop: inst.loop,
      isActive: () => !disposed && inst.resources !== undefined,
      setPosition(position: VfxVec3Like) {
        if (disposed || !inst.resources) return;
        readVec3(position, tmpVec);
        instanceRoot.position.copy(tmpVec);
      },
      setRotationY(rotationY: number) {
        if (disposed || !inst.resources) return;
        instanceRoot.rotation.y = rotationY;
      },
      setScale(scale: number | VfxVec3Like) {
        if (disposed || !inst.resources) return;
        applyScale(instanceRoot, scale);
      },
      stop() {
        if (!disposed) releaseInstance(inst);
      },
    };
  }

  function update(simTime: number): void {
    if (disposed || !Number.isFinite(simTime)) return;
    lastSimTime = simTime;
    if (activeList.length === 0) return;

    const pending: PendingScreenCue[] = [];
    const frameInstances = activeList.slice();
    for (let i = frameInstances.length - 1; i >= 0; i--) {
      const inst = frameInstances[i]!;
      const resources = inst.resources;
      if (!resources) continue;
      const localTime = getLocalTime(inst, resources.preset.duration, simTime);
      if (localTime > resources.preset.duration) {
        releaseInstance(inst);
        continue;
      }

      evaluateSpatial(inst, resources, localTime);
      if (inst.root.visible) collectScreenCues(inst, resources, simTime, localTime, pending);
    }

    // Cues may stop, spawn, reset or dispose effects. Deliver after evaluating the frame.
    for (const { instance, cue } of pending) {
      if (!instance.resources) continue;
      const callback = instance.onScreenCue;
      callback?.(cue);
      if (instance.resources && managerOnScreenCue !== callback) managerOnScreenCue?.(cue);
    }
  }

  function warmup(presetIds?: readonly VfxPresetId[]): void {
    if (disposed) return;
    const ids = presetIds ?? VFX_PRESET_IDS;
    for (const id of ids) {
      poolResources(allocateResources(getVfxPreset(id)));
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

  function disposeResources(resources: PooledVfxResources): void {
    for (const bound of resources.spatialLayers) {
      bound.fx.dispose();
    }
    for (const pd of resources.paths.values()) {
      pd.dispose();
    }
    resources.paths.clear();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    while (activeList.length > 0) {
      releaseInstance(activeList[activeList.length - 1]!);
    }
    for (const bucket of pool.values()) {
      for (const resources of bucket) {
        disposeResources(resources);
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
  scene.add(root);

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
