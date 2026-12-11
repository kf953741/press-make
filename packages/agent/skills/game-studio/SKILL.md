---
name: game-studio
description: Produce and review an original playable game — genre anchor, capability-first composition, ArtRecipe craft v1, 0-token live refinement, progression arc, and playtest QA.
---

# Making a game from a brief

Read stage context and `design-constraints.json`. Keep `creatorRequest`, locked rules, references, `customInstructions`, `artDirection`, and any approved `directorSpec`. Remixes may reuse template rules; originals define their own.

## 1. Genre anchor & progression arc (before code)
- `directorSpec.genreAnchor`: `firstGlance` (1 s read), `nativeFun` (genre verb loop), `outcome` (win payoff), `rejectedCliche` (what NOT to build), `signatureTwist`, `peakMoment`. Puzzle, rhythm, deduction, tactile craft, sim, sports, and builder games are first-class — never default to racing or a 30 s loop.
- `directorSpec.progressionArc`: `beats` (onboarding → escalation → twist → climax → resolution), `difficultyCurve`, `contentInventory` (real counts), `winLoseLoop`. Ship a complete small arc, not an endless loop.

## 2. Architecture-first composition
Compose capability packs as small deterministic modules with the active `ArtRecipe`, procedural materials, and event feedback. Any `while (accumulator >= FIXED_DT)` loop must use `@pressmake/game-sdk` `createFixedStepPresentation` (`lerpPresentationAngle`, `capture()`/step, `reset()` on spawn/restart, one `sample()`/frame for actor, rivals, camera & VFX) + continuous `renderTime += frameDt` for shake/ambient FX (never stepped `simTime` or variable-`dt` lerp on uninterpolated poses).

## 3. Visual reference → craft v1 → reversible `assetSlotId` stage slots
List visible assets in `directorSpec.assetPlan` (`id`, `role`, `kind`, `targetPath` under `assets/`, `fallback`):
1. **Authored v1 first**: Pair references with `ArtRecipe`, procedural materials/sky/audio, and locked colliders so v1 feels finished (no flat grayboxes).
2. **Async Hero production**: Check `pressmake_asset` (`action: "library_search"`) first; queue slow media (`generate_3d_model`, `music`, `waitSeconds: 0`), keep coding, and collect via `resume_media` (`waitSeconds: 0`) before playtesting.
3. **Reversible stage slots**: Record `provenance.source`, `provenance.license`, and SHA-256 `slots[].adoptedHash` in `src/assets.manifest.json`, binding each Hero/prop to a stable `assetSlotId` so swaps preserve colliders/feel; close every item at handoff.

## 4. Three-shot framing & 0-token real-time refinement
- Stage `opening` → `core_action` → `climax_result` shots in 16:9 desktop & 9:16 portrait HUD safe frames without clipping; light title over live scene, player-controlled gameplay.
- **Dual-Track In-Game UI**: Restrict minimal dark glass to frameless top numeric HUDs; build upgrade/blessing/shop/settlement cards & skill icons with world-material 9-slice frames (`generate_ui_skin`) and painted badge art (never Web SaaS rounded dark cards + wireframe SVGs).
- Declare `editableProps`, `tuningKeys`, `declaredParameters` (`applyPolicy: "live" | "next_restart"`), `assetSlotId` (matching `slots[].slotId`), and `RuntimeReplayBookmark`s (`initial`, `core_action`, `error_recovery`, `success`) for 0-token live tuning in small versioned modules.
- Wire every `src/config.json` slider live (`feel`, `difficulty`, `presentation`, `accessibility`); only creator-approved protections go in `lockedRules`.

## 5. Probes, QA & regression lock
1. `experienceProbe`: representative action from fresh play with real desktop + touch inputs and a persistent metric.
2. `directorSpec.verificationChecklist`: scope-specific failure modes (clipping, unreadable clue, goal counting, grounding, portrait crop).
3. `regressionProbes`: append once passing; never delete or edit a locked probe.

Run `pressmake_verify` with `action: "playtest_candidate"` on both viewports. Inspect real frames, fix the worst visible defect, and replay; scores never replace visual inspection.
