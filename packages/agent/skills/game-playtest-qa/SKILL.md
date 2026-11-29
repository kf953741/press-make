---
name: game-playtest-qa
description: In-turn visual & gameplay verification methodology using pressmake_playtest_candidate and deterministic restart/input assertions.
---

# Game Playtest & Visual QA Standards

## Pre-Delivery Verification Loop
1. After implementing gameplay, UI, or art changes, call `pressmake_playtest_candidate` (and for Godot 4 projects, also run `godot_run_headless` first to catch GDScript parse/script errors in <2s!). Do NOT launch a separate external Playwright browser when `pressmake_playtest_candidate` already tests both desktop and mobile viewports.
2. Carefully inspect BOTH:
   - Structured output: `promotable`, `passedCount / totalCount`, `gateReasons`, `pageErrors`, `consoleErrors`, `failedAssertions`.
   - Returned rendered screenshots: verify non-blank rendering, clear subject contrast, readable HUD, no overlapping overlays, and clean framing on both `1280x720` desktop and `390x844` mobile!
3. If ANY assertion fails or `promotable` is `false`, read `gateReasons` + `pageErrors` + `failedAssertions` directly, fix the root cause in-turn, and re-run `pressmake_playtest_candidate` (typically 1-3 total runs per turn).

## Authoritative `window.__PRESSMAKE__` Contract & Non-Negotiable Invariants
- **Strict `phase` Enum**: `getSnapshot().phase` MUST strictly be one of `"menu" | "playing" | "paused" | "victory" | "gameover"` (NEVER invent custom values like `"ready"` or `"title"` — the entry screen MUST report `"menu"`!).
- **Strict Movement Telemetry**: `getSnapshot().metrics` MUST include finite numeric `playerX` and `playerY` (for 3D games, map horizontal plane coordinates e.g. `playerX: car.x`, `playerY: car.z`) so real input differential checks detect movement cleanly.
- **Zero Console/Page Errors**: Zero uncaught exceptions (guard `setPointerCapture` safely for synthetic/unregistered pointer IDs!), zero WebGL/shader compilation errors, zero broken asset 404s (keep static files in root `assets/`), zero external network requests.
- **Real Input Differential**: Holding movement/action controls must produce measurable player state delta vs an idle control run at the exact same simulation tick and seed! Never auto-accelerate the player identically regardless of input.
- **Deterministic Clean Restart**: Calling `restart()` must reset score, player position/velocity, timers, spawns, and RNG seed cleanly with zero leaked timers, listeners, or zombie entities.
- **Zero Horizontal Overflow**: `scrollWidth <= clientWidth` across both desktop (`1280x720`) and mobile (`390x844`).
