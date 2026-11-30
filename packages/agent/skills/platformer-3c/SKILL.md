---
name: platformer-3c
description: "Platformer 3C craft (Character, Controls, Camera): coyote time, jump buffering, variable jump height, air dash feel, and fair platform geometry."
---

# Platformer 3C Feel & Level Craft

## Responsive Controls (Character + Controls)
- **Coyote Time (`80-120ms`)**: Allow jumps for a brief grace window after stepping off a ledge.
- **Jump Buffering (`100-140ms`)**: Queue jump presses just before landing so the character springs immediately on touchdown.
- **Variable Jump Height**: Cut upward velocity gently when the jump key is released early for precision short hops vs full arcs.
- **Crisp Air / Ground Dash**: Give dashes clear burst speed, short duration (`120-160ms`), visual afterimage trail, and a visible cooldown gauge (`boostCharge` in `[0, 1]`) that resets cleanly to `1` on restart.

## Camera & Fair Sightlines
- Lead the camera gently in the player's facing direction with damped horizontal smoothing; avoid vertical jitter on small hops.
- Keep platform gaps well inside `75%` of max single-jump + dash distance, with distinct foreground/background contrast and clear landing ledges.
- Always pair keyboard controls (`A/D`, `Space`/`W`, `Shift`) with ergonomic mobile touch buttons that avoid horizontal overflow on `390x844` viewports.
