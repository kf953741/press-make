---
name: phaser-2d-game
description: Phaser 3 2D craft — deterministic sim/render split, ArtRecipe v1, assetSlotId, sprites, feel, Light2D, AudioDirector, 390×844 safe areas, 0-token direct editing.
---

# Press Make Phaser 2D Craft Guide

## 0. 60-Second Live-Growth Cadence
Aim for playable `src/main.ts` in ~60s before slow assets (`references/live-growth-workflow.md`):
1. **Graybox (`亮屏骨架`)**: `ArtRecipe` geometric hero, arena, movement, HUD.
2. **Core Loop (`核心玩法`)**: enemies/goals, hits, score/HP, reset.
3. **Hot-Swap (`换上美术素材`)**: `waitSeconds: 0` → `resume_media` → `normalize_frames`.
4. **Audio/Juice (`接入特效音效`)** → **5. Playtest Seal (`成品打磨`)**.

## 1. Architecture-first invariants
- Read `design-constraints.json`; keep `lockedRules[]`, `ArtRecipe` palette (`sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`), readability, safe zones, `creatorRequest`.
- Split pure deterministic sim (`init`/`step`/`snapshot`/`restore`/`migrate`, fixed `1/60`, `mulberry32(seed)`) from Phaser render. Single gameplay events (`objective_hit`, `hazard_hit`, `upgrade_selected`, `run_clear`, `run_fail`) drive VFX, camera, audio.
- **Reversible `assetSlotId` slots**: adopt sprites/tiles in `src/assets.manifest.json` without shifting `(0.5, 1)` anchors, hurtboxes, or feel.
- Stable `sceneId`/`objectId`; `src/config.json` `specs[]` ↔ `values` on-grid; restart resets all state; `window.__PRESSMAKE__` diagnostic only.

## 2. Visual layering (back → front)
1. Sky/far parallax (0.1–0.3, low contrast). 2. Mid parallax/dressing (0.4–0.7). 3. Playfield tiles/props (1.0, high contrast). 4. Actors (hero brightest; enemies distinct hue + rim). 5. VFX → 6. HUD (`setScrollFactor(0)`, own camera on shake). Use `setDepth` constants; verify grayscale silhouettes.

## 3. Sprite animation
- Run `pressmake_asset` (`action: "process_image"`, `op: "normalize_frames"`, union bbox, `bottom-center`) before `this.anims.create({ key, frames, frameRate: 10–14, repeat })`.
- Origin `(0.5, 1)` for grounded actors; flip via `setFlipX`, never negative scale.
- Pixel art: `pixelArt: true`, integer zoom, `roundPixels: true`, `interpolation: "nearest"`; add squash/stretch (0.85↔1.15, 80–120 ms) + anticipation.

## 4. Feel: hit-stop, input buffer, shake, particles
- Use `createJuice2D` (`@pressmake/game-sdk`: `FEEL_PRESETS`, `HitStopController`, `CameraShake2D`) + `createCombatFeel2D` / `synthesizeCombatFeel2DBuffers` (`@pressmake/engine-phaser-2d/combat-feel`) to distinguish enemy kills (pop, micro hit-stop, rings/shards) from player hits (thud, crimson flash, knockback).
- Hit-stop 45–120 ms; input buffer 100–150 ms; coyote time 80–120 ms. Pooled `this.add.particles` (6–24/burst, 250–600 ms); reduced motion caps shake 25% & skips flashes.

## 5. Light & atmosphere
- `Light2D` (`setPipeline("Light2D")`, `this.lights.enable().setAmbientColor(...)`) + `pressmake_asset` (`action: "process_image"`, `op: "derive_pbr"`).
- Tileable ground via `op: "make_tileable"` + `this.add.tileSprite`; cheap mood via vignette, gradient fog, additive glows.

## 6. Audio — `AudioDirector`
- One `createAudioDirector()` (`@pressmake/game-sdk`): buses `music` (-18 dBFS), `sfx` (-10), `ui` (-12), `voice` (-6) → master compressor; `unlock()` on first input, `setMuted()`, `duckMusic(...)`.
- Register `pressmake_audio` (`action: "sfx" | "music"`) or `playSynthCue` (`resume_media`, `waitSeconds: 0` before verify); map `getAudioMetrics()` → `audioUnlocked`, `audioCueCount`, `audioPeakDelta`.

## 7. Layout, safe areas & touch
- Support 1280×720 & 390×844 (`Phaser.Scale.FIT` + `autoCenter` or `RESIZE` relayout); HUD inside `env(safe-area-inset-*)` (≥16 px), zero horizontal overflow, text ≥14 px on phone.
- Touch targets ≥44×44 px, ≥8 px gap in bottom thumb zones with `data-pm-action`; hide key hints on touch.

## 8. Stage direct-edit bridge & 0-token real-time refinement
- Follow Phaser blank template: stable unique IDs, `aliases`, depth, and camera-projected bounds normalized to the rendered canvas (clipped to viewport). Declare only fields with real setters; separate visual scale from gameplay dimensions; expose main-camera zoom and movement tuning only when consumed.

```ts
const bridge = createStageDirectEditBridge({
  getObjects: () => [{
    sceneId: "main", objectId: "hero-actor", label: "Hero", kind: "player",
    zIndex: hero.depth, screenBounds: renderedHeroBounds,
    editableProps: [{ key: "color", group: "material", type: "color", applyPolicy: "live" }],
    props: { color: readHeroFill() },
  }],
  onLiveObjectPatch: applyDeclaredPhaserPatch,
});
```

- Apply fill/tint and visual scale live before returning applied values/ACK; reject unsupported fields/targets. Call `bridge.hydrateInitialDocument()` after scene objects exist to restore saved edits.
- Keep picking depth-sorted and record deterministic replay checkpoints (`initial`, `core_action`, `success`).

## 9. Verify
`pressmake_verify` (`playtest_candidate`) on both viewports: action changes frame, hero readable, touch reachable, audio unlocked after input. Fix worst defect and replay. Ref: `live-growth-workflow`.
