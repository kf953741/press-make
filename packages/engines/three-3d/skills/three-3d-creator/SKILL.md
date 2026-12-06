---
name: three-3d-creator
description: Three.js capability packs, ArtRecipe craft, RuntimeSession, offline assets, live edits and verification.
---

# Three.js 3D Creator

## 1. Imports (offline only)
Use relative imports, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (`/craft`, `/runtime-session`, `/look-spec-adapter`, `/editable-props`, `/capabilities/*`). No `node:*` or extra npm deps. Full signatures: `references/three-runtime-api.md`.

## 2. ArtRecipe, Capabilities & RuntimeSession
- **ArtRecipes**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`.
- **Capabilities**: `/capabilities/{action-driving,tactile-object-studio,rule-puzzle-mechanics,world-dressing}`; **Craft**: `createCraftMaterial`, `createCraftSkyBackdrop`, `createCraftCameraStager`, `createCraftJuiceController`.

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
    inputActions: { schemaVersion: 1, actions: [{ actionId: "actuate:g1", label: "Turn", kind: "trigger", bindings: { keyboard: ["Space"], touch: ["turn"] } }] },
    entities: [{ entityId: "g1", label: "Gear", kind: "mechanism", editableProps: [{ key: "color", label: "Color", type: "color", group: "material", defaultValue: "#c69749", applyPolicy: "live" }] }],
    behaviorModules: [graph.module.contract, puzzle.contract],
  };
  session.load(doc, [graph.module, puzzle]);
  const bm = session.createBookmark("initial", "Open");
  const dt0 = 1 / 60; let acc = 0, turn = false;
  return {
    session, craft, bm,
    startFromGesture() { craft.juice.unlockAudio(); craft.cameraStager.setShot("core_action", { durationSec: 0.5 }); },
    turnGear() { turn = true; },
    setGearColor(color: string, operationId: string, source: RuntimeEditCommandSource = "inspector") {
      return session.applyEditCommand({ operationId, source, projectSessionEpoch: session.getProjectSessionEpoch(), expectedDocumentRevision: session.getDocumentRevision(), target: { kind: "entity_prop", entityId: "g1" }, patch: { color } });
    },
    stepFrame(dt: number) {
      const f = craft.juice.consumeFrameDt(dt); acc += f.simDt;
      while (!f.frozen && acc >= dt0) { session.step(turn ? [{ tick: 0, actionId: "actuate:g1", value: 1, pressed: true }] : []); turn = false; acc -= dt0; }
      session.present(acc / dt0); craft.cameraStager.step(f.vfxDt); craft.cameraStager.applyToCamera(camera);
    },
    dispose: () => craft.dispose(),
  };
}
```

## 3. LookSpec, `onFixedStep` / `onReset(ctx, seed)` & Core Packs
Pass `src/look-spec.json` as `lookSpec` to `createOriginalThreeGame` (keeps `world-art-recipe`, or `bindSceneLiveArtRecipe`). Put all sim in `onFixedStep(ctx, fixedDt)` and reset state in `onReset(ctx, seed)`; keep `onFrame(ctx, dt)` render-only. Pair `ArtRecipe`, `Craft`, `StylizedCel`, `SmoothOutline`, `ActorAnimationGraph`:

```ts
import { BoxGeometry, Group, Mesh, type AnimationClip } from "three";
import { attachSmoothOutline, createActorAnimationGraph, createOriginalThreeGame, createStylizedCelMaterial, markStageSelectable } from "@pressmake/three-runtime";
import { createCraftMaterial } from "@pressmake/three-runtime/craft";

export function mountOriginalSample(container: HTMLElement, clips: readonly AnimationClip[] = []) {
  const hero = new Group(); let t = 0, yaw = 0, graph: ReturnType<typeof createActorAnimationGraph> | null = null;
  return createOriginalThreeGame({
    container, title: "3D Sample",
    onInit(ctx) {
      ctx.scene.add(new Mesh(new BoxGeometry(10, 0.4, 10), createCraftMaterial({ recipe: "sunlit-craft-ceramic", role: "primary" }).material));
      hero.add(new Mesh(new BoxGeometry(0.8, 1.2, 0.8), createStylizedCelMaterial({ color: 0xf59e0b, scene: ctx.scene })));
      attachSmoothOutline(hero, { scene: ctx.scene, thickness: 0.6 });
      markStageSelectable(hero, { objectId: "hero-focus", kind: "hero", label: "Hero" });
      ctx.scene.add(hero); ctx.setFocalObject(hero); graph = createActorAnimationGraph(hero, clips);
    },
    onReset(_ctx, seed) { void seed; t = 0; yaw = 0; hero.rotation.set(0, 0, 0); },
    onFixedStep(_ctx, fixedDt) { t += fixedDt; yaw = t * 0.6; hero.rotation.y = yaw; graph?.update(fixedDt); },
    onFrame(_ctx, dt) { void dt; hero.rotation.y = yaw; },
    getState() { return { metrics: { t: Number(t.toFixed(3)) }, objects: [{ objectId: "hero-focus", kind: "hero", label: "Hero", object3d: hero }] }; },
  });
}
```

Minimal valid JSON skeletons (`src/config.json`: numeric `defaultValue`/`values[key]` MUST align to `min + k * step` with 1:1 keys):
```json
{"schemaVersion":1,"playtestMode":"generic-interactive","specs":[{"key":"moveSpeed","label":"Speed","type":"number","min":2,"max":12,"step":0.5,"defaultValue":6,"category":"feel"},{"key":"reducedMotion","label":"Reduced Motion","type":"boolean","defaultValue":false,"category":"accessibility"}],"values":{"moveSpeed":6,"reducedMotion":false}}
```
`design-constraints.json`:
```json
{"schemaVersion":1,"gameTitle":"My 3D","engineId":"three-3d","coreFantasy":"3D arena.","coreLoop":"Move, clash, score.","keyChoices":["Risk vs position"],"lockedRules":[],"visualDirection":{"palette":["#f59e0b","#38bdf8"],"camera":"Third-person","readabilityHierarchy":["Hero","Arena"],"uiSafeZones":"Clear center.","referenceAssetHashes":[]},"audioDirection":{"mood":"Playful","eventCues":["hit"]},"accessibility":{"reducedMotionDefault":false,"reducedFlashDefault":false}}
```
`src/assets.manifest.json`:
```json
{"schemaVersion":1,"slots":[{"slotId":"hero","kind":"model3d","label":"Hero","adoptedPath":"assets/models/hero.glb","adoptedHash":"0000000000000000000000000000000000000000000000000000000000000000","provenance":{"source":"generated","license":"original"}}]}
```

## 4. Assets, ContactBus & Verification
- Queue `pressmake_asset` (`generate_3d_model`, `waitSeconds: 0`) → `resume_media` → `process_3d_actor`. `+Y` up, `-Z` forward.

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";
export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Verify shadows, textured surfaces, framing, flat metrics + audio via `pressmake_verify` (`action: "playtest_candidate"`).
- References: `three-runtime-api`, `driving-presets`, `vib3-visual-kits`, `combat-and-telemetry`.
