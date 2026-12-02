---
name: visual-juice-vfx
description: Event-driven visual polish, contact-driven VFX, LookSpec preset shaders/post-processing (stylized-cel & unbound-neon), squash-and-stretch, color hierarchy, and accessibility-safe motion feedback mapped per gameplay contact event.
---

# Visual Juice & Event-Driven Contact VFX

## 1. Flagship 3D Look Presets & Signature VFX Recipes (Never Ship Bare Un-Postprocessed Scenes!)
Always match your VFX and post-processing stack to the project's `<pressmake-look-spec>` preset and report `postProcessActive`, `iblLoaded`, `lookPreset`, `heroAssetKind`, and `foregroundBoxCityRatio` (`<= 0.35`) in `window.__PRESSMAKE__.getSnapshot().metrics`.

### Default `stylized-cel` (Route B — 79/100 Bar): Luminous Cel Shading + Merged Cel Smoke
```ts
import { createCinemaPostPipeline } from "@pressmake/three-runtime/render-pipeline";
import { createStudioIblEnvironment } from "@pressmake/three-runtime/studio-ibl";
import { createStylizedCelMaterial, attachSmoothOutline } from "@pressmake/three-runtime/cel-material";
import { createMergedCelSmoke } from "@pressmake/three-runtime/stylized-vfx";

const post = createCinemaPostPipeline(renderer, scene, camera, { preset: "stylized-cel" });
const ibl = createStudioIblEnvironment(renderer, scene, { preset: "golden-coast", hdrUrl: "./assets/art-kit/hdri/golden-coast.hdr" });
const bodyMat = createStylizedCelMaterial({ color: 0xe84a36, scene, shadowTint: 0x59508d, rimColor: 0xffd682 });
const outline = attachSmoothOutline(heroRoot, { thickness: 1.0, color: 0x161529, scene });
const celSmoke = createMergedCelSmoke(scene, bus); // two-pass ink shell + cel fill — ZERO internal circle seams
```

### `unbound-neon` (Route A): Planar Wet Road + Calligraphic Graffiti Wings
```ts
import { createCinemaPostPipeline } from "@pressmake/three-runtime/render-pipeline";
import { createStudioIblEnvironment } from "@pressmake/three-runtime/studio-ibl";
import { createPlanarWetRoad } from "@pressmake/three-runtime/planar-wet-road";
import { createUnboundGraffitiVfx } from "@pressmake/three-runtime/stylized-vfx";

const post = createCinemaPostPipeline(renderer, scene, camera, { preset: "unbound-neon" });
const ibl = createStudioIblEnvironment(renderer, scene, { preset: "night-city", hdrUrl: "./assets/art-kit/hdri/night-city.hdr" });
const wetRoad = createPlanarWetRoad({ renderer, coplanarReflection: true, albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg", normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg", roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg" });
scene.add(wetRoad.group);
const graffiti = createUnboundGraffitiVfx(heroRoot, bus, { worldParent: scene });
```

Mount the wings and exhaust under the hero. Supply world-space tire contacts, spark origins and velocities. Update the graffiti rig after setting the hero transform each frame. Dispose the rig when removing the hero or rebuilding the scene.

### Visual Craft Bans & Offline `art-kit`
- **NEVER** build foreground cities from plain `BoxGeometry` + `CanvasTexture` cubes (`foregroundBoxCityRatio > 0.35` fails the Visual Craft Gate!). Use offline `assets/art-kit/models/{city_kit,coastal_kit,hero_coupe}.glb`, `assets/art-kit/hdri/{golden-coast,night-city,alpine-day}.hdr`, and `assets/art-kit/pbr/*` maps.
- **NEVER** ship bare un-postprocessed 3D scenes (`postProcessActive: false` or `iblLoaded: false` triggers `graybox_rejected`) or flat rectangular glow cards / clip-art polka-dot smoke.
- **Merged-Silhouette Smoke**: Always use `createMergedCelSmoke` (two-pass renderOrder ink shell `depthWrite: false` -> cel fill `depthWrite: true`) so overlapping smoke puffs merge cleanly without internal black seams.

## 2. Match Feedback to Each Gameplay Event (No Blanket Shake/Hitstop)
- **Ground Carving / Surface Slide (`ground_carve`)**: Emit continuous surface-matched spray (powder snow, sand roost, water wake, or `createMergedCelSmoke` drift plumes + dark rubber tire skidmarks) proportional to `speed * carveIntensity`. Never use screen shake or hitstop during continuous skiing/gliding.
- **Boost / Kite Lift / Nitro (`boost_ignite`, `boost_tick`)**: Pair dark-ink contrast halos or calligraphic slipstream strokes (`createUnboundGraffitiVfx`) with bright emissive cores so flames/plumes stay crisp against both bright sunlit skies and midnight neon; drive `post.setActionIntensity(0..1)` smoothly instead of jarring jumps.
- **Landing Impact (`land`)**: Drive knee crouch compression (`landingCompression`), subtle camera dip spring, radial dust/snow burst ring, and low-frequency thump proportional to vertical impact velocity.
- **Heavy Combat Hit / Boss Takedown (`hazard_hit` in action/arena games)**: Reserve micro-hitstop (`25–55ms`) and damped micro-shake strictly for discrete combat impacts, never cozy/gliding loops.
- **Objective / Rescue (`objective_hit`, `rescue_complete`)**: Emit crisp celebratory burst rings, rising harmonic audio cue, and clear HUD delta feedback.

## 3. Readability & Accessibility Discipline
- Maintain a 4-tier luminance/contrast hierarchy: (1) Hero & active equipment, (2) Interactive goals/allies, (3) Hazards & telegraphs, (4) Muted atmospheric background.
- Always honor `reducedMotion` / `reducedFlash` toggles: call `post.setReducedMotion(true)` to disable action lens blur, chromatic aberration, camera roll, FOV surge, and full-screen flashes when reduced motion is enabled.
- Honor the project's **Art Style Bible (`artDirection`)** and `<pressmake-look-spec>` palette across sky dome, terrain, VFX, and UI — keep gameplay lighting & colored shadow tints aligned with `title-backdrop.png` so hitting Start never drops into washed-out midday glare or muddy black shadows.
- Use surface-anchored high-contrast hazard signifiers (`createWhirlpoolVortex` dark spinning core + crisp white concentric foam rings; neon barrier sparks on guardrail contact) instead of faint smoky blurs, and prefer shader-feathered road underglow (`wetRoad.update(time, heroState)`) + layered additive exhaust flames over flat rectangular glow cards.
