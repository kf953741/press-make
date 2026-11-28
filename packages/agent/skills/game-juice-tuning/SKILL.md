---
name: game-juice-tuning
description: Game feel, juice, hitstop, micro screen shake, particle bursts, audio cues, and live config.json slider design for Press Make games.
---

# Game Juice & Live Feel Tuning

## Tactile Feedback Checklist
- **Anticipation & Follow-Through**: Give player movement snappy acceleration, slight tilt/squash-stretch on turn/jump/boost, and responsive braking rather than robotic constant velocity.
- **Impact Feedback**: Pair collisions, pickups, boosts, and scoring with brief hitstop (`25-60ms`), subtle camera shake (damped decay, capped amplitude so HUD stays calm), radial particle bursts, and floating score popups.
- **Audio Cues**: Use `pressmake_generate_audio` to synthesize crisp WAV feedback (`coin`, `jump`, `powerup`, `hit`, `explosion`, `win`) and trigger them with subtle pitch variation on gameplay events.

## Designing Live `src/config.json` Sliders
- Expose the core "feel" levers in `src/config.json` (`specs[]` + `values{}`): movement speed, turn/steering rate, gravity/jump impulse, boost multiplier, hazard density, camera shake intensity, or lighting warmth.
- Ensure every key in `values` is declared in `specs[]` with valid `min < max`, clean `step`, and values lying on the step grid.
- Wire live config updates directly into the running simulation/renderer via the preview bridge so dragging any slider in Press Make's right-hand Tuning panel updates the live game immediately with zero reload!
