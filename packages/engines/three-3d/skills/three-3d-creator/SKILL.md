---
name: three-3d-creator
description: Three.js ArtRecipe, RuntimeSession, offline assets, live edits and verification.
---

# Three.js 3D Creator

## 0. 60-Second Live-Growth Cadence
Make `src/main.ts` playable in ~60s: lit ground, camera, hero, HUD → action, score/HP, reset → `.glb`/textures (`waitSeconds: 0` → `resume_media`), VFX/audio, playtest. Ref: `references/live-growth-workflow.md`.

## 1. Imports (offline only)
Use relative imports, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (`/craft`, `/runtime-session`, `/look-spec-adapter`, `/editable-props`, `/audio-bridge`, `/skill-indicators`, `/world-hud-overlay`, `/reactive-water`, `/capabilities/*`). No `node:*` or extra npm deps. API: `references/three-runtime-api.md`.

## 2. ArtRecipe, Capabilities & RuntimeSession
- **ArtRecipes**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`. Keep static recipe import; stay original and offline.
- **Capabilities**: `/capabilities/{action-driving,tactile-object-studio,rule-puzzle-mechanics,world-dressing}`; `/craft` for materials, sky, camera, event audio.
- Load document + behavior modules into `RuntimeSession` (60 Hz step, `present` interpolation); pass project epoch + expected document revision in `applyEditCommand` (`references/three-runtime-api.md`).

## 3. LookSpec, `onFixedStep` / `onReset` & Schemas
Pass `lookSpec` + scaffolded `artRecipe` (`./art-recipe.json`) to `createOriginalThreeGame` (HUD, camera, audio); simulate in `onFixedStep(ctx, dt)`, reset in `onReset(ctx, seed)`, render in `onFrame(ctx, dt)`.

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
    getState() { return { metrics: { t: Number(t.toFixed(3)) }, objects: [{ objectId: "hero", kind: "hero", label: "Hero", aliases: ["player", "主角"], object3d: h }] }; },
  });
}
```

Configure `createStageDirectEditBridge` with `getObjects: () => game.getProjectionObjects()`, the game's `getStateSummary` and `isReady`, and `depthOrder: "lower-first"`. Use stable IDs, `aliases` and `object3d` for active-camera picking. Declare live color/scale only for real setters. Expose `tuningKeys: ["moveSpeed"]` only when `onFixedStep` reads it (`getTuning`/`onLiveTuningPatch`). Route `onLiveObjectPatch` to `game.applyObjectPatch(id, patch, meta)` and ACK applied values. Reject unsupported edits, then hydrate the persisted document after scene init and mount the preview bridge.

`src/config.json` (`feel|difficulty|presentation|accessibility`, `min+k*step`, 1:1 keys):
```json
{"schemaVersion":1,"playtestMode":"generic-interactive","specs":[{"key":"moveSpeed","label":"Speed","type":"number","min":2,"max":12,"step":0.5,"defaultValue":6,"category":"feel"},{"key":"reducedMotion","label":"Reduced Motion","type":"boolean","defaultValue":false,"category":"accessibility"}],"values":{"moveSpeed":6,"reducedMotion":false}}
```
`design-constraints.json` (`lockedRules`: `[{id,statement,lockedAtRevision,category}]`, `feel|rule|visual|audio|camera|accessibility`):
```json
{"schemaVersion":1,"gameTitle":"My 3D","engineId":"three-3d","coreFantasy":"3D arena.","coreLoop":"Move, clash, score.","keyChoices":["Risk vs position"],"lockedRules":[],"visualDirection":{"palette":["#f59e0b","#38bdf8"],"camera":"Third-person","readabilityHierarchy":["Hero","Arena"],"uiSafeZones":"Clear center.","referenceAssetHashes":[]},"audioDirection":{"mood":"Playful","eventCues":["hit"]},"accessibility":{"reducedMotionDefault":false,"reducedFlashDefault":false}}
```
`src/assets.manifest.json`:
```json
{"schemaVersion":1,"slots":[{"slotId":"hero","kind":"model3d","label":"Hero","adoptedPath":"assets/models/hero.glb","adoptedHash":"0000000000000000000000000000000000000000000000000000000000000000","provenance":{"source":"generated","license":"original"}}]}
```

## 4. Assets, Batching, Clean Cover & Verification
- `pressmake_asset` (`generate_3d_model`, `waitSeconds: 0`, `assetProfile: "animated-humanoid"` → A-pose + 22-joint/10-clip rig) → `resume_media` → `process_3d_actor` (`autoRig: true`).
- Batch static props via `mergeStaticProps` (`/scene-dressing`, avoids `PRIMITIVE_DRESSING_SPAM`); use `shellOptions.lightingPreset` (`"arena-crisp"` etc.) instead of a 2nd rig. `createOriginalThreeGame` handles `pressmake:capture-clean-cover` (`cleanCoverHudElements`/`onCleanCoverToggle`) & `audioTelemetry: () => combatJuice.getAudioTelemetry()`.
- **3D Audio**: `pressmake_audio` + `resume_media` → `assets/audio/`, wire `createThreeAudioBridge` + telemetry; starter fallback needs `starterAudio: true`, `configuredAudioTracks`, `ctx.triggerAudioEvent` (`references/combat-and-telemetry.md`).
- **GPU VFX (3-Tier)**: Use `createVfxLabManager(ctx.scene, { surfaceMode: "daylight", onScreenCue })` (`@pressmake/three-runtime` or `/vfx-presets`):
  1. *Tier 1*: 26 presets + 10 palettes (`vfx.spawn("crescent-slash", { position, rotationY, palette })`), matching `surfaceMode` (`"daylight"` / `"dark"`).
  2. *Tier 2*: `pressmake_asset` (`action: "create_vfx_recipe"`) → `src/vfx/<slug>.vfx.json` (`basePreset` remix or `paths` + `ribbon`/`mesh`/`particles`), static import, `vfx.registerRecipe(...)` before `vfx.spawn(...)` (`references/custom-vfx-authoring.md`).
  3. *Tier 3*: Step `vfx.update(ctx.tick / 60)`, call `vfx.reset()` in `onReset`, avoid unmasked white planes or clipped white cores in daylight.

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";
export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Verify via `pressmake_verify` (`playtest_candidate`). Refs: `live-growth-workflow`, `three-runtime-api`, `custom-vfx-authoring`, `driving-presets`, `vib3-visual-kits`, `combat-and-telemetry`.
