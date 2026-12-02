---
name: game-playtest-qa
description: Verify the creator's intended player action in real desktop and touch runs and inspect the resulting frames.
---

# Playtest the requested game

Use pressmake_playtest_candidate on the candidate workspace. Use Godot's headless checks when relevant. Read the returned frame names, screenshots, failed assertions, console/page errors and gate reasons. The engineering score is diagnostic. Judge composition, legibility, theme and visible payoff from the playing and action frames. A static scene can be excellent; a book page turning and a vehicle drifting need different evidence. Inspect each viewport at its intended size. Give one concrete correction when a result is unclear and replay it after the edit.

For original games, design-constraints.json.experienceProbe describes the player's representative interaction on desktop and mobile. Verify actual native input, its meaningful state change at the same seed and tick against the idle run, and the frame that shows the result. The metric measures the game's state; return actual gameplay evidence for visual review. Follow movement, animation, contact, tuning and audio contracts specific to an explicitly chosen template or mechanic. Record only telemetry that the game implements.

The window.__PRESSMAKE__ snapshot phases are menu, playing, paused, upgrade, cleared and failed. Use numeric playerX and playerY in action mode. Generic-interactive supports domain metrics such as selectedRecord, balance, glaze or chord and meaningful recentEvents. Preserve deterministic reset, reachable start/restart controls, clean console and no horizontal overflow on desktop and touch. Keep mobile text and controls readable and usable.
