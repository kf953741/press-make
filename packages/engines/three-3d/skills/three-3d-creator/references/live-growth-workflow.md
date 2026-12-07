---
name: live-growth-workflow
description: 5-milestone 60-second Progressive Live-Growth workflow for Three.js 3D games — immediate playable graybox skeleton, core loop, async 3D/texture hot-swap, GPU VFX & audio, and real playtest polish.
triggers: [live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 60s, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
---

# Three.js 3D Progressive Live-Growth Workflow (60-Second First Playable)

Press Make compiles `attemptWork` asynchronously on every compiling save (`~80–250 ms`) and refreshes the user's live stage flicker-free (muted by default during active AI turns) while bubbling up newly created 3D models, textures, `.vfx.json` recipes, audio, and playtest screenshots in real time. **Never make the user stare at a blank screen for 10–30 minutes while slow media jobs run.**

## 5-Milestone Progressive Live-Growth Cadence

### Milestone 1 (~30–60s): Playable Graybox Skeleton (`亮屏骨架`)
Write a clean, compiling `src/main.ts` immediately (with valid `src/config.json`, `design-constraints.json`, and `src/assets.manifest.json`) **before** waiting on any slow 3D model, texture, or audio generation:
- Mount `createOriginalThreeGame` with calibrated `shellOptions.lightingPreset` (`"arena-crisp"`, `"hero-daylight"`, or `"twilight-clash"`) and a lit ground/arena (`createCraftMaterial` / `createCraftSkyBackdrop`).
- Add a controllable placeholder hero mesh (stylized cel/craft articulated rig or clear silhouette with forward indicator, never an unlit dark box), calibrated camera, responsive keyboard + `touchActions` controls, and a minimal readable HUD frame.
- **Outcome**: The stage auto-refreshes live within 60 seconds so the user can already see and play the prototype.

### Milestone 2 (~2–5 min): Core Gameplay Loop (`核心玩法`)
Layer the full game loop on top of the compiling skeleton:
- Add enemies/AI/targets, hit detection, score/HP/combo telemetry, and full win/loss + deterministic `onReset(ctx, seed)` restart flow.
- Keep simulation strictly inside `onFixedStep(ctx, dt)` and keep `src/main.ts` compiling cleanly at the end of every edit batch so each milestone updates the live stage smoothly.

### Milestone 3: Async Asset Hot-Swap (`换上3D角色` / `换上美术素材`)
Start slow asset jobs early and never block coding on them:
- Queue 3D models (`pressmake_asset` with `action: "generate_3d_model"`, `waitSeconds: 0`) and textures (`action: "generate_image"`, `waitSeconds: 0`) early, then continue implementing gameplay.
- As each `.glb` or texture completes via `pressmake_asset` (`action: "resume_media"`) → `process_3d_actor` (`+Y` up, `-Z` forward), swap it straight into its hero/enemy/prop slot (`loadActorWithContract` / `createHeroPresentation` + `src/assets.manifest.json`) while keeping the graybox mesh as a graceful fallback if loading fails.
- Each completed swap lets the user watch the graybox hero transform into a detailed textured 3D model live on stage.

### Milestone 4: GPU VFX & Audio (`接入特效音效`)
Bring hits, skills, and soundscape online incrementally:
- Wire `createVfxLabManager(ctx.scene, { surfaceMode: "daylight" | "dark", onScreenCue })` for built-in presets, and author signature custom `src/vfx/<slug>.vfx.json` recipes via `pressmake_asset` (`action: "create_vfx_recipe"`).
- Generate theme-matched looping BGM + 3–5 core SFX via `pressmake_audio` (`music` / `sfx`, or `procedural` fallback), collect pending jobs via `resume_media`, and wire `createThreeAudioBridge` + `getAudioTelemetry()` into `createOriginalThreeGame`.
- Each `.vfx.json` and `assets/audio/*` file bubbles up on the live stage as it lands.

### Milestone 5: Real Playtest Polish & Seal (`成品打磨`)
- Verify via `pressmake_verify` (`play_session` / `playtest_candidate`) on desktop (`1280×720`) and mobile (`390×844`) viewports: check action-frame movement, visual hierarchy, daylight/dark VFX contrast, audio unlock metrics, and steady 60 FPS.
- Fix any defects, re-verify, and seal cleanly.

## Anti-Patterns (Never Do)
- **Never wait for all 3D models, textures, or BGM jobs to finish** before writing the first compiling `src/main.ts`.
- **Never leave half-broken TypeScript syntax or unresolved imports idle** across slow media tool calls — finish the coherent edit batch so `src/main.ts` stays compiling between milestones.
- **Never remove the graybox fallback path** when hot-swapping an async `.glb` — the stage must never regress to blank.
- **Never stack duplicate light rigs or scatter unbatched primitive props** (`PRIMITIVE_DRESSING_SPAM`) in the graybox; use `shellOptions.lightingPreset` and `mergeStaticProps`.
