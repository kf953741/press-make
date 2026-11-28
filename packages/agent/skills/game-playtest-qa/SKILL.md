---
name: game-playtest-qa
description: In-turn visual & gameplay verification methodology using pressmake_playtest_candidate and deterministic restart/input assertions.
---

# Game Playtest & Visual QA Standards

## Pre-Delivery Verification Loop
1. After implementing gameplay, UI, or art changes, call `pressmake_playtest_candidate` (and for Godot 4 projects, also run `godot_run_headless` first to catch GDScript parse/script errors in <2s!).
2. Carefully inspect BOTH:
   - Structured output: `promotable`, `passedCount / totalCount`, `failedAssertions`, `consoleErrors`.
   - Returned rendered PNG screenshots: verify non-blank rendering, clear subject contrast, readable HUD, no overlapping overlays, and clean framing on both `1280x720` desktop and `390x844` mobile!
3. If ANY assertion fails or visual flaw appears, diagnose and fix it immediately in the same turn, then re-run `pressmake_playtest_candidate` to confirm green!

## Non-Negotiable Playtest Invariants
- **Zero Console/Page Errors**: Zero uncaught exceptions, zero WebGL/shader compilation errors, zero broken asset 404s, zero external network requests.
- **Real Input Differential**: Holding movement/action controls must produce measurable player state delta vs an idle control run at the exact same simulation tick and seed! Never auto-accelerate the player identically regardless of input.
- **Deterministic Clean Restart**: Calling `restart()` must reset score, player position/velocity, timers, spawns, and RNG seed cleanly with zero leaked timers, listeners, or zombie entities.
- **Zero Horizontal Overflow**: `scrollWidth <= clientWidth` across both desktop (`1280x720`) and mobile (`390x844`).
