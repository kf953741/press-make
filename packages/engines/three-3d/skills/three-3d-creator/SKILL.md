---
name: three-3d-creator
description: Three.js ArtRecipe, RuntimeSession, offline assets, live edits and verification.
---

# Three.js 3D Creator

## 0. First-60-Second Vertical Slice Order
1. **Queue slow media non-blocking first**: dispatch 3D/image/audio jobs with `waitSeconds: 0`; never wait on `resume_media` before writing `src/main.ts`.
2. **First coordinated write MUST land a runnable `src/main.ts`** (via coordinated write/edit tools, not shell writes, before authoring large off-screen modules):
   - real game camera, lit playfield, controllable genre subject (blank `hero-focus` spinner is NOT first playable; keep attract-mode separate from player-controlled post-Start input),
   - trusted desktop/mobile input changing live state + minimal HUD + deterministic `onReset(ctx, seed)` restart, keeping `src/config.json`, offline imports, and render contract intact.
3. **Iterate after first screen is live**: split track/HUD/AI modules, hot-swap `.glb`/textures (`resume_media` → `process_3d_actor`) with graybox fallback, add VFX/audio, verify. Ref: `references/live-growth-workflow.md`.

## 1. Imports (offline only)
Relative imports, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (`/craft`, `/runtime-session`, `/look-spec-adapter`, `/editable-props`, `/audio-bridge`, `/skill-indicators`, `/world-hud-overlay`, `/reactive-water`, `/capabilities/*`). No `node:*` or extra npm deps. API: `references/three-runtime-api.md`.

## 2. ArtRecipe, Capabilities & RuntimeSession
- **ArtRecipes**: `sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir` (keep static recipe import, offline).
- **Capabilities**: `/capabilities/{action-driving,tactile-object-studio,rule-puzzle-mechanics,world-dressing}`; `/craft` for materials, sky, camera, event audio.
- Load document + behavior modules into `RuntimeSession` (60 Hz step, `present` interpolation); pass project epoch + expected document revision in `applyEditCommand` (`references/three-runtime-api.md`).

## 3. LookSpec, `onFixedStep` / `onReset` & Schemas
Pass `lookSpec` + `./art-recipe.json` to `createOriginalThreeGame`; simulate in `onFixedStep(ctx, dt)`, reset in `onReset(ctx, seed)`, render in `onFrame(ctx, dt)`.

```ts
import { BoxGeometry, Group, Mesh, type AnimationClip } from "three";
import { attachSmoothOutline, createActorAnimationGraph, createOriginalThreeGame, createStylizedCelMaterial, markStageSelectable } from "@pressmake/three-runtime";
import { createCraftMaterial } from "@pressmake/three-runtime/craft";

export function mountOriginalSample(container: HTMLElement, clips: readonly AnimationClip[] = []) {
  const h = new Group(); let t = 0, z = 0, drive = false, g: ReturnType<typeof createActorAnimationGraph> | null = null;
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
    onTouchAction(id, active) { if (id === "boost") drive = active; },
    onReset(_c, s) { void s; t = 0; z = 0; drive = false; h.position.set(0, 0, 0); },
    onFixedStep(c, dt) { if (c.phase !== "playing") return; t += dt; if (drive) z -= dt * 4; h.position.z = z; g?.update(dt); },
    onFrame(_c, dt) { void dt; h.position.z = z; },
    getState() { return { metrics: { t: Number(t.toFixed(3)), z: Number(z.toFixed(2)) }, objects: [{ objectId: "hero", kind: "hero", label: "Hero", aliases: ["player", "主角"], object3d: h }] }; },
  });
}
```

Wire `createStageDirectEditBridge` with `getObjects: () => game.getProjectionObjects()`, `getStateSummary`, `isReady`, `depthOrder: "lower-first"`. Use stable IDs/`aliases`/`object3d`; expose `tuningKeys` only when read in `onFixedStep`; route `onLiveObjectPatch` to `game.applyObjectPatch(id, patch, meta)` and ACK applied values.

`src/config.json` (`feel|difficulty|presentation|accessibility`, `min+k*step`, 1:1 keys):
```json
{"schemaVersion":1,"playtestMode":"generic-interactive","specs":[{"key":"moveSpeed","label":"Speed","type":"number","min":2,"max":12,"step":0.5,"defaultValue":6,"category":"feel"},{"key":"reducedMotion","label":"Reduced Motion","type":"boolean","defaultValue":false,"category":"accessibility"}],"values":{"moveSpeed":6,"reducedMotion":false}}
```
`design-constraints.json` (`lockedRules`: `[{id,statement,lockedAtRevision,category}]`):
```json
{"schemaVersion":1,"gameTitle":"My 3D","engineId":"three-3d","coreFantasy":"3D arena.","coreLoop":"Move, clash, score.","keyChoices":["Risk vs position"],"lockedRules":[],"visualDirection":{"palette":["#f59e0b","#38bdf8"],"camera":"Third-person","readabilityHierarchy":["Hero","Arena"],"uiSafeZones":"Clear center.","referenceAssetHashes":[]},"audioDirection":{"mood":"Playful","eventCues":["hit"]},"accessibility":{"reducedMotionDefault":false,"reducedFlashDefault":false}}
```
`src/assets.manifest.json` (start empty; add `sprite|spritesheet|background|poster|audio|model3d|font`—SFX/BGM use `"audio"`—only with real file SHA-256 `adoptedHash`, never zeros):
```json
{"schemaVersion":1,"slots":[]}
```

## 4. Assets, Batching, Clean Cover & Verification
- `pressmake_asset` (`generate_3d_model`, `waitSeconds: 0`, optional `assetProfile: "animated-humanoid" | "articulated-vehicle"`) → `resume_media` → `process_3d_actor` (`stylePreset` belongs here).
- Batch static props via `mergeStaticProps` (`/scene-dressing`, avoids `PRIMITIVE_DRESSING_SPAM`); use `shellOptions.lightingPreset` instead of a 2nd rig. `createOriginalThreeGame` handles `pressmake:capture-clean-cover` & `audioTelemetry: () => combatJuice.getAudioTelemetry()`.
- **3D Audio**: `pressmake_audio` + `resume_media` → `assets/audio/`, wire `createThreeAudioBridge` + telemetry (`starterAudio: true`, `configuredAudioTracks`, `ctx.triggerAudioEvent`; `references/combat-and-telemetry.md`). For racing engine loops, loudness, and starter cues, see `references/racing-audio.md`.
- **GPU VFX**: `createVfxLabManager(ctx.scene, { surfaceMode: "daylight", onScreenCue })` (`/vfx-presets`): built-in presets, custom `pressmake_asset` (`create_vfx_recipe`) → `src/vfx/<slug>.vfx.json` + `vfx.registerRecipe` (`references/custom-vfx-authoring.md`), step `vfx.update(ctx.tick / 60)`, `vfx.reset()` in `onReset`.

```ts
import { ContactBus, type ArcadeCarState } from "@pressmake/three-runtime";
export function reportLanding(bus: ContactBus, s: ArcadeCarState, vy: number): void {
  bus.emit({ kind: "land", tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal, velocity: [s.vx, vy, s.vz], speed: s.speed, surface: s.surface, intensity: Math.min(1, Math.abs(vy) / 8) });
}
```

- Verify via `pressmake_verify` (`playtest_candidate`). Refs: `live-growth-workflow`, `three-runtime-api`, `custom-vfx-authoring`, `driving-presets`, `racing-audio`, `vib3-visual-kits`, `combat-and-telemetry`.
