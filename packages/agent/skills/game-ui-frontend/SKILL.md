---
name: game-ui-frontend
description: Game UI, HUD hierarchy, typography, desktop 16:9 and mobile 9:16 responsive layout, and touch controls best practices for Press Make games.
---

# Game UI & Responsive HUD Craft

## Visual Hierarchy & Restraint
- Let the game canvas dominate 85%+ of the viewport. Keep HUD elements compact, high-contrast, and anchored cleanly to screen edges with safe padding (`>= 12px`).
- Establish a deliberate typography pairing and cohesive color palette aligned with the active `ArtRecipe.hudTypography` and `ArtRecipe.palette` (dark translucent backing pills with crisp light text, or sunlit ceramic parchment badges matching the world theme). Never let raw unstyled browser buttons float over gameplay.
- Keep HUD overlays strictly inside the safe top/bottom insets declared for `createCraftCameraStager` (`computeCraftCameraSafeFrame`) so neither desktop 16:9 nor mobile 9:16 HUD pills ever occlude the focal subject or `opening` / `core_action` / `climax_result` shots.
- Title overlay must show: game title, 1-line objective/controls hint, and a clear, large, clickable **Start / Play** button (`data-pressmake-start` or clear `Start` label) centered cleanly with zero horizontal overflow. For new games when image generation is available, back the title screen with a generated atmospheric key-art poster (`./assets/title-backdrop.png`) behind a tasteful gradient scrim so the entry screen feels like a finished indie release rather than a bare CSS box.

## Dual-Viewport Guarantee (`1280x720` Desktop & `390x844` Mobile)
- Never hardcode pixel positions that overflow `390px` width! Always compute responsive scale/margins relative to viewport width/height and enforce `overflow: hidden` on `html, body`.
- Ensure touch controls on mobile (`390x844`, `hasTouch: true`) are ergonomic (`>= 44x44px` hit areas), positioned in the lower third without obscuring the player or HUD counters, and wired to real pointer/touch events (`pointerdown`/`pointermove`/`pointerup` or Phaser/Godot touch handlers).
- Keep all HUD counters (score, timer, health, combo) concise and tabular (`font-variant-numeric: tabular-nums`) so numbers never jitter horizontally.
- Always verify BOTH `desktop` and `mobile` viewports via `pressmake_playtest_candidate` to confirm zero horizontal overflow and clean legibility.
