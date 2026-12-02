---
name: godot-4-creator
description: Edit Press Make Godot 4 projects safely using thin .tscn scenes, code-driven GDScript, Compatibility renderer, and headless verification.
---

# Press Make Godot 4 Creator Skill

1. Read `project.godot` and `scripts/main.gd` first. Keep the Compatibility renderer (`gl_compatibility`) and keep the `Web` export preset with `variant/thread_support=false`.
2. Prefer code-driven gameplay logic in `scripts/*.gd` and tunable parameters in `src/config.json` rather than hand-authoring complex `.tscn` resource graphs.
3. Never edit `.godot/` (Godot regenerates its import cache automatically) and preserve any `.uid` files.
4. **Zero-eval Web bridge contract (IMPORTANT)**: NEVER call `JavaScriptBridge.eval(...)` (blocked by Press Make CSP and rejected by the GDScript sandbox validator). Always use `var bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")` with its fixed methods: `getInitialSeedStr()`, `getTouchMask()`, `setTouchControlsVisible(visible)`, `getSelectedObjectId()`, `publishSnapshot(json_str)`, `consumePendingPatch()`, and `consumePendingCommand()`.
5. **Pointer / sandbox / builder / puzzle games (disable virtual D-pad & action telemetry)**: For games driven by direct tap, drag, or click rather than arcade directional buttons, keep the project’s trusted playtestMode and set `"touchControls": "none"` in `src/config.json` (and/or call `bridge.setTouchControlsVisible(false)` or include `"touchControls": false` in your snapshot JSON). Press Make will hide `#pm-touch-controls` (`◀ ▶ ▲`) on mobile and verify real canvas click/drag object/metric/event changes cleanly without requiring fake action metrics (`hull`/`boostCharge`/`ringsPassed`).
6. Always run headless checks and Web exports through `godot_run_headless` and `godot_export_web` (do not invoke the system `godot` binary directly in shell without redirecting `HOME` / `XDG_DATA_HOME` to `$TMPDIR`, since user app-data directories are read-only inside the sandbox). Fix any `SCRIPT ERROR`, `Parse Error`, or `ERROR` diagnostics before finishing.

For a new original the scene ID is main, the export supplies the web hook and real start/restart controls, and GDScript publishes its own state. Implement the requested world and controls in Godot. Coordinates in experienceProbe are relative to the web viewport; supply a separate touch sequence for the actual portrait layout.
