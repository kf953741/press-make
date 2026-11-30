---
name: roguelike-balance
description: Roguelike wave pacing, DPS/HP scaling curves, auto-shooter feel, upgrade synergies, magnet/XP economy, and run-scoped state isolation.
---

# Roguelike & Survivor Balance Craft

## Wave Pacing & Economy
- Structure runs into distinct 20-45 second intensity arcs: early warm-up (readable patterns), mid-run crowd escalation, and elite/boss climax with clear telegraph rings before attacks.
- Scale enemy HP and spawn cadence smoothly with wave/time curves (`1 + 0.18 * (wave - 1)`), avoiding sudden unavoidable walls or dead empty intervals.
- Keep XP gems / pickups crisp and magnetized when the player moves near them; trigger satisfying level-up / wave-clear choices offering 2-3 meaningfully distinct synergies (offense vs mobility vs survivability).

## State Isolation & Determinism (Press Make Hard Rules)
- **Never mutate base `src/config.json` tuning values** during in-run upgrades! Store temporary run bonuses (extra projectiles, magnet bonus, damage multiplier, speed buff) in ephemeral run state and reset them cleanly on `restart()`.
- Drive all enemy spawns, drops, and upgrade rolls from the seeded Mulberry32 PRNG so identical seeds produce reproducible opening runs.
- Keep zero-input opening survival safe for at least the first 45 ticks so automated differential playtests cleanly measure player movement divergence.
