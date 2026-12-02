---
name: 3d-asset-pipeline
description: Normalize, rig, light and verify 3D actors and props using grounded pivots, named sockets and GLB checks.
---

# 3D Scene, Lighting & Actor Normalization Pipeline

## 1. Never Drop Unrigged Statues as Hero Characters
- Verify humanoid motion with the authored bone contract, the engine's pose controls and inverse kinematics for grounded feet.
- After searching (`pressmake_library_search`) or generating a `.glb` (`pressmake_generate_3d_model`), ALWAYS run `pressmake_inspect_glb` and `pressmake_process_3d_actor` (`role: "humanoid_actor" | "vehicle_prop" | "environment_prop"`).
- `pressmake_process_3d_actor` normalizes metric height (default `1.75m` for humanoids), grounds the pivot (`minY = 0`), optionally synthesizes canonical humanoid skinning via local Blender 4.0+ (`--background --factory-startup --disable-autoexec`), and writes a validated `.actor.json` sidecar containing `boneMap`, `sockets`, `collider`, and `readyForAnimation`.
- If a humanoid GLB fails rigging (`readyForAnimation === false`), pair it with a verified articulated rig or substitute a rigged library actor and record its provenance.

## 2. Lighting, Atmosphere & Spatial Legibility
- Pair atmospheric lighting with the scene's mood and keep foreground silhouettes readable at both `1280x720` and `390x844`.
- Pair moving ground characters with persistent surface feedback so speed, slope carving and landings leave readable marks.
- Release owned meshes, materials and textures when tearing down the scene.

## 3. Offline Manifest & Blender Export Rules
- Place all `.glb`, `.actor.json`, textures, and audio under root `assets/` (served via `./assets/<path>`).
- Record every asset in `src/assets.manifest.json` with SHA-256 `adoptedHash` and valid `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`).
- Use `pressmake_blender_status` and `pressmake_blend_to_glb` whenever exporting `.blend` sources.
