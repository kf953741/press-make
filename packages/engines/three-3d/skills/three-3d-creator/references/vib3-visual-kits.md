---
name: vib3-visual-kits
description: Typed recipes for 3D pixel-art diorama (pixel-diorama-3d + cutaway), mirror-water lagoons with spring scarf inertia, and comic cel halftone + onomatopoeia pop-ups.
triggers: [pixel, voxel, diorama, hd-2d, isometric, cutaway, mirror, lagoon, reflection, lake, pond, harbor, comic, halftone, brawler, manga, onomatopoeia, 像素, 体素, 沙盘, 镜面, 湖, 倒影, 漫画, pixel-diorama-3d]
---

# three-3d-creator reference — Vib3 visual kits

## A. 3D Pixel-Art Diorama (`look="pixel-diorama-3d"`)

For HD-2D floating islands, courts, arenas and stadiums: `createWorldPresentation(..., { look: "pixel-diorama-3d" })` (or standalone `createPixelDioramaPipeline` for custom rigs) + `createCutawayController` (doll's-house near-wall fade/lift) + merged-by-material voxel meshes (`mergeGeometries`) with lit `MeshLambertMaterial` / `MeshStandardMaterial` so shadows cast and draw calls stay low. Route C = depth outlines + OKLab 90-color Bayer dither.

```ts
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createCutawayController, createPixelDioramaPipeline } from "@pressmake/three-runtime/pixel-diorama";

export function buildMergedVoxelArena(slabSpecs: ReadonlyArray<{ x: number; y: number; z: number; sx: number; sy: number; sz: number }>) {
  const parts = slabSpecs.map((s) => {
    const g = new THREE.BoxGeometry(s.sx, s.sy, s.sz);
    g.translate(s.x, s.y, s.z);
    return g;
  });
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  const mesh = new THREE.Mesh(merged, new THREE.MeshLambertMaterial({ color: 0x5ca64c }));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

export function mountPixelDiorama(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.OrthographicCamera,
  heroRoot: THREE.Object3D, nearGrandstand: THREE.Object3D,
) {
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "pixel-diorama-3d", preset: "alpine-day",
    assets: { hdrUrl: "./assets/art-kit/hdri/alpine-day.hdr" },
    getHeroObject: () => heroRoot,
  });
  // Optional standalone pipeline when authoring a custom multi-pass diorama renderer:
  const customOverlayPipeline = false ? createPixelDioramaPipeline(renderer, scene, camera, { pixelSize: 2, dither: true, outline: true }) : null;
  const cutaway = createCutawayController(camera);
  cutaway.register(nearGrandstand, { outwardNormal: [0, 0, 1], mode: "fade", minOpacity: 0.14 });
  return {
    step(time: number, dt = 1 / 60) {
      cutaway.update(dt, heroRoot.position);
      world.update({ time, dt, focus: heroRoot.position });
      if (customOverlayPipeline) customOverlayPipeline.render(dt);
      else world.render(dt);
    },
    dispose() { cutaway.dispose(); customOverlayPipeline?.dispose(); world.dispose(); },
  };
}
```

## B. Mirror Water + Spring Scarf Inertia

`createMirrorWaterSurface(scene, { bus })`: planar reflections on desktop, IBL Fresnel fallback on mobile, 16-slot ContactBus ripple ring buffer. Add a damped spring scarf/cloak on the hero's back so third-person motion feels alive.

```ts
import * as THREE from "three";
import { ContactBus } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createMirrorWaterSurface } from "@pressmake/three-runtime/mirror-water";

export function mountMirrorLagoon(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  heroRoot: THREE.Object3D, scarfSegments: readonly THREE.Object3D[],
) {
  const bus = new ContactBus();
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "stylized-cel", preset: "golden-coast",
    assets: { hdrUrl: "./assets/art-kit/hdri/golden-coast.hdr" },
    getHeroObject: () => heroRoot,
  });
  const water = createMirrorWaterSurface(scene, {
    bus, renderer, lighting: world.lighting, width: 220, length: 220, y: 0,
    shallowColor: 0x38bdf8, deepColor: 0x164e63, glitterIntensity: 0.9,
  });
  let swayAngle = 0;
  let swayVel = 0;
  return {
    bus,
    step(time: number, turnRate: number, speed: number, dt = 1 / 60) {
      const target = -turnRate * 0.45 + Math.sin(time * 5.2) * Math.min(0.18, speed * 0.015);
      swayVel += ((target - swayAngle) * 34 - swayVel * 8.5) * dt;
      swayAngle += swayVel * dt;
      for (let i = 0; i < scarfSegments.length; i++) {
        scarfSegments[i]!.rotation.y = swayAngle * (i + 1) * 0.35;
        scarfSegments[i]!.rotation.x = Math.min(0.55, speed * 0.03) * (i + 1) * 0.25;
      }
      water.update(time, dt, heroRoot.position);
      world.update({ time, dt, focus: heroRoot.position });
      world.render(dt);
    },
    dispose() { water.dispose(); world.dispose(); },
  };
}
```

## C. Comic Cel Halftone + Onomatopoeia

`halftoneShadows: true` on `createStylizedCelMaterial` (dots only inside the cel shadow band) + `createComicOnomatopoeiaSystem(scene, bus)` pooled billboards (`WHOOSH!`, `ZAP!`, `POW!`).

```ts
import * as THREE from "three";
import { ContactBus } from "@pressmake/three-runtime";
import { createStylizedCelMaterial, type CelLightingController } from "@pressmake/three-runtime/cel-material";
import { createComicOnomatopoeiaSystem } from "@pressmake/three-runtime/stylized-vfx";

export function createComicHeroFeedback(scene: THREE.Scene, lighting: CelLightingController, bus: ContactBus) {
  const heroMaterial = createStylizedCelMaterial({ color: 0xff5a36, lighting, halftoneShadows: true });
  const popups = createComicOnomatopoeiaSystem(scene, bus, { maxPopups: 8, defaultScale: 1.7 });
  return {
    heroMaterial,
    triggerBurst(label: "WHOOSH!" | "ZAP!" | "POW!", pos: THREE.Vector3) {
      popups.spawn(label, pos, { color: 0xffd929, accentColor: 0xff4747 });
    },
    update(dt: number, camera: THREE.Camera) { popups.update(dt, camera); },
    dispose() { popups.dispose(); heroMaterial.dispose(); },
  };
}
```

## Visual-kit guardrails
- High-poly GLBs (`>15k` tris): `attachSmoothOutline` thickness `0.48–0.65`; outline matching landmarks too.
- Zero flat glow quads: feathered radial textures or `createHeroPresentation` haze + contact shadows, never untextured `PlaneGeometry` halos.
- Procedural ribbons: upward CCW winding (`a,b,c,b,d,c`) + `THREE.DoubleSide`.
