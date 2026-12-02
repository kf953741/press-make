---
name: godot-4-creator
description: Edit Press Make Godot 4 projects safely using thin .tscn scenes, code-driven GDScript, dual Forward+ desktop / Web GL Compatibility authoring, reusable shaders, and headless + native GPU verification.
---

# Press Make Godot 4 Creator Skill

1. Read `project.godot` and `scripts/main.gd` (or `scripts/Main.gd`) first. Always keep the `Web` export preset with `variant/thread_support=false`.
2. **Dual-Profile Renderer Authoring (Forward+ Desktop + Web `gl_compatibility`)**:
   - For lightweight 2D/3D Web-first projects (`lantern-hopper`, `puzzle-room-3d`, `blank`), keep `renderer/rendering_method="gl_compatibility"`.
   - For high-craft 3D desktop projects (`forward-plus-3d`), use Godot 4.7+ and configure desktop `renderer/rendering_method="forward_plus"` with `msaa_3d=2`, `use_taa=true`, `use_debanding=true`, AND `renderer/rendering_method.web="gl_compatibility"` (plus `renderer/rendering_method.mobile="gl_compatibility"`) to use the WebGL2-compatible path in Web preview.
   - Gate Forward+-only environment features (`ssr_enabled`, `ssao_enabled`, `ssil_enabled`, `sdfgi_enabled`, `volumetric_fog_enabled`, Planar Mirror `SubViewport`) on `EnvironmentPresets.is_forward_plus_active()` (see `scripts/EnvironmentPresets.gd` with `"night-neon"` and `"golden-coast"` presets).
3. **Reusable Forward+ High-Craft Shader Kit (`templates/forward-plus-3d/shaders/`)**:
   - `wet_asphalt.gdshader`: PBR or procedural wet asphalt with wheel ruts, smoothly feathered multi-octave puddles (`ROUGHNESS` down to `0.025`), live concentric raindrop ripples, highway markings, chassis/4-tire contact AO, and planar `SubViewport` + SSR reflection blending.
   - `building_window.gdshader`: world-space mullioned dark architectural glass with realistic room occupancy, venetian blinds, ceiling falloff, ground-floor attenuation, and clearcoat reflections — never leave flat pastel box walls!
   - `headlight_beam.gdshader`: soft Fresnel-faded additive volumetric headlight cones (`intensity` ~ `0.16–0.22`, clamped alpha) avoiding milky white-out.
   - `nitro_flame.gdshader`: HDR cobalt-blue & white-cyan Mach-diamond plasma jet for exhausts/thrusters.
4. Prefer code-driven gameplay logic in `scripts/*.gd` and tunable parameters in `src/config.json` rather than hand-authoring complex `.tscn` resource graphs.
5. Never edit `.godot/` (Godot regenerates its import cache automatically) and preserve any `.uid` files.
6. **Zero-eval Web bridge contract (IMPORTANT)**: NEVER call `JavaScriptBridge.eval(...)` (blocked by Press Make CSP and rejected by the GDScript sandbox validator). Always use `var bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")` with its fixed methods: `getInitialSeedStr()`, `getTouchMask()`, `setTouchControlsVisible(visible)`, `getSelectedObjectId()`, `publishSnapshot(json_str)`, `consumePendingPatch()`, and `consumePendingCommand()`.
7. **Pointer / sandbox / builder / puzzle games (disable virtual D-pad & action telemetry)**: For games driven by direct tap, drag, or click rather than arcade directional buttons, keep the project’s trusted playtestMode and set `"touchControls": "none"` in `src/config.json` (and/or call `bridge.setTouchControlsVisible(false)` or include `"touchControls": false` in your snapshot JSON). Press Make will hide `#pm-touch-controls` (`◀ ▶ ▲`) on mobile and verify real canvas click/drag object/metric/event changes cleanly without requiring fake action metrics (`hull`/`boostCharge`/`ringsPassed`).
8. **Headless Preflight & Native GPU Frame Verification**:
   - Always run headless checks and Web exports through `godot_run_headless` and `godot_export_web` (do not invoke the system `godot` binary directly in shell without redirecting `HOME` / `XDG_DATA_HOME` to `$TMPDIR`, since user app-data directories are read-only inside the sandbox). Fix any `SCRIPT ERROR`, `Parse Error`, or `ERROR` diagnostics before finishing.
   - The starter exposes the Godot user argument `-- --capture-native-frames <outDir>`. It reports `[PRESSMAKE_GPU]`, waits for rendered frames, and exits with an error if Forward+ or a PNG save fails. Native capture needs a real Metal, Vulkan or D3D12 display device.
   - From Press Make host code or a test, import `runGodotNativeGpuCapture` from `@pressmake/engine-godot-4`. Pass `{ godotPath, projectDir, outputDir }` with an output directory outside the project. The runner imports a staged copy and returns verified PNG paths in a fresh capture subdirectory.
   - The Web starter uses the generic-interactive profile and a sealed `experienceProbe`. Press X on desktop or hold the boost control on mobile to trigger nitro.

For a new original the scene ID is main, the export supplies the web hook and real start/restart controls, and GDScript publishes its own state. Implement the requested world and controls in Godot. Coordinates in experienceProbe are relative to the web viewport; supply a separate touch sequence for the actual portrait layout.
