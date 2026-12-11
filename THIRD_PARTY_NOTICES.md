# Third-Party Notices

This repository incorporates adapted third-party open-source software under the licenses listed below.

---

## spellbound-labs/vfx.lab

- **Source**: https://github.com/spellbound-labs/vfx.lab
- **Adapted Files**: `packages/three-runtime/src/vfx-lab/` (`types.ts`, `math.ts`, `path-data.ts`, `shaders.ts`, `layers.ts`, `presets.ts`, `manager.ts`, `index.ts`)
- **License**: MIT License

```text
MIT License

Copyright (c) 2026 Spellbound Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## PressMake First-Party CC0 Humanoid Fighting & Locomotion Motion Pack

- **Origin**: Original first-party procedural/keyframe animation pack authored for PressMake (zero Mixamo or third-party proprietary motion data).
- **Files**: `packages/core/src/humanoid-rig/cc0-motion-pack.ts` (`pressmake-cc0-combat-pack-v1`: `idle`, `walk`, `run`, `jump`, `guard`, `light_attack`, `heavy_attack`, `special_attack`, `hit`, `ko`).
- **License / Dedication**: CC0 1.0 Universal (Public Domain Dedication) — https://creativecommons.org/publicdomain/zero/1.0/

```text
To the extent possible under law, the PressMake authors have waived all copyright
and related or neighboring rights to the original humanoid motion definitions in
packages/core/src/humanoid-rig/cc0-motion-pack.ts under CC0 1.0 Universal.
```

---

## mrdoob/three.js (`examples/models/gltf/ferrari.glb`)

- **Source**: https://github.com/mrdoob/three.js/blob/dev/examples/models/gltf/ferrari.glb (commit `6eec560494b0492cb72b6120ea2405bf4e4fe9c7`, MD5 `402c3b0057403fa7b6ecfc7c65af2d74`)
- **Adapted Files**: `packages/engines/three-3d/templates/unbound-nightline/assets/models/supercar_hero.glb` (combined with first-party PressMake GT aero geometry and PBR material assignments, Draco-compressed)
- **License**: MIT License

```text
The MIT License

Copyright © 2010-2026 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## Poly Haven CC0 1.0 HDRI & PBR Textures (`shanghai_bund`, `asphalt_02`)

- **Sources**:
  - `shanghai_bund_2k.hdr`: https://polyhaven.com/a/shanghai_bund (`shanghai_bund_2k.hdr`, MD5 `7514519fbe8a917aa2e4829f3b52cdde`)
  - `asphalt_diff.jpg`, `asphalt_nor.jpg`, `asphalt_rough.jpg`: https://polyhaven.com/a/asphalt_02 (`asphalt_02` 1K Diffuse / Normal GL / Roughness JPG, MD5 `fa19772d4817754c3efab708c651f5a8` / `338da8de636ea36133170578cac82e8e` / `ec80a2929797c1b3ffc121c4f665585a`)
- **Files**:
  - `packages/engines/three-3d/templates/unbound-nightline/assets/hdri/shanghai_bund_2k.hdr`
  - `packages/engines/three-3d/templates/unbound-nightline/assets/pbr/asphalt_diff.jpg`
  - `packages/engines/three-3d/templates/unbound-nightline/assets/pbr/asphalt_nor.jpg`
  - `packages/engines/three-3d/templates/unbound-nightline/assets/pbr/asphalt_rough.jpg`
- **License / Dedication**: CC0 1.0 Universal (Public Domain Dedication) — https://creativecommons.org/publicdomain/zero/1.0/
