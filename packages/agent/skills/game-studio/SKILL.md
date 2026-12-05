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
Prefer verified capability packs, `ArtRecipe` visual families (`sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`), zero-network local procedural craft (seeded micro-grain materials, 3-shot camera staging, procedural Web Audio/particles/hitstop), and small controlled `BehaviorModule`s (`init`/`step`/`snapshot`/`restore`/`migrate`/`present`) over hand-writing brittle boilerplate.

## 3. Visual reference → craft v1 → reversible `assetSlotId` stage slots
List visible assets in `directorSpec.assetPlan` (`id`, `role`, `kind`, `targetPath` under `assets/`, `fallback`):
1. **Authored playable v1 first**: Pair visual references with an `ArtRecipe`, procedural craft materials/sky/audio, and locked colliders so v1 feels finished immediately (no flat grayboxes).
2. **Async Hero production**: Search `pressmake_library_search` before generating; queue slow media (`pressmake_generate_3d_model`, `pressmake_generate_music`, or `waitSeconds: 0` batches), keep coding rules immediately, then collect via `resume_media` (`waitSeconds: 0`) before loading and playtesting.
3. **Reversible stage slots**: Record valid `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`), license, and SHA-256 in `src/assets.manifest.json`, binding every Hero/prop to a stable `assetSlotId` so swapping or undoing art preserves colliders, sockets, and feel. Close every item accurately at handoff.

## 4. Three-shot framing & 0-token real-time refinement
- Stage `opening` → `core_action` → `climax_result` shots with 16:9 desktop and 9:16 portrait HUD safe frames so focal subjects and distinct silhouettes stay unclipped. Lightweight title over live scene; gameplay strictly player-controlled.
- Agree on coordinates, state transitions, and single-source events up front. Declare `editableProps`, `tuningKeys`, `declaredParameters` (`applyPolicy: "live" | "next_restart"`), `assetSlotId`, and fixed `ReplayBookmark`s (`initial`, `core_action`, `error_recovery`, `success`) so creators tune visuals, camera, layout, and feel live at 0 tokens while code edits stay inside small hot-swappable `BehaviorModule`s (`migrate()`).
- Wire every `src/config.json` slider live (`feel`, `difficulty`, `presentation`, `accessibility`); only creator-approved protections go in `lockedRules`.

## 5. Probes, QA & regression lock
1. `experienceProbe`: representative action from fresh play with real desktop + touch inputs and a persistent metric.
2. `directorSpec.verificationChecklist`: scope-specific failure modes (clipping, unreadable clue, goal counting, grounding, portrait crop).
3. `regressionProbes`: append once passing; never delete or edit a locked probe.

Run `pressmake_playtest_candidate` on both viewports. Inspect real frames, fix the worst visible defect, and replay; scores never replace visual inspection.
