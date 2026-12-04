---
name: three-3d-creator
description: Core contract for Press Make Three.js 3D games on @pressmake/three-runtime — allowed imports, src/look-spec.json + LookSpec routing, createOriginalThreeGame, createThreeGameShell, animation graph, occlusion-aware 3C cameras, ContactBus, SceneProbe, V2 craft-audit bans and telemetry. Topic recipes live in references/.
---

# Press Make Three.js 3D Creator — Core Contract

## 1. Imports (offline only)
Relative `./` files, `three`, `three/addons/*`, `@pressmake/three-runtime` (root or subpaths `/world-presentation`, `/pixel-diorama`, `/mirror-water`, `/terrain-surface`, `/path-surface`, `/facade-material`, `/hero-presentation`, `/scene-probe`, `/render-pipeline`, `/studio-ibl`, `/cel-material`, `/planar-wet-road`, `/stylized-vfx`, `/contact-bus`, `/physics`, `/atmosphere`, `/rig`, `/camera`, `/vfx-audio`, `/telemetry`, `/ocean-physics`, `/ocean-surface`, `/actor-loader`, `/scene-dressing`, `/arcade-car-physics`, `/kart-drift-physics`, `/street-track`) and `@pressmake/game-sdk`. Never `node:*` or other npm packages.

## 2. LookSpec routing (obey `src/look-spec.json` & `<pressmake-look-spec>`)
- Match each tool call to the active catalog. Blank 3D projects pre-materialize `src/look-spec.json`; import it directly into `createOriginalThreeGame({ lookSpec, ... })` — never hardcode `standard-pbr` or `alpine-day`.
- `standard-pbr`: authored PBR + neutral ACES (e.g. clay, paper, diorama, realism); no forced cel, outlines, `coastal_kit` or stock cars. `pixel-diorama-3d`: depth outlines, OKLab 90-color Bayer dither, cutaway. `stylized-cel` / `unbound-neon`: match lighting/theme in `src/look-spec.json`.
- Materialize the art kit ONCE with `pressmake_asset` (`action: "materialize_art_kit"`) using only the look-spec's `One-Call Materialize IDs` (`hdri/golden-coast`, `hdri/night-city`, `hdri/alpine-day`; `pbr/{asphalt,limestone,concrete,terracotta,dark_metal}/{diff,nor,rough}`; `models/city_kit`, `models/coastal_kit`). `coastal_kit` only for coastal themes.

## 3. Original 3D runtime (start here — already wired in `src/main.ts`)
- `createOriginalThreeGame({ container, lookSpec, config, title, touchActions, onInit, onReset, onFixedStep, onFrame, getState })` (root import) builds on `createThreeGameShell` to auto-wire WebGL2, LookSpec lighting/sky/IBL/post, `registerSceneProbe`, URL `?seed=`/`?scene=`, `#btn-start`, `#btn-hud-restart`, `>=44px` mobile `touchActions`, first-gesture audio unlock, and `window.__PRESSMAKE__`. Pair with `createStageDirectEditBridge` (`@pressmake/game-sdk`) for live tuning and picking. Use `userData.pressmakeSelectable` and give asset-backed objects the corresponding `assetSlotId` from `src/assets.manifest.json`.
- Focus on original 3D rules, world geometry, focal subject (`shell.setFocalObject`), camera, controls, and feel instead of rewriting boilerplate.

## 4. Characters & cameras
- Hero assets: `pressmake_asset` (`action: "generate_3d_model"`, prompt ≤600 chars, pose + shape + exclusions, `assetProfile` `animated-humanoid` | `articulated-vehicle`) → `pressmake_asset` (`action: "process_3d_actor"`) into `assets/models/` (`budgetTier: "hero"`), check `.actor.json` `rigStatus` / `wheelNodes`, pass `contractUrl` with `glbUrl`. Recover rejected jobs via `pressmake_asset` (`action: "resume_media"`) by `operationId` into `art-source/`.
- Animation: `createActorAnimationGraph(root, clips)` — `transitionTo(state, { fadeSec })`, `playOneShot(state, { events, onComplete })`, `update(dt)` telemetry; `createHumanoidPoseController` IK layers on top. Never ship a static statue as the player.
- Cameras (`/camera`): `createFollowCamera3C` (vehicles; `framing: "low-three-quarter-drift"` for drift), `createThirdPersonOrbitCamera` (on-foot), `createTopDownCamera` (tactics/arena). Pass `occluders` so walls pull the camera in (`telemetry.occluded`), enable `autoPortraitFraming` so 9:16 never clips the hero, use `addTrauma(0..1)` for shake (respects `reducedMotion`). Offscreen goals: `createObjectiveScreenGuide` + `measureObjectiveGuideViewport`.

## 5. Coordinates & orientation
- `+Y` up, `-Z` forward (Blender `export_yup=True` maps `+Y→-Z`); chase cameras sit at `+Z`, so detail backs/shoulders/tails.
- Simulation (colliders, triggers, state) stays separate from presentation meshes; `FIXED_DT = 1/60`, deterministic `reset()`.
- Ground foundations below terrain; procedural ribbons wind CCW + `THREE.DoubleSide`.

## 6. Single-source ContactBus
Emit each contact once (`land`, `ground_carve`, `air_takeoff`, `boost_ignite`, `objective_hit`, `rescue_complete`); animation, trails, ripples, VFX, camera trauma and audio all subscribe.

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

Wire every `src/config.json` slider into simulation, `fx.setTuning`, `world.setReducedMotion`, camera `setReducedMotion`.

## 7. First interaction
Target, one control and a safe first action visible together on desktop and 9:16; title floats over a live attract scene, gameplay strictly player-controlled. Checkpoint returns use `createCheckpointRetryNotice` (`@pressmake/game-sdk`). Interactions get an audible cue + visible state change from the same transition.

## 8. V2 Scene-Graph Craft Audit bans (auto `graybox_rejected`)
- `SHADOWLESS_SUNLIT_WORLD`: sunlit land needs `shadowMap.enabled`, sun `castShadow`, casters + receivers.
- `UNLIT_WORLD_MATERIALS`: no `MeshBasicMaterial` terrain/roads/walls/buildings.
- `PRIMITIVE_DRESSING_SPAM`: no repeated `IcosahedronGeometry`/`SphereGeometry`/`ConeGeometry`/`BoxGeometry` foliage or box cities (≥24 instances).
- `UNTEXTURED_WORLD_SURFACES` / `HERO_FRAMING_OFF`: textured lit surfaces; hero ~0.20–0.42 frame width, unclipped, not under scrims or walls.
- `OFF_BRIEF_THEME_KIT` / `HERO_OR_FLEET_COHESION`: no off-theme kits; visible drivers; clone shared GLBs for rivals.
- Never ship `postProcessActive: false`, `iblLoaded: false` or `heroAssetKind: "primitive-box"`; never repaint Voxa3D PBR heroes flat.

## 9. Telemetry & verification minimum
`createOriginalThreeGame` reports renderer, post-processing, IBL, LookSpec, and capability from the live runtime. The host measures focal geometry and plain-box coverage from the registered scene. Supply gameplay metrics and audio `audioUnlocked`/`audioCueCount`/`audioPeakDelta` from `createLayeredAudioEngine().getTelemetry()` as flat primitives. Verify builds via `pressmake_verify` (`action: "playtest_candidate"`).

## 10. References (read on demand)
Auto-attached when the brief matches; otherwise open from this skill folder:
- `references/driving-presets.md` — coastal drive, KartDriftController circuit, wet-night street (vehicles only).
- `references/vib3-visual-kits.md` — pixel diorama + cutaway, mirror water + scarf spring, comic halftone + onomatopoeia.
- `references/combat-and-telemetry.md` — animation graph + IK + hit-stop table, enemy telegraphs, full telemetry/picking/audio contract, `runSelfTests`.
