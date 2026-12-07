/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { computeVisibleObjectBounds } from "../manifest-model-loader.js";
import {
  M_FS,
  NOISE_TYPES,
  R_FS,
  R_VS,
  VFX_PALETTES,
  VFX_PALETTE_IDS,
  VFX_PRESET_IDS,
  createVfxLabManager,
  evalCurve,
  evalGradient,
  getVfxPreset,
  listVfxPresets,
  makeRampTexture,
  parseVfxRecipe,
  rng,
  sanitizeVfxRecipe,
  spikesGeo,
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
    expect(h2.root).not.toBe(firstRoot);
    expect(firstRoot.parent).toBeNull();
    expect(firstRoot.children).toHaveLength(0);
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

  it("isolates concurrent copies of a preset and detaches the old handle on overflow", () => {
    const mgr = createVfxLabManager(new THREE.Scene(), { maxActiveInstances: 2 });
    const a = mgr.spawn("thunder-strike", { palette: "ember", durationScale: 0.5, loop: true });
    const b = mgr.spawn("thunder-strike", { palette: "frost", durationScale: 2 });
    const particle = (root: THREE.Group) =>
      root.children.find((c) => c.name === "VfxLabParticles") as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const aMesh = particle(a.root);
    const bMesh = particle(b.root);
    const ramp = (mesh: typeof aMesh) => Array.from(mesh.material.uniforms.uRamp!.value.image.data as Uint8Array);

    mgr.update(0.4);
    expect(aMesh.geometry).not.toBe(bMesh.geometry);
    expect(aMesh.material).not.toBe(bMesh.material);
    expect(aMesh.material.uniforms.uTime!.value - bMesh.material.uniforms.uTime!.value).toBeCloseTo(0.6);
    const bRamp = ramp(bMesh);
    expect(ramp(aMesh)).not.toEqual(bRamp);
    mgr.update(a.duration + 0.4);
    expect(a.isActive()).toBe(true);
    expect(b.isActive()).toBe(true);

    const c = mgr.spawn("thunder-strike", { position: [3, 0, 0], palette: "rose" });
    expect(particle(c.root)).toBe(aMesh);
    expect(a.isActive()).toBe(false);
    expect(a.root.children).toHaveLength(0);
    a.root.removeFromParent();
    a.root.position.set(9, 9, 9);
    a.setPosition([9, 9, 9]);
    a.setRotationY(2);
    a.setScale(5);
    a.stop();
    expect(c.isActive()).toBe(true);
    expect(c.root.parent).toBe(mgr.root);
    expect(c.root.position.toArray()).toEqual([3, 0, 0]);
    expect(c.root.rotation.y).toBe(0);
    expect(c.root.scale.toArray()).toEqual([1, 1, 1]);
    expect(ramp(bMesh)).toEqual(bRamp);
    expect(mgr.getActiveCount()).toBe(2);
    mgr.dispose();
  });

  it("rejects malformed spawns without evicting the active effect or losing its resources", () => {
    const scene = new THREE.Scene();
    const unknown = "constructor" as VfxPresetId;
    expect(() => createVfxLabManager(scene, { warmup: ["crescent-slash", unknown] })).toThrow(/Unknown VFX Lab preset/);
    expect(scene.children).toHaveLength(0);

    const mgr = createVfxLabManager(scene, { maxActiveInstances: 1 });
    const active = mgr.spawn("crescent-slash");
    const geometry = (active.root.children[0] as THREE.Mesh).geometry;
    const disposeGeometry = vi.spyOn(geometry, "dispose");
    expect(() => mgr.spawn(unknown)).toThrow(/Unknown VFX Lab preset/);
    const invalidPalette = ["#ffffff", null] as unknown as readonly string[];
    expect(() => mgr.spawn("crescent-slash", { palette: invalidPalette })).toThrow(TypeError);
    expect(active.isActive()).toBe(true);
    expect(mgr.root.children).toEqual([active.root]);
    expect(mgr.getStats()).toMatchObject({ activeCount: 1, totalAllocated: 1, recycledOnOverflow: 0 });
    mgr.dispose();
    expect(disposeGeometry).toHaveBeenCalledTimes(1);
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

  it("cancels queued cues and clears frame state when a screen handler resets the manager", () => {
    const scene = new THREE.Scene();
    const actor = new THREE.Group();
    scene.add(actor);
    const onScreenCue = vi.fn();
    const mgr = createVfxLabManager(scene, { onScreenCue });
    const older = mgr.spawn("thunder-strike", { attachTo: actor });
    const resetFromCue = vi.fn(() => mgr.reset());
    const newer = mgr.spawn("manga-impact", { attachTo: actor, onScreenCue: resetFromCue });

    mgr.update(0.35);
    expect(resetFromCue).toHaveBeenCalledTimes(1);
    expect(onScreenCue).not.toHaveBeenCalled();
    expect(older.isActive()).toBe(false);
    expect(newer.isActive()).toBe(false);
    expect(actor.children).toHaveLength(0);
    expect(mgr.getStats()).toMatchObject({
      activeCount: 0,
      pooledCount: 2,
      activeParticles: 0,
      lastSimTime: 0,
    });

    const restarted = mgr.spawn("thunder-strike");
    expect(restarted.id).toBe(older.id);
    mgr.update(0.35);
    expect(onScreenCue).toHaveBeenCalled();
    mgr.dispose();
  });

  it("hides scheduled loops before their start across time jumps", () => {
    const mgr = createVfxLabManager(new THREE.Scene());
    const h = mgr.spawn("heart-flutter", { loop: true, startTime: 2 });
    expect(h.root.visible).toBe(false);
    expect(h.root.children.every((child) => !child.visible)).toBe(true);
    expect(mgr.getStats().activeParticles).toBe(0);

    mgr.update(2.2);
    expect(h.root.visible).toBe(true);
    expect(mgr.getStats().activeParticles).toBeGreaterThan(0);
    mgr.update(1.9);
    expect(h.root.visible).toBe(false);
    expect(h.root.children.every((child) => !child.visible)).toBe(true);
    expect(mgr.getStats().activeParticles).toBe(0);
    mgr.update(Number.NaN);
    expect(mgr.getStats().lastSimTime).toBe(1.9);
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
    expect(h.root.parent).toBeNull();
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
      mgr.update(0.9);
      mgr.reset();
      const second = capture();
      mgr.dispose();
      return { first, second };
    };

    const { first, second } = runSnapshot(
      ["crescent-slash", "flame-pillar", "thunder-strike", "rift-portal", "level-up"],
      0.05,
    );
    expect(second.snap).toEqual(first.snap);
    expect(second.cues).toEqual(first.cues);
    expect(second.stats.activeCount).toBe(first.stats.activeCount);
    expect(second.stats.activeParticles).toBe(first.stats.activeParticles);
  });

  it("disposes active and pooled geometries, materials, ramps and shared or per-preset textures once", () => {
    const scene = new THREE.Scene();
    const actor = new THREE.Group();
    scene.add(actor);
    const mgr = createVfxLabManager(scene);
    const active = mgr.spawn("arcane-comet", { attachTo: actor });
    const pooled = mgr.spawn("flame-pillar");

    const resources = new Set<THREE.BufferGeometry | THREE.ShaderMaterial | THREE.DataTexture>();
    const paths = new Set<THREE.DataTexture>();
    for (const h of [active, pooled]) {
      for (const child of h.root.children) {
        const { geometry, material } = child as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
        resources.add(geometry).add(material);
        for (const name of ["uRamp", "uPathTex", "uTex"]) {
          const texture = material.uniforms[name]?.value;
          if (texture instanceof THREE.DataTexture) {
            resources.add(texture);
            if (name === "uPathTex") paths.add(texture);
          }
        }
      }
    }
    expect(paths.size).toBeGreaterThan(1);
    const spies = Array.from(resources, (resource) => vi.spyOn(resource, "dispose"));

    pooled.stop();
    expect(mgr.getStats().pooledCount).toBe(1);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    mgr.dispose();
    mgr.dispose();
    expect(scene.children).toEqual([actor]);
    expect(actor.children).toHaveLength(0);
    expect(active.root.visible).toBe(false);
    expect(spies.length).toBeGreaterThan(10);
    for (const spy of spies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });

  it("supports daylight high-contrast mode (default) and dark mode with premultiplied dual-blend uniforms and pooled overrides", () => {
    const scene = new THREE.Scene();
    const daylightMgr = createVfxLabManager(scene, {
      contrastBoost: 1.35,
      darkRim: 1.2,
    });
    const hDay = daylightMgr.spawn("crescent-slash", { startTime: 0 });
    daylightMgr.update(0.3);

    for (const child of hDay.root.children) {
      const mat = (child as THREE.Mesh).material as THREE.ShaderMaterial;
      expect(mat.premultipliedAlpha).toBe(true);
      expect(mat.blending).toBe(THREE.CustomBlending);
      expect(mat.blendSrc).toBe(THREE.OneFactor);
      expect(mat.blendDst).toBe(THREE.OneMinusSrcAlphaFactor);
      expect(mat.uniforms.uDaylight?.value).toBe(1);
      expect(mat.uniforms.uContrastBoost?.value).toBeCloseTo(1.35, 5);
      expect(mat.uniforms.uDarkRim?.value).toBeCloseTo(1.2, 5);
    }

    // Recycle into pool and respawn with per-spawn dark override without reallocating
    const pooledMeshRef = hDay.root.children[0]!;
    hDay.stop();
    const hDarkOverride = daylightMgr.spawn("crescent-slash", {
      startTime: 0,
      surfaceMode: "dark",
    });
    daylightMgr.update(0.3);
    expect(hDarkOverride.root.children[0]).toBe(pooledMeshRef);
    for (const child of hDarkOverride.root.children) {
      const mat = (child as THREE.Mesh).material as THREE.ShaderMaterial;
      expect(mat.uniforms.uDaylight?.value).toBe(0);
      expect(mat.uniforms.uDarkRim?.value).toBe(0);
    }
    daylightMgr.dispose();

    // Manager configured in dark mode with out-of-range contrastBoost/darkRim clamping
    const darkMgr = createVfxLabManager(scene, {
      surfaceMode: "dark",
      contrastBoost: 99,
      darkRim: -5,
    });
    const hDark = darkMgr.spawn("flame-pillar", { startTime: 0 });
    darkMgr.update(0.6);
    for (const child of hDark.root.children) {
      const mat = (child as THREE.Mesh).material as THREE.ShaderMaterial;
      expect(mat.uniforms.uDaylight?.value).toBe(0);
      expect(mat.uniforms.uContrastBoost?.value).toBe(2);
      expect(mat.uniforms.uDarkRim?.value).toBe(0);
    }
    darkMgr.dispose();
  });

  it("guards against solid white rectangle artifacts, uses hex honeycomb on hex-barrier, and outlines spikes cleanly", () => {
    // 1. Travel ribbons on dash/slash presets must taper cleanly from 0 at their leading edge (no blunt rectangular slab)
    for (const presetId of ["dash-trail", "speed-rush", "crescent-slash", "triple-slash", "ink-slash"] as const) {
      const preset = getVfxPreset(presetId);
      const travelRibbons = preset.layers.filter((l) => l.type === "ribbon" && l.mode === "travel");
      expect(travelRibbons.length, `${presetId} travel ribbons`).toBeGreaterThan(0);
      for (const r of travelRibbons) {
        if (r.type !== "ribbon") continue;
        expect(evalCurve(r.sizeCurve, 0), `${presetId}:${r.name} head taper`).toBeCloseTo(0, 3);
      }
    }

    // 2. Ribbon and mesh shaders guard collapsed spans, open-ribbon caps, unmasked planes, and spike edges
    expect(R_VS).toContain("vSpan");
    expect(R_FS).toContain("endMask");
    expect(M_FS).toContain("uPlaneMask");
    expect(M_FS).toContain("uSpikeMask");

    // 3. spikesGeo encodes strict interior [k+0.02, k+0.98] per-spike UVs for crisp dark contour outlines
    const geo = spikesGeo(8, 0.1, 1, false);
    const uvAttr = geo.getAttribute("uv") as THREE.BufferAttribute;
    expect(uvAttr.count).toBeGreaterThan(0);
    for (let i = 0; i < uvAttr.count; i += 3) {
      const u0 = uvAttr.getX(i);
      const u1 = uvAttr.getX(i + 1);
      const u2 = uvAttr.getX(i + 2);
      const k = Math.floor(u0);
      expect(u0 - k).toBeCloseTo(0.02, 5);
      expect(u1 - k).toBeCloseTo(0.98, 5);
      expect(u2 - k).toBeCloseTo(0.5, 5);
    }
    geo.dispose();

    // 4. hex-barrier uses seamless periodic hexagonal honeycomb noise ("hex"), not Voronoi blobs ("cells")
    const hexPreset = getVfxPreset("hex-barrier");
    const hexShell = hexPreset.layers.find((l) => l.type === "mesh" && l.name === "Hex shell");
    expect(hexShell?.type).toBe("mesh");
    if (hexShell?.type === "mesh") {
      expect(hexShell.noise).toBe("hex");
    }
    expect(NOISE_TYPES.indexOf("hex")).toBe(9);

    // 5. thunder-strike pairs an electric outer aura bolt with the core jagged bolt
    const thunder = getVfxPreset("thunder-strike");
    expect(thunder.layers.some((l) => l.type === "ribbon" && l.name === "Bolt aura")).toBe(true);
    expect(thunder.layers.some((l) => l.type === "ribbon" && l.name === "Main bolt")).toBe(true);

    // 6. Achromatic manga layers declare ink/comic daylightRole so bright scenes never wash to flat white
    for (const presetId of ["manga-impact", "ink-slash", "speed-rush"] as const) {
      const preset = getVfxPreset(presetId);
      const tagged = preset.layers.filter(
        (l) =>
          (l.type === "mesh" || l.type === "ribbon" || l.type === "particles") &&
          (l.daylightRole === "comic" || l.daylightRole === "ink"),
      );
      expect(tagged.length, `${presetId} daylightRole`).toBeGreaterThan(0);
    }
  });

  it("registers and spawns original and basePreset-remixed custom recipes with daylight/dark uniforms and ignoreBounds=true", () => {
    const scene = new THREE.Scene();
    const cues: VfxScreenCue[] = [];
    const mgr = createVfxLabManager(scene, {
      surfaceMode: "daylight",
      contrastBoost: 1.25,
      darkRim: 1.15,
      onScreenCue: (c) => cues.push(c),
    });

    const originalRecipe = {
      schemaVersion: 1,
      id: "azure-dragon-slash",
      name: "Azure Dragon Slash",
      scale: 1.2,
      paths: [
        {
          id: "arc",
          name: "Dragon Sweep",
          points: [
            [-2, 1.0, 0.8],
            [0, 1.4, 1.8],
            [2, 1.1, -0.5],
          ],
        },
      ],
      layers: [
        {
          type: "ribbon",
          name: "Dragon blade",
          pathId: "arc",
          mode: "travel",
          width: 1.15,
          strands: 2,
          noise: "clouds",
          grad: ["#081b4b", "#0ea5e9", "#a5f3fc"],
          sizeCurve: "bell",
          intensity: 2.2,
        },
        {
          type: "mesh",
          name: "Dragon seal",
          prim: "ring",
          inner: 0.72,
          noise: "streaks",
          grad: ["#0b2b5c", "#06b6d4", "#cffafe"],
          size: [2.6, 1, 2.6],
        },
        {
          type: "particles",
          name: "Ink sparks",
          pathId: "arc",
          count: 120,
          sprite: "shard",
          grad: ["#0f172a", "#06b6d4", "#cffafe"],
        },
        {
          type: "screen",
          name: "Slash cue",
          start: 0.1,
          dur: 0.25,
          flashColor: "#bae6fd",
          flashAmt: 0.12,
          shakeAmp: 0.08,
          shakeFreq: 10,
        },
      ],
    };

    const reg = mgr.registerRecipe(originalRecipe);
    expect(reg.id).toBe("azure-dragon-slash");
    expect(mgr.hasRecipe("azure-dragon-slash")).toBe(true);
    expect(mgr.hasRecipe("crescent-slash")).toBe(false);
    expect(mgr.listRecipes().map((r) => r.id)).toEqual(["azure-dragon-slash"]);

    const h = mgr.spawn("azure-dragon-slash", { position: [1, 0, -1], startTime: 0 });
    expect(h.isActive()).toBe(true);
    expect(h.presetId).toBe("azure-dragon-slash");
    expect(h.root.userData.ignoreBounds).toBe(true);
    expect(h.root.scale.x).toBeCloseTo(1.2, 5);
    expect(h.root.children).toHaveLength(3);

    mgr.update(0.2);
    expect(cues.some((c) => c.presetId === "azure-dragon-slash" && c.shakeAmp > 0)).toBe(true);
    for (const child of h.root.children) {
      expect(child.userData.ignoreBounds).toBe(true);
      const mat = (child as THREE.Mesh).material as THREE.ShaderMaterial;
      expect(mat.uniforms.uDaylight?.value).toBe(1);
      expect(mat.uniforms.uContrastBoost?.value).toBeCloseTo(1.25, 5);
      expect(mat.uniforms.uDarkRim?.value).toBeCloseTo(1.15, 5);
    }

    // Batch register via Record with basePreset remix + explicit dark mode override
    const batch = mgr.registerRecipes({
      "sakura-remix": {
        schemaVersion: 1,
        id: "ignored-when-record-key-overrides",
        name: "Sakura Remix",
        basePreset: "petal-storm",
        palette: ["#6b0f3a", "#ec4899", "#fbcfe8"],
        scale: 1.1,
        durationScale: 0.85,
        intensityScale: 1.2,
        surfaceMode: "dark",
        layers: [
          {
            type: "mesh",
            name: "Extra ring",
            prim: "ring",
            inner: 0.78,
            noise: "waves",
            grad: ["#701a45", "#f472b6", "#fce7f3"],
          },
        ],
      },
    });
    expect(batch).toHaveLength(1);
    expect(batch[0]!.id).toBe("sakura-remix");
    expect(mgr.hasRecipe("sakura-remix")).toBe(true);

    const basePetalSpatial = getVfxPreset("petal-storm").layers.filter(
      (l) => l.type === "particles" || l.type === "ribbon" || l.type === "mesh",
    ).length;
    const hRemix = mgr.spawn("sakura-remix", { startTime: 0.2 });
    expect(hRemix.root.children).toHaveLength(basePetalSpatial + 1);
    mgr.update(0.5);
    for (const child of hRemix.root.children) {
      const mat = (child as THREE.Mesh).material as THREE.ShaderMaterial;
      expect(mat.uniforms.uDaylight?.value).toBe(0);
    }

    // Also test registerRecipe(id, recipe) overload with replaceLayers: true
    mgr.registerRecipe("nova-custom", {
      schemaVersion: 1,
      id: "ignored",
      name: "Nova Custom",
      basePreset: "frost-nova",
      replaceLayers: true,
      layers: [
        {
          type: "mesh",
          name: "Solo hex dome",
          prim: "dome",
          noise: "hex",
          grad: ["#0e1b4d", "#00d2ff", "#d4f7ff"],
        },
      ],
    });
    const hReplaced = mgr.spawn("nova-custom", { startTime: 0.5 });
    expect(hReplaced.root.children).toHaveLength(1);

    mgr.dispose();
  });

  it("reuses pooled GPU resources for spawnCustom by recipe fingerprint and enforces maxActiveInstances without leaking VRAM", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene, { maxActiveInstances: 2 });
    const recipe = {
      schemaVersion: 1,
      id: "plasma-burst",
      name: "Plasma Burst",
      layers: [
        {
          type: "mesh",
          prim: "sphere",
          noise: "hex",
          grad: ["#1b0b4d", "#7c3aed", "#38bdf8"],
        },
        {
          type: "particles",
          count: 60,
          sprite: "diamond",
          grad: ["#38bdf8", "#a855f7", "#1e1b4b"],
        },
      ],
    };

    const h1 = mgr.spawnCustom(recipe, { startTime: 0 });
    const firstGeoms = h1.root.children.map((c) => (c as THREE.Mesh).geometry);
    const firstMats = h1.root.children.map((c) => (c as THREE.Mesh).material);
    expect(mgr.getStats()).toMatchObject({ activeCount: 1, totalAllocated: 1, poolMisses: 1, poolHits: 0 });

    h1.stop();
    expect(mgr.getStats()).toMatchObject({ activeCount: 0, pooledCount: 1 });

    // Equivalent recipe reuses the exact same pooled geometries & materials!
    const h2 = mgr.spawnCustom(structuredClone(recipe), { startTime: 0.2, position: [2, 0, 0] });
    expect(h2.root.children.map((c) => (c as THREE.Mesh).geometry)).toEqual(firstGeoms);
    expect(h2.root.children.map((c) => (c as THREE.Mesh).material)).toEqual(firstMats);
    expect(mgr.getStats()).toMatchObject({ activeCount: 1, totalAllocated: 1, poolHits: 1 });

    // Overflow enforces maxActiveInstances
    const h3 = mgr.spawn("crescent-slash", { startTime: 0.2 });
    const h4 = mgr.spawn("flame-pillar", { startTime: 0.3 });
    expect(h2.isActive()).toBe(false);
    expect(h3.isActive()).toBe(true);
    expect(h4.isActive()).toBe(true);
    expect(mgr.getActiveCount()).toBe(2);
    expect(mgr.getStats().recycledOnOverflow).toBe(1);

    mgr.dispose();
  });

  it("disposes pooled and retiring GPU resources cleanly on unregisterRecipe without disrupting active instances", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene);
    mgr.registerRecipe({
      schemaVersion: 1,
      id: "temp-slash",
      name: "Temp Slash",
      layers: [
        {
          type: "mesh",
          prim: "ring",
          noise: "clouds",
          grad: ["#0d2266", "#22d3ee", "#ecfeff"],
        },
      ],
    });

    // Spawn 2 instances: stop one (pooled), keep one active (in-flight)
    const pooledInst = mgr.spawn("temp-slash", { startTime: 0 });
    const activeInst = mgr.spawn("temp-slash", { startTime: 0 });

    const collectResources = (root: THREE.Group) => {
      const mesh = root.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
      return [
        mesh.geometry,
        mesh.material,
        mesh.material.uniforms.uRamp!.value as THREE.DataTexture,
      ];
    };
    const pooledSpies = collectResources(pooledInst.root).map((r) => vi.spyOn(r, "dispose"));
    const activeSpies = collectResources(activeInst.root).map((r) => vi.spyOn(r, "dispose"));

    pooledInst.stop();
    expect(mgr.getStats()).toMatchObject({ activeCount: 1, pooledCount: 1 });

    // Unregistering disposes pooled copy immediately, while in-flight copy stays safely alive!
    expect(mgr.unregisterRecipe("temp-slash")).toBe(true);
    expect(mgr.unregisterRecipe("temp-slash")).toBe(false);
    expect(mgr.hasRecipe("temp-slash")).toBe(false);
    expect(mgr.getStats().pooledCount).toBe(0);
    for (const spy of pooledSpies) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of activeSpies) expect(spy).not.toHaveBeenCalled();

    // Active instance still updates cleanly until completion, then immediately disposes instead of repooling
    expect(activeInst.isActive()).toBe(true);
    mgr.update(0.3);
    expect(activeInst.isActive()).toBe(true);
    mgr.update(activeInst.duration + 0.1);
    expect(activeInst.isActive()).toBe(false);
    expect(mgr.getStats().pooledCount).toBe(0);
    for (const spy of activeSpies) expect(spy).toHaveBeenCalledTimes(1);

    // Spawning unregistered ID fails closed
    expect(() => mgr.spawn("temp-slash")).toThrow(/Unknown VFX Lab preset/);
    mgr.dispose();
  });

  it("retires both surface variants on replacement and keeps in-flight resources isolated", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene);
    const recipe = {
      schemaVersion: 1,
      id: "revisioned-recipe",
      name: "Dark Ring",
      surfaceMode: "dark",
      intensityScale: 3,
      layers: [{ type: "mesh", prim: "ring", core: 1, intensity: 5 }],
    };
    const metadata = mgr.registerRecipe(recipe);
    const visible = mgr.spawn(recipe.id);
    const day = mgr.spawn(recipe.id, { surfaceMode: "daylight", startTime: 0 });
    const materialOf = (handle: typeof day) =>
      (handle.root.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>).material;
    expect(materialOf(visible).uniforms.uIntensity!.value).toBe(15);
    expect(materialOf(day).uniforms.uIntensity!.value).toBe(5.2);
    expect(materialOf(day).uniforms.uCore!.value).toBe(0.65);
    expect(materialOf(mgr.spawnCustom(recipe, { surfaceMode: "daylight" })).uniforms.uCore!.value).toBe(0.65);
    const dayDispose = vi.spyOn(materialOf(day), "dispose");
    const visibleDispose = vi.spyOn(materialOf(visible), "dispose");
    day.stop();

    mgr.registerRecipe({ ...recipe, name: "New Ring", layers: [{ type: "mesh", prim: "disc" }] });
    expect(mgr.listRecipes().map(({ name }) => name)).toEqual(["New Ring"]);
    expect(metadata.name).toBe("Dark Ring");
    expect(dayDispose).toHaveBeenCalledTimes(1);
    expect(visibleDispose).not.toHaveBeenCalled();
    const replacement = mgr.spawn(recipe.id);
    expect(materialOf(replacement)).not.toBe(materialOf(visible));
    expect(visible.isActive()).toBe(true);
    visible.stop();
    expect(visibleDispose).toHaveBeenCalledTimes(1);
    expect(mgr.getStats().pooledCount).toBe(0);
    mgr.dispose();
    expect(scene.children).toEqual([]);
  });

  it("bounds idle GPU allocations across unique ad-hoc recipes and repeated registered warmups", () => {
    const mgr = createVfxLabManager(new THREE.Scene(), { maxActiveInstances: 100 });
    const recipe = {
      schemaVersion: 1, id: "pooled-mesh", name: "Pooled Mesh", layers: [{ type: "mesh" }],
    };
    const first = mgr.spawnCustom(recipe);
    const mesh = first.root.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const disposeFirst = [mesh.geometry, mesh.material, mesh.material.uniforms.uRamp!.value as THREE.DataTexture]
      .map((resource) => vi.spyOn(resource, "dispose"));
    first.stop();
    for (let i = 0; i < 40; i += 1) {
      mgr.spawnCustom({ ...recipe, name: `Mesh ${i}` }).stop();
      expect(mgr.getStats().pooledCount).toBeLessThanOrEqual(32);
    }
    for (const dispose of disposeFirst) expect(dispose).toHaveBeenCalledTimes(1);

    mgr.registerRecipe(recipe);
    for (let i = 0; i < 40; i += 1) mgr.warmup([recipe.id]);
    expect(mgr.getStats().pooledCount).toBe(32);
    expect(mgr.unregisterRecipe(recipe.id)).toBe(true);
    expect(mgr.getStats().pooledCount).toBe(0);
    mgr.dispose();
    for (const dispose of disposeFirst) expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("is deterministic across reset() for custom recipes and fails closed on invalid or colliding recipes", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene, { maxActiveInstances: 1 });

    // Built-in preset ID collision rejected
    expect(() =>
      mgr.registerRecipe({
        schemaVersion: 1,
        id: "crescent-slash",
        name: "Illegal Override",
        layers: [{ type: "mesh" }],
      }),
    ).toThrow(/built-in preset id/i);

    // Atomic registerRecipes rejects whole batch if any recipe is invalid
    expect(() =>
      mgr.registerRecipes([
        { schemaVersion: 1, id: "good-one", name: "Good", layers: [{ type: "mesh" }] },
        { schemaVersion: 1, id: "../bad", name: "Bad", layers: [{ type: "mesh" }] },
      ]),
    ).toThrow(/Invalid VFX recipe/);
    expect(mgr.hasRecipe("good-one")).toBe(false);
    for (const id of ["__proto__", "constructor", "prototype"]) {
      expect(() => mgr.registerRecipes({
        "valid-recipe": { schemaVersion: 1, name: "Valid", layers: [{ type: "mesh" }] },
        [id]: { schemaVersion: 1, name: "Invalid", layers: [{ type: "mesh" }] },
      })).toThrow(/reserved name/);
      expect(mgr.listRecipes()).toEqual([]);
    }

    // Invalid spawnCustom never evicts an active effect
    const active = mgr.spawn("flame-pillar", { startTime: 0 });
    expect(() => mgr.spawnCustom({ schemaVersion: 1, id: "empty", name: "Empty", layers: [] })).toThrow(
      /Invalid VFX recipe/,
    );
    expect(active.isActive()).toBe(true);
    expect(mgr.getStats().recycledOnOverflow).toBe(0);

    // Deterministic replay across reset()
    mgr.reset();
    const validated = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "det-pulse",
      name: "Deterministic Pulse",
      layers: [
        {
          type: "mesh",
          prim: "dome",
          noise: "hex",
          grad: ["#112266", "#22d3ee", "#e0f2fe"],
        },
      ],
    });
    expect(validated.ok).toBe(true);
    expect(parseVfxRecipe(validated.recipe).id).toBe("det-pulse");
    mgr.registerRecipe(validated.recipe);

    const sampleOnce = () => {
      const h = mgr.spawn("det-pulse", { position: [1, 0, 2], startTime: 0 });
      mgr.update(0.35);
      const m = h.root.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
      return {
        id: h.id,
        visible: m.visible,
        scale: m.scale.toArray(),
        uTime: m.material.uniforms.uTime?.value,
        uT: m.material.uniforms.uT?.value,
      };
    };

    const run1 = sampleOnce();
    mgr.reset();
    const run2 = sampleOnce();
    expect(run2).toEqual(run1);
    expect(mgr.hasRecipe("det-pulse")).toBe(true);

    mgr.dispose();
  });

  it("preserves lastSimTime across clear() and reset({ resetClock: false }) so mid-session spawns stay alive", () => {
    const scene = new THREE.Scene();
    const mgr = createVfxLabManager(scene);

    const round1Hit = mgr.spawn("flame-pillar");
    mgr.update(12.5);
    expect(round1Hit.isActive()).toBe(false);
    expect(mgr.getStats().lastSimTime).toBeCloseTo(12.5, 5);

    const lingering = mgr.spawn("frost-nova", { loop: true });
    expect(lingering.isActive()).toBe(true);
    expect(mgr.getActiveCount()).toBe(1);

    // Mid-session round reset via clear() removes active VFX while preserving lastSimTime=12.5!
    mgr.clear();
    expect(lingering.isActive()).toBe(false);
    expect(mgr.getActiveCount()).toBe(0);
    expect(mgr.getStats().lastSimTime).toBeCloseTo(12.5, 5);

    const round2Hit = mgr.spawn("flame-pillar");
    mgr.update(12.6);
    expect(round2Hit.isActive()).toBe(true);
    expect(mgr.getActiveCount()).toBe(1);

    // reset({ resetClock: false }) also preserves lastSimTime while resetting instance counters
    mgr.reset({ resetClock: false });
    expect(round2Hit.isActive()).toBe(false);
    expect(mgr.getStats().lastSimTime).toBeCloseTo(12.6, 5);
    const round3Hit = mgr.spawn("flame-pillar");
    expect(round3Hit.id).toBe(1);
    mgr.update(12.7);
    expect(round3Hit.isActive()).toBe(true);

    // Default reset() keeps backward-compatible clock reset to 0
    mgr.reset();
    expect(mgr.getActiveCount()).toBe(0);
    expect(mgr.getStats().lastSimTime).toBe(0);

    mgr.dispose();
  });

  it("recycles cleared GPU layers and disposes surplus allocations after repeated preset warmups", () => {
    const scene = new THREE.Scene();
    const parent = new THREE.Group();
    scene.add(parent);
    const mgr = createVfxLabManager(scene, { maxActiveInstances: 1 });
    mgr.update(3);
    const first = mgr.spawn("flame-pillar", { attachTo: parent, loop: true });
    const mesh = first.root.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const disposals = [vi.spyOn(mesh.geometry, "dispose"), vi.spyOn(mesh.material, "dispose")];

    mgr.clear();
    expect(first.isActive()).toBe(false);
    expect(parent.children).toEqual([]);
    expect(mgr.getStats()).toMatchObject({ activeCount: 0, activeParticles: 0, pooledCount: 1, lastSimTime: 3 });
    for (const dispose of disposals) expect(dispose).not.toHaveBeenCalled();

    const reused = mgr.spawn("flame-pillar");
    expect(reused.id).toBe(first.id + 1);
    expect(reused.root.children[0]).toBe(mesh);
    for (let i = 0; i < 4; i++) mgr.warmup(["flame-pillar", "flame-pillar"]);
    expect(mgr.getStats()).toMatchObject({ activeCount: 1, pooledCount: 1, totalAllocated: 2 });

    mgr.clear();
    expect(mgr.root.children).toEqual([]);
    expect(mgr.getStats()).toMatchObject({ activeCount: 0, activeParticles: 0, pooledCount: 1, lastSimTime: 3 });
    for (const dispose of disposals) expect(dispose).toHaveBeenCalledTimes(1);
    mgr.dispose();
    expect(mgr.getStats().pooledCount).toBe(0);
    for (const dispose of disposals) expect(dispose).toHaveBeenCalledTimes(1);
  });
});
