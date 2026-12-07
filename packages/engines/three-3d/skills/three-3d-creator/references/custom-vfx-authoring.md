---
name: custom-vfx-authoring
description: Declarative custom 3D GPU VFX recipe (src/vfx/*.vfx.json) field reference, budget guardrails, 3 verified genre templates, and daylight vs dark contrast checklist.
triggers: [vfx, custom-vfx, vfx-recipe, vfx.json, create_vfx_recipe, slash, spell, ultimate, wuxia, sakura, cyber, plasma, daylight, particle, ribbon, 特效, 自定义特效, 武侠, 水墨, 樱花, 赛博, 大招, 粒子]
---

# Custom 3D GPU VFX Authoring (`src/vfx/*.vfx.json`)

Use `pressmake_asset` (`action: "create_vfx_recipe"`) to validate, sanitize, and write custom GPU 3D effects into `src/vfx/<slug>.vfx.json`, then statically import and register them on `VfxLabManager`:

```ts
import { createVfxLabManager } from "@pressmake/three-runtime/vfx-presets";
import azureSlash from "./vfx/azure-dragon-slash.vfx.json";

const vfx = createVfxLabManager(ctx.scene, { surfaceMode: "daylight", onScreenCue });
vfx.registerRecipe(azureSlash);
vfx.spawn("azure-dragon-slash", { position: [x, 0, z], rotationY: yaw });
// Deterministic loop: vfx.update(ctx.tick / 60); in onReset: vfx.reset();
```

## 1. `VfxRecipeDocument` Quick Field Reference

| Field | Type / Values | Guardrail / Notes |
| :--- | :--- | :--- |
| `schemaVersion` | `1` (required) | Exact literal `1`. |
| `id` | `string` (required) | Strict slug `/^[a-z0-9][a-z0-9_-]{0,63}$/`; must not collide with the 26 built-in preset IDs. |
| `name` | `string` (required) | 1–80 chars display name. |
| `basePreset` | `VfxPresetId` (optional) | Inherit any of the 26 built-in presets and append `layers`. Set `replaceLayers: true` to keep the base paths and use the new layers and their timing. |
| `palette` | `VfxPaletteId \| string[]` | 10 named palettes (`blood/ember/gold/toxic/jade/frost/azure/arcane/rose/ash`) or 1–8 `#rrggbb` hex colors. |
| `surfaceMode` | `"daylight" \| "dark"` | Defaults to `"daylight"` safety checks; omit to inherit manager's mode. |
| `durationSec` | `number` | Clamped `[0.15, 12]` (auto-inferred from layers if omitted). |
| `paths` | `VfxPathSpec[]` | ≤ 8 custom paths, 2–32 `[x, y, z]` points each, coords clamped `[-25, 25]`, optional `closed: true`. A layer can reference a custom path or a path from its base preset. |
| `layers` | `VfxLayerSpec[]` | ≤ 12 layers; ≥ 1 spatial layer (`particles`/`ribbon`/`mesh`) required unless remixing `basePreset` with `replaceLayers: false`. |

### Layer Types & Shorthands
- **Shared spatial props**: `start`, `dur`, `pos`, `pathId`, `pathFrom/To`, `pathEase` (`linear|in|out|inOut|cubicIn|cubicOut|expoIn|expoOut|backOut`), `additive` (`0..1`), `intensity`, `alpha`, `grad` (`#rrggbb[]` or `{t,c}[]`), `alphaCurve`/`sizeCurve`/`visCurve` (point arrays OR shorthands `"flat"|"up"|"down"|"bell"|"pop"|"fade"|"inOut"|"grow"`), `daylightRole` (`"standard"|"core"|"ink"|"comic"|"shell"`).
- **`particles`**: `count` `[1..400]`, `emit` (`stream|burst`), `burstSpread`, `loop`, `life: [min,max]`, `shape` (`point|sphere|ring|box|line`), `radius`, `dir`, `speed`, `spread`, `radial`, `gravity`, `drag`, `orbit`, `converge`, `turbAmp`, `size`, `stretch`, `spin`, `sprite` (17 procedural SDFs: `glow|disc|ring|star|streak|smoke|flame|diamond|shard|cross|crescent|square|heart|drop|vein|bang|spiral`), `soft`, `halo`, `core`, `dissolve`, `shade`.
- **`ribbon`**: requires `pathId`; `mode` (`travel|full`), `travel`, `tailDelay`, `width`, `face` (`camera|flat|upright`), `strands` `[1..12]`, `helixR`, `helixTurns`, `helixSpin`, `jitAmp`, `jitFreq`, `jitRate`, `pin`, `tailErode`, plus surface noise (`clouds|flames|cells|sigil|none|streaks|waves|dots|hex`), `tile`, `scroll`, `distort`, `cut`, `fill`, `bands`, `core`, `coreThr`, `gradMap` (`life|noise|v`).
- **`mesh`**: `prim` (`ring|disc|cylinder|sphere|dome|torus|plane|spikes|burst`), `inner`, `taper`, `spikes` `[3..96]`, `size: [x,y,z]`, `rot`, `spin`, `facing` (`none|camera`), `twist`, `wobble`, `fadeV0`, `fadeV1`, `fresnel`, `fresPow`, plus surface noise props above.
- **`screen`**: `start`, `dur`, `flashColor`, `flashAmt` (≤ 0.25 daylight / 0.35 dark), `shakeAmp` (≤ 0.25), `shakeFreq` `[1..24]`. Emits `onScreenCue` only — never hijacks the camera.

## 2. Three Verified Daylight-Ready Genre Recipes

### A. Wuxia Original — `azure-dragon-slash` (青龙水墨斩)
```json
{
  "schemaVersion": 1,
  "id": "azure-dragon-slash",
  "name": "Azure Dragon Slash",
  "surfaceMode": "daylight",
  "durationSec": 1.55,
  "paths": [
    { "id": "dragon_arc", "name": "Arc", "points": [[-2.02,0.66,0.42],[-1.72,0.78,1.25],[-1.12,0.92,1.65],[0,1.05,1.7],[1.12,1.18,1.65],[1.72,1.32,1.25],[2.02,1.44,0.42]] },
    { "id": "dragon_rise", "name": "Coil", "points": [[-1.84,0.55,-0.31],[-1.45,0.99,0.78],[-0.44,1.43,1.34],[0.68,1.87,1.18],[1.39,2.31,0.44],[1.4,2.75,-0.51]] }
  ],
  "layers": [
    { "type": "ribbon", "name": "Sumi ink sweep", "pathId": "dragon_arc", "start": 0.02, "dur": 1.05, "mode": "travel", "travel": 0.36, "tailDelay": 0.56, "pathEase": "cubicOut", "width": 1.75, "face": "camera", "noise": "clouds", "tile": [1.8,2], "scroll": [2.2,0], "distort": 0.38, "cut": 0.18, "fill": 0.54, "core": 0, "daylightRole": "ink", "additive": 0, "grad": ["#050914","#0c1e3a","#103252"], "sizeCurve": [{"t":0,"v":0},{"t":0.24,"v":1},{"t":1,"v":0}], "intensity": 1.45 },
    { "type": "ribbon", "name": "Azure blade", "pathId": "dragon_arc", "start": 0.04, "dur": 1.02, "mode": "travel", "travel": 0.35, "tailDelay": 0.54, "pathEase": "cubicOut", "width": 1.25, "face": "camera", "noise": "flames", "tile": [2.2,1.8], "scroll": [2.8,0], "distort": 0.32, "cut": 0.16, "fill": 0.52, "bands": 5, "core": 0.45, "coreThr": 0.74, "grad": ["#081c4f","#0369a1","#06b6d4","#5eead4"], "sizeCurve": [{"t":0,"v":0},{"t":0.26,"v":1},{"t":1,"v":0}], "additive": 0.35, "intensity": 2.1 },
    { "type": "ribbon", "name": "Ascending qi", "pathId": "dragon_rise", "start": 0.34, "dur": 1.15, "mode": "travel", "travel": 0.42, "tailDelay": 0.58, "pathEase": "cubicOut", "width": 1.08, "face": "camera", "noise": "flames", "bands": 4, "core": 0.4, "grad": ["#07183b","#0f766e","#14b8a6","#67e8f9"], "sizeCurve": [{"t":0,"v":0},{"t":0.28,"v":1},{"t":1,"v":0}], "additive": 0.32, "intensity": 2.05 },
    { "type": "mesh", "name": "Shock ring", "prim": "ring", "inner": 0.68, "pos": [0,0.05,0], "start": 0.06, "dur": 1.18, "size": [3.85,1,3.85], "noise": "flames", "tile": [12,1], "scroll": [0.35,1.3], "bands": 4, "core": 0.32, "grad": ["#071840","#0e7490","#22d3ee"], "additive": 0.22, "intensity": 1.95 },
    { "type": "particles", "name": "Ink splatters", "pathId": "dragon_arc", "emitMode": "along", "emit": "burst", "burstSpread": 0.26, "start": 0.08, "dur": 0.38, "count": 90, "life": [0.55,1.2], "speed": [0.8,2.8], "radial": [0.5,2.4], "gravity": 2.8, "size": [0.055,0.135], "sprite": "drop", "daylightRole": "ink", "additive": 0, "grad": ["#050914","#0f1e3d","#1e3a5f"], "intensity": 1.35 },
    { "type": "particles", "name": "Azure shards", "pathId": "dragon_rise", "emitMode": "along", "start": 0.12, "dur": 0.95, "count": 145, "life": [0.42,0.92], "speed": [1.1,3.6], "radial": [0.4,2.1], "size": [0.055,0.14], "stretch": 0.038, "sprite": "shard", "core": 0.35, "spin": 5, "grad": ["#67e8f9","#0891b2","#0c2d6b"], "sizeCurve": "down", "intensity": 2.35 },
    { "type": "screen", "name": "Hit cue", "start": 0.14, "dur": 0.22, "flashColor": "#67e8f9", "flashAmt": 0.1, "shakeAmp": 0.08, "shakeFreq": 11 }
  ]
}
```

### B. Anime Remix — `sakura-cyclone` (樱花旋风, `basePreset` Remix)
```json
{
  "schemaVersion": 1,
  "id": "sakura-cyclone",
  "name": "Sakura Cyclone",
  "basePreset": "petal-storm",
  "palette": ["#6b0a32", "#c81d62", "#ec4899", "#f472b6"],
  "scale": 1.04,
  "durationSec": 2.8,
  "surfaceMode": "daylight",
  "paths": [{ "id": "cyclone_axis", "name": "Axis", "points": [[0,0.1,0],[0,1.5,0],[0,3.1,0]] }],
  "layers": [
    { "type": "mesh", "name": "Wind funnel", "prim": "cylinder", "taper": 1.95, "dur": 2.75, "size": [0.78,3.05,0.78], "noise": "streaks", "tile": [6,0.85], "scroll": [1.1,1.5], "distort": 0.42, "skew": 0.55, "twist": 1.9, "bands": 4, "core": 0.22, "grad": ["#5c082d","#be185d","#ec4899","#f9a8d4"], "visCurve": "inOut", "fadeV0": 0.06, "fadeV1": 0.65, "additive": 0.18, "intensity": 1.75 },
    { "type": "ribbon", "name": "Helix streams", "pathId": "cyclone_axis", "start": 0.05, "dur": 2.65, "mode": "full", "width": 0.24, "strands": 3, "helixR": 1.32, "helixTurns": 2.1, "helixSpin": 3.4, "noise": "waves", "core": 0.32, "grad": ["#6b0a32","#db2777","#f472b6"], "visCurve": "inOut", "additive": 0.25, "intensity": 1.9 },
    { "type": "mesh", "name": "Sakura crest", "prim": "disc", "pos": [0,0.04,0], "dur": 2.75, "spin": 35, "size": [2.65,1,2.65], "noise": "sigil", "tile": [5,1], "fill": 0, "gradMap": "life", "grad": ["#701a45","#db2777","#f472b6"], "visCurve": "inOut", "fadeV0": 0, "fadeV1": 0, "additive": 0.2, "intensity": 1.85 },
    { "type": "particles", "name": "Crimson petals", "dur": 2.6, "loop": true, "count": 150, "pos": [0,0.35,0], "life": [0.9,1.8], "shape": "ring", "radius": 1.35, "speed": [0.9,2.2], "orbit": 4.4, "size": [0.09,0.19], "sprite": "crescent", "spin": 6, "additive": 0.1, "grad": ["#831843","#db2777","#f472b6"], "alphaCurve": "inOut", "intensity": 1.75 }
  ]
}
```

### C. Sci-Fi Original — `cyber-plasma-nova` (赛博脉冲星爆)
```json
{
  "schemaVersion": 1,
  "id": "cyber-plasma-nova",
  "name": "Cyber Plasma Nova",
  "surfaceMode": "daylight",
  "durationSec": 1.65,
  "paths": [
    { "id": "nova_orbit", "name": "Orbit", "closed": true, "points": [[1.95,1.05,0],[0.975,1.24,1.689],[-0.975,0.86,1.689],[-1.95,1.05,0],[-0.975,1.24,-1.689],[0.975,0.86,-1.689]] }
  ],
  "layers": [
    { "type": "mesh", "name": "Hex dome", "prim": "dome", "pos": [0,0.04,0], "start": 0.04, "dur": 1.5, "spin": 42, "size": [2.15,1.95,2.15], "noise": "hex", "tile": [16,4.5], "scroll": [0.15,0.45], "cut": 0.16, "fill": 0.04, "core": 0.35, "fresnel": 0.38, "grad": ["#160842","#6d28d9","#0284c7","#38bdf8"], "additive": 0.38, "intensity": 2.0 },
    { "type": "mesh", "name": "Shockwave", "prim": "ring", "inner": 0.7, "pos": [0,0.06,0], "start": 0.06, "dur": 1.35, "size": [4.5,1,4.5], "noise": "streaks", "tile": [18,1], "scroll": [0,1.8], "bands": 5, "core": 0.35, "grad": ["#1e0745","#c026d3","#0284c7"], "additive": 0.35, "intensity": 2.05 },
    { "type": "mesh", "name": "EMP seal", "prim": "disc", "pos": [0,0.03,0], "dur": 1.62, "spin": -36, "size": [2.85,1,2.85], "noise": "sigil", "tile": [8,1], "fill": 0, "gradMap": "life", "grad": ["#4c1d95","#0284c7","#db2777"], "visCurve": "inOut", "fadeV0": 0, "fadeV1": 0, "additive": 0.28, "intensity": 2.0 },
    { "type": "mesh", "name": "Plasma spikes", "prim": "spikes", "inner": 0.18, "spikes": 32, "seed": 19, "pos": [0,1.05,0], "start": 0.08, "dur": 0.95, "size": [2.95,2.55,2.95], "noise": "none", "fill": 1, "core": 0.38, "gradMap": "v", "grad": ["#38bdf8","#d946ef","#2e1065"], "fadeV0": 0.08, "fadeV1": 0.5, "additive": 0.32, "intensity": 2.1 },
    { "type": "ribbon", "name": "Arc filaments", "pathId": "nova_orbit", "start": 0.04, "dur": 1.55, "mode": "full", "width": 0.16, "strands": 3, "jitAmp": 0.24, "jitFreq": 14, "jitRate": 24, "noise": "none", "fill": 1, "core": 0.42, "gradMap": "life", "grad": ["#22d3ee","#7c3aed","#db2777"], "visCurve": "inOut", "additive": 0.3, "intensity": 2.15 },
    { "type": "particles", "name": "Cyber sparks", "emit": "burst", "burstSpread": 0.22, "start": 0.08, "dur": 0.35, "count": 190, "pos": [0,1.05,0], "life": [0.65,1.38], "radial": [2.2,6.2], "drag": 2.6, "gravity": 2.4, "size": [0.055,0.135], "stretch": 0.05, "sprite": "diamond", "core": 0.35, "grad": ["#38bdf8","#d946ef","#3b0764"], "sizeCurve": "down", "intensity": 2.5 },
    { "type": "screen", "name": "Nova cue", "start": 0.08, "dur": 0.26, "flashColor": "#c084fc", "flashAmt": 0.12, "shakeAmp": 0.12, "shakeFreq": 12 }
  ]
}
```

## 3. Daylight vs Dark Pitfall Checklist
- **Avoid flat white washes in daylight**: Anchor every gradient with a deep, saturated shadow stop (e.g. `#081c4f`, `#5c082d`, `#160842`), keep `additive` around `0.15..0.45` (or `0` for `daylightRole: "ink"`), and keep `core <= 0.5` unless using `daylightRole: "core"` on thin lightning/blade spines.
- **Never ship unmasked `plane` slabs**: Prefer `ring`, `disc`, `dome`, `cylinder`, `spikes`, or curved `ribbon`. If you use `plane`, always apply procedural `noise` + non-zero `fadeV0`/`fadeV1`.
- **Taper travel ribbons**: Always start `sizeCurve` at `{ t: 0, v: 0 }` on `mode: "travel"` ribbons so leading edges slice cleanly without rectangular blunt ends.
- **Dark/Night scenes**: Set `surfaceMode: "dark"` on both `createVfxLabManager` and your recipe so high-additive neon blooms and luminous cores pop cleanly against dark floors.
- **Check sanitizer `warnings` & preview metrics**: Always fix any `warnings` returned by `create_vfx_recipe`, and confirm `hasVisibleVfx === true` and low `clippedWhiteRatio` (< 0.15).
