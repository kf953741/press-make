---
name: visual-juice-vfx
description: Design and verify event-driven game feedback through surface effects, animation, camera, sound, and HUD cues with reduced-motion support.
---

# Visual Juice & Event-Driven Contact VFX

## Drive feedback from gameplay contacts

Emit each meaningful contact once from the simulation and let presentation systems consume it. The fixed-step tick, position, normal, velocity, and intensity give effects and audio the information they need to synchronize and replay.

```ts
const landingContact = {
  kind: "land",
  tick: 240,
  position: [14, 0, -8],
  normal: [0, 1, 0],
  velocity: [6, -4.5, 0],
  speed: 7.5,
  surface: "snow",
  intensity: 0.6,
} as const;
```

- **Carving or sliding** leaves a surface-aligned trail and produces spray and sound proportional to speed and slip. Let continuous effects decay when contact ends.
- **Boosting** adds a short ignition cue and a speed-dependent trail. Leave the target and the path ahead visible throughout the action.
- **Landing** drives pose compression, a brief surface burst, and a low-frequency impact scaled to vertical impact speed.
- **Heavy hits** can use a brief pause and a damped camera impulse when the cue helps the player read the outcome.
- **Goals and rescues** use a clear HUD change, a local burst, and a distinct audio cue.

Reuse bounded pools for particles and trails. Reset their state on restart and detach subscriptions when a scene ends.

## Inspect the action frame

Run `pressmake_playtest_candidate` and compare the before and after frames at desktop and portrait sizes. Check the subject silhouette, the active goal, hazard telegraphs, and the sightline through the center of the screen. Adjust placement, timing, and size until effects read at the gameplay camera. Keep background and effect contrast subordinate to interactive objects.

Match effects to the project's `artDirection` palette. Honor reduced-motion settings by removing camera roll, rapid field-of-view changes, motion blur, and screen shake. Honor reduced-flash settings and preserve essential feedback through color, shape, position, and sound.
