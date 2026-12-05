---
name: phaser-2d-game
description: Professional Phaser 3 2D craft for Press Make — deterministic sim/render split, layered visuals, sprite animation, hit-stop + input buffer, trauma shake, particles, Light2D mood, AudioDirector mixing, 390×844 safe areas, 44px touch targets and the stage direct-edit bridge.
---

# Press Make Phaser 2D Craft Guide

## 1. Invariants (never break)
- Read `design-constraints.json` first; keep `lockedRules[]`, palette, readability hierarchy, UI safe zones, `creatorRequest`.
- Fixed-step simulation (`1/60`, seeded `mulberry32(seed)`) stays separate from Phaser rendering. Gameplay events (`objective_hit`, `hazard_hit`, `upgrade_selected`, `run_clear`, `run_fail`…) drive particles, camera and audio.
- Stable `sceneId` / `objectId`; `src/config.json` `specs[]` ↔ `values` in sync and on-grid; restart resets everything; `window.__PRESSMAKE__` hook stays a diagnostic, never a gameplay dependency.

## 2. Visual layering (back → front)
1. Sky/gradient + far parallax (scroll factor 0.1–0.3, low contrast, cool tint).
2. Mid parallax / set dressing (0.4–0.7).
3. Playfield tiles + props (1.0) — the highest local contrast lives here.
4. Actors (hero brightest/most saturated; enemies a distinct hue family + rim outline).
5. VFX (additive for light, normal for dust) → 6. HUD (`setScrollFactor(0)`, own camera if zoom shakes).
Use `setDepth` constants, never insertion order. One readable silhouette per class; test in grayscale.

## 3. Sprite animation
- Process sheets with `pressmake_image_process` `op: "normalize_frames"` (union bbox, `bottom-center` anchor) so feet don't jitter; then `this.anims.create({ key, frames, frameRate: 10–14, repeat })`.
- Set origin `(0.5, 1)` for grounded actors; flip with `setFlipX`, not negative scale on physics bodies.
- Pixel art: `pixelArt: true`, integer zoom, `roundPixels: true`, `interpolation: "nearest"` for resizes.
- Add squash/stretch on jump/land (scale 0.85↔1.15, 80–120 ms tween) and anticipation frames before attacks.

## 4. Feel: hit-stop, input buffer, shake, particles
- `@pressmake/game-sdk` `Juice2D`: `FEEL_PRESETS` (`light`/`medium`/`heavy`), `HitStopController` (freeze only combatants, buffer inputs and replay on resume), `CameraShake2D` (trauma², decays; apply offset to camera scroll, not the world).
- Hit-stop 45–120 ms by weight; input buffer 100–150 ms; coyote time 80–120 ms for platformers.
- Particles: pooled `this.add.particles` emitters, 6–24 per burst, lifespan 250–600 ms, color from palette accents; floating damage/score text tweens up + fades.
- Respect reduced motion: cap shake to 25%, skip full-screen flashes.

## 5. Light & atmosphere
- `Light2D` pipeline (`sprite.setPipeline("Light2D")`, `this.lights.enable().setAmbientColor(...)`) for night/caves; normal maps from `pressmake_image_process` `op: "derive_pbr"`.
- Tileable ground/background via `op: "make_tileable"` then `this.add.tileSprite`.
- Cheap mood: vignette overlay, gradient fog bands, additive glow sprites (feathered textures, never flat quads).

## 6. Audio — `AudioDirector`
- One `AudioDirector` from `@pressmake/game-sdk`: buses `music` (-18 dBFS), `sfx` (-10), `ui` (-12), `voice` (-6) into a master compressor.
- `unlock()` on first pointer/key; `setMuted()` wired to a visible toggle; `duckMusic(dbDrop, holdSec, releaseSec)` on big hits/voice.
- Register real SFX (`pressmake_generate_sfx` / `pressmake_generate_music`) or fall back to `playSynthCue("jump"|"hit"|"collect"|"confirm"|...)` with pitch jitter. If a slow AI audio or sprite call returns `outcome: "pending"` (or you pass `waitSeconds: 0`), keep building gameplay with procedural fallbacks and collect the finished asset via `pressmake_asset` (`action: "resume_media"`, `waitSeconds: 0`) before loading and playtesting.
- Publish `getAudioMetrics()` fields (`audioUnlocked`, `audioCueCount`, `audioPeakDelta`) in snapshot metrics — the host measures real output.

## 7. Layout, safe areas & touch
- Design at 1280×720 and 390×844; `Phaser.Scale.FIT` + `autoCenter`, or `RESIZE` with explicit relayout on `resize`.
- HUD inside `env(safe-area-inset-*)` margins (≥16 px); no horizontal overflow; text ≥14 px on phone.
- Touch targets ≥44×44 px, ≥8 px apart, thumb zones bottom-left/bottom-right; DOM controls carry `data-pm-action` IDs for playtest probes. Hide desktop key hints on touch.

## 8. Stage direct-edit bridge
- `createStageDirectEditBridge` (`@pressmake/game-sdk`): register pickable objects with `objectId`, depth/zIndex, `tuningKeys`, `assetSlotId`, `editableProps`; apply live patches without reload.
- Keep picking depth-sorted so clicking a hero over a tile selects the hero.

## 9. Verify
`pressmake_playtest_candidate` on both viewports: action frame shows a real change, hero readable, touch controls reachable, audio unlocked after first input. Fix the most damaging visible defect and replay.
