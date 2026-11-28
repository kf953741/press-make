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

## 3. Asset & Audio Polish
- Use `pressmake_library_search` before regenerating duplicates.
- When creating or refining sprites, run `pressmake_image_process` (`bg_remove`, `trim`, `resize`, `grid_split`) so art fits collision bounds with clean alpha edges.
- Generate crisp feedback audio (`pressmake_generate_audio`) for jump, collect, hit, win, and subtle looping BGM, wiring mute-safe playback triggered on first user gesture.

## 4. Visual Self-Inspection Before Finish
- Call `pressmake_playtest_candidate` before completing major changes. Inspect the returned rendered PNG screenshots directly for black screens, HUD clipping, overlapping text, unreadable contrast, or broken controls, and fix immediately in-turn.
