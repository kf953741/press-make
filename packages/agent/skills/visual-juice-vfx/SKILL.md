---
name: visual-juice-vfx
description: Event-driven visual polish, contact-driven VFX, squash-and-stretch, color hierarchy, and accessibility-safe motion feedback mapped per gameplay contact event.
---

# Visual Juice & Event-Driven Contact VFX

## Match Feedback to Each Gameplay Event (No Blanket Shake/Hitstop)
- **Ground Carving / Surface Slide (`ground_carve`)**: Emit continuous surface-matched spray (powder snow, sand roost, water wake) and persistent terrain trails proportional to `speed * carveIntensity`. Never use screen shake or hitstop during continuous skiing/gliding.
- **Boost / Kite Lift (`boost_ignite`, `boost_tick`)**: Pair dark-ink contrast halos with bright emissive cores so flames/plumes stay crisp even against bright sunlit sky or snow; ramp camera FOV smoothly instead of jarring jumps.
- **Landing Impact (`land`)**: Drive knee crouch compression (`landingCompression`), subtle camera dip spring, radial dust/snow burst ring, and low-frequency thump proportional to vertical impact velocity.
- **Heavy Combat Hit / Boss Takedown (`hazard_hit` in action/arena games)**: Reserve micro-hitstop (`25–55ms`) and damped micro-shake strictly for discrete combat impacts, never cozy/gliding loops.
- **Objective / Rescue (`objective_hit`, `rescue_complete`)**: Emit crisp celebratory burst rings, rising harmonic audio cue, and clear HUD delta feedback.

## Readability & Accessibility Discipline
- Maintain a 4-tier luminance/contrast hierarchy: (1) Hero & active equipment, (2) Interactive goals/allies, (3) Hazards & telegraphs, (4) Muted atmospheric background.
- Always honor `reducedMotion` / `reducedFlash` toggles: disable camera roll, FOV surge, and full-screen flashes when reduced motion is enabled.
- Honor the project's **Art Style Bible (`artDirection`)** palette across sky dome, terrain, VFX, and UI — keep gameplay lighting & saturation aligned with `title-backdrop.png` so hitting Start never drops into washed-out midday glare.
- Use surface-anchored high-contrast hazard signifiers (`createWhirlpoolVortex` dark spinning core + crisp white concentric foam rings; neon barrier sparks on guardrail contact) instead of faint smoky blurs, and prefer shader-feathered road underglow (`road.update(time, heroGlow)`) + layered additive `createNitroExhaustSystem` cones over flat rectangular glow cards.
