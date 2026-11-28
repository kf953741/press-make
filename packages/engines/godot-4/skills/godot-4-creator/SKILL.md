---
name: godot-4-creator
description: Edit Press Make Godot 4 projects safely using thin .tscn scenes, code-driven GDScript, Compatibility renderer, and headless verification.
---

# Press Make Godot 4 Creator Skill

1. Read `project.godot` and `scripts/main.gd` first. Keep the Compatibility renderer (`gl_compatibility`) and keep the `Web` export preset with `variant/thread_support=false`.
2. Prefer code-driven gameplay logic in `scripts/*.gd` and tunable parameters in `src/config.json` rather than hand-authoring complex `.tscn` resource graphs.
3. Never edit `.godot/` (Godot regenerates its import cache automatically) and preserve any `.uid` files.
4. Keep `JavaScriptBridge` tuning hook in `scripts/main.gd` so Press Make's right-sidebar live sliders continue working in Web exports.
5. After editing GDScript or scenes, validate with headless execution and fix any `SCRIPT ERROR`, `Parse Error`, or `ERROR` diagnostics before finishing.
