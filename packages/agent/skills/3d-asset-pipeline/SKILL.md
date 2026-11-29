---
name: 3d-asset-pipeline
description: 3D scene composition, GLB/glTF asset budget, lighting & materials, Three.js Raycaster picking, and Canvas2D/SwiftShader resilience for Three.js 3D and Godot 3D projects.
---

# 3D Scene, Lighting & Asset Pipeline

## Lighting, Materials & Readability
- Use a structured 3-point or hemisphere + directional sun + rim light setup so silhouettes read crisply at both `1280x720` and `390x844` without washed-out flats or pitch-black shadows.
- Add atmospheric depth (subtle distance fog, ground/water reference grid or horizon gradient, contact shadow under the player) so 3D spatial depth and speed are immediately legible.
- Keep procedural meshes and `.glb` models lightweight with clean material roughness/metalness contrast and properly disposed geometries/textures on restart/teardown.

## Three.js Runtime & Preview Contract
- Only import `three` and `three/addons/*` (no external CDN fetches or `node:*` imports; runtime is strictly offline!).
- Keep deterministic fixed-step simulation separated in `src/sim.ts`.
- Tag interactive/editable meshes with semantic `userData.pressmakeObjectId` and `userData.pressmakeLabel` so Press Make's 3D Raycaster object picker lets creators click any object on stage to tune or modify it!
- Place all static textures, title posters, audio, and `.glb` models in root `assets/` (served at `./assets/<filename>`). When `image_gen__imagegen` is available on a new 3D game, generate a cohesive key-art backdrop (`assets/title-backdrop.png`, registered as `kind: "poster"` in `src/assets.manifest.json`) for the entry screen and optional decals/banner textures to elevate visual polish beyond bare geometry.
- Maintain clean renderer fallback behavior when WebGL is software-rendered or unavailable so the game boots cleanly without unhandled WebGL exceptions.

## Blender & GLB 3D Asset Verification
- Before integrating any `.glb` model, run `pressmake_inspect_glb` to confirm `selfContained: true`, check bounding-box scale (`bounds.size`), and keep per-asset triangle budgets WebGL-friendly (prefer `< 30,000` triangles for interactive heroes/props on mobile).
- When working with `.blend` source assets and local Blender 4.0+ is installed (`pressmake_blender_status`), use `pressmake_blend_to_glb` to export self-contained `.glb` assets safely with `--disable-autoexec` and automatic post-export glTF 2.0 validation.
