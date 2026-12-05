---
name: game-juice-tuning
description: Game feel, juice, hitstop, micro screen shake, particle bursts, audio cues, and live config.json slider design for Press Make games.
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
- Use one tier table in code (`@pressmake/game-sdk` `FEEL_PRESETS` in 2D; `addTrauma` on 3C cameras in 3D) so VFX, camera, audio and hit-stop all read the same numbers.
- Never stack shake above 1.0 trauma; keep HUD and UI outside the shaken camera.
- Reduced motion: shake ×0.25, no full-screen flashes, keep hit-stop (it aids readability).

## 2. Motion feel
- Acceleration curves, not constant velocity: reach top speed in 0.08–0.2 s, brake in ~60% of that.
- Anticipation (2–4 frames wind-up) → action → follow-through (overshoot 5–10%, settle 120–200 ms).
- Platformers: coyote time 80–120 ms, jump buffer 100–150 ms, variable jump height (cut velocity ×0.5 on release).
- Selective hit-stop: freeze attacker + victim, keep camera/UI/particles running; replay buffered inputs on the resume frame.

## 3. Audio cues
- Every feedback event gets a sound: generate with `pressmake_generate_sfx` / `pressmake_generate_music` / `pressmake_generate_audio` or use procedural `playSynthCue` fallbacks (if a slow AI track returns `outcome: "pending"`, wire the procedural fallback and collect via `resume_media` before final verify); vary pitch ±4–8% and volume ±2 dB per play to avoid machine-gun repetition.
- Route through buses (music / sfx / ui) with a master compressor; duck music per the tier table.
- Unlock audio on first input and expose a mute toggle.

## 4. Live `src/config.json` sliders
- Expose the feel levers (`specs[]` + `values{}`): movement speed, turn rate, gravity/jump impulse, boost multiplier, hazard density, shake intensity, hit-stop scale, particle density.
- Every key in `values` declared in `specs[]` with valid `min < max`, clean `step`, values on the step grid; domain-specific labels.
- Wire updates straight into the running sim/renderer so the Tuning panel changes the live game with zero reload; use `pressmake_update_tuning_config` for agent-side changes.

## 5. Verify
Replay the representative action on desktop and 9:16: the hit reads (freeze + flash + particles + sound land on the same frame), the HUD stays steady, and nothing jitters at rest.
