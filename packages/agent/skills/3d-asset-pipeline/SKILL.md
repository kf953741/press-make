---
name: 3d-asset-pipeline
description: End-to-end 3D actor & prop normalization, canonical 36-bone humanoid auto-rigging, grounded pivot & socket contracts, PBR/stylized lighting, and GLB verification for Three.js 3D and Godot 4 projects.
---

# 3D Scene, Lighting & Actor Normalization Pipeline

## 1. Never Drop Unrigged Statues as Hero Characters
- Generating a pretty `.glb` only solves silhouette; natural motion comes from **canonical bone contracts + runtime pose/IK (`createHumanoidPoseController` + `enforceFootLock`)**.
- After searching (`pressmake_library_search`) or generating a `.glb` (`pressmake_generate_3d_model`), ALWAYS run `pressmake_inspect_glb` and `pressmake_process_3d_actor` (`role: "humanoid_actor" | "vehicle_prop" | "environment_prop"`).
- `pressmake_process_3d_actor` normalizes metric height (default `1.75m` for humanoids), grounds the pivot (`minY = 0`), optionally synthesizes canonical humanoid skinning via local Blender 4.0+ (`--background --factory-startup --disable-autoexec`), and writes a validated `.actor.json` sidecar containing `boneMap`, `sockets`, `collider`, and `readyForAnimation`.
- If a humanoid GLB fails rigging (`readyForAnimation === false`), pair it with a verified articulated rig (`createStylizedArticulatedRig`) or substitute a verified rigged library actor and record provenance honestly.

## 2. Lighting, Atmosphere & Spatial Legibility
- Always pair procedural sky dome + calibrated 3-point lighting (hemisphere + shadow-casting sun + rim backlight) + exponential distance fog (`createAtmosphericSkyRig`) so foreground silhouettes pop at both `1280x720` and `390x844`.
- Pair moving ground characters with persistent surface feedback (`createSurfaceTrailSystem`) so speed, slope carving, and landings leave readable world-space marks.
- Dispose all Three.js geometries, materials, and textures cleanly on reset/teardown.

## 3. Offline Manifest & Blender Export Rules
- Place all `.glb`, `.actor.json`, textures, and audio under root `assets/` (served via `./assets/<path>`).
- Record every asset in `src/assets.manifest.json` with SHA-256 `adoptedHash` and valid `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`).
- Use `pressmake_blender_status` and `pressmake_blend_to_glb` whenever exporting `.blend` sources.
