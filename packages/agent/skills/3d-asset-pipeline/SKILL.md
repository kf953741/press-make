---
name: 3d-asset-pipeline
description: Normalize, rig, light and verify 3D actors and props using ArtRecipe craft v1, CC0 PBR/HDRI textures, reversible assetSlotId slots, grounded pivots, named sockets and GLB checks.
---

# 3D Scene, Lighting & Actor Normalization Pipeline

## 0. Visual Reference → Local Craft v1 → Reversible `assetSlotId` Slots
- **Authored v1 before waiting on 3D gen**: Pick an `ArtRecipe` (`sunlit-craft-ceramic`, `kinetic-arcade-coastal`, `tactile-clockwork-diorama`, `atmospheric-twilight-noir`) with zero-network procedural materials (micro-grain, roughness variation, rim accent, sky backdrop, software fallback) instead of flat grayboxes.
- **Instant 2D→3D props (`inflate_image_to_3d`) vs. Cloud 360° (`generate_3d_model`)**: Prefer `pressmake_asset` (`action: "inflate_image_to_3d"`, `preset: "sign"|"sticker"|"plush"|"food"|"pillow"`, `outputPath: "assets/models/*.glb"`, optional `widthMeters`/`heightMeters`, `orient: "upright"|"flat"`) FIRST for zero-wait, zero-cost, zero-Blender 2D-to-3D props (neon/road signs, logo boards, stickers, badges, plushies, food; auto-registers `src/assets.manifest.json`). Reserve Voxa3D `generate_3d_model` for full 360° hero characters, articulated vehicles, and complex multi-angle sculptures.
- **Async Hero adoption**: Queue `pressmake_asset` (`action: "generate_3d_model"`, `waitSeconds: 0`), collect via `resume_media` (`waitSeconds: 0`), run `inspect_glb` → `process_3d_actor`, and bind to a stable `assetSlotId` in `src/assets.manifest.json` without changing colliders, physics, sockets, or feel.

## 1. Never Drop Unrigged Statues as Hero Characters
- Verify humanoid motion with authored bones, pose controls, and IK for grounded feet.
- After `library_search` or `generate_3d_model`, ALWAYS run `pressmake_inspect_glb` and `pressmake_process_3d_actor` (`role: "humanoid_actor" | "vehicle_prop" | "environment_prop"`). Collect pending `operationId` via `resume_media` (`waitSeconds: 0`, up to `90` only on last blocker).
- `pressmake_process_3d_actor` normalizes height (`1.75m` humanoids), grounds pivot (`minY = 0`), runs **zero-Blender Tier 2 local humanoid auto-rigging** (`autoRig: true` → 22 deformation joints, 8 sockets, 10 CC0 combat/locomotion clips; optional `landmarkOverrides`/`facingYawDeg`/`posePreset`), and emits `.actor.json` (`boneMap`, `socketMap`, `clipMap`, `originalSourceGlbSha256`, `rigRoute`, `rigOutcome`, `collider`, `readyForAnimation`).
- For AI humanoids (`generate_3d_model`), pass `assetProfile: "animated-humanoid"` (symmetric **T-pose**, <=600 chars, empty hands, separate gear; `posePreset: "a-pose"` optional). Pass `rig: true` for Voxa3D cloud rigging + motion (default `idle`/`walk`/`run`; customize with `animationPreset`, `animationPresets`, `animationActions`, or `animationPrompts`, max 5 clips); falls back to local auto-rigging if unavailable. On `needs-pins`/fused limbs, keep master under `art-source/`, adjust pins, or regenerate in clean T-pose.

## 2. Lighting, CC0 PBR Textures & HDRI
- Pair atmospheric lighting with mood and keep silhouettes readable at `1280x720` and `390x844`; add persistent ground contact marks and dispose owned meshes/materials/textures on teardown.
- **On-demand CC0-1.0 PBR & HDRI (`ambientCG`)**: When surfaces need richer detail than the 5 bundled PBRs / 3 HDRIs (asphalt, grass, snow, wood, brick, stone, metal, sky HDRI), call `pressmake_asset` (`action: "search_pbr_materials"`, `type: "material" | "hdri"`) then `pressmake_asset` (`action: "fetch_pbr_material"`, `assetId`, default `resolution: "1K"`, `format: "JPG"` or `"EXR"`/`"HDR"`).
  - **OpenGL `NormalGL` & binding**: `fetch_pbr_material` extracts `NormalGL` (+Y up; ignores `NormalDX`), `Color` (`SRGBColorSpace`), `Roughness`, `Metalness`, `AmbientOcclusion` (`aoMap`), `Displacement`, `Opacity`, and `.exr`/`.hdr` IBL (`EXRLoader`/`RGBELoader` + `PMREMGenerator`), writes `material.json` under `assets/textures/ambientcg/<assetId>/` (or `assets/hdri/ambientcg/<assetId>/`), and registers `src/assets.manifest.json` (`provenance.source: "library-cc0"`, `license: "CC0-1.0"`, `provider: "ambientcg"`).
  - **Budget & offline fallback**: Default `1K` JPG (`2K` max, `<=2048px`); verified local cache serves repeat calls with 0 network. If offline/unreachable, fall back immediately to `ArtRecipe` craft or offline Art Kit (`pressmake_asset` `action: "materialize_art_kit"`).

## 3. Zero-Blender Budgets, Immutable Masters & Manifest
- Keep high-poly/Draco/4K masters immutable under `art-source/` (excluded from web/Godot builds) and derive runtime GLBs into `assets/models/` via `pressmake_process_3d_actor`.
- **Zero-Blender budgets** (static/vehicle models never require Blender): standard **50k tris / 2048px / Draco** (`8–10 MiB`); hero (`budgetTier: "hero"`) **100k tris / 2048px / 12 MiB / Draco**. Honor explicit `maxTriangles`, `maxTextureDimension`, `preserveOriginalGeometry: true`; already-compliant GLBs pass through losslessly; resized normal maps renormalize. Use `pressmake_blender_status` / `pressmake_blend_to_glb` only for `.blend`.
- **Articulated vehicles**: generate with `assetProfile: "articulated-vehicle"`, `targetPolycount: 100000`; process with `role: "vehicle_prop"`, `budgetTier: "hero"`. Detached wheels yield centered `Wheel_FL/FR/RL/RR`; welded meshes emit `readyForAnimation: false` + `wheelFit` (mount via `createVehicleWheelRigController`).
- Ship runtime `.glb`, `.actor.json`, textures, and audio under `assets/` (`./assets/<path>`) and register all in `src/assets.manifest.json` with SHA-256 `adoptedHash` and valid `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`).

## 4. Open-Cockpit Vehicles, Visible Drivers & Opponent Fleets
- **Explicit driver species & proportions**: For karts/open-cockpit racers, specify human chibi racer (face, striped helmet, visor, racing suit, gloves) vs. mascot ONLY if requested—never turn humans into animals. Use chibi `1:2–1:2.5` head-to-body, seat upright gripping wheel, with head/shoulders clearing backrest in both 3/4 menu and rear chase views.
- **Shared-asset opponent reuse**: Clone processed vehicle GLB across AI rivals with distinct numbers/livery/helmet colors; never use primitive-blob opponents.

## 5. Humanoid Fighters, Rigid Gear & Melee Feel
- **Rigid gear binding**: Bind weapons to `hand_item_r` (`hand_r`) and shields to `hand_item_l`/`lowerarm_l` (`rigidAttachments` in `.actor.json`); mount via `controller.attachRigidEquipment("hand_item_r" | "hand_item_l" | "lowerarm_l" | "backpack_socket", mesh, offset)`.
- **Stride-locked locomotion & 2-bone IK**: Advance stride strictly by distance (`controller.updateLocomotion`, `stridePhase += distanceDelta / strideLengthMeters`) + `solveTwoBoneIk` to eliminate foot sliding.
- **Melee impact**: Combine `controller.triggerHitStop(0.04..0.09)`, `controller.triggerHitFlinch(hitDir, intensity, durationSec)`, and pooled `createWeaponTrailRibbon(scene, opts)`.
- **Rear-3/4 hero detail**: Prioritize back/shoulder silhouette, pauldrons, `backpack_socket`, emblems, and cape chains (`cape_root`/`cape_mid`/`cape_tip`).
