---
name: three-3d-creator
description: Production manual for Press Make Three.js 3D games powered by @pressmake/three-runtime. Covers Phase 4 composable 8.5/10 world composition (WorldPresentation, TerrainSurface, PathSurface, KitbashDressing, WindowFacadeMaterial, HeroPresentation, SignatureEffects), LookSpec art-direction presets (stylized-cel, unbound-neon & standard-pbr), offline art-kit & Voxa3D hero-first pipeline, ContactBus, 3C low-3/4 drift camera, layered audio, and V2 Scene-Graph Craft Audit compliance.
---

# Press Make Three.js 3D Creator Skill

## 1. Allowed Runtime Packages (Strictly Offline)
Import ONLY relative `./` files, `three`, `three/addons/*`, `@pressmake/three-runtime` (and its whitelisted subpaths: `/world-presentation`, `/terrain-surface`, `/path-surface`, `/facade-material`, `/hero-presentation`, `/scene-probe`, `/render-pipeline`, `/studio-ibl`, `/cel-material`, `/planar-wet-road`, `/stylized-vfx`, `/contact-bus`, `/physics`, `/atmosphere`, `/rig`, `/camera`, `/vfx-audio`, `/telemetry`, `/ocean-physics`, `/ocean-surface`, `/actor-loader`, `/scene-dressing`, `/arcade-car-physics`, `/kart-drift-physics`, `/street-track`), and `@pressmake/game-sdk`. Never import `node:*` or arbitrary npm packages.

## 2. 8.5/10 Composable World Composition (Lead With This — Follow `<pressmake-look-spec>`)
Compose every original 3D world from the Phase 4 `@pressmake/three-runtime` world-craft kits instead of hand-coding 400 lines of unlit `MeshBasicMaterial` geometry and primitive bush spam.

**If the preset is `standard-pbr`, this creative brief takes precedence over the cel/neon racing examples below.** Use `createCinemaPostPipeline(renderer, scene, camera, { preset: "standard-pbr" })` (or `createWorldPresentation` with `look: "standard-pbr"`), the specified IBL, and lighting/background suited to the setting. Keep authored GLB and procedural materials in their intended medium. Do not use cel conversion, hard outlines, the coastal kit, or a stock sports car as substitutes. Materialize the specified IBL; only add local materials actually suited to this game. Build one distinctive, legible mechanic and show the requested art style through live interaction and feedback. A small handcrafted scene with full controls, success/failure and a replay is better than a larger title-screen demo. Use the auto-registered probe from `createWorldPresentation` (set `getHeroObject` to the actual hero or gameplay focal mesh), or call `attachPressMakeSceneProbe({ renderer, scene, camera, look: "standard-pbr", getHeroObject })` for custom lighting. The live probe and snapshot describe the actual playing canvas.

### First interaction and safe visual iteration
- In the first controllable view, make the immediate target, one relevant control, and a safe first action visible together. In portrait, keep the target, movement area and next-action control clear of each other and of safe-area insets. Show a short contextual result on both success and rejection (what happened, what to try next); don't depend on color, audio, or a title card alone.
- When auto-returning to a checkpoint, keep the failed objective, progress kept and actual retry control visible until the player deliberately resumes, not as a timed toast. Use `createCheckpointRetryNotice(statusElement)` from `@pressmake/game-sdk`: call `.show({reason, keptProgress, retryAction})` on the actual failure, `.retryStarted()` only when the next attempt starts, and `.reset()` on full restart. Keep hero body/vehicle inside the usable portrait viewport during actual full-stick turns, as well as showing the next target; keep gameplay and camera framing independent.
- For an offscreen 3D next objective, import `createObjectiveScreenGuide` and `measureObjectiveGuideViewport` from `@pressmake/three-runtime/camera`. Measure CSS bounds from the playing canvas and visible HUD, prompt and touch areas (e.g. `{ top: [hud], bottom: [prompt, touchControls] }`) plus half the badge size. Re-measure on resize, orientation and visible overlay changes, not every frame. Use the returned direction for a labeled edge arrow. Provide a compact objective text in the HUD and hide the arrow when the objective is not actionable or there is no safe area. Check during a real portrait turn AND in a short embedded preview; don't hardcode the phone layout for both. Never adjust gameplay rules to fit an arrow or substitute the arrow for readable camera framing.
- For a close perspective chase camera, use `createHeroFramingDolly(camera)` with a stable world-space box for the hero's silhouette, actual safe viewport, and a small distance budget. Measure from your authored desired pose each frame, then apply the bounded backwards suggestion to that pose (do not accumulate), smooth and check against walls; preserve FOV and aiming intent. If it cannot fit, change composition or compact the HUD rather than promising a clear shot. A next-target arrow doesn't replace checking the player's own body/vehicle stays readable during a real turn.
- Keep gameplay space independent of presentation: fixed collider/trigger geometry and world units, explicit visual pivot/scale and child transforms, and a clean gameplay state machine separate from materials, lighting and meshes. Fit replacements to the existing anchor and verify the visible boundary matches collision. Don't infer a new collider from an updated render mesh unless the creator asked to redesign the route.
- For visual-only edits, play the current build first. Keep its inputs, camera behavior, spawn, collision route, interactions, objective, fail/win and restart intact. Edit the smallest relevant presentation layer. Replay the same action on desktop and touch, one deliberately rejected move, and reset. Compare matched gameplay states and frames, not cover images or a single visual-quality score.
- Give puzzle/interaction games an audible cue and a visible state change on a legitimate primary action, not just background ambience on Start. Drive both from the same actual state transition. Respect mute and reduced motion; never invent cue counts, measured contact, or device performance.

### Step 1: One-Call Offline Art Kit + Voxa3D Hero-First (With Wheel-Rig Check)
1. **Materialize offline art-kit ONCE** using ONLY the exact `One-Call Materialize IDs` emitted in `<pressmake-look-spec>` — NEVER force `models/coastal_kit` or dark realistic `pbr/asphalt/*` onto cartoon circuits, alpine, or general daylight worlds:
   - `standard-pbr`: take the IBL and only any requested surface maps named by the look spec. Match map scale and color space; never put realistic concrete/industrial steel textures on authored paper, clay, or other distinctive medium.
   - `stylized-cel` + `theme="cartoon-circuit"` (KartRider / cartoon karting): `pressmake_materialize_art_kit({ assetIds: ["hdri/alpine-day"] })` (pair with `createPathSurface({ surfaceStyle: "stylized-circuit", boostPads: true })` and `createKitbashDressing({ style: "cartoon-circuit" })`).
   - `stylized-cel` + `theme="coastal"` (explicit coastal/Mediterranean worlds only): `pressmake_materialize_art_kit({ assetIds: ["hdri/golden-coast", "pbr/asphalt/diff", "pbr/asphalt/nor", "pbr/asphalt/rough", "pbr/limestone/diff", "pbr/limestone/nor", "pbr/limestone/rough", "models/coastal_kit"] })`.
   - `stylized-cel` + `theme="alpine"` / `"daylight-general"`: materialize ONLY the exact `One-Call Materialize IDs` listed in `<pressmake-look-spec>` (e.g., `hdri/alpine-day` + `pbr/limestone/*` for alpine, or `hdri/golden-coast` + `pbr/concrete/*` for neutral daylight).
   - `unbound-neon` + `theme="urban-neon"` (wet-night street/cyberpunk/NFS): `pressmake_materialize_art_kit({ assetIds: ["hdri/night-city", "pbr/asphalt/diff", "pbr/asphalt/nor", "pbr/asphalt/rough", "pbr/dark_metal/diff", "pbr/dark_metal/nor", "pbr/dark_metal/rough", "models/city_kit"] })`.
2. **Voxa3D Hero-First**: Keep text-to-3D prompts within 600 characters; put pose/shape and exclusions first. Set assetProfile to animated-humanoid or articulated-vehicle when the request needs those capabilities. On role/budget rejection, recover the existing operation as source, never regenerate automatically. When `pressmake_generate_3d_model` is available and external asset generation is authorized, generate the creator's original hero vehicle, character, or centerpiece landmark first — do NOT lazily substitute fallback `models/hero_coupe` unless Voxa3D is unavailable or used for traffic/rivals. For the cel or neon route, then run `pressmake_process_3d_actor` with `styleMode: "stylized-cel"` (preserves PBR textures, bakes `_SMOOTH_NORMAL`) or `"unbound-neon"`, and inspect the generated `.actor.json` (`wheelNodes`, `wheelNodeIndices` and `rigStatus`). Pass its URL as `contractUrl` alongside `glbUrl` so the runtime can resolve the exported node identities even if the loader renames them.

### Step 2. Compose the coastal drive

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
      // The controller emits contacts on the shared bus as part of its fixed step.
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
      audio.dispose();
      follow.dispose();
      fx.dispose();
      hero.dispose();
      dressing.dispose();
      ocean.dispose();
      road.dispose();
      terrain.dispose();
      world.dispose();
    },
  };
}
```

For a custom controller, emit the full contact record once from the fixed step:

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

### Step 2b. Cartoon Kart Circuit Preset

When the brief is a cartoon kart / KartRider (`跑跑卡丁车`) arcade drift circuit (`theme="cartoon-circuit"`), use vibrant stylized tarmac with shared animated boost pads, cartoon circuit scenery (NEVER `coastal_kit` or cracked dark asphalt), free-plane `KartDriftController` (instant `>=150ms` tap-drift, counter-steer straightening, manual `小喷` + double-boost, 2-slot N2O, dual PC keys `Arrows+Shift+Ctrl` & `WASD+Space+X`), a visible seated chibi human driver (`driver: true` / `mountSeatedDriver`), and shared-GLB rival cloning (`cloneHeroAssetForOpponent` — zero primitive-blob rivals).

```ts
import type * as THREE from "three";
import { ContactBus, type SplineRoadTrack, type TerrainSampler } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { KartDriftController, createKartInputState, type KartDriftInput } from "@pressmake/three-runtime/kart-drift-physics";
import {
  cloneHeroAssetForOpponent,
  createHeroPresentation,
  createSignatureEffects,
  disposeClonedOpponent,
  mountSeatedDriver,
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
  const controller = new KartDriftController({
    track, bus, objectId: "player-kart", boostPads: road.boostPads,
  });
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
  const fx = createSignatureEffects(scene, bus, {
    look: "stylized-cel", objectId: "player-kart", heroMount: hero.body, track,
  });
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

### Wet-night street preset

When the look is `unbound-neon`, use the night IBL, lit wet asphalt and window facades. The same signature effects kit supplies graffiti wings, plasma exhaust and sparks.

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

### Offline `art-kit` & Parametric Kitbash Reference (Zero Network Required)
- Call `pressmake_list_art_kit` (read-only), `pressmake_materialize_art_kit` (copies ONLY requested manifest IDs into `assets/art-kit/`), or `pressmake_generate_kitbash` (parametric Blender 4.0+ `city-pack` / `coastal-pack` / `hero-coupe` / `landmark-arch`):
  - **RGBE IBL Environments**: `hdri/golden-coast`, `hdri/night-city`, `hdri/alpine-day` -> `assets/art-kit/hdri/{golden-coast,night-city,alpine-day}.hdr` (automatic procedural PMREM fallback if headless).
  - **CC0 PBR Maps**: `pbr/{asphalt,limestone,concrete,terracotta,dark_metal}/{diff,nor,rough}` -> `assets/art-kit/pbr/{group}_{diff,nor,rough}.jpg`.
  - **Sculpted Kitbash & Fallback GLBs (`+Y`-up, `-Z`-forward, baked `_SMOOTH_NORMAL`)**: `models/city_kit` (`Tower_Glass_A`, `Tower_Cyber_B`, `Gantry_Truss`, `Streetlamp_Arc`, `Neon_Sign_Pylon`), `models/coastal_kit` (`Cliff_Voussoir_Arch`, `Mediterranean_Villa`, `Pine_Cluster_A`, `Cypress_Tall_B`, `Coastal_Gantry_Arch`), and offline fallback `models/hero_coupe` (use when Voxa3D is unavailable or as rival/traffic filler).

### Hard V2 Scene-Graph Craft Audit Bans (Auto-Rejected as `graybox_rejected`)
The host audits the registered Three.js scene on the gameplay canvas at desktop and mobile sizes. It samples pixel contrast offscreen. For nocturnal scenes, keep the subject readable against its immediate background. Open-water scenes can use waves, foam and reflections for surface detail.
- **BANNED (`SHADOWLESS_SUNLIT_WORLD`)**: Sunlit land under `stylized-cel` requires visible cast shadows. Use `createWorldPresentation` (`renderer.shadowMap.enabled = true`, active directional sun with `castShadow = true`, visible hero/prop casters + visible terrain/road receivers producing real shadow pixel delta).
- **BANNED (`UNLIT_WORLD_MATERIALS`)**: Never use unlit `MeshBasicMaterial` for terrain, roads, walls, or buildings (`unlitOpaqueWorldTriangleRatio > 0.25` or `unlitOpaqueWorldMeshRatio > 0.35` fails). Use `createTerrainSurface`, `createPathSurface`, `createStylizedCelMaterial`, `createWindowFacadeMaterial`, or lit `MeshStandardMaterial`.
- **BANNED (`PRIMITIVE_DRESSING_SPAM`)**: Never scatter repeated low-poly primitive `IcosahedronGeometry`, `SphereGeometry`, `OctahedronGeometry`, `ConeGeometry`, or `BoxGeometry` bushes, trees, or foreground city cubes (`repeatedPrimitiveDressingInstances >= 24` fails even if geometry is renamed, and `foregroundBoxCityRatio > 0.35` fails). Use `createKitbashDressing` with `coastal_kit.glb` / `city_kit.glb` or sculpted multi-part prefabs.
- **BANNED (`UNTEXTURED_WORLD_SURFACES` / `HERO_FRAMING_OFF`)**: Bind real PBR or procedural stylized-circuit maps on roads/architecture and keep the hero & driver unobstructed at readable framing (`~0.20–0.42` viewport width via `low-three-quarter-drift`, never buried under title scrims or overlapping rivals).
- **BANNED (`OFF_BRIEF_THEME_KIT` / `HERO_OR_FLEET_COHESION`)**: Never import or spawn `coastal_kit` (`Mediterranean_Villa`, `Cliff_Voussoir_Arch`, `Pine_Cluster_A`, `Cypress_Tall_B`) on cartoon circuits, alpine, or non-coastal worlds; always mount a visible genre-faithful driver (`driver: true` / `mountSeatedDriver`) on open-cockpit karts (never randomly turn human chibi racers into animals/ducks unless requested) and clone the shared vehicle GLB via `cloneHeroAssetForOpponent` so opponents never degrade to primitive blobs.
- **BANNED: Washed-Out Material Remap or Frozen Fused Wheels on Voxa3D Heroes**: Never blindly replace a textured Voxa3D GLB's `map`/`normalMap`/`roughnessMap` with flat monochrome cel paint — mount through `createHeroPresentation` to preserve dark accents/contrast, bake subtle `0.48–0.65` outlines on high-poly meshes, and verify `wheelNodes` / `rigStatus` so vehicle wheels visibly spin and steer.
- **BANNED: Bare Un-Postprocessed Scenes or Primitive-Box Heroes**: Never skip `createWorldPresentation` / `createCinemaPostPipeline` (`postProcessActive: true`) + `createStudioIblEnvironment` (`iblLoaded: true`), and never ship `heroAssetKind: "primitive-box"`.

## 3. Composable `@pressmake/three-runtime` Architecture by Genre
Choose components that fit the player's action. A workshop, diorama, or board game can pair `createWorldPresentation` + `createHeroPresentation` with its own bespoke interactive geometry, materials, and camera. Use these kits when they serve the brief:

- **World Presentation & Scene Probe**: `createWorldPresentation`, `createCelSky`, `createTerrainSurface`, `createPathSurface`, `createWindowFacadeMaterial`, `createKitbashDressing`, `upgradeStylizedAssetMaterial`, `registerSceneProbe` / `attachPressMakeSceneProbe`
- **Hero, Camera & Signature VFX**: `createHeroPresentation`, `createSignatureEffects`, `createFollowCamera3C` (`standard` | `low-three-quarter-drift`), `createMergedCelSmoke` (`compact` | `bold-drift-plume`), `createUnboundGraffitiVfx`, `createStylizedCelMaterial`, `attachSmoothOutline`
- **Slopes / Gliding / Surfing**: `ProceduralHeightfield`, `SlopeGlideController`, `createSurfaceTrailSystem`
- **Ocean / Hydrofoil / Boats**: `OceanWaveField`, `HydrofoilSkiffController`, `createOceanSurface` (with `sparkleIntensity` + `shorelineFoam`), `createRibbonWakeSystem`, `createVolumetricBeacon`, `scatterInstancedOceanProps`, `blendAtmosphereStormMood`
- **Street Drift, Kart & Nitro Racing**: `SplineRoadTrack`, `KartDriftController`, `createKartInputState`, `ArcadeCarController`, `createPathSurface` (`surfaceStyle: "stylized-circuit"`, `boostPads: true`), `createPlanarWetRoad`, `createWetAsphaltRoad`, `createDualTireSkidSystem`, `createNitroExhaustSystem`, `mountSeatedDriver`, `createStylizedChibiDriver`, `cloneHeroAssetForOpponent`
- **Characters & IK**: `loadActorWithContract` (`.actor.json` sidecar + sockets `Socket_Seat`/`Socket_Grip_L`/`Socket_Grip_R`), `updateSeatedPilotOnVehicle`, `createHumanoidPoseController`, `createStylizedArticulatedRig`
- **Shared Infrastructure**: `createTieredRenderer`, `createCinemaPostPipeline`, `createStudioIblEnvironment`, `createAtmosphericSkyRig`, `createContactVfxSystem`, `createLayeredAudioEngine`, `ContactBus`, `FrameTimeTracker`

### Critical 3D Craft, Orientation & Visual Guardrails (Never Violate!)
1. **Forward Axis (`-Z`)**: In Three.js forward is `-Z` (away from the chase camera). When authoring GLBs in Blender (`export_yup=True` maps `(X, Y, Z) -> (X, Z, -Y)`), model vehicles and characters facing **`+Y` in Blender** so rear wings/taillights/sterns face the chase camera (`+Z`) and headlights/noses/visors face forward (`-Z`). Verify orientation visually in screenshots!
2. **Zero Hard-Edged Flat Glow Quads**: Never use flat untextured `PlaneGeometry` rectangles for car underglow, headlight cones, halos, or trails. Always use radial/axial alpha-feathered textures or `createHeroPresentation`'s volumetric headlight haze + feathered contact shadow.
3. **Grounded Foundations & Track Clearance**: Anchor cliffs, villas, and skyscrapers well below terrain/viaduct floors (`y <= -12m`, or `y <= -35m` under elevated viaducts), and verify full-footprint clearance against curved spline roads so buildings NEVER clip into the track.
4. **Upward Winding & Double-Sided Ribbons**: Procedural road/wake ribbons must use upward CCW winding (`a, b, c, b, d, c`) and `side: THREE.DoubleSide` so surfaces are never backface-culled.
5. **Portrait Mobile Camera Framing**: On portrait viewports (`aspect < 1`, e.g. `390x844`), `createFollowCamera3C` with `framing: "low-three-quarter-drift"` automatically pulls back and widens framing so the hero vehicle/character NEVER clips off the left/right edges while steering or drifting.
6. **Valid `GameSnapshotSchema` Metrics & Phases**: Only emit primitive `number | string | boolean` values in `metrics` (omit `null` fields conditionally; never embed nested objects in `metrics`), and map terminal phases strictly to `"cleared"` or `"failed"`.
7. **Cover-to-Gameplay Palette & North-Star Landmark Continuity**: Match in-game directional sunlight, shadow trough depth, and horizon haze to `title-backdrop.png`, and elevate the goal landmark (striped lighthouse + `createVolumetricBeacon`, limestone coastal arch, or neon finish gantry) so it reads unmistakably on the horizon from frame 1.
8. **Banked Viaduct Clearance & HUD Contrast**: Under a banked `SplineRoadTrack`, tilt bridge crossbeams to match `f.bank` or lower them by at least `roadHalfWidth * Math.sin(Math.abs(f.bank)) + 0.9m` below `centerY` so piers never stab up through inner lanes. Keep all `src/config.json` slider labels domain-specific, and place subtle translucent dark scrims behind white HUD labels.
9. **Cohesive Outlines & Cockpit Presence**: On high-poly Voxa3D GLBs (`>15k` tris), use `thickness: 0.48–0.65` in `attachSmoothOutline` to avoid sub-pixel ink speckle, apply matching subtle outlines to foreground landmarks/parapets, and include a stylized driver helmet/silhouette inside open-top cockpits.

## 4. Single-Source ContactBus & Live Feel Sliders
1. Emit each physical contact (`ground_carve`, `land`, `air_takeoff`, `boost_ignite`, `objective_hit`, `rescue_complete`) ONCE on `ContactBus`; animation, surface trails, camera compression, VFX (`createSignatureEffects`), and WebAudio all consume the same event.
2. Every tuning slider in `src/config.json` (such as `turnGrip`, `carveSpeed`, `boostThrust`, `vfxIntensity`, `reducedMotion`) MUST wire directly into simulation tuning, `fx.setTuning(vfxIntensity, reducedMotion)`, `world.setReducedMotion(reducedMotion)`, and `cam3c.setReducedMotion(reducedMotion)` so changing a slider visibly alters gameplay feel on identical input replay.
3. Preserve deterministic fixed-step simulation (`FIXED_DT = 1/60`) and clean `reset()` with zero leaked velocity, timers, or particles.

## 5. Preview, Picking & Visual Craft Quality Telemetry Contract
1. Tag clickable 3D objects with `userData.pressmakeObjectId` and `userData.pressmakeLabel` for `THREE.Raycaster` picking and `initDormantPreviewBridge`.
2. Report `rendererBackend` and `degraded` truthfully in `window.__PRESSMAKE__.getSnapshot().metrics`. The gate verifies WebGL2 or WebGPU on the visible gameplay canvas. Emit `activeBoneCount` and `animatedBoneDelta` for articulated actors, and `surfaceTrailPoints` and `contactEventsCount` for contact-driven trails, on both desktop and mobile.
3. **Mandatory Visual Craft Telemetry (Enforced by `visual_craft_pipeline` + V2 `visual_scene_craft_audit` Gates for `stylized-cel`, `unbound-neon` & `standard-pbr`)**: Publish these truthful fields inside `window.__PRESSMAKE__.getSnapshot().metrics` (using `world.getTelemetry()` & `hero.getHeroInfo()`):
   - `postProcessActive`: boolean from `world.getTelemetry().postProcessActive` (`false` triggers `graybox_rejected`)
   - `iblLoaded`: boolean from `world.getTelemetry().iblLoaded` (`false` triggers `graybox_rejected`)
   - `lookPreset`: the trusted project preset (`"stylized-cel"`, `"unbound-neon"`, or `"standard-pbr"`)
   - `renderCapabilityTier`: `world.getTelemetry().tier` (`high-desktop`, `balanced-laptop`, and `mobile-portrait` qualify while post-processing is active; `low-capability` fails)
   - `heroAssetKind`: `"glb"` | `"kitbash"` | `"procedural-hero"` | `"primitive-box"` (`"primitive-box"` triggers `graybox_rejected`)
   - `foregroundBoxCityRatio`: number `0..1` (`<= 0.35`, report `0` when there are no primitive foreground boxes)
4. Keep graceful Canvas2D fallback when `rt.renderer === null` without spoofing hardware rendering.
5. Report `footSlipMeters` (`<= 0.14` m) for grounded biped foot lock and `attachmentErrorMeters` (`<= 0.25` m) for seated/mounted actors when those contacts are active; omit a metric until its intended joints and targets can be measured.
6. Publish `audioMuted`, `audioUnlocked`, `audioContextState`, `audioCueCount`, `audioPeakDelta`, and `audioOutputPeak` from `createLayeredAudioEngine().getTelemetry()`. During play the context must be `running`, unlocked, and unmuted, with authentic gameplay input producing new cues and a positive peak change.
7. Use the same wave field and time for ocean and wake, call `vortex.update(time)` in the same scene, pass `track` + `trackS` to skid systems, and call `breakTrack()` / `fx.reset()` when a drift ends or a vehicle respawns.
