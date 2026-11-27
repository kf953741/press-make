---
name: phaser-2d-game
description: Build and evolve deterministic, juicy Phaser 3 2D browser games inside Press Make with versioned design constraints, stable object IDs, hot-tunable config.json, and clean restart invariants.
---

# Press Make Phaser 2D Skill

## Architectural Invariants
1. **Read `design-constraints.json` before editing**: Preserve every entry in `lockedRules[]`, the palette, readability hierarchy, and UI safe zones unless the user explicitly asks to change them.
2. **Keep fixed-timestep simulation (`src/game/sim.ts`) separate from Phaser rendering (`src/game/phaserScene.ts`)**:
   - All movement, collisions, scoring, upgrades, and timers step at fixed `1/60s` using seeded `mulberry32(seed)`.
   - Gameplay events (`objective_hit`, `boost`, `near_miss`, `upgrade_selected`, `hazard_hit`, `run_clear`, `run_fail`) drive particles, camera feedback, and Web Audio cues independently.
3. **Data-driven levels & stable IDs (`src/levels/*.json`)**:
   - Preserve existing `sceneId` and `objectId` strings when modifying routes, rings, or hazards so object selection and same-scene A/B playtests remain valid.
4. **Hot-tunable parameters (`src/config.json`)**:
   - Keep `specs[]` and `values` strictly synchronized and within `[min, max]`.
5. **Clean restart & responsive UI**:
   - Restart MUST reset health, score, rings, upgrades, timers, and player position cleanly.
   - Keep HUD compact in top corners; never allow horizontal overflow at `390x844` mobile or `1280x720` desktop.
   - Maintain `window.__PRESSMAKE__` diagnostic hook cleanly without making normal gameplay depend on it.
