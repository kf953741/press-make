---
name: three-3d-creator
description: Edit Press Make Three.js 3D games cleanly while preserving deterministic fixed-step sim, Raycaster picking, MessageChannel live tuning, and playtest hooks.
---

# Press Make Three.js 3D Creator Skill

1. Keep gameplay physics and state deterministic inside `src/game/sim.ts` so `seed` and `startSceneId` always replay identically.
2. Keep Three.js WebGL scene construction, lighting, materials, textures, and `THREE.Raycaster` object projection inside `src/game/threeScene.ts`.
3. Always preserve the Canvas2D perspective fallback renderer in `src/game/threeScene.ts` so headless CI and low-GPU environments still render cleanly without throwing.
4. Keep `src/config.json`, `src/assets.manifest.json`, and `design-constraints.json` schema-valid.
5. Never import `node:*` modules or third-party packages other than `three` (relative `./` imports only).
6. Keep `window.__PRESSMAKE__` and `initDormantPreviewBridge` intact so automated Playtest gates, live sliders, and 3D click-to-select work on every revision.
