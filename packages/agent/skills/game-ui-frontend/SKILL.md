---
name: game-ui-frontend
description: Universal high-craft Game UI, 2-asset 9-slice art skinning, offline token/typography baseline, AAA mobile-native controls (portrait & landscape), and 2-second first-action hints.
---

# Universal High-Craft Game UI & Mobile-Native Controls

## 1. Dual-Track UI Constitution & Visual Direction First
Separate the two UI tracks and define one short **Visual Direction Brief** (mood, color roles `surface`/`ink`/`accent`/`focus`/`danger`, shape motif `chamfer`/`ink-seal`/`tactical-bracket`/`rounded-craft`/`editorial`, system fonts with `tabular-nums`, negative space):
- **Track A (Desktop Shell & Ultra-Restrained Top HUD only)**: Minimal dark glassmorphism (Apple Craft) is strictly limited to PressMake's desktop shell and frameless numeric top HUD readouts (score, wave, timer).
- **Track B (100% Diegetic In-Game UI)**: Every in-game **choice/upgrade/blessing card, skill icon/bar, equipment/shop panel, chapter card, victory/defeat settlement plaque, and dialog box** MUST match the game's world art direction and physical material language (forged metal, carved stone, ceramic, woodcraft, pixel bevels, cyber hardware).
- **Zero-Tolerance AI SaaS Card Blacklist (INSTANT REJECT)**:
  - NEVER ship Web SaaS admin/pricing cards in-game: dark slate/navy solid or frosted-glass rounded boxes (`border-radius: 12–20px` + `1px solid rgba(255,255,255,0.1x)` / `rgba(0,0,0,0.7)` blur), nested boxes-inside-boxes, or generic blue web pills (`#2563eb` / `#3b82f6`).
  - NEVER place a `32–44px` translucent gray square box holding a monochrome stroke-only wireframe `<svg>` (clock/star/arrow/bolt) paired with a white title + muted gray subtitle.
  - NEVER put Unicode emojis (`⚔️`, `🛡️`, `🔥`, `⚡`, `🔊`) in gameplay buttons or HUD badges.
- **World-first & mobile ergonomics**: Live playable opening shot, clear Start CTA (`data-pressmake-start="true"`, `data-pm-control="start"`), title overlay <= 35% fighter/hero coverage, phone labels `16–18px`, hitboxes `>= 44×44` (`48×48` preferred), `>= 8px` gaps, `max(env(safe-area-inset-<edge>, 0px), var(--pm-safe-area-inset-<edge>, 0px))` + `>= 8px` gutter, `viewport-fit=cover`, zero overflow at `390×844` / `844×390`. Reuse `@pressmake/game-sdk`: `mountUniversalUiSurface` / `createUniversalUiSurfaceAdapter`, `createVisualDirection`, `createProceduralSurfaceTexture`, `mountUiSkinBundle`, `mountNineSliceSkinLayer`, `mountDiegeticCardSurface`, `createCanvasNineSliceCache`, `createVitalityBarController`, `createFirstActionHint`.

## 2. Mandatory Art-Backed 9-Slice Card Frames & Painted Skill Badges
Keep UI text 100% live in DOM/code (never bake text into art). For cards, modals, shops, and settlement plaques, follow the **9-Slice Frame + Painted Badge** pipeline (`references/in-game-diegetic-ui.md`):
1. **Card/Panel 9-Slice Skin (`pressmake_asset` `action: "generate_ui_skin"`)**: Generate a world-matched alpha-cleaned emblem + validated 9-slice frame (`assets/ui/ui-skin.descriptor.json`) or custom card plate (`generate_image` → `process_image` `bg_remove` + `trim`). Mount via `mountUiSkinBundle` / `mountNineSliceSkinLayer` / `mountDiegeticCardSurface` (`pointer-events: none` `border-image` layer) or `createCanvasNineSliceCache` / Phaser 9-slice.
2. **Painted Full-Color Skill / Item / Relic Badges**: Every skill, upgrade, relic, or shop icon MUST be painted full-color artwork (`pressmake_asset` `generate_image` → `process_image` `bg_remove` with `despill: true`, `removeInteriorHoles: true`, `trim`) rendered as `<img>` / Phaser sprite — reserve crisp inline `<svg>` paths strictly for minimal HUD glyphs (play/pause/mute), never card skill icons.
3. **Alpha & Fallback Hygiene**: Preserve native-alpha PNGs verbatim (never double-key); on `ornament-only` fallback, keep the `createProceduralSurfaceTexture` + chamfered/material-rimmed base frame rather than dark glass.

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
Immediately after Start, display a lightweight ghost-thumb / directional stroke and 2–3 localized words beside the gameplay touch zone (e.g., `轻点出招`, `后滑闪避`, `长按格挡`, `拖动走位`). Show for up to two seconds, hide on the first confirmed matching action, keep the cue static under `prefers-reduced-motion`, and allow replay from Pause.

## 5. Multi-Viewport, Clean-Cover & SaaS-Veto Verification
Verify `desktop` (`1280×720`), `mobile` (`390×844`), and `mobile-landscape` (`844×390`) when supported. Keep `data-pm-hud`, `data-pm-card`, `data-pm-control`, `data-pressmake-start`, keyboard `Escape` pause with focus return, and `pressmake:capture-clean-cover` hide/restore wired cleanly.
- **SaaS Template Vibe Veto (One-Strike Reject)**: Inspect real upgrade/shop/settlement screenshots and `IN_GAME_SAAS_CARD_SLOP` audit findings; if any in-game card/panel reads like a Web SaaS dashboard/pricing card instead of an in-world game artifact, reject and rebuild it with 9-slice frames + painted badge art before shipping.
