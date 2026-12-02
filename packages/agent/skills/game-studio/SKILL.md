---
name: game-studio
description: Produce and review an original playable scene from the creator's brief across Phaser, Three.js and Godot.
---

# Making a game from a brief

Read the current stage context and design-constraints.json. Keep the creator's original request, locked rules, chosen references, customInstructions and artDirection. A named template remix can reuse its existing rules. For an original, choose the smallest complete loop that delivers the requested fantasy and give it an ending or payoff. Record the key choice, its consequence and a signatureMoment in the project's design.

## Art at the player camera

Design the frame the player spends time in. Pick the focal object or text, framing, materials or mark-making, palette, scale and hierarchy around the actual decision. Check what remains legible at phone size. A deduction game may need readable typesetting, related records and a convincing reveal. A craft game may need a tool that deforms a persistent material. A rhythm game needs readable anticipation and reliable timing. Choose the appropriate method or implement a new one locally. These examples do not prescribe a look or a mechanic.

Prioritize assets seen while playing. Search the project or available library for suitable assets. When connected, use the image or 3D tools for distinctive assets the brief needs. Set slotId for an existing image slot or assetKind for a new one (background, sprite, spritesheet or poster). Pass selected asset references consistently, differentiate interactive elements from scenery, and inspect the asset after placement. With procedural art, invest in silhouette, material, composition and interaction-specific animation. Keep static media under assets/ and register accurate source, license and hash in src/assets.manifest.json. Normalize scale/pivot/rig for models that actually need it. Give important actions an identifiable response; use sound, motion and effects that fit the game.

## Play the representative action

Implement a short vertical slice at the target camera and screen sizes. Preserve the engine's launch, configuration, input, restart, fixed-step and snapshot contracts. Expose the actual decisions in game metrics. Choose useful tuning controls for this game. Write the representative gesture or sequence and its visible consequence in design-constraints.json.experienceProbe. The system prompt specifies its data format. Make it reproducible from a fresh playing state on desktop and touch.

Run pressmake_playtest_candidate and inspect both the playing frame and the action result at each viewport. Compare those pixels with the brief: what draws the eye first, what can the player understand and do, and what reads differently after the action? If a focal object is a placeholder, a clue is illegible, or the promised outcome disappears, change that part of the actual scene and replay it. Report observed evidence and any remaining shortfall. The automated score measures engineering properties; aesthetic preference is a separate judgment.
