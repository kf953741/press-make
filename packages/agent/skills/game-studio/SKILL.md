---
name: game-studio
description: Produce and review an original playable game from the creator's brief — genre anchor, progression arc, asset plan, opening shot, contract-first coupling, experience/regression probes and failure-mode QA.
---

# Making a game from a brief

Read the stage context and `design-constraints.json`. Keep `creatorRequest`, locked rules, references, `customInstructions`, `artDirection` and any approved `directorSpec`. A named template remix may reuse its rules; an original game gets its own.

## 1. Genre anchor (decide before code)
Fill `directorSpec.genreAnchor`: `firstGlance` (what a viewer recognizes in 1 s), `nativeFun` (the verb loop players of this genre expect), `outcome` (win/finish payoff), `rejectedCliche` (the stock version you will NOT build), `signatureTwist` (one mechanic only this game has), `peakMoment` (the screenshot moment). Puzzle, rhythm, deduction, sim, sports and builder games are first-class — never default to racing or a 30-second arcade loop.

## 2. Progression arc
Fill `directorSpec.progressionArc`: `beats` (onboarding → escalation → twist → climax → resolution), `difficultyCurve` (what scales and by how much), `contentInventory` (levels, enemies, cards, rooms — real counts), `winLoseLoop` (fail state, retry cost, what persists). Ship a complete arc at small scale rather than an endless loop.

## 3. Asset plan
List visible assets in `directorSpec.assetPlan` (`id`, `role`, `kind`, `targetPath` under `assets/`, `fallback`). Produce gameplay-visible assets first; search `pressmake_library_search` before generating; when queuing slow media (`generate_3d_model`, `music`, or batched `waitSeconds: 0` images/audio), keep coding independent gameplay and fallbacks immediately, then collect pending receipts via `resume_media` (`waitSeconds: 0`) before loading and before `pressmake_playtest_candidate`; record provenance, license and SHA-256 in `src/assets.manifest.json`; close every item (produced, reused, or explicit procedural fallback, reporting any still-pending receipt accurately at handoff).

## 4. Opening shot & sensory anchors
First 2 seconds: frame a readable focal subject on desktop and 9:16. Use a moving landmark and distant silhouette where an open world benefits from depth. For fixed-camera play, frame the object being manipulated and the cues the player uses. Lightweight title over the live scene; gameplay strictly player-controlled. Specify the palette, lighting and detail visible from the actual player camera. Distinct silhouettes for rivals, hazards and interactables.

## 5. Contract-first coupling
Agree on coordinates, state transitions and event schemas up front. Document these implementation decisions in `coreLoop`, `keyChoices` or code comments. Only creator-approved protections belong in `lockedRules`. One shared tuning table drives physics, VFX, camera kick, audio and HUD from single-source events. Each `src/config.json` slider is wired live and uses `feel`, `difficulty`, `presentation` or `accessibility` as its category.

## 6. Probes, QA and regression lock
1. `experienceProbe`: the representative action from a fresh playing state with real desktop and touch inputs plus a persistent metric.
2. `directorSpec.verificationChecklist`: failure modes specific to the current scope (clipping, unreadable clue, goal counting, foot grounding, portrait crop…). Honor an approved checklist.
3. `regressionProbes`: once a probe passes, append it. Never delete or edit a locked probe — the host rejects silent removal. Add new probes for new mechanics.

Run `pressmake_playtest_candidate` on both viewports. Check every checklist item: what draws the eye, what the player can understand and do, what changed after the action. Fix the most damaging visible defect in the real scene and replay. Report observed evidence and remaining shortfall; engineering scores never replace visual inspection.
