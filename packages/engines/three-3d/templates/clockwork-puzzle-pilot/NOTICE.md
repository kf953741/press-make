# Third-Party Notices & Asset Attribution

This project template (`clockwork-puzzle-pilot`) is 100% self-contained and makes zero external network requests.

## Included Components & Assets

- **3D Geometry & Materials**: Procedurally generated in-browser using Three.js geometry primitives (`ExtrudeGeometry`, `CylinderGeometry`, `BoxGeometry`, `TorusGeometry`, `CanvasTexture`) and `@pressmake/three-runtime` procedural craft materials (`createClockworkPuzzleCraftSuite`). Licensed under Apache-2.0.
- **Audio Feedback**: Procedurally synthesized in-browser via Web Audio API oscillators and noise buffers (`createClockworkPuzzleCraftSuite` / `createCraftAudioSynth`). Zero external audio files. Licensed under Apache-2.0.
- **Typography**: Uses local operating system UI fonts only (`system-ui`, `"PingFang SC"`, `"Microsoft YaHei"`, `sans-serif`, `Georgia`, `serif`). Zero external web fonts.
- **Third-Party Libraries**:
  - Three.js — MIT License (bundled locally from workspace dependencies)
  - Press Make Runtime & Game SDK (`@pressmake/three-runtime`, `@pressmake/game-sdk`) — Apache-2.0 License
