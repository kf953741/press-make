---
name: sprite-2d-pipeline
description: 2D sprite asset authoring, procedural v1 to reversible assetSlotId swap, despill/hole-aware alpha matting, trimming, normalize_frames anchor alignment, tileable textures, normal maps, and hitbox alignment for Phaser 2D and Godot 2D.
---

# 2D Sprite & Tile Pipeline

## 0. Visual reference → procedural v1 → reversible `assetSlotId` swap
- Ship a playable v1 using `ArtRecipe` silhouettes/gradients and locked hurtbox constants while queuing slow sprites/tiles (`waitSeconds: 0` → `pressmake_asset` `resume_media` → `process_image`).
- Bind every sprite/tile via `slotId` in `src/assets.manifest.json` and matching `assetSlotId` beside `editableProps`/`tuningKeys` for 0-token live art swaps without shifting `(0.5, 1)` anchors or hurtboxes.

## 1. Generate for cutout
- Prompt on flat saturated key color (`#FF00FF` or `#00FF00`), single full-body subject, no cast shadow, consistent view; reuse one reference across frames.
- Sheets: explicit grid (e.g. 4×2, equal cells, shared baseline). Pass `waitSeconds: 0` to batch while coding, then `resume_media` (`kind: "image"`, `waitSeconds: 0`).

## 2. Clean alpha with `pressmake_asset` (`action: "process_image"`) or `@pressmake/engine-phaser-2d`
1. `op: "bg_remove"` with `keyColorHex`, `tolerance` 24–36, `feather` 4–8, `despill: true` (protects warm reds/oranges on `#FF00FF`), and `removeInteriorHoles: true` (clears enclosed pockets between limbs, scarves, spring coils).
2. **Debris removal**: Run `removeDisconnectedDebrisRgba` / `inspectSpriteComponents` (`@pressmake/engine-phaser-2d`) to drop disconnected fragments `<1.5%` of primary area so zero floating specks survive.
3. `op: "trim"` (`padding: 2`). Pixel art: `op: "fix_pixel_art"` → `pressmake_asset` (`action: "check_pixel_art"`); resize with `interpolation: "nearest"`, `pixelArt: true` (Phaser) or Nearest (Godot).

## 3. Animation frames that don't jitter
- **Never fake animation with one static pose**: Platformer heroes need distinct grounded `Idle` (≥2 frames), `Run` (≥4-frame stride), `Jump`, and `Fall` frames at consistent height on one uniform symmetric canvas (`origin(0.5, 1)`) so `setFlipX` mirrors cleanly with zero pop.
- **Vertical springs / jump pads**: Align `idle`, `compressed`, `extended` to identical baseplate width and bottom-center baseline (`origin(0.5, 1.0)`) so rebound is purely vertical.
- `op: "grid_split"` (`cols`, `rows`, `prefix`, `skipEmpty: true`, `emitAtlasJson: true`), then `op: "normalize_frames"` (`bottom-center` default, `center` for flyers/VFX; `maxAnchorDriftAfterPx` ≤1 px). Runtime: `origin(0.5, 1)`; 8–14 fps characters, 18–24 fps VFX.

## 4. Tiles, UI card frames & painted skill badges
- `op: "make_tileable"` (`blendFraction` 0.15) for ground/walls/backgrounds (`seamErrorAfter` < `seamErrorBefore`); `op: "derive_pbr"` for tangent-space normal + roughness maps (`Light2D` / `CanvasTexture`).
- **In-Game UI Cards & Badges (Zero SaaS Slop)**: Generate world-matched 9-slice card/panel frames via `pressmake_asset` (`action: "generate_ui_skin"`) and painted full-color skill/upgrade/relic badges via `generate_image` → `bg_remove` + `trim` under `assets/ui/`. Never substitute monochrome wireframe SVGs inside dark gray rounded boxes for game skill icons.

## 5. Register & bind
- Ship under `assets/sprites/`, `assets/tiles/`, `assets/ui/`; register in `src/assets.manifest.json` (`slotId`, `adoptedPath`, kind `sprite`/`spritesheet`/`background`, `provenance.source`: `"generated" | "procedural" | "user-upload" | "library-cc0"`, `provenance.license`, SHA-256 `adoptedHash`). Store frame size & anchor in named constants.

## 6. Hitbox fairness
- Player hurtbox 70–80% of visible silhouette; pickups 110–120% radius; enemy hitboxes match telegraphs; phone interactables ≥32 px tall at 390×844.
