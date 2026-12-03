---
name: game-studio
description: Produce and review an original playable scene from the creator's brief in the project's engine.
---

# Making a game from a brief

Read the current stage context and `design-constraints.json`. Keep the creator's original request, locked rules, chosen references, `customInstructions`, `artDirection`, and any approved `directorSpec`. A named template remix can reuse its existing rules. For an original game, choose the smallest complete loop that delivers the requested fantasy and give it an ending or payoff. Record the key choice, its consequence, and a `signatureMoment` in `design-constraints.json`.

## Opening Shot & Live Attract Menu

Design the first 2 seconds intentionally: compose a readable foreground hero, a moving mid-ground landmark, and a far horizon silhouette that hold together on both desktop and 9:16 mobile portrait. Float a crisp lightweight title and start button over a live moving attract-mode scene rather than burying a frozen model under a heavy dark scrim. Keep post-Start gameplay strictly player-controlled with zero auto-driving.

## Concrete Sensory Anchors & Back/Shoulder Detail Priority

Design the frame the player spends time in. Replace vague adjectives with concrete sensory anchors: a specific sky/key/shadow palette triad, recognizable landmarks, and continuous ambient life (clouds, crowds, birds, banners, water shimmer, beacons). Spend modeling, silhouette, and secondary-motion budget where the player's camera actually looks—for third-person games, prioritize the hero's back, shoulders, tail, backpack, and scarf/cloak inertia; for first-person or tabletop games, prioritize foreground hands, instruments, or focal tokens. Give rivals, hazards, and interactive objects unmistakable silhouettes instead of generic blobs.

Check what remains legible at phone size. A deduction game needs readable typesetting, linked clues, and a convincing reveal; a craft game needs a tool that deforms a persistent material; a rhythm game needs readable anticipation and reliable timing. Choose the fitting method or build a focused local module rather than forcing stock templates.

Prioritize assets seen while playing. Search the project or available library (`pressmake_library_search`) for suitable assets. When connected, use the image or 3D tools for distinctive assets the brief needs. Set `slotId` for an existing image slot or `assetKind` for a new one (`background`, `sprite`, `spritesheet`, or `poster`). Pass selected asset references consistently, differentiate interactive elements from scenery, and inspect each asset after placement. With procedural art, invest in silhouette, material, composition, and interaction-specific animation. Keep static media under `assets/` and register accurate provenance, license, and SHA-256 hash in `src/assets.manifest.json`. Normalize scale, pivot, and rig for models that need it.

## Contract-First Modularity & Single-Table Physics+Feedback Coupling

Lock coordinate conventions, state transitions, and event schemas up front so simulation stays cleanly decoupled from presentation and rendering. Drive physics response, surface friction/grip, VFX/dust particles, camera kick, audio cues, and HUD indicators from one shared surface/tuning parameter table and single-source gameplay events. Expose meaningful, domain-specific tuning sliders in `src/config.json` and wire every slider directly into the live loop.

## Play the Representative Action & Game-Specific Failure-Mode QA

Implement a short vertical slice at target desktop and portrait screen sizes. Preserve the engine's launch, configuration, input, restart, fixed-step, and `window.__PRESSMAKE__` snapshot contracts, exposing real player decisions in `metrics`. Record:

1. `design-constraints.json.experienceProbe`: the representative gesture or sequence and its visible consequence, reproducible from a fresh playing state on desktop and touch.
2. `design-constraints.json.directorSpec.verificationChecklist`: 5–8 concrete failure-mode QA checks specific to this game (e.g., silhouette clipping, tunnel/arch clearance, lap/goal counting, foot grounding, rival silhouette readability, mobile portrait opening crop).

Run `pressmake_playtest_candidate` and inspect both the playing frame and the action result at desktop and mobile viewports against every item in `directorSpec.verificationChecklist` and the creator brief: what draws the eye first, what can the player understand and do, and what reads differently after the action? If a focal object is a placeholder, a clue is illegible, or a promised outcome disappears, fix the actual playable scene and replay it. Report observed evidence and any remaining shortfall; automated engineering scores never replace visual inspection.
