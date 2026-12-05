---
name: three-3d-creator
description: Three.js capability packs, ArtRecipe craft, RuntimeSession, offline assets, live edits and verification.
---

# Press Make Three.js 3D Creator — Core Contract

## 1. Imports (offline only)
Use relative imports, `three`, `three/addons/*`, `@pressmake/game-sdk` and `@pressmake/three-runtime`. Prefer the public subpaths `/craft`, `/runtime-session`, `/look-spec-adapter`, `/editable-props` and the capability paths below. Keep `/hero-presentation` and `/scene-dressing` imports in existing projects. Browser games cannot import `node:*` or additional npm dependencies.

## 2. Capabilities, ArtRecipe and RuntimeSession
Keep module `step` deterministic and render in `present`.
- **4 `ArtRecipe`s**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`.
- **Capability subpaths**: `/capabilities/action-driving` (`createActionDrivingCraftSuite`), `/capabilities/tactile-object-studio` (`createTactileStudioCraftSuite`), `/capabilities/rule-puzzle-mechanics` (`createClockworkPuzzleCraftSuite`), and `/capabilities/world-dressing` (`createKitbashDressing`).
- **Offline craft**: `createCraftMaterial` (use `low-capability` on software WebGL), `createCraftSkyBackdrop`, `createCraftCameraStager` (16:9/9:16 HUD safe frames), and `createCraftJuiceController` (audio, particles, shake and hit-stop). Unlock audio from a user gesture and dispose the handles.

```ts
import type * as THREE from "three";
import { createRuntimeSession, type RuntimeEditCommandSource, type RuntimeGameDocument } from "@pressmake/three-runtime/runtime-session";
import { createClockworkPuzzleCraftSuite, createMechanismGraphCapability, createTurnOrTickPuzzleCapability } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";

export function mountClockwork(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
  const session = createRuntimeSession();
  const craft = createClockworkPuzzleCraftSuite({ scene, recipe: "tactile-clockwork-diorama", session, viewport: { width: 1280, height: 720 } });
  const graph = createMechanismGraphCapability({ nodes: [{ id: "g1", label: "Gear", kind: "gear", initialStep: 0, targetStep: 2, pos3D: [-1, 0.3, 0] }], edges: [] });
  const puzzle = createTurnOrTickPuzzleCapability({ cameraStager: craft.cameraStager });
  const doc: RuntimeGameDocument = {
    schemaVersion: 1, projectId: "vault", seed: 42, artRecipeId: "tactile-clockwork-diorama",
    inputActions: { schemaVersion: 1, actions: [
      { actionId: "actuate:g1", label: "Turn gear", kind: "trigger", bindings: { keyboard: ["Space"], touch: ["turn"] } },
    ] },
    entities: [{
      entityId: "g1", label: "Gear", kind: "mechanism",
      editableProps: [{ key: "color", label: "Gear color", type: "color", group: "material", defaultValue: "#c69749", applyPolicy: "live" }],
    }],
    behaviorModules: [graph.module.contract, puzzle.contract],
  };
  session.load(doc, [graph.module, puzzle]);
  const bm = session.createBookmark("initial", "Opening");
  const fixedDt = 1 / 60;
  let accumulator = 0;
  let turnPending = false;
  return {
    session, craft, bm,
    startFromGesture() {
      craft.juice.unlockAudio();
      craft.cameraStager.setShot("core_action", { durationSec: 0.5 });
    },
    turnGear() { turnPending = true; },
    setGearColor(color: string, operationId: string, source: RuntimeEditCommandSource = "inspector") {
      return session.applyEditCommand({
        operationId, source,
        projectSessionEpoch: session.getProjectSessionEpoch(),
        expectedDocumentRevision: session.getDocumentRevision(),
        target: { kind: "entity_prop", entityId: "g1" },
        patch: { color },
      });
    },
    stepFrame(dt: number) {
      const f = craft.juice.consumeFrameDt(dt);
      accumulator += f.simDt;
      while (!f.frozen && accumulator >= fixedDt) {
        session.step(turnPending ? [{ tick: 0, actionId: "actuate:g1", value: 1, pressed: true }] : []);
        turnPending = false;
        accumulator -= fixedDt;
      }
      session.present(accumulator / fixedDt);
      craft.cameraStager.step(f.vfxDt);
      craft.cameraStager.applyToCamera(camera);
    },
    dispose: () => craft.dispose(),
  };
}
```

Bind the input callbacks to desktop and touch controls. Render the mechanism state and `session.getEntityProps("g1").color`. For A/B, use one `RuntimeReplayBookmark` and `RuntimeInputActionTrace` with `session.replayFromBookmark(bookmark, trace, options)`.

## 3. LookSpec, shell & 0-token refinement
- Pass `src/look-spec.json` as `lookSpec` to `createOriginalThreeGame`. Materialize its art kit with `pressmake_asset` (`action: "materialize_art_kit"`).
- Use `createOriginalThreeGame` for the WebGL shell, `touchActions` and `onAudioUnlock`. Pass `runtimeSession` to bind stage edits, or use `createStageDirectEditBridge` from `@pressmake/game-sdk` with a custom shell.
- **0-token edits**: Set `userData.pressmakeSelectable`, declare entity `editableProps` and `tuningKeys`, module contract `declaredParameters`, and entity `assetSlotId` matching the manifest `slots[].slotId`. Save and fixed `RuntimeReplayBookmark`s (`initial`, `core_action`, `error_recovery`, `success`); keep code edits in hot-swappable `RuntimeBehaviorModule`s (`migrate()`).

## 4. Visual ref → craft v1 → reversible Hero slots & cameras
- Dress v1 with `ArtRecipe` while queuing `pressmake_asset` (`action: "generate_3d_model"`, `waitSeconds: 0`). Use `resume_media` then `process_3d_actor`. Pass `contractUrl` and `glbUrl` and keep the collider fixed when adopting the slot.
- Animation: `createActorAnimationGraph(root, clips)` + `createHumanoidPoseController` IK (no static statues). Cameras: `createCraftCameraStager` (`opening`/`core_action`/`climax_result`) + `createFollowCamera3C` / `createThirdPersonOrbitCamera` / `createTopDownCamera` (`occluders`, `autoPortraitFraming`, `addTrauma`, `createObjectiveScreenGuide`).

## 5. Coordinates & ContactBus
- `+Y` up, `-Z` forward; chase camera `+Z` (detail backs/tails). Separate sim (`FIXED_DT = 1/60`, deterministic `reset()`) from presentation; ground foundations; CCW `THREE.DoubleSide` ribbons. Emit each contact once:

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";

export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Wire `src/config.json` through `onTuningChange`, and use the craft suite’s `setReducedMotion(reduced)`. Pass the HUD notice element to `createCheckpointRetryNotice` from `@pressmake/game-sdk`.

## 6. Visual audit and telemetry
- Check grounding, cast shadows, textured world surfaces, camera framing and fleet cohesion in rendered frames. Avoid primitive dressing spam. For racers, use `mountSeatedDriver`, `cloneHeroAssetForOpponent` and `createSignatureEffects` from `/capabilities/action-driving`.
- Report flat metrics + `audioUnlocked`/`audioCueCount`/`audioPeakDelta` (from `createLayeredAudioEngine(contactBus).getTelemetry()` when using the layered mixer); verify via `pressmake_verify` (`action: "playtest_candidate"`).
- References: `driving-presets`, `vib3-visual-kits`, `combat-and-telemetry`.
