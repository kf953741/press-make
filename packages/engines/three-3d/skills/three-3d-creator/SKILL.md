---
name: three-3d-creator
description: Three.js packs, ArtRecipe craft, RuntimeSession, offline assets, live edits & verification.
---

# Three.js 3D Creator

## 1. Imports (offline only)
Use relative imports, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (`/craft`, `/runtime-session`, `/look-spec-adapter`, `/editable-props`, `/skill-indicators`, `/world-hud-overlay`, `/capabilities/*`). No `node:*` or extra npm deps. API: `references/three-runtime-api.md`.

## 2. ArtRecipe, Capabilities & RuntimeSession
- **ArtRecipes**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`.
- **Capabilities**: `/capabilities/{action-driving,tactile-object-studio,rule-puzzle-mechanics,world-dressing}`; **Craft**: `createCraftMaterial`, `createCraftSkyBackdrop`, `createCraftCameraStager`, `createCraftJuiceController`.

```ts
import type * as THREE from "three";
import { createRuntimeSession, type RuntimeEditCommandSource, type RuntimeGameDocument } from "@pressmake/three-runtime/runtime-session";
import { createClockworkPuzzleCraftSuite, createMechanismGraphCapability, createTurnOrTickPuzzleCapability } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";

export function mountClockwork(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
  const s = createRuntimeSession();
  const c = createClockworkPuzzleCraftSuite({ scene, recipe: "tactile-clockwork-diorama", session: s, viewport: { width: 1280, height: 720 } });
  const g = createMechanismGraphCapability({ nodes: [{ id: "g1", label: "Gear", kind: "gear", initialStep: 0, targetStep: 2, pos3D: [-1, 0.3, 0] }], edges: [] });
  const p = createTurnOrTickPuzzleCapability({ cameraStager: c.cameraStager });
  const doc: RuntimeGameDocument = {
    schemaVersion: 1, projectId: "vault", seed: 42, artRecipeId: "tactile-clockwork-diorama",
    inputActions: { schemaVersion: 1, actions: [{ actionId: "actuate:g1", label: "Turn", kind: "trigger", bindings: { keyboard: ["Space"], touch: ["turn"] } }] },
    entities: [{ entityId: "g1", label: "Gear", kind: "mechanism", editableProps: [{ key: "color", label: "Color", type: "color", group: "material", defaultValue: "#c69749", applyPolicy: "live" }] }],
    behaviorModules: [g.module.contract, p.contract],
  };
  s.load(doc, [g.module, p]);
  const bm = s.createBookmark("initial", "Open");
  const dt0 = 1 / 60; let acc = 0, turn = false;
  return {
    session: s, craft: c, bm,
    startFromGesture() { c.juice.unlockAudio(); c.cameraStager.setShot("core_action", { durationSec: 0.5 }); },
    turnGear() { turn = true; },
    setGearColor(color: string, op: string, src: RuntimeEditCommandSource = "inspector") {
      return s.applyEditCommand({ operationId: op, source: src, projectSessionEpoch: s.getProjectSessionEpoch(), expectedDocumentRevision: s.getDocumentRevision(), target: { kind: "entity_prop", entityId: "g1" }, patch: { color } });
    },
    stepFrame(dt: number) {
      const f = c.juice.consumeFrameDt(dt); acc += f.simDt;
      while (!f.frozen && acc >= dt0) { s.step(turn ? [{ tick: 0, actionId: "actuate:g1", value: 1, pressed: true }] : []); turn = false; acc -= dt0; }
      s.present(acc / dt0); c.cameraStager.step(f.vfxDt); c.cameraStager.applyToCamera(camera);
    },
    dispose: () => c.dispose(),
  };
}
```

## 3. LookSpec, `onFixedStep` / `onReset` & Schemas
Pass `lookSpec` to `createOriginalThreeGame`; run sim in `onFixedStep(ctx, dt)`, reset in `onReset(ctx, seed)`, render only in `onFrame(ctx, dt)`.

```ts
import { BoxGeometry, Group, Mesh, type AnimationClip } from "three";
import { attachSmoothOutline, createActorAnimationGraph, createOriginalThreeGame, createStylizedCelMaterial, markStageSelectable } from "@pressmake/three-runtime";
import { createCraftMaterial } from "@pressmake/three-runtime/craft";

export function mountOriginalSample(container: HTMLElement, clips: readonly AnimationClip[] = []) {
  const h = new Group(); let t = 0, y = 0, g: ReturnType<typeof createActorAnimationGraph> | null = null;
  return createOriginalThreeGame({
    container, title: "3D",
    onInit(ctx) {
      ctx.scene.add(new Mesh(new BoxGeometry(10, 0.4, 10), createCraftMaterial({ recipe: "sunlit-craft-ceramic", role: "primary" }).material));
      h.add(new Mesh(new BoxGeometry(0.8, 1.2, 0.8), createStylizedCelMaterial({ color: 0xf59e0b, scene: ctx.scene })));
      attachSmoothOutline(h, { scene: ctx.scene, thickness: 0.6 });
      markStageSelectable(h, { objectId: "hero", kind: "hero", label: "Hero" });
      ctx.scene.add(h); ctx.setFocalObject(h); g = createActorAnimationGraph(h, clips);
    },
    onReset(_c, s) { void s; t = 0; y = 0; h.rotation.set(0, 0, 0); },
    onFixedStep(_c, dt) { t += dt; y = t * 0.6; h.rotation.y = y; g?.update(dt); },
    onFrame(_c, dt) { void dt; h.rotation.y = y; },
    getState() { return { metrics: { t: Number(t.toFixed(3)) }, objects: [{ objectId: "hero", kind: "hero", label: "Hero", object3d: h }] }; },
  });
}
```

`src/config.json` (`category`: `feel|difficulty|presentation|accessibility`; values align to `min+k*step`, 1:1 keys):
```json
{"schemaVersion":1,"playtestMode":"generic-interactive","specs":[{"key":"moveSpeed","label":"Speed","type":"number","min":2,"max":12,"step":0.5,"defaultValue":6,"category":"feel"},{"key":"reducedMotion","label":"Reduced Motion","type":"boolean","defaultValue":false,"category":"accessibility"}],"values":{"moveSpeed":6,"reducedMotion":false}}
```
`design-constraints.json` (`lockedRules`: `[{id,statement,lockedAtRevision,category}]`, `category` in `feel|rule|visual|audio|camera|accessibility`, never strings):
```json
{"schemaVersion":1,"gameTitle":"My 3D","engineId":"three-3d","coreFantasy":"3D arena.","coreLoop":"Move, clash, score.","keyChoices":["Risk vs position"],"lockedRules":[],"visualDirection":{"palette":["#f59e0b","#38bdf8"],"camera":"Third-person","readabilityHierarchy":["Hero","Arena"],"uiSafeZones":"Clear center.","referenceAssetHashes":[]},"audioDirection":{"mood":"Playful","eventCues":["hit"]},"accessibility":{"reducedMotionDefault":false,"reducedFlashDefault":false}}
```
`src/assets.manifest.json`:
```json
{"schemaVersion":1,"slots":[{"slotId":"hero","kind":"model3d","label":"Hero","adoptedPath":"assets/models/hero.glb","adoptedHash":"0000000000000000000000000000000000000000000000000000000000000000","provenance":{"source":"generated","license":"original"}}]}
```

## 4. Assets, Batching, Clean Cover & Verification
- `pressmake_asset` (`generate_3d_model`, `waitSeconds: 0`) → `resume_media` → `process_3d_actor` (`+Y` up, `-Z` forward).
- Batch props via `mergeStaticProps` (`/scene-dressing`) to avoid `PRIMITIVE_DRESSING_SPAM`; use `shellOptions.lightingPreset` (`"arena-crisp"` etc.) instead of a 2nd rig. `createOriginalThreeGame` auto-handles `pressmake:capture-clean-cover` (`cleanCoverHudElements`/`onCleanCoverToggle`) & `audioTelemetry: () => combatJuice.getAudioTelemetry()`.

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";
export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Verify via `pressmake_verify` (`playtest_candidate`). Refs: `three-runtime-api`, `driving-presets`, `vib3-visual-kits`, `combat-and-telemetry`.
