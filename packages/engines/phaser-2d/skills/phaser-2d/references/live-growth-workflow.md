---
name: live-growth-workflow
description: 5-milestone 60-second Progressive Live-Growth workflow for Phaser 3 2D games — immediate playable graybox skeleton, core loop, streaming 2D sprite/background hot-swap, SFX/BGM + juice, and dual-viewport playtest polish.
triggers: [live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 60s, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
---

# Phaser 2D Progressive Live-Growth Workflow (60-Second First Playable)

Aim to get the first main action running in about 60 seconds. Extend a playable template directly. During coherent write batches Press Make can prepare a candidate from a validated snapshot. An empty Game stage can show the first ready frame automatically. When a game is already open, the player chooses when to switch. Use the registered play session action to preview a completed shell-written batch.

## 5-Milestone Progressive Live-Growth Cadence

### Milestone 1 (~30–60s): Playable Graybox Skeleton (`亮屏骨架`)
Ship a clean, compiling `src/main.ts` + deterministic simulation module immediately **before** waiting on any sprite, tile, or audio generation:
- Render a crisp, playable geometric/vector hero, layered `ArtRecipe` arena backdrop, and clear silhouettes (`Phaser.GameObjects.Graphics` / `Rectangle` / `Arc` / generated canvas textures) using grounded `(0.5, 1)` anchors and `setDepth` constants.
- Wire responsive keyboard controls plus `data-pm-action` touch controls (≥44×44 px in bottom thumb zones) and a readable HUD inside `env(safe-area-inset-*)`.
- Exercise the genre’s main action and restart. Include a readable result and a way to try again. A successful compile only makes the candidate eligible for preview.

### Milestone 2 (~2–5 min): Core Gameplay Loop (`核心玩法`)
Build the deterministic gameplay loop (`init` / `step` / `snapshot` / `restore` at fixed `1/60`, seeded `mulberry32(seed)`):
- Add enemies/hazards/objectives, hurtbox/hitbox collision, score/HP progression, gameplay event emission (`objective_hit`, `hazard_hit`, `run_clear`, `run_fail`), and clean full restart.
- Keep `src/main.ts` compiling cleanly at the end of every edit batch so each complete milestone can be previewed.

### Milestone 3: Streaming 2D Sprite & Background Hot-Swap (`换上美术素材`)
Queue visual assets early and adopt them one-by-one without halting development. Use only tools and actions listed for the current turn:
- Start sprite sheets, props, and tileable backgrounds via `pressmake_asset` (`action: "generate_image"`, `waitSeconds: 0`) while continuing to code gameplay.
- As each image completes via `pressmake_asset` (`action: "resume_media"`), normalize it (`process_image` with `bg_remove`, `normalize_frames` union bbox + `bottom-center`, or `make_tileable`), adopt it into `src/assets.manifest.json` under its reversible `assetSlotId`, and swap the placeholder shape in place without shifting `(0.5, 1)` anchors, hurtboxes, or movement feel.
- Keep geometric placeholder textures as an automatic fallback if an asset slot is absent.

### Milestone 4: Audio & Juicy Feedback (`接入特效音效`)
Layer responsive sound and tactile juice directly onto gameplay events:
- Generate theme-matched looping BGM + core SFX via `pressmake_audio` (`music` / `sfx`, or `procedural` fallback), collect pending jobs via `resume_media`, and wire into a single `createAudioDirector()` instance (`music`/`sfx`/`ui` buses, `playSynthCue` fallback, `unlock()` on first input, and `getAudioMetrics()`).
- Add `createJuice2D` / `createCombatFeel2D` (hit-stop 45–120 ms, `CameraShake2D`, pooled `this.add.particles`, squash/stretch, optional `Light2D` + `derive_pbr` normal maps) respecting `reducedMotion`.

### Milestone 5: Dual-Viewport Playtest Polish & Seal (`成品打磨`)
- Verify via `pressmake_verify` (`play_session` / `playtest_candidate`) on both `1280×720` desktop and `390×844` mobile viewports: confirm real action-frame change, hero readability, reachable touch targets, zero horizontal overflow, and audio unlock after first input.
- Fix any visible or feel defect, re-verify, and seal cleanly.

## Anti-Patterns (Never Do)
- **Never wait for all 2D sprites, backgrounds, or audio jobs to finish** before writing the first compiling `src/main.ts`.
- **Never leave broken TypeScript syntax idle** while waiting on slow media tool calls — keep `src/main.ts` compiling between milestones.
- **Never let swapped sprites drift `(0.5, 1)` anchors, hurtbox sizes, or input responsiveness** compared to the verified graybox.
- **Never use unpooled particle emitters or skip `reducedMotion` clamping.**
