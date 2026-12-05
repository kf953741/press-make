---
name: three-3d-creator
description: Core contract for Press Make Three.js 3D games on @pressmake/three-runtime — capability packs, ArtRecipe + local craft, RuntimeSession, imports, LookSpec, 0-token refinement, ContactBus, V2 bans and telemetry.
---

# Press Make Three.js 3D Creator — Core Contract

## 1. Imports (offline only)
Relative `./`, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (root exports `craft`, `RuntimeSession`, `RUNTIME_ART_RECIPE_BINDINGS`, `world-dressing`, and capability suites; subpaths: `/runtime-session`, `/look-spec-adapter`, `/editable-props`, `/capabilities`, `/capabilities/action-driving`, `/capabilities/tactile-object-studio`, `/capabilities/rule-puzzle-mechanics`, `/world-presentation`, `/hero-presentation`, `/scene-dressing`, `/contact-bus`, `/camera`, `/vfx-audio`, `/rig`, `/physics`, `/atmosphere`, `/terrain-surface`, `/path-surface`, `/pixel-diorama`, `/mirror-water`, `/facade-material`, `/render-pipeline`, `/studio-ibl`, `/cel-material`, `/planar-wet-road`, `/stylized-vfx`, `/scene-probe`, `/telemetry`, `/ocean-physics`, `/ocean-surface`, `/actor-loader`, `/arcade-car-physics`, `/kart-drift-physics`, `/street-track`). Never `node:*` or extra npm packages.

## 2. Architecture-first (`ArtRecipe` + Capabilities + Local `craft` + `RuntimeSession`)
Compose verified packs + small controlled `RuntimeBehaviorModule`s (`init`/`step`/`snapshot`/`restore`/`migrate`/`present`) over monolithic boilerplate:
- **4 `ArtRecipe`s**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`.
- **Capabilities & suites**: `capabilities/action-driving` (`createActionDrivingCraftSuite`, physics/3C/drift, `mountSeatedDriver`/`cloneHeroAssetForOpponent`/`createSignatureEffects`); `capabilities/tactile-object-studio` (`createTactileStudioCraftSuite`, orbit/materials/sculpt); `capabilities/rule-puzzle-mechanics` (`createClockworkPuzzleCraftSuite`, `createMechanismGraphCapability`, `createTurnOrTickPuzzleCapability`); `capabilities` (`world-dressing`: `createKitbashDressing`).
- **Local `craft` (root, offline)**: `createCraftMaterial`/`applyCraftFinishToObject` (seeded micro-grain/normal/rim + `low-capability`), `createCraftSkyBackdrop`, `createCraftCameraStager` (`opening`/`core_action`/`climax_result` + 16:9/9:16 safe frames), `createCraftJuiceController` (7 Web Audio + micro-particle + trauma + selective hit-stop cues; always `dispose()`).

```ts
import type * as THREE from "three";
import { createRuntimeSession, type RuntimeGameDocument } from "@pressmake/three-runtime/runtime-session";
import { createClockworkPuzzleCraftSuite, createMechanismGraphCapability, createTurnOrTickPuzzleCapability } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";

export function mountClockwork(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
  const session = createRuntimeSession();
  const craft = createClockworkPuzzleCraftSuite({ scene, recipe: "tactile-clockwork-diorama", session, viewport: { width: 1280, height: 720 } });
  const graph = createMechanismGraphCapability({ nodes: [{ id: "g1", label: "Gear", kind: "gear", initialStep: 0, targetStep: 2, pos3D: [-1, 0.3, 0] }], edges: [] });
  const puzzle = createTurnOrTickPuzzleCapability({ cameraStager: craft.cameraStager, juiceController: craft.juice });
  const doc: RuntimeGameDocument = {
    schemaVersion: 1, projectId: "vault", seed: 42, artRecipeId: "tactile-clockwork-diorama",
    entities: [{ entityId: "g1", label: "Gear", kind: "mechanism", tuningKeys: ["detentSteps"], assetSlotId: "hero-gear" }],
    behaviorModules: [graph.module.contract, puzzle.contract],
  };
  session.load(doc, [graph.module, puzzle]);
  const bm = session.createBookmark("initial", "Opening");
  craft.cameraStager.setShot("core_action", { durationSec: 0.5 });
  return {
    session, craft, bm,
    stepFrame(dt: number) {
      const f = craft.juice.consumeFrameDt(dt);
      if (!f.frozen && f.simDt > 0) session.step();
      craft.cameraStager.step(f.vfxDt); craft.cameraStager.applyToCamera(camera);
    },
    dispose: () => craft.dispose(),
  };
}
```

## 3. LookSpec, shell & 0-token refinement
- Pass `src/look-spec.json` into `createOriginalThreeGame({ lookSpec, ... })`; never hardcode `standard-pbr`/`alpine-day`. Materialize art kits ONCE via `pressmake_asset` (`action: "materialize_art_kit"`) using look-spec IDs (`coastal_kit` only for coastal).
- `createOriginalThreeGame` wires WebGL2, IBL/post, `registerSceneProbe`, `?seed=`/`?scene=`, `#btn-start`, `#btn-hud-restart`, `>=44px` `touchActions`, audio unlock, and `window.__PRESSMAKE__`; pair with `createStageDirectEditBridge` (`@pressmake/game-sdk`).
- **0-token edits**: Set `userData.pressmakeSelectable`, declare `editableProps`, `tuningKeys`, `declaredParameters`, `assetSlotId`, and fixed `ReplayBookmark`s (`initial`, `core_action`, `error_recovery`, `success`); keep code edits in hot-swappable `RuntimeBehaviorModule`s (`migrate()`).

## 4. Visual ref → craft v1 → reversible Hero slots & cameras
- Dress v1 with `ArtRecipe` + `createCraftMaterial`/`createCraftSkyBackdrop`/`createCraftJuiceController` while queuing `pressmake_asset` (`action: "generate_3d_model"`, ≤600 chars, `waitSeconds: 0`). Collect via `resume_media` (`art-source/`) → `process_3d_actor` (`assets/models/`, `budgetTier: "hero"`), pass `contractUrl` + `glbUrl`, and adopt into `assetSlotId` without breaking colliders or feel.
- Animation: `createActorAnimationGraph(root, clips)` + `createHumanoidPoseController` IK (no static statues). Cameras: `createCraftCameraStager` (`opening`/`core_action`/`climax_result`) + `createFollowCamera3C` / `createThirdPersonOrbitCamera` / `createTopDownCamera` (`occluders`, `autoPortraitFraming`, `addTrauma`, `createObjectiveScreenGuide`).

## 5. Coordinates & ContactBus
- `+Y` up, `-Z` forward; chase camera `+Z` (detail backs/tails). Separate sim (`FIXED_DT = 1/60`, deterministic `reset()`) from presentation; ground foundations; CCW `THREE.DoubleSide` ribbons. Emit each contact once:

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";

export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Wire `src/config.json` sliders live (`fx.setTuning`, `setReducedMotion`); use `createCheckpointRetryNotice`.

## 6. V2 Craft Audit bans (`graybox_rejected`), telemetry & references
- Bans: `SHADOWLESS_SUNLIT_WORLD`, `UNLIT_WORLD_MATERIALS` (no `MeshBasicMaterial` world), `PRIMITIVE_DRESSING_SPAM` (`IcosahedronGeometry`/`SphereGeometry`/`ConeGeometry`/`BoxGeometry` ≥24), `UNTEXTURED_WORLD_SURFACES`, `HERO_FRAMING_OFF` (0.20–0.42 width, unclipped), `OFF_BRIEF_THEME_KIT`, `HERO_OR_FLEET_COHESION` (visible drivers; clone hero GLB for rivals). Never ship `postProcessActive: false`, `iblLoaded: false`, or `heroAssetKind: "primitive-box"`.
- Report flat metrics + `audioUnlocked`/`audioCueCount`/`audioPeakDelta` (`createLayeredAudioEngine().getTelemetry()`); verify via `pressmake_verify` (`action: "playtest_candidate"`).
- **References**: `references/driving-presets.md` (vehicles), `references/vib3-visual-kits.md` (diorama/water/halftone), `references/combat-and-telemetry.md` (anim graph, IK, hit-stop, telemetry).
