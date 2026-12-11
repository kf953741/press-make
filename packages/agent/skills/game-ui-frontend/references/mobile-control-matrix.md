---
name: mobile-control-matrix
description: Detailed Genre x Orientation AAA mobile control bindings, recognizer thresholds, and fighting HUD craft redlines.
keywords: [mobile, touch, gesture, portrait, landscape, fighting, fighter, hud, nine-slice, 9-slice, controls, thumbstick]
---

# Mobile Control Matrix & UI Craft Redline Checklist

## Genre × Orientation Matrix
| Genre / Mechanic | Portrait (`390×844`) | Landscape (`844×390`) |
|---|---|---|
| Puzzle, Cozy, Builder | `direct-manipulation` (tap/drag on board, tap-select/place alt) | `direct-manipulation` + slim contextual tool tray |
| Cards, Turn Tactics | `direct-manipulation` (bottom hand drag to target + tap alt) | `direct-manipulation` (wide hand, target preview past finger) |
| 3D Fighter / Duelist | `one-thumb-gesture` (0 stick, max 1 charged Special orb) | `split-gesture-fighter` (left guard/evade/dash, right combo/heavy, <= 2 specials) |
| Racer / Lane Runner | `one-thumb-drag-steer` (relative drag from origin) | `steer-zones` (left/right hold zones + contextual boost/brake) |
| 360° Action RPG / Shooter | `one-thumb-drag-steer` or `direct-manipulation` | `floating-stick-minimal-arc` (ephemeral stick + <= 3 aimable arc buttons) |
| Platformer / Rhythm | `one-thumb-gesture` or direct lane targets | `steer-zones` + jump or direct lane targets |

## Recognizer Tuning Defaults
- Swipe travel threshold: `18–28` CSS px (default `22px`).
- Hold delay threshold: `140–180` ms (default `160ms`).
- Drag-back-to-cancel dead-zone: `14px` around origin or invalid drop target.
- Cross-up safety: sample fighter facing direction ONCE at `pointerdown` and lock it for that `pointerId`.
- Fixed-tick safety: queue complete down+up pulses in `drainTickActions()` so rapid taps between simulation steps are never dropped.

## Deterministic UI Craft Redlines (`fighting-ui-v1`)
1. `GAME_CONTROL_EMOJI`: Zero emoji presentation glyphs in primary controls or HUD badges (use inline SVG paths).
2. `GENERIC_PRIMARY_CHROME`: Primary CTAs must not fall back to unstyled `#2563eb` / `#3b82f6` generic web pills without authored shape/edge/icon craft.
3. `TITLE_FIGHTER_OCCLUSION`: Title overlay opaque union must cover `<= 35%` of each visible fighter silhouette.
4. `FIGHTER_HUD_RESPONSE_MISSING`: Fighting HUD must display opposing vitality bars with a real contrasting delayed damage drain trail (`~120ms` hold + `~300ms` ease-out) verified in both DOM and pixels.
5. `HUMANOID_ACTION_UNRIGGED`: Required humanoid action actors must exhibit real skeletal bone deformation (`activeSource !== "procedural-root"`), never a sliding static statue.
6. `IN_GAME_SAAS_CARD_SLOP`: In-game choice, upgrade, shop, reward, and settlement cards must not use generic dark rounded Web SaaS boxes (`border-radius: 12–20px` + hairline translucent border) with monochrome stroke-only wireframe `<svg>` icons and no 9-slice/art frame or painted `<img>` badge.
