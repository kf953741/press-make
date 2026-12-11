---
name: phaser-2d-game
description: Phaser 3 2D craft — deterministic sim/render split, ArtRecipe v1, assetSlotId, sprites, feel, Light2D, AudioDirector, 390×844 safe areas, 0-token direct editing.
---

# Press Make Phaser 2D Craft Guide

## 0. 60s Live-Growth Cadence (`references/live-growth-workflow.md`)
1. **Graybox**: `ArtRecipe` hero, arena, movement, HUD. 2. **Core Loop**: enemies/goals, hits, score/HP, reset. 3. **Hot-Swap**: `waitSeconds: 0` → `resume_media` → `normalize_frames`. 4. **Audio/Juice** → 5. **Playtest Seal**.

## 1. Architecture-first invariants
- Read `design-constraints.json`; keep `lockedRules[]`, `ArtRecipe` (`sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`), readability, safe zones, `creatorRequest`.
- Pure deterministic sim (`init`/`step`/`snapshot`/`restore`/`migrate`, `1/60`, `mulberry32(seed)`) split from Phaser render; single events (`objective_hit`, `hazard_hit`, `upgrade_selected`, `run_clear`, `run_fail`) drive VFX/camera/audio.
- Reversible `assetSlotId` slots in `src/assets.manifest.json` preserve `(0.5, 1)` anchors/hurtboxes; stable `sceneId`/`objectId`; valid `src/config.json`; clean restart; `window.__PRESSMAKE__` diagnostic only.

## 2. Visual layering (back → front)
1. Sky/far parallax (0.1–0.3). 2. Mid dressing (0.4–0.7). 3. Playfield (1.0). 4. Actors (hero brightest; enemies distinct hue + rim). 5. VFX → 6. HUD (`setScrollFactor(0)`). Use `setDepth` constants.

## 3. Sprite animation & interactables
- **Multi-state hero**: Distinct grounded `Idle` (≥2f), `Run` (≥4f, 10–14 fps), `Jump` (`vy < 0`), `Fall` (`vy >= 0`) on one uniform symmetric canvas (`origin(0.5, 1)`); flip via `setFlipX` (never negative scale).
- **Hole-aware cutout + denoise**: Clear exterior + interior holes with despill, strip specks `<1.5%` via `chromaKeyCutoutRgba`/`removeDisconnectedDebrisRgba`/`normalizeSpriteFrameRgba` (`@pressmake/engine-phaser-2d`) or `pressmake_asset` (`bg_remove` + `normalize_frames`).
- **Springs / jump pads**: `idle`→`compressed` (~60 ms)→`extended` (~200 ms) at uniform baseplate width & `origin(0.5, 1.0)`; uncut upward launch leaves `grounded` and keeps hero upright (`|rotation| <= 0.12 rad`).
- Pixel art: `pixelArt: true`, integer zoom, `roundPixels: true`, `interpolation: "nearest"`, squash/stretch (0.85↔1.15).

## 4. Feel & Light
- `createJuice2D` (`@pressmake/game-sdk`) + `createCombatFeel2D`/`synthesizeCombatFeel2DBuffers` (`@pressmake/engine-phaser-2d/combat-feel`): hit-stop 45–120 ms, buffer 100–150 ms, coyote 80–120 ms, pooled particles (6–24/burst); `reducedMotion` caps shake 25% & skips flashes.
- `Light2D` (`setPipeline("Light2D")`, `lights.enable()`) + `pressmake_asset` (`process_image`: `derive_pbr`, `make_tileable` + `tileSprite`); mood via vignette, fog, additive glows.

## 5. Audio — `AudioDirector`
- `createAudioDirector()` (`music` -18, `sfx` -10, `ui` -12, `voice` -6 dBFS → compressor), `unlock()` on first input, `setMuted()`, `duckMusic(...)`, and `audio.resetMetrics()` on restart so `audioCueCount` returns to `0`. Use `pressmake_audio` (`sfx`/`music`, `waitSeconds: 0`) or `playSynthCue`; report `audioUnlocked`/`audioCueCount`/`audioPeakDelta`.

## 6. Diegetic In-Game UI, layout & touch
- **Dual-Track UI (Zero SaaS Cards)**: Minimal dark glass is ONLY for frameless top numeric HUDs. In-game upgrade/blessing/shop/chapter cards, skill bars & settlement plaques MUST match world materials via `pressmake_asset` (`generate_ui_skin`) 9-slice frames (`mountNineSliceSkinLayer` / `mountDiegeticCardSurface` / Phaser `add.nineslice`) + painted full-color badge `<img>`/sprites (`generate_image` → `bg_remove` + `trim`). NEVER ship dark rounded translucent SaaS boxes (`1px solid rgba(255,255,255,0.1x)`) + gray-box monochrome stroke `<svg>` icons.
- 1280×720 & 390×844 (`Phaser.Scale.FIT`/`RESIZE`); HUD inside `env(safe-area-inset-*)` (≥16 px), zero overflow, phone text ≥14 px; touch targets ≥44×44 px, ≥8 px gap, `data-pm-action`.

## 7. Stage direct-edit bridge & verify
- Stable `sceneId`/`objectId`/aliases/depth; project bounds on `RENDER` normalized to canvas; declare real setters, ACK applied values, call `bridge.hydrateInitialDocument()` + `bridge.mountPreviewBridge()`, record replay checkpoints (`initial`, `core_action`, `success`).

```ts
const bridge = createStageDirectEditBridge({
  getObjects: () => [{
    sceneId: "main", objectId: "hero-actor", label: "Hero", kind: "player", aliases: ["player"],
    zIndex: hero.depth, ...(renderedHeroBounds ? { screenBounds: renderedHeroBounds } : {}),
    editableProps: [{ key: "color", group: "material", type: "color", applyPolicy: "live" }],
    props: { color: readHeroFill() },
  }],
  getStateSummary: readRunState, isReady: isSceneReady, onLiveObjectPatch: applyDeclaredPhaserPatch,
});
```

- Verify via `pressmake_verify` (`playtest_candidate` + `play_session` on upgrade/shop/result screens): frame motion, hero read, touch reach, audio unlock, zero `IN_GAME_SAAS_CARD_SLOP`. Ref: `live-growth-workflow`.
