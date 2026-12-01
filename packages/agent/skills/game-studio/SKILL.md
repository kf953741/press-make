---
name: game-studio
description: Master 5-stage studio production SOP for Press Make games (Phaser 2D, Three.js 3D, Godot 4). Guides archetype routing, director spec, art/audio bible, actor normalization, runtime composition, and Deliverable Quality Gate verification.
---

# Press Make Game Studio Production SOP

Follow this disciplined 5-stage studio pipeline whenever creating a new game or executing a major gameplay/visual overhaul:

## 1. Director Spec & Archetype Lock (Before Editing)
- Call `pressmake_get_stage_context` first to inspect live tuning specs (`src/config.json`), asset slots (`src/assets.manifest.json`), and locked rules (`design-constraints.json`).
- Lock a crisp 30-second playable loop, meaningful risk/reward choices (`keyChoices`), and one memorable `signatureMoment` inside `design-constraints.json`. Respect every locked rule unless explicitly revoked.
- For Three.js 3D projects, build on `@pressmake/three-runtime` composable modules rather than bare primitive grayboxes.

## 2. Art & Audio Direction
- Define a cohesive 3–5 color palette, sky/horizon lighting contrast, and 4-tier readability hierarchy (Hero > Objectives/Allies > Hazards > Atmosphere).
- Pair visuals with layered event-driven audio (velocity modulation + surface material friction + crisp transient cues on landing/boost/objective/rescue).

## 3. Proactive Asset Production & Normalization
- **Static Asset Directory Rule**: Save ALL static images, audio, and 3D models under root `assets/` (NEVER `src/assets/`), served via relative `./assets/<filename>`.
- **Valid Provenance Enum**: Every entry in `src/assets.manifest.json` MUST set `provenance.source` strictly to one of `"generated" | "procedural" | "user-upload" | "library-cc0"` with an accurate `license` and SHA-256 `adoptedHash`.
- **2D Key Art & Sprites**: Use `pressmake_library_search` before regenerating duplicates; generate title key art (`assets/title-backdrop.png`, `kind: "poster"`, NO baked-in text) when `pressmake_generate_image` is available, and clean sprites via `pressmake_image_process` + `pressmake_check_pixel_art`.
- **3D Actors & Props**: Run `pressmake_inspect_glb` and `pressmake_process_3d_actor` so every hero/prop GLB has verified metric scale, grounded pivot, and `.actor.json` bone/socket metadata.
- **Audio**: Use `createLayeredAudioEngine` for continuous 3D modulation and/or `pressmake_generate_audio` into `assets/*.wav` registered as `kind: "audio"`.

## 4. Playable Vertical Slice & Live Tuning
- Keep deterministic fixed-step simulation cleanly separated from rendering and input bindings.
- Expose 2–5 meaningful feel/presentation sliders in `src/config.json` that measurably change gameplay behavior (never wire dead sliders).
- Keep `window.__PRESSMAKE__` / `window.__PRESSMAKE_GODOT__` contracts intact (`seed`, `sceneId`, `start()`, `restart()`, `getSnapshot()`, `applyConfigPatch()`, `pickAt()`).

## 5. Multi-Frame Visual & Quality Gate Critique (Max 2 Repair Passes)
- Call `pressmake_playtest_candidate` after completing your playable slice (1–2 targeted passes).
- Inspect ALL returned rendered screenshots (up to 4 frames across desktop & mobile), `promotable`, `gateReasons`, `consoleErrors`, `pageErrors`, and runtime quality telemetry (`rendererBackend`, `activeBoneCount`, `animatedBoneDelta`, `footSlipMeters`, `surfaceTrailPoints`, `audioActiveCues`).
- Prioritize the top 1–3 highest-impact visual/feel flaws per pass and never ship a flat graybox or frozen statue.
