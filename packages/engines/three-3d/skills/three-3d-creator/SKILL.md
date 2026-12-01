---
name: three-3d-creator
description: Production manual for Press Make Three.js 3D games powered by @pressmake/three-runtime. Covers ContactBus architecture, articulated rigs with foot-lock, persistent terrain trails, 3C camera, layered audio, live tuning, and Deliverable Quality Gate compliance.
---

# Press Make Three.js 3D Creator Skill

## 1. Allowed Runtime Packages (Strictly Offline)
Import ONLY relative `./` files, `three`, `three/addons/*`, `@pressmake/three-runtime` (and its subpaths), and `@pressmake/game-sdk`. Never import `node:*` or arbitrary npm packages.

## 2. Composable `@pressmake/three-runtime` Architecture (Avoid 1/10 Bare Graybox)
Always compose 3D games from `@pressmake/three-runtime` instead of hand-coding flat unlit boxes or naive kinematics:

```ts
import * as THREE from "three";
import {
  ContactBus, ProceduralHeightfield, SlopeGlideController,
  createTieredRenderer, createAtmosphericSkyRig, createSurfaceTrailSystem,
  createStylizedArticulatedRig, createHumanoidPoseController,
  createFollowCamera3C, createContactVfxSystem, createLayeredAudioEngine,
  FrameTimeTracker,
} from "@pressmake/three-runtime";

const bus = new ContactBus();
const terrain = new ProceduralHeightfield({ seed, primarySurface: "sand", ridgeSurface: "stone" });
const ctrl = new SlopeGlideController({ terrain, bus });
const rt = createTieredRenderer(stageEl, { exposure: 1.14 });
const sky = createAtmosphericSkyRig(scene, "desert-gold");
const trails = createSurfaceTrailSystem(scene, bus);
const pose = createHumanoidPoseController(createStylizedArticulatedRig());
const cam3c = createFollowCamera3C(camera, terrain, bus);
const vfx = createContactVfxSystem(scene, bus);
const audio = createLayeredAudioEngine(bus);
```

## 3. Single-Source ContactBus & Live Feel Sliders
1. Emit each physical contact (`ground_carve`, `land`, `air_takeoff`, `boost_ignite`, `objective_hit`, `rescue_complete`) ONCE on `ContactBus`; animation, surface trails, camera compression, VFX, and WebAudio all consume the same event.
2. Every tuning slider in `src/config.json` (such as `turnGrip`, `carveSpeed`, `boostThrust`, `vfxIntensity`, `reducedMotion`) MUST wire directly into `ctrl.setTuning(...)`, `vfx.setIntensity(...)`, and `cam3c.setReducedMotion(...)` so changing a slider visibly alters gameplay feel on identical input replay.
3. Preserve deterministic fixed-step simulation (`FIXED_DT = 1/60`) and clean `reset()` with zero leaked velocity, timers, or particles.

## 4. Preview, Picking & Quality Telemetry Contract
1. Tag clickable 3D objects with `userData.pressmakeObjectId` and `userData.pressmakeLabel` for `THREE.Raycaster` picking and `initDormantPreviewBridge`.
2. Preserve truthful renderer telemetry (`rendererBackend`, `degraded`, `activeBoneCount`, `animatedBoneDelta`, `footSlipMeters`, `surfaceTrailPoints`, `contactEventsCount`, `audioActiveCues`, `frameTimeP95Ms`) in `window.__PRESSMAKE__.getSnapshot().metrics`.
3. Keep graceful Canvas2D fallback when `rt.renderer === null` without spoofing hardware rendering.
