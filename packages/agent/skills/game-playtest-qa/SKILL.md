---
name: game-playtest-qa
description: Verify player actions, deep gameplay loops, upgrades, win/fail screens, and desktop/touch frames.
---

# Playtest & Deep-Play QA

## Choosing the Right Tool
- **`pressmake_verify` with `action: "playtest_candidate"`**: Authoritative promotion gate. Run `viewports: ["desktop"]` during quick edit iterations, then one final `["desktop", "mobile"]` run with untouched files so promotion reuses verified evidence.
- **`pressmake_verify` with `action: "play_session"`** and a `sessionAction` for the stateful Chromium loop (`open` -> `act` -> `inspect` -> `capture` -> `close`). On the legacy surface use its dedicated Play Session tool with the lifecycle command in `action`. Use the session for mid/late gameplay, including wave/level 2+, upgrade/shop modals, boss phases, win/fail/restart screens, viewport toggles, burst frame motion checks, or optional `window.__PRESSMAKE__.debug` (`reset`, `setSeed`, `step`, `warp`) hooks.
- **`pressmake_verify` with `action: "simulate"`** for multi-seed deterministic comparisons (`reference` vs `weak` vs `idle`) for balance and solvability.

## Deep-Play Session Protocol
1. `open` on `desktop` or `mobile` (returns `sessionId`, `snapshot`, `interactiveElements`).
2. Send the real inputs for each verified milestone as one `act` batch (`click` by selector/label/normalized `[0,1]` coords, `key` with `holdMs <= 4000`, `drag`, `wait <= 5000`, `viewport`, or `debug`). Check `actionResults` and the returned snapshot before deciding what to do next. Use targeted seeded state and self-tests for distinct late-game outcomes that would otherwise require repeating the same controls. Verify representative desktop and touch controls through real input.
3. `inspect` DOM `interactiveElements`, `uiLayoutAudit` (overflow/touch target size/clipping/overlap), `uiCraftAudit` (`IN_GAME_SAAS_CARD_SLOP`, emoji/chrome redlines), `sceneAudit` (3D lighting/framing/occlusion), `hostAudio`, and `consoleErrors`/`pageErrors`.
4. `capture` (`burstCount: 1..4`, `intervalMs: 100..1500`) to inspect actual rendered frames and `motionDeltas`.
5. Always `close` the session when finished.

## Visual & Contract Standards
- Judge composition, hero silhouette, legibility, visible payoff, and mobile reachability from real rendered frames across `opening`, `core_action`, and `climax_result` shots—never rely on numeric scores alone.
- **SaaS Template Vibe Veto (One-Strike Reject)**: Whenever inspecting upgrade, blessing, shop, reward, chapter, or settlement screens via `play_session` (`inspect` + `capture`), check for `IN_GAME_SAAS_CARD_SLOP` and judge screenshots directly: if in-game cards look at first glance like a Web SaaS dashboard/pricing list (dark rounded translucent boxes + `1px` faint white border + gray square monochrome wireframe SVG icon + white title/gray subtitle), immediately reject and rebuild with world-matched 9-slice frames (`generate_ui_skin`) and painted `<img>`/sprite skill badges.
- When the game uses `RuntimeSession`, confirm fixed `RuntimeReplayBookmark`s (`initial`, `core_action`, `success`) replay deterministically and that live `editableProps` / `tuningKeys` / `assetSlotId` edits stay intact without breaking colliders or feel.
- Keep `window.__PRESSMAKE__` snapshot phases (`menu`, `playing`, `paused`, `upgrade`, `cleared`, `failed`), deterministic seed/restart, clean console, zero horizontal overflow, and post-input audio unlock intact. Fix the highest-impact defect and replay.
- Ensure 120 Hz smoothness: any `while (accumulator >= FIXED_DT)` loop must interpolate actor, rivals, camera, and VFX from one `createFixedStepPresentation` `sample()` (with `capture()` per step and `reset()` on spawn/restart), and drive shake/ambient FX with continuous `renderTime += frameDt` rather than stepped `simTime`.
- For pointer-locked games, expose the real pause-overlay restart button with `data-pm-action="restart"` and keep it reachable when the browser releases the pointer.
- Use the host playtest tool to validate and build the candidate. Shell Node versions differ and can reject TypeScript loader flags or TypeScript-only syntax before the game runs.
