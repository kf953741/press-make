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

## 4. Open-Cockpit Vehicles, Visible Drivers & Cohesive Opponent Fleets
- **Explicit Driver Species & Proportions in Asset Briefs**: Whenever the creator requests a kart, open-cockpit racer, bike, or named game's character style (e.g., KartRider-style chibi racers), explicitly specify in the generation brief:
  - **Driver species & archetype**: state human chibi racer (cute anime human face, racing helmet with stripe, goggles/visor, racing suit, gloved hands) vs. animal/mascot ONLY when the creator explicitly requests a mascot — never silently turn human racers into animals or ducks.
  - **Head-to-body ratio & silhouette**: use an expressive chibi proportion (~`1:2` to `1:2.5` head-to-body) with bold helmet/visor color contrast so the racer reads clearly at gameplay camera distance.
  - **Seated pose & rear chase visibility**: seat the driver upright in the open cockpit with hands gripping the steering wheel and head, helmet, and shoulders rising cleanly above the backrest so the driver is unmistakably visible from BOTH the 3/4 menu view and the rear chase camera (never hidden behind an oversized wing, seatback, or UI title scrim).
- **Shared-Asset Opponent Fleet Reuse (Zero Primitive-Blob Rivals)**: Clone and reuse the processed shared vehicle GLB (or a dedicated processed rival GLB of matching material craft) across AI opponents with distinct racing numbers, livery trim, or helmet colors while preserving baked PBR textures. Never fall back to untextured ellipsoids, capsules, or primitive-blob opponents.
