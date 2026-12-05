---
name: 3d-asset-pipeline
description: Normalize, rig, light and verify 3D actors and props using ArtRecipe craft v1, reversible assetSlotId slots, grounded pivots, named sockets and GLB checks.
---

# 3D Scene, Lighting & Actor Normalization Pipeline

## 0. Visual Reference → Local Craft v1 → Reversible `assetSlotId` Stage Slots
- **Ship authored v1 before waiting on 3D generation**: Align with visual references and pick one of the 4 `ArtRecipe` families (`sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`), dressing initial playable silhouettes with zero-network local procedural materials (micro-grain, roughness variation, rim accent, sky backdrop, and low-capability software fallback) instead of flat grayboxes.
- **Async Hero adoption without breaking gameplay**: Queue `pressmake_asset` (`action: "generate_3d_model"`) (`waitSeconds: 0`) while finishing gameplay, collect via `resume_media` (`waitSeconds: 0`), run `pressmake_asset` with `inspect_glb` then `process_3d_actor`, and bind the runtime GLB to a stable `assetSlotId` through `slots[].slotId` in `src/assets.manifest.json` and `assetSlotId` on the stage entity. Swapping or undoing a Hero visual slot must keep colliders, physics tuning, sockets, and gameplay feel untouched.

## 1. Never Drop Unrigged Statues as Hero Characters
- Verify humanoid motion with the authored bone contract, the engine's pose controls and inverse kinematics for grounded feet.
- After searching (`pressmake_asset` (`action: "library_search"`)) or generating a `.glb` (`pressmake_asset` (`action: "generate_3d_model"`)), ALWAYS run `pressmake_inspect_glb` and `pressmake_process_3d_actor` (`role: "humanoid_actor" | "vehicle_prop" | "environment_prop"`). Note: `generate_3d_model` queues in host background (`waitSeconds: 0` default) and returns `outcome: "pending"` immediately — save its `operationId`, build independent code/fallbacks first, then collect via `resume_media` (`waitSeconds: 0`, or up to `90` only when waiting on the last blocker) before inspecting/processing/verifying.
- `pressmake_process_3d_actor` normalizes metric height (default `1.75m` for humanoids), grounds the pivot (`minY = 0`), optionally synthesizes canonical humanoid skinning via local Blender 4.0+ (`--background --factory-startup --disable-autoexec`), and writes a validated `.actor.json` sidecar containing `boneMap`, `sockets`, `collider`, and `readyForAnimation`.
- If a humanoid GLB fails rigging (`readyForAnimation === false`), pair it with a verified articulated rig or substitute a rigged library actor and record its provenance.

## 2. Lighting, Atmosphere & Spatial Legibility
- Pair atmospheric lighting with the scene's mood and keep foreground silhouettes readable at both `1280x720` and `390x844`.
- Pair moving ground characters with persistent surface feedback so speed, slope carving and landings leave readable marks.
- Release owned meshes, materials and textures when tearing down the scene.

## 3. Offline Manifest, Immutable Source Masters & Blender Export Rules
- Keep high-poly, Draco-compressed, or 4K raw 3D source masters under `art-source/` (excluded from web engine builds and Godot `--import`/`.pck` exports) and derive runtime GLBs into `assets/models/` via `pressmake_process_3d_actor` (`outputPath: "assets/models/..."`).
- Deriving from `art-source/` applies role budgets for triangles, the longest texture edge, and final GLB size. Hero gets 40k triangles, 1024 px, and 6 MiB. Humanoids get 25k, 1024 px, and 4 MiB. Vehicles get 20k, 1024 px, and 4 MiB. Environment props get 10k, 1024 px, and 3 MiB. The processor decodes compressed geometry with a compatible Blender importer and renormalizes resized normal-only maps. It tries `EXT_texture_webp` at quality 85 for color and emissive maps and lossless VP8L for data maps. It keeps the existing format if conversion increases image size or changes data channels.
- Automatic simplification preserves skinning and morph targets. Set `preserveOriginalGeometry: true` to skip the automatic role budgets and texture re-encoding when retaining source detail. Explicit triangle and texture caps still apply.
- Place all runtime `.glb`, `.actor.json`, textures, and audio under root `assets/` (served via `./assets/<path>`).
- Record every runtime asset in `src/assets.manifest.json` with SHA-256 `adoptedHash` and valid `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`).
- Use `pressmake_blender_status` and `pressmake_blend_to_glb` whenever exporting `.blend` sources.

## 4. Open-Cockpit Vehicles, Visible Drivers & Cohesive Opponent Fleets
- **Explicit Driver Species & Proportions in Asset Briefs**: Whenever the creator requests a kart, open-cockpit racer, bike, or named game's character style (e.g., KartRider-style chibi racers), explicitly specify in the generation brief:
  - **Driver species & archetype**: state human chibi racer (cute anime human face, racing helmet with stripe, goggles/visor, racing suit, gloved hands) vs. animal/mascot ONLY when the creator explicitly requests a mascot — never silently turn human racers into animals or ducks.
  - **Head-to-body ratio & silhouette**: use an expressive chibi proportion (~`1:2` to `1:2.5` head-to-body) with bold helmet/visor color contrast so the racer reads clearly at gameplay camera distance.
  - **Seated pose & rear chase visibility**: seat the driver upright in the open cockpit with hands gripping the steering wheel and head, helmet, and shoulders rising cleanly above the backrest so the driver is unmistakably visible from BOTH the 3/4 menu view and the rear chase camera (never hidden behind an oversized wing, seatback, or UI title scrim).
- **Shared-Asset Opponent Fleet Reuse (Zero Primitive-Blob Rivals)**: Clone and reuse the processed shared vehicle GLB (or a dedicated processed rival GLB of matching material craft) across AI opponents with distinct racing numbers, livery trim, or helmet colors while preserving baked PBR textures via the engine's decoupled driving/world-dressing capability helpers. Never fall back to untextured ellipsoids, capsules, or primitive-blob opponents.

## 5. Humanoid Fighters, Rigid Handheld Gear & Melee Combat Feel
- **Rigid Weapon & Shield Bone Binding (Zero Rubberizing)**: During humanoid auto-rigging (`process_actor_glb.py --rigid-attachments`, enabled by default for `humanoid_actor` auto-rigging), bind handheld weapons (sword/mace/axe/spear/staff/wand/hammer/dagger/club/gun/rifle/bow) **100% rigidly** to `hand_item_r` (`hand_r` fallback) and shields/bucklers/aegises **100% rigidly** to `hand_item_l` / `lowerarm_l`, recording bindings in `.actor.json` (`rigidAttachments`). At runtime, mount swappable gear via `controller.attachRigidEquipment("hand_item_r" | "hand_item_l" | "lowerarm_l" | "backpack_socket", mesh, offset)` so blades and shields never bend or stretch during swings.
- **Stride-Locked Locomotion & Analytic 2-Bone IK (Zero Foot Sliding)**: Drive ground characters with `controller.updateLocomotion({ distanceDelta, strideLengthMeters, ... }, dt)` so stride phase advances strictly from real horizontal distance travelled (`stridePhase += distanceDelta / strideLengthMeters`) rather than free-running clock time, and pair with `solveTwoBoneIk(rootPos, midPos, endPos, targetPos, poleHint?)` to plant feet on slopes or reach exact weapon-arc targets.
- **Crisp Melee Impact Feel (Directional Flinch + 40–90ms Hit-Stop + Weapon Ribbon)**: On melee contact, freeze playback briefly with `controller.triggerHitStop(0.04..0.09)` while layering directional upper-body recoil via `controller.triggerHitFlinch(hitDir, intensity, durationSec)` (which still shakes cleanly during hit-stop and springs back to stance), and trace active swing windows with `createWeaponTrailRibbon(scene, opts)` sampling weapon base & tip positions into a single pooled `BufferGeometry`.
- **Third-Person Hero Back & Shoulder Detail Priority**: In third-person action/brawler cameras, players stare at the hero's back and shoulders ~95% of the time—allocate silhouette contrast, pauldrons, backpack/quiver sockets (`backpack_socket`), emblems, and secondary scarf/cape chains (`cape_root`/`cape_mid`/`cape_tip`) toward the rear-3/4 view so movement and turns read immediately.
