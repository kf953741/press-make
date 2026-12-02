---
name: three-3d-creator
description: Production manual for Press Make Three.js 3D games powered by @pressmake/three-runtime. Covers ContactBus architecture, articulated rigs with foot-lock, persistent terrain trails, 3C camera, layered audio, live tuning, and Deliverable Quality Gate compliance.
---

# Press Make Three.js 3D Creator Skill

## 1. Allowed Runtime Packages (Strictly Offline)
Import ONLY relative `./` files, `three`, `three/addons/*`, `@pressmake/three-runtime` (and its subpaths), and `@pressmake/game-sdk`. Never import `node:*` or arbitrary npm packages.

## 2. Composable `@pressmake/three-runtime` Architecture (Avoid 1/10 Bare Graybox)
Choose components that fit the player’s action. A workshop, diorama or board game can use its own geometry, materials, lighting and camera. Use these modules when their behavior serves the brief:

- **Slopes / Gliding / Surfing**: `ProceduralHeightfield`, `SlopeGlideController`, `createSurfaceTrailSystem`
- **Ocean / Hydrofoil / Boats**: `OceanWaveField` (deterministic 4-wave Gerstner physics + shared shader params), `HydrofoilSkiffController` (trim-charge -> crest-release launch), `createOceanSurface` (translucent jade-turquoise animated ocean shader + crisp lacy crest foam), `createRibbonWakeSystem` (continuous ocean wake ribbon that breaks cleanly when airborne), `createVolumetricBeacon`, `scatterInstancedOceanProps`, `blendAtmosphereStormMood`
- **Street Drift & Nitro Racing (Need-for-Speed style)**: `SplineRoadTrack` (3D Catmull-Rom banked circuit), `ArcadeCarController` (rear-slip drift charging nitro + cobalt boost + banked guardrail reflection), `createWetAsphaltRoad` (rain-slick specular neon highway + continuous neon guardrails + procedural lit-window skyscrapers + overhead highway gantries), `createDualTireSkidSystem`
- **3D Assets & Characters**: `loadActorWithContract` (browser-safe `GLTFLoader` + `.actor.json` sidecar + named sockets `Socket_Seat`/`Socket_Grip_L`/`Socket_Grip_R` + immediate fallback), `updateSeatedPilotOnVehicle` (2-bone analytic arm IK onto vehicle grips), `createHumanoidPoseController`, `createStylizedArticulatedRig`
- **Shared Presentation**: `createTieredRenderer`, `createAtmosphericSkyRig` (`alpine-sun` | `aurora-night` | `desert-gold` | `dusk-river` | `coastal-squall` | `midnight-neon`), `createFollowCamera3C`, `createContactVfxSystem`, `createLayeredAudioEngine`, `ContactBus`, `FrameTimeTracker`

### Critical 3D Craft, Orientation & Visual Guardrails (Never Violate!)
1. **Forward Axis (`-Z`)**: In Three.js forward is `-Z` (away from the chase camera). When authoring GLBs in Blender (`export_yup=True` maps `(X, Y, Z) -> (X, Z, -Y)`), model vehicles and characters facing **`+Y` in Blender** so rear wings/taillights/sterns face the chase camera (`+Z`) and headlights/noses/visors face forward (`-Z`). Verify orientation visually in screenshots!
2. **Zero Hard-Edged Flat Glow Quads**: Never use flat untextured `PlaneGeometry` rectangles for car underglow, headlight cones, halos, or trails. Always generate a radial/axial alpha-feathered `CanvasTexture` or Fresnel `ShaderMaterial` whose alpha reaches `0.0` smoothly inside the quad edges.
3. **Never Ship Blank Monochrome Boxes**: Give skyscrapers procedural lit-window emissive canvas textures, give cliffs/arches stratified warm stone materials, and verify full-footprint clearance against curved spline roads so buildings NEVER clip into the track.
4. **Upward Winding & Double-Sided Ribbons**: Procedural road/wake ribbons must use upward CCW winding (`a, b, c, b, d, c`) and `side: THREE.DoubleSide` so surfaces are never backface-culled.
5. **Portrait Mobile Camera Framing**: On portrait viewports (`aspect < 1`, e.g. `390x844`), widen FOV slightly or pull chase distance back ~15% so the hero vehicle/character NEVER clips off the left/right edges while steering or drifting.
6. **Valid `GameSnapshotSchema` Metrics & Phases**: Only emit primitive `number | string | boolean` values in `metrics` (omit `null` fields conditionally; never embed nested objects in `metrics`), and map terminal phases strictly to `"cleared"` or `"failed"`.
7. **Cover-to-Gameplay Palette & North-Star Landmark Continuity**: Match in-game directional sunlight, shadow trough depth, and horizon haze to the generated title artwork (`title-backdrop.png`), and elevate the goal landmark (striped lighthouse + sweeping `createVolumetricBeacon`, or neon finish gantry) so it reads unmistakably on the horizon from frame 1.
8. **Runnable Street-Racing Composition (`street-racer-3d`)**: Compose midnight street drift racers from `SplineRoadTrack`, `ArcadeCarController`, `createWetAsphaltRoad` (call `road.update(time, { x, y, z, intensity, colorHex })` for seamless shader underglow — zero flat glow quads!), `createDualTireSkidSystem`, `createNitroExhaustSystem`, `createAtmosphericSkyRig(scene, "midnight-neon")`, `createFollowCamera3C`, `createContactVfxSystem`, and `createLayeredAudioEngine`, with 3 distinct AI rival supercars that weave/race and can be overtaken.
9. **Runnable Ocean-Hydrofoil Composition (`ocean-skiff-3d`)**: Compose ocean wave games from `OceanWaveField`, `HydrofoilSkiffController`, `createOceanSurface`, `createRibbonWakeSystem`, `createVolumetricBeacon`, `createWhirlpoolVortex`, `scatterInstancedOceanProps`, `blendAtmosphereStormMood`, and `loadActorWithContract` + `updateSeatedPilotOnVehicle`.
10. **Banked Viaduct Clearance, Grounded Architecture & HUD Contrast**: Under a banked `SplineRoadTrack`, NEVER place unbanked horizontal pier crossbeams near `centerY - 0.5m` (they will stab diagonally up through the inner banked lane as flat triangular wedges!) — keep bridge crossbeams tilted to match `f.bank` or lowered by at least `roadHalfWidth * Math.sin(Math.abs(f.bank)) + 0.9m` below `centerY`. Anchor all city skyscrapers well below the lowest viaduct floor (`y <= -35m`) so none float in midair, always update all `src/config.json` slider `label`s to match the game's domain, and put subtle translucent dark scrims behind white HUD labels.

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
2. Report `rendererBackend` and `degraded` truthfully in `window.__PRESSMAKE__.getSnapshot().metrics`. The gate verifies WebGL2 or WebGPU on the visible gameplay canvas. Emit `activeBoneCount` and `animatedBoneDelta` for articulated actors, and `surfaceTrailPoints` and `contactEventsCount` for contact-driven trails, on both desktop and mobile.
3. Keep graceful Canvas2D fallback when `rt.renderer === null` without spoofing hardware rendering.
4. Report `footSlipMeters` for grounded biped foot lock and keep it at or below `0.14` m. Report `attachmentErrorMeters` for a seated or mounted actor and keep the maximum world-space pelvis or hand residual at or below `0.25` m. The gate checks both metrics when the game uses both contacts. Omit a metric until its intended joints and targets can be measured.
5. Publish `audioMuted`, `audioUnlocked`, `audioContextState`, and cumulative `audioCueCount` from `createLayeredAudioEngine().getTelemetry()`. Also publish `audioPeakDelta` for the measured output change and `audioOutputPeak` for the current output level. During play the context must be `running`, unlocked, and unmuted. Authentic gameplay input must produce new cues and a positive peak change within the sampled action window.
6. Use the same wave field and time for the ocean and wake. Call `vortex.update(time)` to follow the ocean mesh in the same scene. For skids, supply the game's track to `createDualTireSkidSystem`, pass the car's `trackS` with each stamp, and call `breakTrack()` when a drift ends or a vehicle respawns.
