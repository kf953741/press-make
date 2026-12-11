---
name: driving-presets
description: Full typed recipes for coastal drive (stylized-cel), cartoon kart circuit (KartDriftController) and wet-night street (unbound-neon) worlds built on @pressmake/three-runtime.
triggers: [drive, driving, drift, racing, racer, race, kart, car, road, street, circuit, rally, nitro, highway, coastal, neon, 赛车, 漂移, 卡丁车, 飙车, 公路, 驾驶, street-racer-3d, ocean-skiff-3d, unbound-neon]
---

# three-3d-creator reference — Driving presets

Use only when the brief is actually about vehicles. These are NOT defaults for non-driving games.

> **New architecture preference**: Prefer composing driving works with `createRuntimeSession` + `@pressmake/three-runtime/capabilities/action-driving` (`createDrivingPhysicsCapability`, `createFollowCamera3CCapability`, `createDriftFeedbackCapability`, `createActionDrivingCraftSuite`, `mountSeatedDriver`, `cloneHeroAssetForOpponent`, `createStylizedChibiDriver`, `createSignatureEffects`) and `@pressmake/three-runtime/capabilities/world-dressing` (`createKitbashDressing`) so vehicles, rivals, and coastal/circuit props stay cleanly decoupled from generic presentation kernels and gain automatic local procedural materials, 3-shot `opening`/`core_action`/`climax_result` framing, and Web Audio juice. Legacy `/hero-presentation` and `/scene-dressing` re-exports in the reference recipes below remain 100% supported.

## A. Coastal Drive (`stylized-cel`, `theme="coastal"`)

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

## B. Cartoon Kart Circuit (`theme="cartoon-circuit"`)

On a blank project, keep the existing `createOriginalThreeGame` shell and its bound LookSpec. Use the relevant controller, track and presentation pieces below inside that shell. The world settings and rivals in this standalone example are optional scene choices.

Pair `surfaceStyle: "stylized-circuit"` and `KartDriftController` with a driver visible from the chase camera. Use free steering, drift entry, counter-steer recovery and manual boost. In a first playable practice event, place a bend within reach of the normal start and verify an earned drift charge and actual boost on desktop and touch. Wire chase height or distance and at least one meaningful handling value to the existing live tuning path. Where rivals are in scope, share GLB parts with `cloneHeroAssetForOpponent`. Keep the player kart freely steered.

Check that the start grid and finish seam share the direction of travel, and that the car actually reaches the first bend from the grid. Keep the countdown and approach short enough to replay the core action within the native input budget. Validate a real lap through every checkpoint and a restart from the result screen.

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

## C. Wet-Night Street (`unbound-neon`)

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

## Driving guardrails
- **120 Hz fixed-step presentation (mandatory)**: Any custom `while (accumulator >= FIXED_DT)` loop MUST wrap player & rival poses in `@pressmake/game-sdk` `createFixedStepPresentation` (`lerpPresentationValue` / `lerpPresentationAngle`), call `capture()` after each fixed step and `reset()` on spawn/recovery/restart, sample `alpha` **once** per render frame for hero mesh, rivals, chase camera, and VFX mounts, and drive camera shake/wet-road ripples/rain with continuous `renderTime += frameDt` (never stepped `simTime`).
- **Mainstream racing chase-camera framing (mandatory)**: Default `chase` driving cameras MUST stay horizontally centered during straight driving (never add a permanent lateral offset; apply only restrained cornering/drift swing). Set chase camera height to **1.8–2.1× vehicle height** (for typical supercars/sedans: `y ≈ 2.4–2.7m`, back distance `5.8–6.8m`, look-at `12–18m` ahead at `y ≈ 1.1–1.3m`; narrow/portrait screens add `~0.25m` height and pullback) so the lens clears the roof, frames the car cleanly in the lower third, and reveals upcoming corners, boost pads, and rivals. Never use `<1.8m` low showroom/hero-beauty angles as the default driving camera.
- Banked clearance: anchor cliffs/buildings deep (`y <= -12m` / `-35m`), tilt/lower bridge crossbeams under banked turns (`roadHalfWidth * Math.sin(|bank|) + 0.9m`).
- Kart rivals must reuse the hero GLB via `cloneHeroAssetForOpponent` with distinct livery/numbers; open cockpits always show a driver.
- Articulated hero vehicles (zero-Blender 100K/2K/Draco): generate with `assetProfile: "articulated-vehicle"` + `assetTier: "hero"`, process with `role: "vehicle_prop"` + `budgetTier: "hero"`, and bind rolling/steering via `createVehicleWheelRigController` / `mountVehicleWheelRig` (`deltaDistance / radius`, front-only `steerPivot`, spinning `spinPivot`, stationary brake calipers on `steerPivot`). Never drive welded wheels (`readyForAnimation: false`); mount `wheelMode: "pbr-replacement"` wheels only onto clean wheel-less chassis using `wheelFit`.
- Call `breakTrack()` / `fx.reset()` on drift end or respawn.
