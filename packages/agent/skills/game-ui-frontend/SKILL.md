---
name: game-ui-frontend
description: Universal high-craft Game UI, 2-asset 9-slice art skinning, offline token/typography baseline, AAA mobile-native controls (portrait & landscape), and 2-second first-action hints.
---

# Universal High-Craft Game UI & Mobile-Native Controls

## 1. Visual Direction First (Zero-Image Offline Baseline)
Before writing UI DOM or calling image generation, define one short **Screen-Level Visual Direction Brief**: mood, 3–5 color roles (`surface`, `ink`, `accent`, `focus`, `danger`), one shape motif (`chamfer`, `ink-seal`, `tactical-bracket`, `rounded-craft`, or `editorial`), two deliberate system font roles with tabular numerals (`font-variant-numeric: tabular-nums`), light direction, and primary negative space.
- **Start with the world**: Lead with a live playable opening shot, clear Start CTA (`data-pressmake-start="true"`, `data-pm-control="start"`), 1 short objective line, and open negative space around focal actors (keep title overlays <= 35% coverage over key fighters/heroes).
- **Legible mobile type**: Use `16–18px` for primary phone labels, `>= 44×44` CSS px hitboxes (`48×48` preferred), `>= 8px` adjacent gaps, and `max(env(safe-area-inset-<edge>, 0px), var(--pm-safe-area-inset-<edge>, 0px))` + `>= 8px` gutter on all four edges with `viewport-fit=cover`.
- **Use `@pressmake/game-sdk` UI Surface**: Reuse `mountUniversalUiSurface`, `createVisualDirection`, `createProceduralSurfaceTexture` (seeded Canvas wash/grain/paper/brushed-metal cache), `mountNineSliceSkinLayer`, `createVitalityBarController` (120ms hold + 300ms ease-out delayed damage drain trail), and `createFirstActionHint`.
- **Banned programmer UI defaults**:
  - NEVER ship repeated dark black-glass cards (`rgba(0,0,0,0.7)` blur boxes), nested boxes-inside-boxes, or identical generic blue web pills (`#2563eb` / `#3b82f6`).
  - NEVER put Unicode emojis (`⚔️`, `🛡️`, `🔥`, `⚡`, `🔊`) inside gameplay buttons or HUD badges — always use crisp original inline SVG `<path>` icons.
  - NEVER hardcode raw pixel offsets that overflow `390×844` portrait or `844×390` landscape, and never hijack native scrolling on menus.

## 2. The 2-Asset Cohesive Art Recipe (Optional Art-Backed 9-Slice)
Keep UI hierarchy and localized text 100% live in DOM/code; never bake HUD text into generated images. When image generation is enabled, use at most **2 targeted calls** (plus 1 conditional retry/slot) via `sprite` slots rather than one mixed sheet:
1. **Call 1 — Signature Emblem / Title Mark**: One isolated emblem or title ornament with generous exterior margin, matching the scene palette and material.
2. **Call 2 — Reusable Front-On 9-Slice Frame**: Reference the accepted emblem/scene where supported. Prompt template:
   > One empty front-facing UI frame for [game and surface]. Use [palette, material and motif] under flat directional light. Leave a clean margin around the silhouette. Detail belongs in the four corners. Keep the sides straight and visually even and the center quiet enough for live text. Use true alpha or a perfectly flat [chosen key color] backdrop. Exclude letters, symbols, perspective and external shadows.
3. **Call 3 (Conditional)**: One blank focal button/bar OR one targeted retry if Call 2's 9-slice validation falls back to `ornament-only`.
4. **Alpha & 9-Slice Mounting**: Preserve native-alpha PNGs verbatim (never double-key!); for opaque chroma outputs run border-connected keying with edge despill + guard trim. Mount validated `UiSkinDescriptor` via a decorative `pointer-events: none` CSS `border-image` layer (or Canvas/Phaser 9-draw cache) so hitboxes and live localization stay independent.

## 3. AAA Mobile-Native Controls by Mechanic × Orientation
Choose touch controls from the game's core verbs and orientation via `@pressmake/game-sdk` (`mountMobileControls`, `createMobileGestureRecognizer`, `selectMobileControlParadigm`). Never dump a desktop keyboard or dual D-pad wall onto a portrait phone:
- **Puzzle / Cozy / Cards / Strategy**: `direct-manipulation` (0 stick, 0 persistent action buttons; direct tap/drag on board/hand + tap-select/tap-place fallback).
- **3D Fighter / Arena Duelist**:
  - **Portrait (`390×844`)**: `one-thumb-gesture` — 0 stick, lower-middle thumb surface reachable with either hand: tap = light combo, hold `140–180ms` = guard, swipe toward rival = dash/heavy, swipe away = evade (**lock toward/away facing at `pointerdown`** so cross-ups never flip mid-swipe!), max **1** contextual Special orb when charged.
  - **Landscape (`844×390`)**: `split-gesture-fighter` — 0 stick; left half hold-guard / swipe-evade / swipe-dash, right half tap-combo / swipe-heavy, max **2** contextual specials.
- **Racer / Lane Runner**: Portrait `one-thumb-drag-steer` (invisible continuous relative drag from contact origin); Landscape `steer-zones` (broad left/right hold zones + contextual boost/brake).
- **360° Action RPG / Brawler / Free-Move Shooter (Landscape)**: `floating-stick-minimal-arc` — ephemeral dynamic floating thumbstick where left thumb lands + max **3** right-thumb arc buttons with drag-to-aim & drag-back-to-cancel.
- **Hard Mobile Ergonomics Caps**:
  - **BAN dual persistent gameplay pads in Portrait**.
  - Max concurrent visible gameplay buttons: **<= 2 in Portrait** (`<= 1` fighting), **<= 3 in Landscape** (`<= 2` split-gesture fighting), max **1** ephemeral analog stick.
  - Persistent gameplay chrome union area **<= 15%** of safe play view; portrait primary targets centered in `65–90%` lower safe band.
  - Own pointers by `pointerId` + pointer capture, suppress tap after swipe/hold, buffer fast down+up pulses into the next fixed tick, scope `touch-action: none` to gameplay surfaces only, and clear all holds on `pointercancel`, lost capture, blur, visibility hide, restart, and rotation.
  - Publish declared gesture regions and action IDs through `__PRESSMAKE_UI_LAYOUT__` / `window.__PRESSMAKE__.getUiLayout()`.

## 4. Two-Second Diegetic First-Action Hint
Immediately after Start, display a lightweight ghost-thumb / directional stroke + 2–3 localized words right beside the real gameplay touch zone (e.g., `轻点出招`, `后滑闪避`, `长按格挡`, `拖动走位`). Run once for ~1.5s, fade immediately upon the first confirmed matching action, re-trigger gently on idle or repeated mistakes, keep static under `prefers-reduced-motion`, and make controls replayable from Pause.

## 5. Multi-Viewport & Clean-Cover Verification
Verify `desktop` (`1280×720`), `mobile` (`390×844`), and `mobile-landscape` (`844×390`) when supported. Keep `data-pm-hud`, `data-pm-control`, `data-pressmake-start`, keyboard `Escape` pause with focus return, and `pressmake:capture-clean-cover` hide/restore wired cleanly.
