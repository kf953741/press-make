---
name: three-3d-creator
description: Three.js ArtRecipe, RuntimeSession, offline assets, live edits and verification.
---

# Three.js 3D Creator

## 0. First-60-Second Vertical Slice Order
1. **Land minimal `src/main.ts` first**: real camera, lit playfield, playable subject, desktop/touch state input, HUD, seeded reset; separate attract from play.
2. **Queue slow 3D/image/audio in parallel** (`waitSeconds: 0`) without blocking on `resume_media`.
3. Split track/HUD/AI modules, adopt assets with fallbacks, add VFX/audio, verify (`references/live-growth-workflow.md`).

## 1. Imports (offline only)
Relative imports, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (`/craft`, `/runtime-session`, `/look-spec-adapter`, `/editable-props`, `/audio-bridge`, `/skill-indicators`, `/world-hud-overlay`, `/reactive-water`, `/capabilities/*`). No `node:*` or extra npm deps. API: `references/three-runtime-api.md`.

## 2. ArtRecipe, Capabilities & RuntimeSession
- **ArtRecipes**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir` (static import).
- **Capabilities**: `/capabilities/{action-driving,tactile-object-studio,rule-puzzle-mechanics,world-dressing}`; `/craft` for materials, sky, camera, event audio.
- Load doc + behavior modules into `RuntimeSession` (60 Hz step, `present` interpolation); pass epoch + expected revision to `applyEditCommand` (`references/three-runtime-api.md`).

## 3. LookSpec, 120 Hz Anti-Jitter & Schemas
Pass `lookSpec` + `./art-recipe.json` to `createOriginalThreeGame` (`onFixedStep(ctx, dt)`, `onReset(ctx, seed)`, `onFrame(ctx, dt)`).
- **120 Hz Anti-Jitter (MUST)**: Any `while (accumulator >= FIXED_DT)` loop MUST use `@pressmake/game-sdk` `createFixedStepPresentation` (`lerpPresentationValue`/`lerpPresentationAngle`) or `alpha = accumulator / FIXED_DT` dual-snapshot interpolation: `capture()` per step, `reset()` on spawn/teleport/restart, **one** `sample()`/frame for player, rivals, chase camera & VFX; drive shake/ripples/rain/spin with continuous `renderTime += frameDt` (never stepped `simTime` or variable-`dt` lerp on uninterpolated poses).

```ts
import { BoxGeometry, Group, Mesh, type AnimationClip } from "three";
import { attachSmoothOutline, createActorAnimationGraph, createOriginalThreeGame, createStylizedCelMaterial, markStageSelectable } from "@pressmake/three-runtime";
import { createCraftMaterial } from "@pressmake/three-runtime/craft";

export function mountOriginalSample(container: HTMLElement, clips: readonly AnimationClip[] = []) {
  container.tabIndex = 0;
  let held = false, touch = false;
  container.onkeydown = e => { if (e.code === "KeyW") held = true; };
  container.onkeyup = e => { if (e.code === "KeyW") held = false; };
  container.onblur = () => { held = false; };
  const h = new Group(); let t = 0, z = 0, g: ReturnType<typeof createActorAnimationGraph> | null = null;
  return createOriginalThreeGame({
    container, title: "3D",
    touchActions: [{ id: "boost", label: "Boost", kind: "button", side: "right", accent: true }],
    onInit(ctx) {
      ctx.scene.add(new Mesh(new BoxGeometry(10, 0.4, 10), createCraftMaterial({ recipe: "sunlit-craft-ceramic", role: "primary" }).material));
      h.add(new Mesh(new BoxGeometry(0.8, 1.2, 0.8), createStylizedCelMaterial({ color: 0xf59e0b, scene: ctx.scene })));
      attachSmoothOutline(h, { scene: ctx.scene, thickness: 0.6 });
      markStageSelectable(h, { objectId: "hero", kind: "hero", label: "Hero" });
      ctx.scene.add(h); ctx.setFocalObject(h); g = createActorAnimationGraph(h, clips);
    },
    onStart() { container.focus(); },
    onTouchAction(id, active) { if (id === "boost") touch = active; },
    onReset() { t = 0; z = 0; held = touch = false; h.position.set(0, 0, 0); },
    onFixedStep(c, dt) { if (c.phase !== "playing") return; t += dt; if (held || touch) z = Math.max(-4, z - dt * 4); g?.update(dt); },
    onFrame(_c, dt) { void dt; h.position.z = z; },
    getState() { return { metrics: { t: Number(t.toFixed(3)), z: Number(z.toFixed(2)) }, objects: [{ objectId: "hero", kind: "hero", label: "Hero", aliases: ["player", "主角"], object3d: h }] }; },
  });
}
```

Wire `createStageDirectEditBridge` (`getObjects: () => game.getProjectionObjects()`, `getStateSummary`, `isReady`, `depthOrder: "lower-first"`), stable IDs/`aliases`/`object3d`, `tuningKeys` read in `onFixedStep`, and `onLiveObjectPatch` → `game.applyObjectPatch(id, patch, meta)` ACK.

`src/config.json` (`feel|difficulty|presentation|accessibility`, `min+k*step`, 1:1 keys):
```json
{"schemaVersion":1,"playtestMode":"generic-interactive","specs":[{"key":"moveSpeed","label":"Speed","type":"number","min":2,"max":12,"step":0.5,"defaultValue":6,"category":"feel"},{"key":"reducedMotion","label":"Reduced Motion","type":"boolean","defaultValue":false,"category":"accessibility"}],"values":{"moveSpeed":6,"reducedMotion":false}}
```
`design-constraints.json` (`lockedRules`: `[{id,statement,lockedAtRevision,category}]`):
```json
{"schemaVersion":1,"gameTitle":"My 3D","engineId":"three-3d","coreFantasy":"3D arena.","coreLoop":"Move, clash, score.","keyChoices":["Risk vs position"],"lockedRules":[],"visualDirection":{"palette":["#f59e0b","#38bdf8"],"camera":"Third-person","readabilityHierarchy":["Hero","Arena"],"uiSafeZones":"Clear center.","referenceAssetHashes":[]},"audioDirection":{"mood":"Playful","eventCues":["hit"]},"accessibility":{"reducedMotionDefault":false,"reducedFlashDefault":false}}
```
`src/assets.manifest.json` (start empty; add `sprite|spritesheet|background|poster|audio|model3d|font` with real SHA-256 `adoptedHash`, never zeros):
```json
{"schemaVersion":1,"slots":[]}
```

## 4. Assets, Batching, Clean Cover & Verification
- `pressmake_asset` (`generate_3d_model`, `waitSeconds: 0`, `assetProfile: "animated-humanoid"|"articulated-vehicle"`; T-pose humanoids: `rig: true` + `animationPresets|animationActions|animationPrompts`, <=5 clips) → `resume_media` → `process_3d_actor` (`stylePreset`).
- Batch props via `mergeStaticProps` (`/scene-dressing`); use `shellOptions.lightingPreset` instead of a 2nd rig. `createOriginalThreeGame` handles `pressmake:capture-clean-cover` & `audioTelemetry`.
- **3D Audio**: `pressmake_audio` + `resume_media` → `assets/audio/`, wire `createThreeAudioBridge` + telemetry (`combat-and-telemetry`, `racing-audio`).
- **GPU VFX**: `createVfxLabManager(ctx.scene, { surfaceMode: "daylight", onScreenCue })` (`/vfx-presets`), `.vfx.json` via `create_vfx_recipe` + `vfx.registerRecipe` (`custom-vfx-authoring`), `vfx.update(ctx.tick / 60)`, `vfx.reset()`.
- **Diegetic In-Game UI**: Keep upgrade/shop/settlement cards & badges native to the 3D world via `pressmake_asset` (`generate_ui_skin` / `generate_image`) + `mountUiSkinBundle` / `mountDiegeticCardSurface`; never ship dark rounded SaaS cards + monochrome wireframe SVGs.

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";
export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Verify via `pressmake_verify` (`playtest_candidate`). Refs: `live-growth-workflow`, `three-runtime-api`, `custom-vfx-authoring`, `driving-presets`, `racing-audio`, `vib3-visual-kits`, `combat-and-telemetry`.
