---
name: sprite-2d-pipeline
description: 2D sprite asset authoring, despill/hole-aware alpha matting, trimming, sprite sheet slicing, normalize_frames anchor alignment, tileable textures, normal maps, and collision box alignment for Phaser 2D and Godot 2D projects.
---

# 2D Sprite & Tile Pipeline

## 1. Generate for cutout
- Prompt sprites on a flat, saturated key background far from the subject's palette (magenta `#FF00FF` or green `#00FF00`), single subject, full body, no cast shadow, consistent side/¾ view. Share one reference image across a character's frames.
- Sheets: request an explicit grid (e.g. 4×2, equal cells, subject centered and feet on the same baseline). When generating multiple sprites/tiles or slow images, pass `waitSeconds: 0` to run them concurrently in host background while coding, then collect via `resume_media` (`kind: "image"`, `waitSeconds: 0`) before running `bg_remove` / `normalize_frames`.

## 2. Clean alpha (`pressmake_image_process`)
1. `op: "bg_remove"` with `keyColorHex` set to the key color, `tolerance` 24–36, `feather` 4–8.
   - `despill: true` removes color fringe/halo the key color left on edges (white or green rims).
   - `removeInteriorHoles: true` clears enclosed background pockets (gap between legs, inside a handle) that a flood fill misses.
2. `op: "trim"` with `padding: 2`.
3. Pixel art: `op: "fix_pixel_art"` (snap uneven AI grids, binarize alpha, merge diffusion noise) then verify with `pressmake_check_pixel_art`. Resize with `interpolation: "nearest"`; enable `pixelArt: true` (Phaser) or Nearest filter (Godot).

## 3. Animation frames that don't jitter
- `op: "grid_split"` (`cols`, `rows`, `prefix`, `skipEmpty: true`, `emitAtlasJson: true`) only extracts cells; generated frames drift.
- `op: "normalize_frames"` on the sheet: scans each frame's opaque bounding box, takes the **union bbox** across frames, and redraws every frame onto equal cells anchored `bottom-center` (default; `center` for flyers/VFX). Check the returned `maxAnchorDriftBeforePx` → `maxAnchorDriftAfterPx` (target ≤1 px).
- Runtime: origin `(0.5, 1)` for grounded actors so feet stay planted; 8–14 fps for character loops, 18–24 fps for VFX.

## 4. Tiles, backgrounds & lighting maps
- `op: "make_tileable"` (default `blendFraction` 0.15) for ground/wall/background textures; confirm `seamErrorAfter` < `seamErrorBefore`, then use tile sprites or tilemaps.
- `op: "derive_pbr"` from an albedo PNG writes a tangent-space normal map (`normalOutputPath`) and roughness map (`roughnessOutputPath`) for Phaser `Light2D` or Godot `CanvasTexture`.

## 5. Register & bind
- Ship under `assets/sprites/`, `assets/tiles/`; register each in `src/assets.manifest.json` (slot, kind `sprite` / `spritesheet` / `background`, provenance, license, SHA-256) so the Assets tab previews and swaps safely.
- Keep frame size consistent per sheet; record frame width/height and anchor in code constants, not magic numbers.

## 6. Hitbox fairness
- Player hurtbox 70–80% of the visible silhouette, centered on the torso; pickups 110–120% radius; enemy hitboxes match the telegraphed attack shape.
- Draw debug boxes once while tuning; verify at 390×844 that touch-scale sprites still read (≥32 px tall for interactables).
