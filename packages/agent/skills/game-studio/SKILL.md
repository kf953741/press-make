---
name: game-studio
description: Master studio production SOP for Press Make games (Phaser 2D, Three.js 3D, Godot 4). Guides core loop design, visual direction, vertical slice execution, asset planning, and in-turn QA verification.
---

# Press Make Game Studio Production SOP

Follow this disciplined 4-stage game studio pipeline whenever creating a new game or executing a major gameplay/visual overhaul:

## 1. Context & Design Lock (Before Editing)
- Call `pressmake_get_stage_context` first to inspect live tuning specs (`src/config.json`), asset slots (`src/assets.manifest.json`), and locked design constraints (`design-constraints.json`).
- Respect every locked rule in `design-constraints.json`. Never weaken controls, restart determinism, or core gameplay invariants unless explicitly authorized.
- Define a crisp visual direction (palette of 3-5 cohesive colors, clear foreground/background contrast, distinctive silhouette for player vs hazards vs collectibles) before touching code. Never leave placeholder untextured flat rectangles as final hero visuals when sprite/material/procedural detail can elevate readability.

## 2. Playable Vertical Slice First
- Separate deterministic simulation state (`sim.ts` or pure state module / clean `.gd` state) from rendering and input bindings.
- Keep `window.__PRESSMAKE__` / `window.__PRESSMAKE_GODOT__` contracts intact: deterministic `seed`, `start()`, `restart()`, live `getSnapshot()`, `setConfig()` hot tuning, and `pickAt()` object inspection.
- Every new gameplay mechanic must expose 1-3 meaningful numeric/boolean sliders in `src/config.json` (with realistic `min`, `max`, `step`, `unit`, and `label`) so the creator can feel-tune live on stage.

## 3. Proactive Art, Visuals & Audio Polish
- **Static Asset Directory Rule**: Save ALL static images, audio, and 3D models under root `assets/` (NEVER `src/assets/`). At runtime, load them via relative `./assets/<filename>` so both local preview and exported itch.io ZIPs work offline with zero 404s.
- **Proactive Key Art Generation (0→1 Games)**: Whenever an image generation tool (such as `image_gen__imagegen`) is available during a new game build or visual overhaul, proactively generate cohesive **title/start-screen key art** (`assets/title-backdrop.png`, clean widescreen composition with dark/quiet safe area for title + Start CTA, NO baked-in text) plus key hero/emblem/surface sprites where helpful. Register every visual and audio asset in `src/assets.manifest.json` (`kind: "poster"` / `"sprite"` / `"audio"`, exact `expectedWidth`/`expectedHeight` for images, SHA-256 `adoptedHash`, and the **required** `provenance: { "source": "generated" | "procedural" | "user-upload" | "library", "license": "..." }` object) and render it visibly in the title screen / scene!
- Use `pressmake_library_search` before regenerating duplicates, run `pressmake_image_process` (`bg_remove`, `trim`, `fix_pixel_art`, `resize`, `grid_split`) on sprites so collision bounds, pixel grids, and alpha edges stay crisp, and verify pixel art with `pressmake_check_pixel_art`.
- **3D models (Three.js / Godot)**: Follow the turn's 3D asset production instructions for new or redesigned key meshes. Deliver the verified GLB in the playable scene and record its actual provenance in the asset manifest.
- Generate crisp feedback audio (`pressmake_generate_audio`) directly into `assets/*.wav` for jump, collect, hit, win, and subtle looping BGM, registering them with `kind: "audio"` in `src/assets.manifest.json` and wiring mute-safe playback triggered on first user gesture.

## 4. Visual Self-Inspection Before Finish
- Call `pressmake_playtest_candidate` after completing your playable slice (aim for 1-3 deliberate passes, not repetitive tight loops or separate Playwright browsers). Inspect `promotable`, `gateReasons`, `pageErrors`, `consoleErrors`, `failedAssertions`, and the returned screenshots directly, and fix any issue immediately in-turn.
