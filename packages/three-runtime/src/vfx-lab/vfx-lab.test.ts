/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { computeVisibleObjectBounds } from "../manifest-model-loader.js";
import {
  VFX_PALETTES,
  VFX_PALETTE_IDS,
  VFX_PRESET_IDS,
  createVfxLabManager,
  evalCurve,
  evalGradient,
  getVfxPreset,
  listVfxPresets,
  makeRampTexture,
  rng,
  type VfxPresetId,
  type VfxScreenCue,
} from "./index.js";

describe("vfx-lab GPU 3D VFX core & 26 skill presets", () => {
  it("exposes all 26 presets and 10 palettes with valid metadata and spatial layers", () => {
    expect(VFX_PRESET_IDS).toHaveLength(26);
    expect(VFX_PALETTE_IDS).toHaveLength(10);
    expect(listVfxPresets()).toHaveLength(26);
    expect(Object.keys(VFX_PALETTES)).toHaveLength(10);

    for (const id of VFX_PRESET_IDS) {
      const preset = getVfxPreset(id);
      expect(preset.id).toBe(id);
      expect(preset.duration).toBeGreaterThan(0);
      const spatialCount = preset.layers.filter(
        (l) => l.type === "particles" || l.type === "ribbon" || l.type === "mesh",
      ).length;
      expect(spatialCount, `preset ${id} must have spatial 3D layers`).toBeGreaterThanOrEqual(4);
    }
  });

  it("uses Three.js r174 DataTexture format/type/colorSpace for ramps and deterministic math", () => {
    const ramp = makeRampTexture();
    expect(ramp.format).toBe(THREE.RGBAFormat);
    expect(ramp.type).toBe(THREE.UnsignedByteType);
    expect(ramp.colorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(ramp.generateMipmaps).toBe(false);
    ramp.dispose();

    const r1 = rng(42);
    const r2 = rng(42);
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()]);
    expect(evalCurve([{ t: 0, v: 0 }, { t: 0.5, v: 1 }, { t: 1, v: 0 }], 0.5)).toBeCloseTo(1, 5);
    expect(evalGradient([{ t: 0, c: "#000000" }, { t: 1, c: "#ffffff" }], 0.5)).toEqual([0.5, 0.5, 0.5]);
  });

  it("spawns, updates (0.1/0.5/1.2), auto-recycles, resets, and disposes all 26 presets with ignoreBounds=true", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene, { maxActiveInstances: 32 });

    expect(mgr.root.userData.ignoreBounds).toBe(true);

    for (const presetId of VFX_PRESET_IDS) {
      const handle = mgr.spawn(presetId, {
        position: [1, 0, -2],
        rotationY: 0.75,
        scale: 1.2,
        startTime: 0,
      });
      expect(handle.isActive()).toBe(true);
      expect(handle.root.userData.ignoreBounds).toBe(true);

      let meshCount = 0;
      handle.root.traverse((obj) => {
        expect(obj.userData.ignoreBounds, `${presetId}:${obj.name} ignoreBounds`).toBe(true);
        if (obj instanceof THREE.Mesh) {
          meshCount++;
          expect(obj.frustumCulled, `${presetId}:${obj.name} frustumCulled`).toBe(false);
        }
      });
      expect(meshCount).toBeGreaterThanOrEqual(4);

      for (const t of [0.1, 0.5, 1.2]) {
        mgr.update(t);
        expect(handle.isActive(), `${presetId} active at t=${t}`).toBe(true);
      }

      // Past duration -> auto-recycles back into pool
      mgr.update(handle.duration + 0.05);
      expect(handle.isActive(), `${presetId} auto-recycled after duration`).toBe(false);
      expect(mgr.getActiveCount()).toBe(0);
    }

    // Verify VFX nodes never pollute visible scene Box3 bounds
    const hero = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshBasicMaterial());
    hero.position.set(0, 1, 0);
    scene.add(hero);
    mgr.spawn("meteor-strike", { position: [50, 0, 50], scale: 5, startTime: 0 });
    mgr.update(1.1);
    const bounds = computeVisibleObjectBounds(scene);
    expect(bounds.isEmpty()).toBe(false);
    const size = bounds.getSize(new THREE.Vector3());
    expect(size.x).toBeCloseTo(1, 3);
    expect(size.y).toBeCloseTo(2, 3);
    expect(size.z).toBeCloseTo(1, 3);

    mgr.reset();
    expect(mgr.getActiveCount()).toBe(0);
    mgr.dispose();
    expect(scene.children.includes(mgr.root)).toBe(false);
    // Idempotent dispose
    mgr.dispose();
  });

  it("reuses pooled underlying geometries and materials on subsequent spawns without reallocating", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene);

    const h1 = mgr.spawn("crescent-slash", { startTime: 0 });
    const firstRoot = h1.root;
    const firstGeoms = h1.root.children.map((c) => (c as THREE.Mesh).geometry);
    const firstMats = h1.root.children.map((c) => (c as THREE.Mesh).material);
    expect(mgr.getStats().totalAllocated).toBe(1);
    expect(mgr.getStats().poolMisses).toBe(1);
    expect(mgr.getStats().poolHits).toBe(0);

    mgr.update(2.0);
    expect(h1.isActive()).toBe(false);
    expect(mgr.getStats().pooledCount).toBe(1);

    const h2 = mgr.spawn("crescent-slash", { startTime: 2.0, position: [3, 0, 1] });
    expect(h2.root).toBe(firstRoot);
    expect(h2.root.children.map((c) => (c as THREE.Mesh).geometry)).toEqual(firstGeoms);
    expect(h2.root.children.map((c) => (c as THREE.Mesh).material)).toEqual(firstMats);
    expect(mgr.getStats().totalAllocated).toBe(1);
    expect(mgr.getStats().poolHits).toBe(1);

    // Stale handle h1 must not stop or move h2
    h1.setPosition([99, 99, 99]);
    h1.stop();
    expect(h2.isActive()).toBe(true);
    expect(h2.root.position.x).toBeCloseTo(3, 5);

    // Warmup pre-allocates into pool
    mgr.warmup(["flame-pillar", "frost-nova"]);
    expect(mgr.getStats().pooledCount).toBe(2);
    const h3 = mgr.spawn("flame-pillar", { startTime: 2.0 });
    expect(h3.isActive()).toBe(true);
    expect(mgr.getStats().poolHits).toBe(2);

    mgr.dispose();
  });

  it("enforces maxActiveInstances by recycling oldest active instance first", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene, { maxActiveInstances: 3 });

    const h1 = mgr.spawn("flame-pillar", { startTime: 0 });
    const h2 = mgr.spawn("frost-nova", { startTime: 0.1 });
    const h3 = mgr.spawn("level-up", { startTime: 0.2 });
    expect(mgr.getActiveCount()).toBe(3);

    const h4 = mgr.spawn("thunder-strike", { startTime: 0.3 });
    expect(mgr.getActiveCount()).toBe(3);
    expect(h1.isActive()).toBe(false);
    expect(h2.isActive()).toBe(true);
    expect(h3.isActive()).toBe(true);
    expect(h4.isActive()).toBe(true);
    expect(mgr.getStats().recycledOnOverflow).toBe(1);

    const h5 = mgr.spawn("rift-portal", { startTime: 0.4 });
    expect(mgr.getActiveCount()).toBe(3);
    expect(h2.isActive()).toBe(false);
    expect(h5.isActive()).toBe(true);
    expect(mgr.getStats().recycledOnOverflow).toBe(2);

    mgr.dispose();
  });

  it("recolors ramp textures for all 10 named palettes and custom hex arrays in-place", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene);

    const readRampSlice = (handleRoot: THREE.Group): number[] => {
      const firstMesh = handleRoot.children[0] as THREE.Mesh;
      const mat = firstMesh.material as THREE.ShaderMaterial;
      const rampTex = mat.uniforms.uRamp!.value as THREE.DataTexture;
      return Array.from((rampTex.image.data as Uint8Array).slice(0, 64));
    };

    const baseHandle = mgr.spawn("crescent-slash", { startTime: 0 });
    const baseBytes = readRampSlice(baseHandle.root);
    const firstMeshRef = baseHandle.root.children[0]!;
    baseHandle.stop();

    for (const pal of VFX_PALETTE_IDS) {
      const h = mgr.spawn("crescent-slash", { startTime: 0, palette: pal });
      expect(h.root.children[0]).toBe(firstMeshRef);
      const bytes = readRampSlice(h.root);
      expect(bytes).not.toEqual(baseBytes);
      h.stop();
    }

    const customHandle = mgr.spawn("crescent-slash", {
      startTime: 0,
      palette: ["#100020", "#ff00aa", "#fff0fb"],
    });
    const customBytes = readRampSlice(customHandle.root);
    expect(customBytes).not.toEqual(baseBytes);
    // First stop (#100020) has low green, higher blue than green
    expect(customBytes[0]!).toBeGreaterThanOrEqual(14);
    expect(customBytes[1]!).toBeLessThan(10);
    expect(customBytes[2]!).toBeGreaterThan(25);
    customHandle.stop();

    // Single-color custom hex recolor
    const singleHandle = mgr.spawn("flame-pillar", {
      startTime: 0,
      palette: ["#00e5ff"],
    });
    const singleBytes = readRampSlice(singleHandle.root);
    // Cyan hue -> blue + green dominate red
    expect(singleBytes[2]! + singleBytes[1]!).toBeGreaterThan(singleBytes[0]!);

    mgr.dispose();
  });

  it("emits onScreenCue for screen flash/shake and manga overlays without hijacking the camera", () => {
    const scene = new THREE.Scene();
    const managerCues: VfxScreenCue[] = [];
    const spawnCues: VfxScreenCue[] = [];
    const mgr = createVfxLabManager(scene, {
      onScreenCue: (cue) => managerCues.push(cue),
    });

    mgr.spawn("thunder-strike", {
      startTime: 0,
      onScreenCue: (cue) => spawnCues.push(cue),
    });

    // Thunder Strike flash starts at t=0.3, dur=0.3
    mgr.update(0.1);
    expect(managerCues).toHaveLength(0);

    mgr.update(0.35);
    expect(managerCues.length).toBeGreaterThan(0);
    expect(spawnCues).toHaveLength(managerCues.length);
    const thunderCue = managerCues[0]!;
    expect(thunderCue.presetId).toBe("thunder-strike");
    expect(thunderCue.flashAmount).toBeGreaterThan(0);
    expect(thunderCue.shakeAmp).toBeGreaterThan(0);
    expect(thunderCue.flashRgb[2]).toBeGreaterThan(0);

    // Manga cue emission
    managerCues.length = 0;
    mgr.spawn("manga-impact", { startTime: 0 });
    mgr.update(0.35);
    expect(managerCues.some((c) => c.presetId === "manga-impact" && c.manga?.mode === "impact")).toBe(true);
    expect(managerCues.some((c) => c.presetId === "manga-impact" && c.shakeAmp > 0)).toBe(true);

    mgr.dispose();
  });

  it("attaches to external Object3D, supports loop & durationScale, and resets cleanly", () => {
    const scene = new THREE.Scene();
    const hero = new THREE.Group();
    hero.position.set(4, 0, -3);
    scene.add(hero);

    const mgr = createVfxLabManager(scene);
    const h = mgr.spawn("spiral-ward", {
      attachTo: hero,
      loop: true,
      durationScale: 0.5,
      startTime: 0,
    });

    expect(h.root.parent).toBe(hero);
    // Even well past 1 duration, loop keeps it active
    mgr.update(10.0);
    expect(h.isActive()).toBe(true);
    expect(h.root.visible).toBe(true);

    mgr.reset();
    expect(h.isActive()).toBe(false);
    expect(mgr.getActiveCount()).toBe(0);
    expect(h.root.parent).toBe(mgr.root);
    expect(h.root.visible).toBe(false);

    mgr.dispose();
  });

  it("is 100% deterministic for identical simTime across resets", () => {
    const runSnapshot = (presets: readonly VfxPresetId[], sampleTime: number) => {
      const scene = new THREE.Scene();
      const cues: VfxScreenCue[] = [];
      const mgr = createVfxLabManager(scene, { onScreenCue: (c) => cues.push(c) });

      const capture = () => {
        cues.length = 0;
        const handles = presets.map((id, idx) =>
          mgr.spawn(id, {
            position: [idx * 2, 0, -idx],
            rotationY: idx * 0.4,
            scale: 1 + idx * 0.1,
            palette: idx % 2 === 0 ? "ember" : undefined,
            startTime: 0,
          }),
        );
        mgr.update(sampleTime);
        const snap = handles.map((h) => ({
          id: h.id,
          pos: h.root.position.toArray(),
          rot: [h.root.rotation.x, h.root.rotation.y, h.root.rotation.z],
          scale: h.root.scale.toArray(),
          children: h.root.children.map((c) => {
            const m = c as THREE.Mesh;
            const mat = m.material as THREE.ShaderMaterial;
            return {
              visible: m.visible,
              pos: m.position.toArray(),
              quat: m.quaternion.toArray(),
              scale: m.scale.toArray(),
              uTime: mat.uniforms.uTime?.value ?? null,
              uT: mat.uniforms.uT?.value ?? null,
              uHead: mat.uniforms.uHead?.value ?? null,
              uTail: mat.uniforms.uTail?.value ?? null,
            };
          }),
        }));
        const result = { snap, cues: cues.slice(), stats: mgr.getStats() };
        return result;
      };

      const first = capture();
      mgr.reset();
      const second = capture();
      mgr.dispose();
      return { first, second };
    };

    const { first, second } = runSnapshot(
      ["crescent-slash", "flame-pillar", "thunder-strike", "rift-portal", "level-up"],
      0.42,
    );
    expect(second.snap).toEqual(first.snap);
    expect(second.cues).toEqual(first.cues);
    expect(second.stats.activeCount).toBe(first.stats.activeCount);
    expect(second.stats.activeParticles).toBe(first.stats.activeParticles);
  });

  it("disposes all GPU resources cleanly on manager.dispose()", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene);
    const h = mgr.spawn("arcane-comet", { startTime: 0 });

    const spies: ReturnType<typeof vi.spyOn>[] = [];
    for (const child of h.root.children) {
      const m = child as THREE.Mesh;
      const mat = m.material as THREE.ShaderMaterial;
      spies.push(vi.spyOn(m.geometry, "dispose"));
      spies.push(vi.spyOn(mat, "dispose"));
      const ramp = mat.uniforms.uRamp?.value as THREE.DataTexture | undefined;
      if (ramp) spies.push(vi.spyOn(ramp, "dispose"));
    }

    mgr.dispose();
    expect(spies.length).toBeGreaterThan(10);
    for (const spy of spies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});
