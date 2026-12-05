---
name: sprite-2d-pipeline
description: 2D sprite asset authoring, procedural v1 to reversible assetSlotId swap, despill/hole-aware alpha matting, trimming, normalize_frames anchor alignment, tileable textures, normal maps, and hitbox alignment for Phaser 2D and Godot 2D.
---

# 2D Sprite & Tile Pipeline

## 0. Visual reference → procedural v1 → reversible `assetSlotId` swap
- Ship a playable v1 immediately using `ArtRecipe`-aligned procedural silhouettes/gradients and locked hurtbox constants while queuing slow sprites/tiles with `waitSeconds: 0`. Use `pressmake_asset` with `resume_media` and then `process_image`.
- Bind each sprite or tile using `slotId` in `src/assets.manifest.json` and the same `assetSlotId` on the stage object, beside its `editableProps` and `tuningKeys` so creators can swap or undo art live at 0 tokens without shifting `(0.5, 1)` anchors, hurtboxes, or feel.

## 1. Generate for cutout
- Prompt on a flat saturated key background (`#FF00FF` or `#00FF00`), single full-body subject, no cast shadow, consistent view; share one reference image across frames.
- Sheets: explicit grid (e.g. 4×2, equal cells, centered, shared baseline). Pass `waitSeconds: 0` to generate concurrently while coding, then collect via `resume_media` (`kind: "image"`, `waitSeconds: 0`) before matting/normalizing.

## 2. Clean alpha with `pressmake_asset` using `action: "process_image"`
1. `op: "bg_remove"` with `keyColorHex`, `tolerance` 24–36, `feather` 4–8, `despill: true` (remove edge halo), and `removeInteriorHoles: true` (clear enclosed pockets).
2. `op: "trim"` with `padding: 2`.
3. Pixel art: `op: "fix_pixel_art"` then verify with `pressmake_asset` (`action: "check_pixel_art"`); resize with `interpolation: "nearest"`, `pixelArt: true` (Phaser) or Nearest filter (Godot).

## 3. Animation frames that don't jitter
- `op: "grid_split"` (`cols`, `rows`, `prefix`, `skipEmpty: true`, `emitAtlasJson: true`) extracts cells, then run `op: "normalize_frames"` (union opaque bbox, `bottom-center` default or `center` for flyers/VFX; verify `maxAnchorDriftAfterPx` ≤1 px).
- Runtime: origin `(0.5, 1)` for grounded actors; 8–14 fps character loops, 18–24 fps VFX.

## 4. Tiles, backgrounds & lighting maps
- `op: "make_tileable"` (`blendFraction` 0.15) for ground/walls/backgrounds; confirm `seamErrorAfter` < `seamErrorBefore`.
- `op: "derive_pbr"` writes tangent-space normal (`normalOutputPath`) and roughness (`roughnessOutputPath`) maps for Phaser `Light2D` or Godot `CanvasTexture`.

## 5. Register & bind
- Ship under `assets/sprites/`, `assets/tiles/`; register each in `src/assets.manifest.json` (`slotId`, `adoptedPath`, kind `sprite` / `spritesheet` / `background`, valid `provenance.source` `"generated" | "procedural" | "user-upload" | "library-cc0"`, `provenance.license`, `adoptedHash` as SHA-256) for safe reversible slot swaps.
- Store frame width/height and anchor in named constants, never magic numbers.

## 6. Hitbox fairness
- Player hurtbox 70–80% of visible silhouette centered on torso; pickups 110–120% radius; enemy hitboxes match telegraphs.
- Verify at 390×844 that touch-scale interactables stay readable (≥32 px tall).
