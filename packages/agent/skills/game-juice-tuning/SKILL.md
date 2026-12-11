---
name: game-juice-tuning
description: Game feel, juice, hitstop, micro screen shake, particle bursts, zero-network procedural semantic audio cues, 0-token live config/parameter sliders, and ReplayBookmark feel verification.
---

# Game Juice & Live Feel Tuning

## 1. Pick a feel tier per event (quantified)
| Parameter | Light (pickup, UI, chip hit) | Medium (standard hit, land, dash) | Heavy (finisher, boss, explosion) |
|---|---|---|---|
| Screen-shake trauma (0..1, offset = trauma²) | 0.12–0.2 | 0.3–0.45 | 0.6–0.75 |
| Max shake offset (px at 720p) / angle | 3 px / 0.5° | 8 px / 1.5° | 16 px / 3° |
| Shake decay | 1.8 /s | 1.4 /s | 1.0 /s |
| Hit-stop (freeze combatants only) | 45–60 ms | 70–90 ms | 100–120 ms |
| Input buffer during/after stop | 100 ms | 120 ms | 150 ms |
| Particles per burst | 6–10 | 12–16 | 20–24 |
| Squash/stretch peak | 0.92 / 1.08 | 0.85 / 1.15 | 0.75 / 1.25 |
| Hit flash (white/tint) | 40 ms | 60 ms | 90 ms |
| Music duck | 0 dB | -3 dB, 0.15 s hold | -6 to -9 dB, 0.3 s hold, 0.6 s release |
- Share one tier table (`@pressmake/game-sdk` `FEEL_PRESETS` in 2D; craft juice/camera trauma in 3D) so VFX, camera, audio and hit-stop read the same values. Cap trauma at 1.0; keep HUD outside shaken cameras.
- Reduced motion: limit 2D shake and suppress full-screen flashes. For works using a local craft suite, call `setReducedMotion(true)` to disable camera shake while preserving hit-stop.

## 2. Motion feel
- Acceleration curves (top speed in 0.08–0.2 s, brake ~60% of that); anticipation (2–4 frames) → action → follow-through (5–10% overshoot, 120–200 ms settle).
- Platformers: coyote time 80–120 ms, jump buffer 100–150 ms, variable jump height (cut velocity ×0.5 on release).
- In 2D, use `HitStopController` to freeze combatants and buffer inputs. With a craft juice controller, read `consumeFrameDt(dt)` and use `simDt` for simulation and `vfxDt` for camera/particles.
- **120 Hz fixed-step smoothness**: Any `while (accumulator >= FIXED_DT)` loop must interpolate actor, rivals, camera, and VFX via one `createFixedStepPresentation` `sample()` (`lerpPresentationAngle` for angles, `capture()` per step, `reset()` on spawn/restart) and use continuous `renderTime += frameDt` for shake/ripples—never stepped `simTime` or variable-`dt` lerp chasing uninterpolated positions.

## 3. Zero-network procedural audio cues & custom SFX
- Start with offline procedural synthesis (`drift_start`, `boost_burst`, `collision_thud`, `clay_sculpt_tick`, `gear_lock_click`, `puzzle_solve_chime`, `error_jam_buzz`) + pooled particles, trauma shake, selective hit-stop, and strict AudioNode `dispose()`.
- Layer custom audio with `pressmake_audio` (`sfx | music | procedural`, collect via `resume_media` before final verify); vary pitch ±4–8% and volume ±2 dB. Route `music`/`sfx`/`ui` buses to a master compressor; unlock on first input and expose mute.

## 4. 0-token live sliders & `ReplayBookmark` A/B checks
- Expose feel levers in `src/config.json` (`specs[]` + `values{}`) and declared module parameters / entity `editableProps` + `tuningKeys` (`applyPolicy: "live"` or `"next_restart"`): speed, turn rate, gravity/jump, boost, hazards, shake, hit-stop, particle density.
- Keep `values` on the step grid (`min < max`) and wire live with zero reload (`pressmake_tuning` `{ patch }`).
- With `RuntimeSession`, capture `RuntimeReplayBookmark`s (`initial`, `core_action`, `error_recovery`, `success`) via `session.createBookmark`, replay via `session.replayFromBookmark`, and verify rendered frames.

## 5. Verify
Replay the representative action on desktop and 9:16: freeze + flash + particles + sound land on the same frame, HUD stays steady, nothing jitters at rest.
