---
name: three-3d-creator
description: Production manual for Press Make Three.js 3D games powered by @pressmake/three-runtime. Covers composable world composition (WorldPresentation, PixelDiorama, MirrorWater, TerrainSurface, PathSurface, KitbashDressing, WindowFacadeMaterial, HeroPresentation, SignatureEffects, ComicOnomatopoeia), LookSpec presets (stylized-cel, pixel-diorama-3d, unbound-neon, standard-pbr), offline art-kit & Voxa3D hero-first pipeline, ContactBus, 3C camera, layered audio, and V2 Scene-Graph Craft Audit compliance.
---

# Press Make Three.js 3D Creator Skill

## 1. Allowed Runtime Packages (Strictly Offline)
Import ONLY relative `./` files, `three`, `three/addons/*`, `@pressmake/three-runtime` (whitelisted subpaths: `/world-presentation`, `/pixel-diorama`, `/mirror-water`, `/terrain-surface`, `/path-surface`, `/facade-material`, `/hero-presentation`, `/scene-probe`, `/render-pipeline`, `/studio-ibl`, `/cel-material`, `/planar-wet-road`, `/stylized-vfx`, `/contact-bus`, `/physics`, `/atmosphere`, `/rig`, `/camera`, `/vfx-audio`, `/telemetry`, `/ocean-physics`, `/ocean-surface`, `/actor-loader`, `/scene-dressing`, `/arcade-car-physics`, `/kart-drift-physics`, `/street-track`), and `@pressmake/game-sdk`. Never import `node:*` or arbitrary npm packages.

## 2. Composable World Composition (Lead With This — Follow `<pressmake-look-spec>`)
Compose every original 3D world from `@pressmake/three-runtime` kits instead of hand-coding unlit `MeshBasicMaterial` geometry and primitive bush spam.

**Preset precedence (`standard-pbr` & `pixel-diorama-3d`):** When the bound preset is `standard-pbr`, preserve authored material response with `createCinemaPostPipeline(renderer, scene, camera, { preset: "standard-pbr" })` (or `createWorldPresentation` with `look: "standard-pbr"`), matching IBL and lighting—never force cel conversion, hard outlines, `coastal_kit`, or stock sports cars. When the preset is `pixel-diorama-3d`, use Route C (`look: "pixel-diorama-3d"`, depth outlines, OKLab 90-color Bayer dither, and doll's-house cutaway) with merged-by-material voxel/pixel meshes. Use the auto-registered probe from `createWorldPresentation` (`getHeroObject` pointing to the focal hero) or `attachPressMakeSceneProbe`.

### First interaction and safe visual iteration
- Make the immediate target, one relevant control, and a safe first action visible together on both desktop and 9:16 portrait; keep portrait target, movement area, and controls clear of safe-area insets. Float a lightweight title over a live moving attract-mode scene rather than burying a frozen hero under a dark scrim, while keeping post-Start gameplay strictly player-controlled.
- On checkpoint return, keep failure reason, progress kept, and retry control visible via `createCheckpointRetryNotice(statusElement)` from `@pressmake/game-sdk` (`.show(...)`, `.retryStarted()`, `.reset()`).
- For offscreen 3D objectives, use `createObjectiveScreenGuide` + `measureObjectiveGuideViewport` from `@pressmake/three-runtime/camera` (re-measure on resize/overlay changes, not every frame). For close perspective chase cameras, use `createHeroFramingDolly(camera)` from the authored desired pose without accumulating distance.
- Keep simulation space (colliders, triggers, state machine) decoupled from presentation meshes/materials. On visual-only edits, play the current build first, edit the smallest presentation layer, and replay the same action + rejected move + reset.
- Give puzzle/interaction games an audible cue and visible state change tied to the same real state transition; respect mute and `reducedMotion`.

### Step 1: One-Call Offline Art Kit + Voxa3D Hero-First
1. **Materialize offline art-kit ONCE** using ONLY the exact `One-Call Materialize IDs` in `<pressmake-look-spec>`:
   - `pixel-diorama-3d` / `standard-pbr` (distinct medium) / `stylized-cel` (`theme="cartoon-circuit"`): `["hdri/<iblPreset>"]` only (no forced `coastal_kit` or dark realistic asphalt).
   - `stylized-cel` (`theme="coastal"`): `["hdri/golden-coast", "pbr/asphalt/diff", "pbr/asphalt/nor", "pbr/asphalt/rough", "pbr/limestone/diff", "pbr/limestone/nor", "pbr/limestone/rough", "models/coastal_kit"]`.
   - `stylized-cel` (`theme="alpine"` / `"daylight-general"`): exact IDs from `<pressmake-look-spec>`.
   - `unbound-neon` (`theme="urban-neon"`): `["hdri/night-city", "pbr/asphalt/diff", "pbr/asphalt/nor", "pbr/asphalt/rough", "pbr/dark_metal/diff", "pbr/dark_metal/nor", "pbr/dark_metal/rough", "models/city_kit"]`.
2. **Voxa3D hero assets**. Keep text-to-3D prompts at or below 600 characters. Lead with pose, shape, and exclusions. Set `assetProfile` to `animated-humanoid` or `articulated-vehicle` when needed. On role or budget rejection, recover the same `operationId` into `art-source/` with `assetUsage: "source"`. Run `pressmake_process_3d_actor` to a separate runtime `outputPath` under `assets/models/`. Use `budgetTier: "hero"` for the player character or vehicle and set `styleMode` to match the look. Check `wheelNodes`, `wheelNodeIndices` and `rigStatus` in `.actor.json`, then pass `contractUrl` alongside `glbUrl`.

### Step 2a. Coastal Drive Preset (`stylized-cel`, `theme="coastal"`)

```ts
import type * as THREE from "three";
import { ArcadeCarController, ContactBus, OceanWaveField, type ArcadeCarInput, type SplineRoadTrack, type TerrainSampler } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createOceanSurface } from "@pressmake/three-runtime/ocean-surface";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { createHeroPresentation, createSignatureEffects } from "@pressmake/three-runtime/hero-presentation";
import { createFollowCamera3C } from "@pressmake/three-runtime/camera";
import { createLayeredAudioEngine } from "@pressmake/three-runtime/vfx-audio";

export function mountCoastalDrive(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  track: SplineRoadTrack, terrainSampler: TerrainSampler, seed: number,
) {
  const bus = new ContactBus();
  const controller = new ArcadeCarController({ track, bus });
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "stylized-cel", preset: "golden-coast",
    assets: { hdrUrl: "./assets/art-kit/hdri/golden-coast.hdr" },
  });
  const terrain = createTerrainSurface(scene, { track, lighting: world.lighting });
  const road = createPathSurface(scene, track, {
    look: "stylized-cel", lighting: world.lighting,
    maps: {
      albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg",
      normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg",
      roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg",
    },
    kerbs: true, parapets: true, dashedMarkings: true, gantry: true,
  });
  const ocean = createOceanSurface(scene, new OceanWaveField({ seed }), {
    sparkleIntensity: 1, shorelineFoam: true, lighting: world.lighting,
  });
  const dressing = createKitbashDressing(scene, {
    look: "stylized-cel", style: "coastal", glbUrl: "./assets/art-kit/models/coastal_kit.glb",
    track, sampleHeight: (x, z) => terrain.sampleHeight(x, z), seed, lighting: world.lighting,
  });
  const hero = createHeroPresentation(scene, {
    glbUrl: "./assets/models/hero-car.glb", contractUrl: "./assets/models/hero-car.actor.json",
    look: "stylized-cel", lighting: world.lighting,
  });
  world.setHeroObject(hero.root);
  const fx = createSignatureEffects(scene, bus, { look: "stylized-cel", heroMount: hero.body, track });
  const follow = createFollowCamera3C(camera, terrainSampler, bus, { framing: "low-three-quarter-drift" });
  const audio = createLayeredAudioEngine(bus);

  return {
    unlockAudio: () => audio.unlock(),
    step(input: ArcadeCarInput, dt = 1 / 60) {
      const car = controller.step(input, dt);
      const boost = car.boosting ? 1 : 0;
      const slip = car.visualSlipAngle;
      hero.root.position.set(car.x, car.y, car.z);
      hero.root.rotation.y = car.heading;
      hero.setMotion({ speed: car.speed, steer: car.steerAngle, slip, brake: input.brake, boost, groundNormal: car.normal, dt });
      follow.update({ x: car.x, y: car.y, z: car.z, heading: car.heading, speed: car.speed, carveAngle: car.carveAngle, slip, boosting: car.boosting }, dt);
      fx.update(dt, { position: hero.root.position, heading: car.heading, speed: car.speed, slip, drifting: car.drifting, boost, trackS: car.trackS });
      audio.updateContinuous({ speed: car.speed, carveIntensity: Math.abs(slip), grounded: car.grounded, boosting: car.boosting, surface: car.surface });
      ocean.update(car.x, car.z, car.time);
      world.update({ time: car.time, dt, focus: hero.root.position, actionIntensity: boost, boost, drift: slip });
      world.render(dt);
    },
    dispose() {
      audio.dispose(); follow.dispose(); fx.dispose(); hero.dispose();
      dressing.dispose(); ocean.dispose(); road.dispose(); terrain.dispose(); world.dispose();
    },
  };
}
```

Emit each contact once from a custom fixed step:

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";

export function reportLanding(bus: ContactBus, state: ArcadeCarState, impactVelocityY: number): void {
  bus.emit({
    kind: "land", tick: state.tick,
    position: [state.x, state.y, state.z], normal: state.normal,
    velocity: [state.vx, impactVelocityY, state.vz],
    speed: state.speed, surface: state.surface, intensity: Math.min(1, Math.abs(impactVelocityY) / 8),
  });
}
```

### Step 2b. Cartoon Kart Circuit Preset (`theme="cartoon-circuit"`)

For cartoon kart / KartRider (`跑跑卡丁车`) drift circuits, pair `surfaceStyle: "stylized-circuit"` + `KartDriftController` (free-plane tap-drift `>=150ms`, counter-steer straightening, manual `小喷`, 2-slot N2O, dual keys `Arrows+Shift+Ctrl` & `WASD+Space+X`), visible chibi driver (`driver: true` / `mountSeatedDriver`), and shared-GLB opponents (`cloneHeroAssetForOpponent`, zero primitive blobs).

```ts
import type * as THREE from "three";
import { ContactBus, type SplineRoadTrack, type TerrainSampler } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { KartDriftController, createKartInputState, type KartDriftInput } from "@pressmake/three-runtime/kart-drift-physics";
import {
  cloneHeroAssetForOpponent, createHeroPresentation, createSignatureEffects,
  disposeClonedOpponent, mountSeatedDriver,
} from "@pressmake/three-runtime/hero-presentation";
import { createFollowCamera3C } from "@pressmake/three-runtime/camera";
import { createLayeredAudioEngine } from "@pressmake/three-runtime/vfx-audio";

export function attachCustomKartDriver(heroBody: THREE.Object3D, driverGlb: THREE.Object3D) {
  return mountSeatedDriver(heroBody, driverGlb, { baseLean: 0.08 });
}

export function mountCartoonKartCircuit(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  track: SplineRoadTrack, terrainSampler: TerrainSampler, seed: number,
) {
  const bus = new ContactBus();
  const inputState = createKartInputState();
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "stylized-cel", preset: "alpine-day",
    assets: { hdrUrl: "./assets/art-kit/hdri/alpine-day.hdr" },
  });
  const terrain = createTerrainSurface(scene, { track, lighting: world.lighting });
  const road = createPathSurface(scene, track, {
    look: "stylized-cel", surfaceStyle: "stylized-circuit", lighting: world.lighting,
    kerbs: true, dashedMarkings: true, gantry: true, boostPads: true,
  });
  const dressing = createKitbashDressing(scene, {
    look: "stylized-cel", style: "cartoon-circuit",
    track, sampleHeight: (x, z) => terrain.sampleHeight(x, z), seed, lighting: world.lighting,
  });
  const controller = new KartDriftController({ track, bus, objectId: "player-kart", boostPads: road.boostPads });
  const hero = createHeroPresentation(scene, {
    glbUrl: "./assets/models/hero-kart.glb", contractUrl: "./assets/models/hero-kart.actor.json",
    look: "stylized-cel", lighting: world.lighting, objectId: "player-kart", driver: true,
  });
  world.setHeroObject(hero.root);
  let disposed = false;
  const rivals: Array<{ mesh: THREE.Group; s: number; lateral: number; speed: number }> = [];
  void hero.ready.then(() => {
    if (disposed) return;
    const rivalMesh = cloneHeroAssetForOpponent(hero.root, {
      number: 2, accentColor: 0x2563eb, helmetColor: 0x38bdf8,
      objectId: "rival-1", look: "stylized-cel", lighting: world.lighting, scene,
    });
    const r0 = track.sampleAtS(10, 2.4);
    rivalMesh.position.set(r0.centerX + r0.rightX * 2.4, r0.roadHeight, r0.centerZ + r0.rightZ * 2.4);
    rivalMesh.rotation.y = r0.heading;
    scene.add(rivalMesh);
    rivals.push({ mesh: rivalMesh, s: 10, lateral: 2.4, speed: 24 });
  });
  const fx = createSignatureEffects(scene, bus, { look: "stylized-cel", objectId: "player-kart", heroMount: hero.body, track });
  const follow = createFollowCamera3C(camera, terrainSampler, bus, { framing: "low-three-quarter-drift" });
  const audio = createLayeredAudioEngine(bus, { objectId: "player-kart" });

  return {
    inputState,
    unlockAudio: () => audio.unlock(),
    step(input: KartDriftInput = inputState.consumeInput(), dt = 1 / 60) {
      const kart = controller.step(input, dt);
      const slip = kart.visualSlipAngle;
      hero.root.position.set(kart.x, kart.y, kart.z);
      hero.root.rotation.y = kart.heading;
      hero.setMotion({ speed: kart.speed, steer: kart.steerAngle, slip: kart.slipAngle, brake: input.brake, boost: kart.boost, groundNormal: kart.normal, dt });
      for (const r of rivals) {
        r.s = (r.s + r.speed * dt) % track.totalLength;
        const rs = track.sampleAtS(r.s, r.lateral);
        r.mesh.position.set(rs.centerX + rs.rightX * r.lateral, rs.roadHeight, rs.centerZ + rs.rightZ * r.lateral);
        r.mesh.rotation.y = rs.heading;
      }
      road.update(kart.time);
      follow.update({ x: kart.x, y: kart.y, z: kart.z, heading: kart.heading, speed: kart.speed, carveAngle: kart.carveAngle, slip, boosting: kart.boosting }, dt);
      fx.update(dt, { position: hero.root.position, heading: kart.heading, speed: kart.speed, slip, drifting: kart.drifting, boost: kart.boost, trackS: kart.trackS });
      audio.updateContinuous({ speed: kart.speed, carveIntensity: Math.abs(slip), grounded: kart.grounded, boosting: kart.boosting, surface: kart.surface });
      world.update({ time: kart.time, dt, focus: hero.root.position, actionIntensity: kart.boost, boost: kart.boost, drift: slip });
      world.render(dt);
      return kart;
    },
    dispose() {
      disposed = true;
      for (const r of rivals) disposeClonedOpponent(r.mesh);
      rivals.length = 0;
      audio.dispose(); follow.dispose(); fx.dispose(); hero.dispose();
      dressing.dispose(); road.dispose(); terrain.dispose(); world.dispose();
    },
  };
}
```

### Step 2c. Wet-Night Street Preset (`unbound-neon`)

```ts
import type * as THREE from "three";
import type { ContactBus, SplineRoadTrack } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createWindowFacadeMaterial } from "@pressmake/three-runtime/facade-material";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { createHeroPresentation, createSignatureEffects } from "@pressmake/three-runtime/hero-presentation";

export function mountNightStreet(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  track: SplineRoadTrack, bus: ContactBus, seed: number,
) {
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "unbound-neon", preset: "night-city", assets: { hdrUrl: "./assets/art-kit/hdri/night-city.hdr" },
  });
  const road = createPathSurface(scene, track, {
    look: "unbound-neon", wetness: { intensity: 0.78, coplanar: true, renderer },
    maps: {
      albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg",
      normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg",
      roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg",
    },
  });
  const facade = createWindowFacadeMaterial({ quality: "near", roomDepth: 0.32 });
  const skyline = createKitbashDressing(scene, {
    look: "unbound-neon", style: "urban-canyon", glbUrl: "./assets/art-kit/models/city_kit.glb", distantSkyline: true, seed, track,
  });
  const hero = createHeroPresentation(scene, {
    glbUrl: "./assets/models/hero-car.glb", contractUrl: "./assets/models/hero-car.actor.json", look: "unbound-neon",
  });
  world.setHeroObject(hero.root);
  const fx = createSignatureEffects(scene, bus, { look: "unbound-neon", heroMount: hero.body, track });
  return { world, road, facade, skyline, hero, fx };
}
```

### Step 2d. 3D Pixel-Art Diorama Preset (`look="pixel-diorama-3d"`)

For 3D pixel-art / HD-2D floating islands, courts, arenas, and stadiums, pair `createWorldPresentation(..., { look: "pixel-diorama-3d" })` (or standalone `createPixelDioramaPipeline` for custom camera rigs) with `createCutawayController` (automatic doll's-house near-wall/stand fade or lift) and **merged-by-material voxel/pixel meshes** (`mergeGeometries` from `three/addons/utils/BufferGeometryUtils.js`) using lit `MeshLambertMaterial` / `MeshStandardMaterial` so sunlit shadows cast cleanly and draw calls stay minimal.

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

### Step 2e. Mirror Water Poetic Exploration (`createMirrorWaterSurface` + Spring Scarf Inertia)

For calm lagoons, lantern harbors, and poetic mirror seas, import `createMirrorWaterSurface(scene, { bus })` (planar reflections on desktop/laptop + graceful IBL Fresnel fallback on mobile + 16-slot ContactBus ripple ring buffer) and add a lightweight damped spring scarf/cloak tail on the hero's back so third-person motion always feels alive.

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
      // Critically damped spring scarf inertia trailing behind the hero's shoulders.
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

### Step 2f. Comic Cel Shadow Halftone + Onomatopoeia Pop-Ups

For bold comic-book or arcade-brawler cel visuals, enable `halftoneShadows: true` on `createStylizedCelMaterial` (screen-space dots restricted strictly to the cel shadow band) and pair with `createComicOnomatopoeiaSystem(scene, bus)` for pooled 3D billboard bursts (`WHOOSH!`, `ZAP!`, `POW!`) with zero primitive spam.

```ts
import * as THREE from "three";
import { ContactBus } from "@pressmake/three-runtime";
import { createStylizedCelMaterial, type CelLightingController } from "@pressmake/three-runtime/cel-material";
import { createComicOnomatopoeiaSystem } from "@pressmake/three-runtime/stylized-vfx";

export function createComicHeroFeedback(
  scene: THREE.Scene, lighting: CelLightingController, bus: ContactBus,
) {
  const heroMaterial = createStylizedCelMaterial({
    color: 0xff5a36, lighting, halftoneShadows: true,
  });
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

### Offline `art-kit` & Parametric Kitbash Reference
- `pressmake_list_art_kit` / `pressmake_materialize_art_kit` / `pressmake_generate_kitbash` (`city-pack` | `coastal-pack` | `hero-coupe` | `landmark-arch`):
  - **RGBE IBLs**: `hdri/golden-coast`, `hdri/night-city`, `hdri/alpine-day`.
  - **CC0 PBR Maps**: `pbr/{asphalt,limestone,concrete,terracotta,dark_metal}/{diff,nor,rough}`.
  - **Sculpted GLBs (`+Y`-up, `-Z`-forward, `_SMOOTH_NORMAL`)**: `models/city_kit`, `models/coastal_kit`, fallback `models/hero_coupe`.

### Hard V2 Scene-Graph Craft Audit Bans (Auto-Rejected as `graybox_rejected`)
- **BANNED (`SHADOWLESS_SUNLIT_WORLD`)**: Sunlit land under `stylized-cel` and `pixel-diorama-3d` requires active cast shadows (`shadowMap.enabled = true`, directional sun `castShadow = true`, visible casters + receivers with measurable shadow delta).
- **BANNED (`UNLIT_WORLD_MATERIALS`)**: Never use unlit `MeshBasicMaterial` for terrain, roads, walls, or buildings (`unlitOpaqueWorldTriangleRatio > 0.25` or `unlitOpaqueWorldMeshRatio > 0.35` fails).
- **BANNED (`PRIMITIVE_DRESSING_SPAM`)**: Never scatter repeated low-poly primitive `IcosahedronGeometry`, `SphereGeometry`, `OctahedronGeometry`, `ConeGeometry`, or `BoxGeometry` foliage or foreground city cubes (`repeatedPrimitiveDressingInstances >= 24` blocks non-pixel worlds; merge voxel slabs by material in `pixel-diorama-3d`).
- **BANNED (`UNTEXTURED_WORLD_SURFACES` / `HERO_FRAMING_OFF`)**: Bind PBR or stylized textures on lit roads/architecture (skipped for quantized `pixel-diorama-3d`), and keep the hero unobstructed at readable framing (`~0.20–0.42` width, never clipped or buried under title scrims).
- **BANNED (`OFF_BRIEF_THEME_KIT` / `HERO_OR_FLEET_COHESION`)**: Never import `coastal_kit` onto non-coastal themes; always mount a visible genre-faithful driver (`driver: true` / `mountSeatedDriver`) on open-cockpit karts and clone shared vehicle GLBs via `cloneHeroAssetForOpponent`.
- **BANNED: Washed-Out Voxa3D Remaps / Primitive-Box Heroes**: Mount textured Voxa3D GLBs via `createHeroPresentation` preserving maps & wheel articulation; never ship `postProcessActive: false`, `iblLoaded: false`, or `heroAssetKind: "primitive-box"`.

## 3. Composable `@pressmake/three-runtime` Architecture by Genre
- **World Presentation & Probe**: `createWorldPresentation`, `createCelSky`, `createPixelDioramaPipeline`, `createCutawayController`, `createMirrorWaterSurface`, `createTerrainSurface`, `createPathSurface`, `createWindowFacadeMaterial`, `createKitbashDressing`, `upgradeStylizedAssetMaterial`, `registerSceneProbe` / `attachPressMakeSceneProbe`
- **Hero, Camera & Signature VFX**: `createHeroPresentation`, `createSignatureEffects`, `createFollowCamera3C` (`standard` | `low-three-quarter-drift`), `createMergedCelSmoke`, `createUnboundGraffitiVfx`, `createComicOnomatopoeiaSystem`, `createStylizedCelMaterial` (`halftoneShadows`), `attachSmoothOutline`
- **Slopes / Gliding / Ocean**: `ProceduralHeightfield`, `SlopeGlideController`, `createSurfaceTrailSystem`, `OceanWaveField`, `HydrofoilSkiffController`, `createOceanSurface`, `createRibbonWakeSystem`, `createVolumetricBeacon`, `scatterInstancedOceanProps`, `blendAtmosphereStormMood`
- **Street Drift & Kart Racing**: `SplineRoadTrack`, `KartDriftController`, `createKartInputState`, `ArcadeCarController`, `createPlanarWetRoad`, `createWetAsphaltRoad`, `createDualTireSkidSystem`, `createNitroExhaustSystem`, `mountSeatedDriver`, `createStylizedChibiDriver`, `cloneHeroAssetForOpponent`
- **Characters, IK & Infra**: `loadActorWithContract`, `updateSeatedPilotOnVehicle`, `createHumanoidPoseController`, `createStylizedArticulatedRig`, `createTieredRenderer`, `createCinemaPostPipeline`, `createStudioIblEnvironment`, `createAtmosphericSkyRig`, `createContactVfxSystem`, `createLayeredAudioEngine`, `ContactBus`, `FrameTimeTracker`

### Critical 3D Craft & Orientation Guardrails
1. **Forward Axis (`-Z`)**: Model vehicles/characters facing `+Y` in Blender (`export_yup=True` maps `+Y -> -Z`) so backs/rear wings face the chase camera (`+Z`); prioritize back/shoulder/tail detail where third-person cameras look.
2. **Zero Flat Glow Quads**: Use feathered radial/axial textures or `createHeroPresentation` volumetric haze + contact shadows—never flat untextured `PlaneGeometry` underglow/halos.
3. **Grounded Foundations & Banked Clearance**: Anchor cliffs/buildings deep below terrain/viaducts (`y <= -12m` / `-35m`), verify spline road clearance, and tilt/lower bridge crossbeams under banked turns (`roadHalfWidth * Math.sin(|bank|) + 0.9m`).
4. **Upward Winding & Portrait Framing**: Procedural ribbons use upward CCW winding (`a,b,c,b,d,c`) + `THREE.DoubleSide`; portrait (`aspect < 1`) widens framing so heroes never clip during full steer.
5. **Snapshot & Telemetry Hygiene**: Emit flat primitive `number | string | boolean` metrics only, map terminal phases to `"cleared"` or `"failed"`, keep slider labels domain-specific, and place subtle dark scrims behind white HUD text.
6. **Cohesive Outlines & Cockpit Presence**: On high-poly GLBs (`>15k` tris), use `thickness: 0.48–0.65` in `attachSmoothOutline`, outline matching landmarks, and keep an open-cockpit driver clearly visible.

## 4. Single-Source ContactBus & Live Feel Sliders
1. Emit each contact (`ground_carve`, `land`, `air_takeoff`, `boost_ignite`, `objective_hit`, `rescue_complete`) ONCE on `ContactBus`; animation, trails, mirror-water ripples, comic pop-ups, camera kick, VFX, and WebAudio all consume the same event.
2. Wire every `src/config.json` slider into simulation, `fx.setTuning`, `world.setReducedMotion`, and `cam3c.setReducedMotion`; preserve deterministic `FIXED_DT = 1/60` and clean `reset()`.

## 5. Preview, Picking & Visual Craft Quality Telemetry Contract
1. Tag clickable 3D objects with `userData.pressmakeObjectId` and `userData.pressmakeLabel` for `THREE.Raycaster` picking and `initDormantPreviewBridge`.
2. Report truthful `rendererBackend`, `degraded`, `activeBoneCount`/`animatedBoneDelta`, `footSlipMeters` (`<= 0.14`m), `attachmentErrorMeters` (`<= 0.25`m), `surfaceTrailPoints`, and `contactEventsCount` (omit unmeasured metrics).
3. **Mandatory Visual Craft Telemetry (`stylized-cel`, `pixel-diorama-3d`, `unbound-neon`, `standard-pbr`)**: publish inside `window.__PRESSMAKE__.getSnapshot().metrics`:
   - `postProcessActive` (`true`), `iblLoaded` (`true`), `lookPreset` (matching trusted preset), `renderCapabilityTier` (`high-desktop` | `balanced-laptop` | `mobile-portrait`), `heroAssetKind` (`"glb"` | `"kitbash"` | `"procedural-hero"`), and `foregroundBoxCityRatio` (`0..0.35`).
4. Keep graceful Canvas2D fallback when `rt.renderer === null` without spoofing hardware rendering.
5. Publish `audioMuted`, `audioUnlocked`, `audioContextState`, `audioCueCount`, `audioPeakDelta`, and `audioOutputPeak` from `createLayeredAudioEngine().getTelemetry()`, and call `breakTrack()` / `fx.reset()` on drift end or respawn.
