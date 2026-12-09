---
name: phaser-2d-game
description: Phaser 3 2D craft for Press Make — deterministic sim/render split, ArtRecipe v1, reversible assetSlotId slots, sprites, hit-stop, shake, particles, Light2D, AudioDirector, 390×844 safe areas, 0-token direct editing.
---

# Press Make Phaser 2D Craft Guide

## 0. 60-Second Live-Growth Cadence
Aim for playable `src/main.ts` in ~60s before waiting on slow sprites/audio (`references/live-growth-workflow.md`):
1. **Graybox (`亮屏骨架`)**: `ArtRecipe` geometric hero + arena + movement + HUD.
2. **Core Loop (`核心玩法`)**: enemies/goals, hits, score/HP, reset.
3. **Hot-Swap (`换上美术素材`)**: `waitSeconds: 0` → `resume_media` → `normalize_frames` per slot.
4. **Audio/Juice (`接入特效音效`)** → **5. Playtest Seal (`成品打磨`)**.

## 1. Architecture-first invariants (never break)
- Read `design-constraints.json` first; keep `lockedRules[]`, `ArtRecipe` palette (`sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`), readability hierarchy, UI safe zones, and `creatorRequest`.
- Separate pure deterministic simulation modules (`init` / `step` / `snapshot` / `restore` / `migrate`, fixed `1/60`, seeded `mulberry32(seed)`) from Phaser rendering so edits stay incremental. Gameplay events (`objective_hit`, `hazard_hit`, `upgrade_selected`, `run_clear`, `run_fail`…) drive particles, camera, and audio from one source.
- **Reversible `assetSlotId` slots**: adopt generated sprites/tiles into `src/assets.manifest.json` without shifting `(0.5, 1)` anchors, hurtboxes, or feel.
- Stable `sceneId` / `objectId`; `src/config.json` `specs[]` ↔ `values` in sync and on-grid; restart resets everything; `window.__PRESSMAKE__` stays diagnostic only.

## 2. Visual layering (back → front)
1. Sky/gradient + far parallax (scroll 0.1–0.3, low contrast). 2. Mid parallax / set dressing (0.4–0.7).
3. Playfield tiles + props (1.0, highest local contrast). 4. Actors (hero brightest; enemies distinct hue + rim outline).
5. VFX (additive light, normal dust) → 6. HUD (`setScrollFactor(0)`, own camera if zoom shakes).
Use `setDepth` constants, never insertion order; test silhouettes in grayscale.

## 3. Sprite animation
- Run `pressmake_asset` (`action: "process_image"`, `op: "normalize_frames"`, union bbox, `bottom-center` anchor) before `this.anims.create({ key, frames, frameRate: 10–14, repeat })`.
- Origin `(0.5, 1)` for grounded actors; flip with `setFlipX`, not negative physics scale.
- Pixel art: `pixelArt: true`, integer zoom, `roundPixels: true`, `interpolation: "nearest"`. Add squash/stretch (0.85↔1.15, 80–120 ms) and attack anticipation.

## 4. Feel: hit-stop, input buffer, shake, particles
- Use `createJuice2D` (`@pressmake/game-sdk`: `FEEL_PRESETS`, `HitStopController`, `CameraShake2D`) + `createCombatFeel2D` / `synthesizeCombatFeel2DBuffers` (`@pressmake/engine-phaser-2d/combat-feel`) to separate enemy kills (high pop, micro hit-stop, rings/shards) from player hits (low thud, crimson flash, knockback).
- Hit-stop 45–120 ms; input buffer 100–150 ms; coyote time 80–120 ms for platformers.
- Pooled `this.add.particles` emitters (6–24/burst, 250–600 ms); reduced motion caps shake to 25% and skips full-screen flashes.

## 5. Light & atmosphere
- `Light2D` (`sprite.setPipeline("Light2D")`, `this.lights.enable().setAmbientColor(...)`) for night/caves with `pressmake_asset` (`action: "process_image"`) `op: "derive_pbr"` normal maps.
- Tileable ground/backgrounds via `op: "make_tileable"` + `this.add.tileSprite`; cheap mood via vignette, gradient fog bands, feathered additive glows.

## 6. Audio — `AudioDirector`
- One `createAudioDirector()` instance (`@pressmake/game-sdk`): buses `music` (-18 dBFS), `sfx` (-10), `ui` (-12), `voice` (-6) into a master compressor; `unlock()` on first input, visible `setMuted()` toggle, `duckMusic(...)` on heavy cues.
- Register `pressmake_audio` (`action: "sfx" | "music"`) or `playSynthCue` fallbacks (collect pending assets via `pressmake_asset` `action: "resume_media"`, `waitSeconds: 0` before verify). Map `getAudioMetrics().unlocked` → `audioUnlocked`, `playedCount` → `audioCueCount`, and report measured `audioPeakDelta` when instrumented.

## 7. Layout, safe areas & touch
- Design for 1280×720 and 390×844 (`Phaser.Scale.FIT` + `autoCenter` or explicit `RESIZE` relayout); HUD inside `env(safe-area-inset-*)` (≥16 px), zero horizontal overflow, text ≥14 px on phone.
- Touch targets ≥44×44 px, ≥8 px apart in bottom thumb zones, carrying `data-pm-action`; hide desktop key hints on touch.

## 8. Stage direct-edit bridge & 0-token real-time refinement
- `createStageDirectEditBridge` (`@pressmake/game-sdk`): project primary pickable actors/props (`objectId`, `aliases`, `zIndex`, real camera-transformed `screenBounds`, `tuningKeys`, `assetSlotId`, `editableProps` with `applyPolicy: "live"`) and a single `main-camera` (`zoom`) so color/scale/speed/camera edits apply live at 0 tokens with honest ACK and persist across reloads (`bridge.hydrateInitialDocument()` after `create()`). Never hardcode `screenBounds` or return `ok: true` without mutating the live Phaser object.

```ts
// Compute normalized [0..1] game-content bounds via cameras.main.matrix + getBounds(); wire real setters for ACK:
const stageBridge = createStageDirectEditBridge({
  getObjects: () => [
    {
      sceneId: "main", objectId: "hero-actor", label: "主角", kind: "player", aliases: ["hero", "player", "主角"],
      zIndex: 10, pickable: true, screenBounds: projectBounds(scene, hero),
      editableProps: [
        { key: "color", label: "颜色", group: "material", type: "color", defaultValue: "#38bdf8", applyPolicy: "live" },
        { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, unit: "x", defaultValue: 1, applyPolicy: "live" },
        { key: "moveSpeed", label: "移动速度", group: "prop", type: "number", min: 80, max: 520, step: 20, unit: "px/s", defaultValue: 240, applyPolicy: "live" },
      ],
      props: { color: heroColor, scale: heroScale, moveSpeed },
    },
    {
      sceneId: "main", objectId: "main-camera", label: "主镜头", kind: "camera", aliases: ["camera", "镜头"],
      pickable: false, editableProps: [{ key: "zoom", label: "镜头缩放", group: "camera", type: "number", min: 0.5, max: 2, step: 0.1, defaultValue: 1, applyPolicy: "live" }],
      props: { zoom: scene.cameras.main.zoom },
    },
  ],
  onLiveObjectPatch: (id, patch, meta) => applySafePhaserPatch(id, patch, meta.applyPolicy), // mutate real fill/tint, visual scale, moveSpeed, camera.setZoom before returning { ok: true, props, applyPolicy }
  getStateSummary: () => ({ sceneId: "main", seed, phase, tick, score }),
  isReady: () => ready,
});
```

- Record fixed deterministic replay checkpoints/bookmarks (`initial`, `core_action`, `success`) so layout, palette, and feel tuning verify reproducibly while code edits stay inside small behavior modules. Keep picking depth-sorted.

## 9. Verify
`pressmake_verify` (`playtest_candidate`) on both viewports: action frame changes, hero readable, touch reachable, audio unlocked after first input. Fix worst defect and replay. Ref: `live-growth-workflow`.
