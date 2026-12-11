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

## 3. Sprite animation & platformer interactables
- **Mandatory multi-state hero animation**: Never drive a 2D platformer protagonist with a single static running pose across all states. Ship distinct grounded `Idle` (≥2-frame breathing, feet planted), `Run` (≥4-frame stride cycle, 10–14 fps), `Jump` (rising `vy < 0`), and `Fall` (descending `vy >= 0`) frames—plus `Dash` when applicable—normalized onto one uniform canvas with an identical bottom-center baseline (`origin(0.5, 1)`) so state transitions never pop in height or horizontal pivot.
- **Hole-aware cutout + connected-component denoise**: Chroma-key sprite extraction MUST clear both exterior border background and enclosed interior holes (between limbs, scarves, and spring coils) with hue-safe despill, then filter disconnected debris components (`<1.5%` of primary component area) using `chromaKeyCutoutRgba`, `removeDisconnectedDebrisRgba`, and `normalizeSpriteFrameRgba` from `@pressmake/engine-phaser-2d` (or `pressmake_asset` `bg_remove` + `normalize_frames`).
- **Vertical spring / jump-pad contract**: Anchor spring pads at bottom-center (`origin(0.5, 1.0)`) with uniform-width `idle` → `compressed` (~55–70 ms) → `extended` (~200 ms) → `idle` frames so the baseplate stays locked while coils rebound purely vertically. Launching off a spring must immediately leave `grounded`, grant an uncut upward velocity impulse (exempt from variable-jump-release velocity cuts), and keep the hero upright in `Jump` pose (`|rotation| <= 0.12 rad`)—never flip/invert the character upside-down or trap them in spinning concentric portal rings.
- Origin `(0.5, 1)` for grounded actors; flip via `setFlipX`, never negative scale.
- Pixel art: `pixelArt: true`, integer zoom, `roundPixels: true`, `interpolation: "nearest"`; add squash/stretch (0.85↔1.15, 80–120 ms) + anticipation.

## 4. Feel: hit-stop, input buffer, shake, particles
- Use `createJuice2D` (`@pressmake/game-sdk`: `FEEL_PRESETS`, `HitStopController`, `CameraShake2D`) + `createCombatFeel2D` / `synthesizeCombatFeel2DBuffers` (`@pressmake/engine-phaser-2d/combat-feel`) to distinguish enemy kills (pop, micro hit-stop, rings/shards) from player hits (thud, crimson flash, knockback).
- Hit-stop 45–120 ms, input buffer 100–150 ms, coyote time 80–120 ms. Pool particles (6–24/burst, 250–600 ms). Reduced motion caps shake at 25% and skips full-screen flashes.

## 5. Light & atmosphere
- `Light2D` (`setPipeline("Light2D")`, `this.lights.enable().setAmbientColor(...)`) + `pressmake_asset` (`action: "process_image"`, `op: "derive_pbr"`).
- Tileable ground via `op: "make_tileable"` + `this.add.tileSprite`; cheap mood via vignette, gradient fog, additive glows.

## 6. Audio — `AudioDirector`
- Use `createAudioDirector()` with `music` (-18 dBFS), `sfx` (-10), `ui` (-12), `voice` (-6) → master compressor. `unlock()` on first input, visible `setMuted()` toggle, `duckMusic(...)` on heavy cues.
- Register `pressmake_audio` (`sfx`/`music`, `resume_media`, `waitSeconds: 0`) or `playSynthCue`. Map `getAudioMetrics().unlocked` → `audioUnlocked`, `playedCount` → `audioCueCount`. Report measured `audioPeakDelta` when instrumented.

## 7. Layout, safe areas & touch
- Support 1280×720 & 390×844 (`Phaser.Scale.FIT` + `autoCenter` or `RESIZE` relayout); HUD inside `env(safe-area-inset-*)` (≥16 px), zero horizontal overflow, text ≥14 px on phone.
- Touch targets ≥44×44 px, ≥8 px gap in bottom thumb zones with `data-pm-action`; hide key hints on touch.

## 8. Stage direct-edit bridge & 0-token real-time refinement
- Follow the Phaser blank template. Use stable `sceneId` and unique `objectId`, aliases, and depth. Project bounds on `RENDER` using the camera matrix, clip to its viewport and normalize to the canvas. Keep visual scale separate from gameplay dimensions. Declare zoom and movement tuning only when consumed.

```ts
const bridge = createStageDirectEditBridge({
  getObjects: () => [{
    sceneId: "main", objectId: "hero-actor", label: "Hero", kind: "player", aliases: ["player"],
    zIndex: hero.depth, ...(renderedHeroBounds ? { screenBounds: renderedHeroBounds } : {}),
    editableProps: [{ key: "color", group: "material", type: "color", applyPolicy: "live" }],
    props: { color: readHeroFill() },
  }],
  getStateSummary: readRunState,
  isReady: isSceneReady,
  onLiveObjectPatch: applyDeclaredPhaserPatch,
});
```

- Declare real setters. Validate the target and values before applying fill/tint or scale. ACK with applied values and reject unsupported edits. Call `bridge.hydrateInitialDocument()` after scene objects exist and `bridge.mountPreviewBridge()` to connect.
- Keep picking depth-sorted and record deterministic replay checkpoints (`initial`, `core_action`, `success`).

## 9. Verify
`pressmake_verify` (`playtest_candidate`) on both viewports: action changes frame, hero readable, touch reachable, audio unlocked after input. Fix worst defect and replay. Ref: `live-growth-workflow`.
