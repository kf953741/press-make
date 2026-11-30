---
name: visual-juice-vfx
description: High-craft visual polish, hitstop, squash-and-stretch, particle trails, damage flash, color hierarchy, and accessibility-safe screen shake.
---

# Visual Juice & Readability VFX

## Kinesthetic Feedback
- **Micro Hitstop (`25-55ms`)**: Brief freeze-frame on heavy hits, boss takedowns, or big pickups amplifies impact weight without breaking input responsiveness.
- **Squash & Stretch**: Apply subtle spring scale impulse on jump launch, landing, dash start, and collectible pickup (`scaleX/scaleY` returning smoothly to `1.0`).
- **Trails & Radial Bursts**: Pair player movement bursts and enemy defeats with short-lived colored sparks, shockwave rings, and floating `+score` popups.

## Readability & Accessibility Discipline
- Maintain a clear 4-tier luminance/contrast hierarchy: (1) Hero & player projectiles, (2) Interactive collectibles & goals, (3) Hazards & enemy telegraphs, (4) Muted atmospheric background.
- Always respect `reducedMotion` / `reducedFlash` tuning toggles: damp or disable screen shake and full-screen white flashes when reduced motion is enabled.
- Honor the project's **Art Style Bible (`artDirection`)** palette and aesthetic across canvas rendering, UI badges, and generated sprite/poster assets.
