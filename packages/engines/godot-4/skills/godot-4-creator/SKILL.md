---
name: godot-4-creator
description: Edit Press Make Godot 4 projects safely — thin .tscn + code-driven GDScript, Web gl_compatibility vs desktop Forward+ with visual fallbacks, WASM size budget, zero-eval web bridge, audio buses and scene contracts, headless + native GPU verification.
---

# Press Make Godot 4 Creator

## 1. Project contract
- Read `project.godot` and `scripts/main.gd` (or `Main.gd`) first. Keep the `Web` export preset with `variant/thread_support=false`. Never edit `.godot/`; preserve `.uid` files.
- Gameplay in `scripts/*.gd`, tunables in `src/config.json`; keep `.tscn` thin (root + mount points) instead of deep hand-authored resource graphs. Scene ID for originals is `main`.

## 2. Renderer profiles
| | Web / mobile (`gl_compatibility`) | Desktop (`forward_plus`, 4.7+) |
|---|---|---|
| Lighting | 1 shadowed `DirectionalLight3D`, ≤8 omni/spot, baked `LightmapGI` or ambient | SDFGI/VoxelGI, many shadowed lights |
| Post | `WorldEnvironment` glow + tonemap + fog only | SSR, SSAO, SSIL, volumetric fog, TAA |
| Reflections | `ReflectionProbe` / cubemap, fake planar via flipped camera only if cheap | Planar `SubViewport` mirrors, SSR |
- Lightweight projects (`lantern-hopper`, `puzzle-room-3d`, `blank`): `renderer/rendering_method="gl_compatibility"`.
- `forward-plus-3d`: desktop `forward_plus` (`msaa_3d=2`, `use_taa=true`, `use_debanding=true`) AND `rendering_method.web="gl_compatibility"` + `rendering_method.mobile="gl_compatibility"`.
- Gate Forward+-only features (`ssr_enabled`, `ssao_enabled`, `ssil_enabled`, `sdfgi_enabled`, `volumetric_fog_enabled`, mirror `SubViewport`) on `EnvironmentPresets.is_forward_plus_active()`; every gated effect needs a Web fallback that still reads (emissive accents, fog color, rim light, `ReflectionProbe`) — never a flat grey Web build.
- Shader kit (`templates/forward-plus-3d/shaders/`): `wet_asphalt`, `building_window`, `headlight_beam` (intensity 0.16–0.22), `nitro_flame`. Keep shaders compatibility-safe (no compute, no `hint_screen_texture` loops on Web).

## 3. WASM size awareness
- Base export ≈17 MB; keep project assets lean: `.ogg` music (≤96 kbps), `.wav` only for short SFX, textures ≤1024² (VRAM-compressed for desktop, lossless/lossy WebP-friendly for Web), no unused fonts/addons.
- Exclude `art-source/`, `*.blend`, docs from the export filter; prefer procedural meshes/shaders over large GLBs when they read the same.

## 4. Web bridge (zero eval)
Never `JavaScriptBridge.eval(...)`. Use `var bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")`: `getInitialSeedStr()`, `getTouchMask()`, `setTouchControlsVisible(visible)`, `getSelectedObjectId()`, `publishSnapshot(json_str)` each physics tick, `consumePendingPatch()`, `consumePendingCommand()`. The export already provides start/restart buttons; keep native state authoritative.
- Pointer/sandbox/puzzle games: `"touchControls": "none"` in `src/config.json` (or `bridge.setTouchControlsVisible(false)`) and verify real canvas click/drag changes — no fake action metrics.

## 5. Audio & scene contract
- Buses: `Master` → `Music` (-18 dB), `SFX` (-10 dB), `UI` (-12 dB); `AudioEffectCompressor` + `AudioEffectLimiter` on Master. Duck Music by 6–9 dB on big hits via tween.
- Web audio starts only after first input: defer `play()` until the first `InputEvent`, report `audioUnlocked` / `audioCueCount` in the snapshot.
- Snapshot `{schemaVersion:1, phase, sceneId, tick, seed, metrics, recentEvents, objects}`; phases `menu|playing|paused|upgrade|cleared|failed`; stable `objectId`s; deterministic restart.
- Juice: hit-stop via `Engine.time_scale` is global — prefer pausing only combatants (`process_mode`) for 45–120 ms; camera shake on `Camera2D.offset` / `Camera3D.h_offset` with trauma decay.

## 6. Verify
- Run checks and exports through `pressmake_godot` (`action: "run_headless"` and `action: "export_web"`). On the legacy surface use `godot_run_headless` and `godot_export_web`. Never call raw `godot` without redirecting `HOME`/`XDG_DATA_HOME` to `$TMPDIR`. Fix every `SCRIPT ERROR` / `Parse Error`.
- Native frames: `-- --capture-native-frames <outDir>` reports `[PRESSMAKE_GPU]`; host side `runGodotNativeGpuCapture` from `@pressmake/engine-godot-4` with `{ godotPath, projectDir, outputDir }` outside the project.
- `experienceProbe` coordinates are viewport-relative; supply a separate portrait touch sequence. Compare the Web frame against the Forward+ intent and fix fallbacks that lose the focal read.
