---
name: sprite-2d-pipeline
description: 2D sprite asset authoring, background alpha matting, tight trimming, sprite sheet grid slicing, and collision box alignment for Phaser 2D and Godot 2D projects.
---

# 2D Sprite & Tile Pipeline

## Clean Alpha & Silhouette Hygiene
- Generated or imported PNG sprites often arrive with solid matte backgrounds or excessive empty padding. Always run `pressmake_image_process` with `op: "bg_remove"` (tolerance `24-36`, feather `6-10`) followed by `op: "trim"` (padding `2`) before binding into a slot!
- For pixel-art sprites, run `pressmake_image_process` with `op: "fix_pixel_art"` (auto-snaps uneven AI pixel grids, hard-thresholds alpha fringes, and merges diffusion banding noise) and verify cleanliness with `pressmake_check_pixel_art`! Always use `interpolation: "nearest"` when resizing and enable crisp pixel rendering (`pixelArt: true` in Phaser or Nearest texture filter in Godot).

## Sprite Sheet Slicing (`grid_split`)
- When working with a multi-frame character or VFX sheet, use `pressmake_image_process` with `op: "grid_split"`, exact `cols`, `rows`, `prefix`, and `skipEmpty: true` to extract individual aligned PNG frames into `assets/sprites/`.
- Keep frame dimensions consistent and register hero asset paths in `src/assets.manifest.json` so Press Make's Assets tab shows live previews and lets creators swap assets safely.

## Hitbox Fairness
- Make player hurtboxes slightly forgiving (70-80% of visible sprite silhouette) and collectible pickup radii slightly generous (110-120%) so gameplay feels responsive and fair.
