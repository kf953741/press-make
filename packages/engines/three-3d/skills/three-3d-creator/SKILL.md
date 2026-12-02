---
name: three-3d-creator
description: Production manual for Press Make Three.js 3D games powered by @pressmake/three-runtime. Covers LookSpec art-direction presets (stylized-cel default & unbound-neon), CinemaPostPipeline, Studio IBL, offline art-kit assets, ContactBus architecture, articulated rigs with foot-lock, persistent terrain trails, 3C camera, layered audio, live tuning, and Visual Craft + Deliverable Quality Gate compliance.
---

# Press Make Three.js 3D Creator Skill

## 1. Allowed Runtime Packages (Strictly Offline)
Import ONLY relative `./` files, `three`, `three/addons/*`, `@pressmake/three-runtime` (and its whitelisted subpaths: `/render-pipeline`, `/studio-ibl`, `/cel-material`, `/planar-wet-road`, `/stylized-vfx`, `/contact-bus`, `/physics`, `/atmosphere`, `/rig`, `/camera`, `/vfx-audio`, `/telemetry`, `/ocean-physics`, `/ocean-surface`, `/actor-loader`, `/scene-dressing`, `/arcade-car-physics`, `/street-track`), and `@pressmake/game-sdk`. Never import `node:*` or arbitrary npm packages.

## 2. Flagship Visual Craft Presets (75–85/100 Bar — Follow `<pressmake-look-spec>`)
Every 3D game MUST wire an active post-processing pipeline (`createCinemaPostPipeline`) and Studio IBL (`createStudioIblEnvironment`) — **bare, un-postprocessed 3D scenes are banned and fail the Visual Craft Promotion Gate**.

### Default Preset: `stylized-cel` (Route B — 79/100 Bar, Highest Cross-Genre Hit Rate)
Use for all daylight/coastal/alpine/fantasy/adventure/diorama/racing 3D briefs unless the creator explicitly asks for wet-night neon:
```ts
import { createCinemaPostPipeline } from "@pressmake/three-runtime/render-pipeline";
import { createStudioIblEnvironment } from "@pressmake/three-runtime/studio-ibl";
import { createStylizedCelMaterial, attachSmoothOutline } from "@pressmake/three-runtime/cel-material";
import { createMergedCelSmoke } from "@pressmake/three-runtime/stylized-vfx";

const post = createCinemaPostPipeline(renderer, scene, camera, { preset: "stylized-cel" });
const ibl = createStudioIblEnvironment(renderer, scene, { preset: "golden-coast", hdrUrl: "./assets/art-kit/hdri/golden-coast.hdr" });
const heroMat = createStylizedCelMaterial({ color: 0xe84a36, scene, shadowTint: 0x59508d, rimColor: 0xffd682 });
const outline = attachSmoothOutline(heroRoot, { thickness: 1.0, color: 0x161529, scene }); // supports static & skinned rigs
const celSmoke = createMergedCelSmoke(scene, bus); // two-pass merged silhouette — zero internal black seams
```

### Wet-Night Street Preset: `unbound-neon` (Route A, Midnight Street / Cyberpunk / NFS)
Use when `<pressmake-look-spec>` selects `unbound-neon` (wet-night, neon street, midnight racer, cyberpunk):
```ts
import { createCinemaPostPipeline } from "@pressmake/three-runtime/render-pipeline";
import { createStudioIblEnvironment } from "@pressmake/three-runtime/studio-ibl";
import { createPlanarWetRoad } from "@pressmake/three-runtime/planar-wet-road";
import { createUnboundGraffitiVfx } from "@pressmake/three-runtime/stylized-vfx";

const post = createCinemaPostPipeline(renderer, scene, camera, { preset: "unbound-neon" });
const ibl = createStudioIblEnvironment(renderer, scene, { preset: "night-city", hdrUrl: "./assets/art-kit/hdri/night-city.hdr" });
const wetRoad = createPlanarWetRoad({ renderer, coplanarReflection: true, albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg", normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg", roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg" });
scene.add(wetRoad.group);
const graffitiVfx = createUnboundGraffitiVfx(heroRoot, bus, { worldParent: scene }); // 3D slipstream graffiti wings + plasma exhaust + drift sparks
// Call post.render(dt), wetRoad.update(time, heroState), graffitiVfx.update(dt, heroState) each frame!
```

### Voxa3D Hero-First + Offline `art-kit` & Kitbash Division of Labor
1. **Voxa3D First for Original Heroes, Signature Vehicles & Landmarks**: When Voxa3D (`pressmake_generate_3d_model` / Voxa MCP) is available, ALWAYS generate your game's original requested hero character, bespoke vehicle, or signature centerpiece landmark with Voxa3D first — **do NOT lazily substitute the fallback `hero_coupe.glb` when Voxa3D can craft the actual requested subject!** After Voxa3D finishes, run `pressmake_process_3d_actor` with `styleMode: "stylized-cel"` (bakes `_SMOOTH_NORMAL` for tear-free ink outlines) or `styleMode: "unbound-neon"` (enhances clearcoat, glass, rubber, and emissive lamp roles).
2. **Offline `art-kit` & Parametric Kitbash for IBL, PBR Maps, Scene Dressing & Fallbacks (Zero Network Required)**:
   - Call `pressmake_list_art_kit` (read-only) and `pressmake_materialize_art_kit` (copies ONLY requested IDs into `assets/art-kit/`), or `pressmake_generate_kitbash` (parametric Blender 4.0+ `city-pack` / `coastal-pack` / `hero-coupe` / `landmark-arch`):
   - **RGBE IBL Environments**: `assets/art-kit/hdri/golden-coast.hdr`, `assets/art-kit/hdri/night-city.hdr`, `assets/art-kit/hdri/alpine-day.hdr` (with automatic procedural PMREM fallback if offline/headless).
   - **CC0 PBR Maps**: `assets/art-kit/pbr/asphalt_{diff,nor,rough}.jpg`, plus `limestone`, `concrete`, `terracotta`, and `dark_metal` tileable PBR sets.
   - **Sculpted Starter Kitbash & Fallback GLBs (`+Y`-up, `-Z`-forward, baked `_SMOOTH_NORMAL`)**: `assets/art-kit/models/city_kit.glb` (`Tower_Glass_A`, `Tower_Cyber_B`, `Gantry_Truss`, `Streetlamp_Arc`, `Neon_Sign_Pylon`), `assets/art-kit/models/coastal_kit.glb` (`Cliff_Voussoir_Arch`, `Mediterranean_Villa`, `Pine_Cluster_A`, `Cypress_Tall_B`, `Coastal_Gantry_Arch`), and offline fallback `assets/art-kit/models/hero_coupe.glb` (use when Voxa3D is unavailable or as rival/traffic filler).

### Hard Visual Craft Bans (Auto-Rejected as `graybox_rejected`)
- **BANNED: Plain `BoxGeometry` + `CanvasTexture` Foreground Cities**: Never line the foreground corridor with flat painted cubes/boxes (`foregroundBoxCityRatio` MUST stay `<= 0.35`). Use sculpted GLB prefabs (`city_kit.glb`, `coastal_kit.glb`), recessed architectural facades, or multi-part beveled kitbash assemblies.
- **BANNED: Bare Un-Postprocessed 3D Scenes**: Never render directly with raw `renderer.render(scene, camera)` without `createCinemaPostPipeline` (`postProcessActive: true`) and `createStudioIblEnvironment` (`iblLoaded: true`).
- **BANNED: Primitive-Box Heroes**: Never ship a bare cube/box placeholder hero (`heroAssetKind: "primitive-box"` fails the gate). Use `"glb"`, `"kitbash"`, or a sculpted `"procedural-hero"` with distinct silhouette, beveled trim, and smooth outlines.

## 3. Composable `@pressmake/three-runtime` Architecture (Avoid 1/10 Bare Graybox)
Choose components that fit the player’s action. A workshop, diorama or board game can use its own geometry, materials, lighting and camera. Use these modules when their behavior serves the brief:

- **Slopes / Gliding / Surfing**: `ProceduralHeightfield`, `SlopeGlideController`, `createSurfaceTrailSystem`
- **Ocean / Hydrofoil / Boats**: `OceanWaveField` (deterministic 4-wave Gerstner physics + shared shader params), `HydrofoilSkiffController` (trim-charge -> crest-release launch), `createOceanSurface` (translucent jade-turquoise animated ocean shader + crisp lacy crest foam), `createRibbonWakeSystem` (continuous ocean wake ribbon that breaks cleanly when airborne), `createVolumetricBeacon`, `scatterInstancedOceanProps`, `blendAtmosphereStormMood`
- **Street Drift & Nitro Racing (Need-for-Speed style)**: `SplineRoadTrack` (3D Catmull-Rom banked circuit), `ArcadeCarController` (rear-slip drift charging nitro + cobalt boost + banked guardrail reflection), `createPlanarWetRoad` (planar coplanar wet-asphalt reflector + raindrop ripples + lane markings) or `createWetAsphaltRoad`, `createDualTireSkidSystem`, `createUnboundGraffitiVfx`
- **3D Assets & Characters**: `loadActorWithContract` (browser-safe `GLTFLoader` + `.actor.json` sidecar + named sockets `Socket_Seat`/`Socket_Grip_L`/`Socket_Grip_R` + immediate fallback), `updateSeatedPilotOnVehicle` (2-bone analytic arm IK onto vehicle grips), `createHumanoidPoseController`, `createStylizedArticulatedRig`
- **Shared Presentation**: `createTieredRenderer`, `createCinemaPostPipeline`, `createStudioIblEnvironment`, `createStylizedCelMaterial`, `attachSmoothOutline`, `createMergedCelSmoke`, `createAtmosphericSkyRig` (`alpine-sun` | `aurora-night` | `desert-gold` | `dusk-river` | `coastal-squall` | `midnight-neon`), `createFollowCamera3C`, `createContactVfxSystem`, `createLayeredAudioEngine`, `ContactBus`, `FrameTimeTracker`

### Critical 3D Craft, Orientation & Visual Guardrails (Never Violate!)
1. **Forward Axis (`-Z`)**: In Three.js forward is `-Z` (away from the chase camera). When authoring GLBs in Blender (`export_yup=True` maps `(X, Y, Z) -> (X, Z, -Y)`), model vehicles and characters facing **`+Y` in Blender** so rear wings/taillights/sterns face the chase camera (`+Z`) and headlights/noses/visors face forward (`-Z`). Verify orientation visually in screenshots!
2. **Zero Hard-Edged Flat Glow Quads**: Never use flat untextured `PlaneGeometry` rectangles for car underglow, headlight cones, halos, or trails. Always generate a radial/axial alpha-feathered `CanvasTexture` or Fresnel `ShaderMaterial` whose alpha reaches `0.0` smoothly inside the quad edges.
3. **Never Ship Blank Monochrome Boxes or Plain-Box Foreground Cities**: Replace plain foreground `BoxGeometry` buildings with `city_kit.glb` / `coastal_kit.glb` or beveled recessed-facade kitbash prefabs, anchor foundations below terrain (`y <= -12m`), and verify full-footprint clearance against curved spline roads so buildings NEVER clip into the track.
4. **Upward Winding & Double-Sided Ribbons**: Procedural road/wake ribbons must use upward CCW winding (`a, b, c, b, d, c`) and `side: THREE.DoubleSide` so surfaces are never backface-culled.
5. **Portrait Mobile Camera Framing**: On portrait viewports (`aspect < 1`, e.g. `390x844`), widen FOV slightly or pull chase distance back ~15% so the hero vehicle/character NEVER clips off the left/right edges while steering or drifting.
6. **Valid `GameSnapshotSchema` Metrics & Phases**: Only emit primitive `number | string | boolean` values in `metrics` (omit `null` fields conditionally; never embed nested objects in `metrics`), and map terminal phases strictly to `"cleared"` or `"failed"`.
7. **Cover-to-Gameplay Palette & North-Star Landmark Continuity**: Match in-game directional sunlight, shadow trough depth, and horizon haze to the generated title artwork (`title-backdrop.png`), and elevate the goal landmark (striped lighthouse + sweeping `createVolumetricBeacon`, limestone coastal arch, or neon finish gantry) so it reads unmistakably on the horizon from frame 1.
8. **Runnable Street-Racing Composition (`street-racer-3d`)**: Compose midnight street drift racers from `SplineRoadTrack`, `ArcadeCarController`, `createCinemaPostPipeline(renderer, scene, camera, { preset: "unbound-neon" })`, `createStudioIblEnvironment(renderer, scene, { preset: "night-city" })`, `createPlanarWetRoad` (coplanar desktop reflections with IBL fallback on curved/mobile sections), `createDualTireSkidSystem`, `createUnboundGraffitiVfx`, `createFollowCamera3C`, `createContactVfxSystem`, and `createLayeredAudioEngine`, with sculpted `hero_coupe.glb` + `city_kit.glb` prefabs and 3 distinct AI rival supercars.
9. **Runnable Ocean-Hydrofoil Composition (`ocean-skiff-3d`)**: Compose ocean wave games from `OceanWaveField`, `HydrofoilSkiffController`, `createCinemaPostPipeline(renderer, scene, camera, { preset: "stylized-cel" })`, `createStudioIblEnvironment(renderer, scene, { preset: "golden-coast" })`, `createOceanSurface`, `createRibbonWakeSystem`, `createVolumetricBeacon`, `createWhirlpoolVortex`, `scatterInstancedOceanProps`, `blendAtmosphereStormMood`, and `loadActorWithContract` + `updateSeatedPilotOnVehicle`.
10. **Banked Viaduct Clearance, Grounded Architecture & HUD Contrast**: Under a banked `SplineRoadTrack`, NEVER place unbanked horizontal pier crossbeams near `centerY - 0.5m` (they will stab diagonally up through the inner banked lane as flat triangular wedges!) — keep bridge crossbeams tilted to match `f.bank` or lowered by at least `roadHalfWidth * Math.sin(Math.abs(f.bank)) + 0.9m` below `centerY`. Anchor all city skyscrapers well below the lowest viaduct floor (`y <= -35m`) so none float in midair, always update all `src/config.json` slider `label`s to match the game's domain, and put subtle translucent dark scrims behind white HUD labels.
11. **Raking Cast Shadows, Cohesive Outlines, Sculpted Foliage & Cockpit Presence**: On sunlit 3D scenes, enable real directional cast shadows (`renderer.shadowMap.enabled = true`, `THREE.PCFSoftShadowMap`, tight hero-following ~36m shadow frustum, `castShadow = true` on hero/parapets/trees, `receiveShadow = true` on road & terrain) so vehicles and architecture ground cleanly instead of floating on shadowless roads. On dense high-poly Voxa3D GLBs (`>15k` tris), use subtle `thickness: 0.45–0.7` in `attachSmoothOutline` to prevent sub-pixel ink speckle, and apply matching subtle outlines to key foreground landmarks/parapets so hero and world share one cohesive cel style. Never line roadsides with bare icosahedron/octahedron "crystal bushes" (use sculpted `coastal_kit.glb` foliage or multi-lobe clusters), and include a stylized driver helmet/silhouette inside open-top cockpits.

```ts
import * as THREE from "three";
import {
  ContactBus, ProceduralHeightfield, SlopeGlideController,
  createTieredRenderer, createAtmosphericSkyRig, createSurfaceTrailSystem,
  createStylizedArticulatedRig, createHumanoidPoseController,
  createFollowCamera3C, createContactVfxSystem, createLayeredAudioEngine,
} from "@pressmake/three-runtime";
import { createCinemaPostPipeline } from "@pressmake/three-runtime/render-pipeline";
import { createStudioIblEnvironment } from "@pressmake/three-runtime/studio-ibl";

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(58, 16 / 9, 0.1, 1400);
const bus = new ContactBus();
const terrain = new ProceduralHeightfield({ seed, primarySurface: "sand", ridgeSurface: "stone" });
const ctrl = new SlopeGlideController({ terrain, bus });
const rt = createTieredRenderer(stageEl, { exposure: 1.14 });
const post = rt.renderer ? createCinemaPostPipeline(rt.renderer, scene, camera, { preset: "stylized-cel" }) : null;
const ibl = createStudioIblEnvironment(rt.renderer, scene, { preset: "golden-coast" });
const sky = createAtmosphericSkyRig(scene, "desert-gold");
const trails = createSurfaceTrailSystem(scene, bus);
const pose = createHumanoidPoseController(createStylizedArticulatedRig());
const cam3c = createFollowCamera3C(camera, terrain, bus);
const vfx = createContactVfxSystem(scene, bus);
const audio = createLayeredAudioEngine(bus);
```

## 4. Single-Source ContactBus & Live Feel Sliders
1. Emit each physical contact (`ground_carve`, `land`, `air_takeoff`, `boost_ignite`, `objective_hit`, `rescue_complete`) ONCE on `ContactBus`; animation, surface trails, camera compression, VFX, and WebAudio all consume the same event.
2. Every tuning slider in `src/config.json` (such as `turnGrip`, `carveSpeed`, `boostThrust`, `vfxIntensity`, `reducedMotion`) MUST wire directly into `ctrl.setTuning(...)`, `vfx.setIntensity(...)`, `post?.setReducedMotion(...)`, and `cam3c.setReducedMotion(...)` so changing a slider visibly alters gameplay feel on identical input replay.
3. Preserve deterministic fixed-step simulation (`FIXED_DT = 1/60`) and clean `reset()` with zero leaked velocity, timers, or particles.

## 5. Preview, Picking & Visual Craft Quality Telemetry Contract
1. Tag clickable 3D objects with `userData.pressmakeObjectId` and `userData.pressmakeLabel` for `THREE.Raycaster` picking and `initDormantPreviewBridge`.
2. Report `rendererBackend` and `degraded` truthfully in `window.__PRESSMAKE__.getSnapshot().metrics`. The gate verifies WebGL2 or WebGPU on the visible gameplay canvas. Emit `activeBoneCount` and `animatedBoneDelta` for articulated actors, and `surfaceTrailPoints` and `contactEventsCount` for contact-driven trails, on both desktop and mobile.
3. **Mandatory Visual Craft Telemetry (Enforced by `visual_craft_pipeline` Gate for `stylized-cel` & `unbound-neon`)**: Publish these truthful fields inside `window.__PRESSMAKE__.getSnapshot().metrics`:
   - `postProcessActive`: boolean from `post.getTelemetry().postProcessActive` (`false` triggers `graybox_rejected`)
   - `iblLoaded`: boolean from `ibl.iblLoaded()` (`false` triggers `graybox_rejected`)
   - `lookPreset`: the trusted project preset, `"stylized-cel"` or `"unbound-neon"` for this gate
   - `renderCapabilityTier`: `post.getTelemetry().tier`. High desktop, balanced laptop and mobile portrait qualify while post-processing is active. Low capability fails the craft gate.
   - `heroAssetKind`: `"glb"` | `"kitbash"` | `"procedural-hero"` | `"primitive-box"` (`"primitive-box"` triggers `graybox_rejected`)
   - `foregroundBoxCityRatio`: number `0..1` representing the fraction of foreground buildings that are plain primitive boxes. Report `0` when there are no foreground boxes. A ratio above `0.35` triggers `graybox_rejected`.
4. Keep graceful Canvas2D fallback when `rt.renderer === null` without spoofing hardware rendering.
5. Report `footSlipMeters` for grounded biped foot lock and keep it at or below `0.14` m. Report `attachmentErrorMeters` for a seated or mounted actor and keep the maximum world-space pelvis or hand residual at or below `0.25` m. The gate checks both metrics when the game uses both contacts. Omit a metric until its intended joints and targets can be measured.
6. Publish `audioMuted`, `audioUnlocked`, `audioContextState`, and cumulative `audioCueCount` from `createLayeredAudioEngine().getTelemetry()`. Also publish `audioPeakDelta` for the measured output change and `audioOutputPeak` for the current output level. During play the context must be `running`, unlocked, and unmuted. Authentic gameplay input must produce new cues and a positive peak change within the sampled action window.
7. Use the same wave field and time for the ocean and wake. Call `vortex.update(time)` to follow the ocean mesh in the same scene. For skids, supply the game's track to `createDualTireSkidSystem`, pass the car's `trackS` with each stamp, and call `breakTrack()` when a drift ends or a vehicle respawns.
