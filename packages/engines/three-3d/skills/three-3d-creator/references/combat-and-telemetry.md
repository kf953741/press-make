---
name: combat-and-telemetry
description: Character combat & locomotion (animation graph, IK, hit-stop/flinch, weapon ribbons, trauma camera) plus the full truthful telemetry, picking and audio snapshot contract for Three.js games.
triggers: [combat, fight, fighting, fighter, fighters, brawl, brawler, sword, swords, duel, melee, attack, attacks, enemy, enemies, boss, bosses, shooter, shoot, shooting, parry, hit-stop, hit stop, hitbox, hurtbox, flinch, knockback, humanoid, locomotion, character animation, walk cycle, run cycle, jumping, platformer, action rpg, soulslike, 战斗, 格斗, 打击, 敌人, 首领, 角色动画, 射击, telemetry, audio, bgm, sfx, sound, music, 音频, 音效, 配乐]
---

# three-3d-creator reference — Combat, characters & telemetry

## A. Character animation stack (bottom → top)
1. **Clips**: load GLBs through `loadActorWithContract` / `createHeroPresentation`; the loader keeps `gltf.animations` (`LoadedGlbAsset.animations`). Clone multi-instance skinned templates with `cloneCharacterVisual(template)` (`SkeletonUtils`) so each combatant owns an independent skeleton and `AnimationMixer`.
2. **Unified character controller & bone sockets** (fighters, ARPGs and MOBAs). Import from `@pressmake/three-runtime` or its `/actor-loader` entry.
   - `createCharacterAnimationController({ visualRoot, simulationRoot, clips, contract, clipMap, moves, contactBus, strictClipBinding: true })` runs a deterministic fixed-tick combat state machine (`ko` → `hit` → cancel-gated `light | heavy | special` → `block` → `idle | move | run`).
   - Drive each fixed step with `fighter.setLocomotion({ speed, guarding })`, `fighter.playAction({ kind, actionId })`, and `fighter.stepFixed({ tick, dt, hitStopped })`. With batched steps, supply an update at each hit-stop transition so elapsed time stays accurate. Active windows and `fighter.onMarker(...)` use simulation ticks. Publish confirmed hits via `fighter.confirmHit({ actionId, targetId, simTick })`; `ContactBus` receives the action ID, target ID and simulation tick once per action and target.
   - Three-tier automatic fidelity per slot reported by `fighter.getAnimationDiagnostics()`: `"clip"` (explicit `clipMap` / semantic match; `strictClipBinding: true` never guesses an arbitrary single clip as `idle`), `"procedural-rig"` (bounded bone poses for missing clips without overwriting active clip bones), and `"procedural-root"` (static GLB motion strictly on `presentationPivot` so `simulationRoot` physics/colliders stay untouched).
   - Unified sockets (`resolveActorSockets` / `fighter.attachToSocket("rightHand", weapon, localGrip)` / `fighter.getSocket("rightHand")`): resolves `"rightHand" | "leftHand" | "chest" | "head" | "leftFoot" | "rightFoot"` (explicit `socketMap`/`Socket_*` → unique bone → fixed rest local AABB anchor). `attachToSocket` returns an idempotent `detach()` handle without disposing shared assets; pass `fighter.getSocket("rightHand")` directly to `vfx.spawn/spawnCustom({ attachTo })`. Call `fighter.reset()` on round restart and `fighter.dispose()` on teardown.
3. **Low-level animation graph**: `createActorAnimationGraph(root, clips, options?)` binds semantic slots (`idle`, `walk`, `run`, `jump`, `fall`, `attack`, `hit`, `die`, `interact`; fuzzy names like `mixamo.com|Run`, `Walk_Loop`) for simpler non-combat actors.
4. **Procedural layer** (after the mixer): `createHumanoidPoseController` → `updateLocomotion(input, dt)` (stride-locked gait, zero drift when stationary), `enforceFootLock(left, right)`, `triggerHitStop(sec)`, `triggerHitFlinch(dir, intensity, sec)`; `solveTwoBoneIk` for hands on props; `createWeaponTrailRibbon` for swings.
5. Clip-less procedural heroes: `createStylizedArticulatedRig` + `createCharacterAnimationController` or pose controller (never a static statue as the player).

## B. Hit feel budget (3D)
| Tier | Hit-stop | Camera trauma | Flinch | Particles |
|---|---|---|---|---|
| Light (pickups, chip) | 45–60 ms | 0.12–0.2 | 0.3 | 6–10 |
| Medium (standard hit) | 70–90 ms | 0.3–0.45 | 0.6 | 12–16 |
| Heavy (finisher, boss) | 100–120 ms | 0.6–0.75 | 1.0 | 20–24 |
- Camera: `createFollowCamera3C(...).addTrauma(amount)` (squared falloff, exponential decay, respects `reducedMotion`). For on-foot/MOBA games prefer `createThirdPersonOrbitCamera` (spring-arm occlusion pull-in) or `createTopDownCamera` (look-ahead + bounds clamp; use `setDistance(d, { immediate: true })` / `reset(target, { distance })` to snap zoom with zero cold-start drift).
- Turnkey 3D combat juice (`@pressmake/three-runtime/combat-juice`): `createCombatJuicePack({ scene, fixedDt, seed })` bundles fixed-step-safe `CombatHitStopController`, pooled emissive hit-flash + elastic squash-stretch + knockback (`CombatActorFeedbackController`), 3-tier (`normal` / `heavy` / `ko`) instanced ground shockwave rings + spark pool + floating KO/damage stream (`CombatImpactVfxPool`), clamped `CombatCameraShake`, and 4-voice WebAudio SFX with built-in `AnalyserNode` (`getAudioTelemetry()`).
- Ground indicators & world-space HUD (`@pressmake/three-runtime/skill-indicators`, `@pressmake/three-runtime/world-hud-overlay`): `createGroundSkillIndicators(scene)` provides pooled line/circle/cone telegraphs, turret/hero range rings (`blue` / `gold` / `red`), and click-to-move ripples; `createWorldHudOverlay(container, camera)` projects segmented health/shield bars + status tags and directly consumes `combatJuice.getActiveFloatingFeedback()` while auto-hiding during `pressmake:capture-clean-cover`.
- Top-down arena/MOBA lighting & batching: pass `shellOptions: { lightingPreset: "arena-crisp" | "hero-daylight" | "twilight-clash" }` into `createOriginalThreeGame` / `createThreeGameShell` (or standalone `createArenaLightingRig` for custom shells), pair with single-draw-call `createContactShadowPool(scene)`, `applyCharacterRimReadability(material)`, and `mergeStaticProps(...)` (`/scene-dressing`) to eliminate duplicate light rigs and `PRIMITIVE_DRESSING_SPAM`.
- Freeze only combatants during hit-stop (not UI/camera); buffer inputs during the freeze and replay on resume.
- Every hit drives anim event → ContactBus → VFX + audio + trauma from the same tick.

## C. Enemy readability
- Telegraph ≥ 250 ms (wind-up pose + emissive flash or ground decal) before any damaging attack; distinct silhouettes per enemy class.
- Keep the hero unoccluded: register walls/props as camera `occluders`; use `createCutawayController` for interior/diorama shots.

## D. Telemetry, picking & audio contract
1. Tag clickable objects with `userData.pressmakeObjectId` + `userData.pressmakeLabel` (and `userData.pressmakeSelectable` for the shell picker) for Raycaster picking and `initDormantPreviewBridge`.
2. Report truthful `rendererBackend`, `degraded`, `activeBoneCount`/`animatedBoneDelta`, `footSlipMeters` (`<= 0.14`m), `attachmentErrorMeters` (`<= 0.25`m), `surfaceTrailPoints`, `contactEventsCount`; omit unmeasured metrics.
3. With `createOriginalThreeGame`, register the rendered focal object with `ctx.setFocalObject` and report gameplay metrics. The runtime reports post-processing, IBL, LookSpec, and capability. The scene audit supplies focal-geometry and plain-box evidence. Custom shells supply live `postProcessActive`, `iblLoaded`, `lookPreset`, `renderCapabilityTier`, `heroAssetKind`, and `foregroundBoxCityRatio` telemetry.
4. Audio: publish `audioMuted`, `audioUnlocked`, `audioContextState`, `audioCueCount`, `audioPeakDelta`, `audioOutputPeak` via `createOriginalThreeGame({ audioTelemetry: () => audio.getAudioTelemetry() })` (using `createThreeAudioBridge` for AI BGM/SFX + fallback, `combatJuice.getAudioTelemetry()`, or `createLayeredAudioEngine().getTelemetry()`) — the host measures real output and flags silent self-reports.
5. Flat primitive metrics only (`number | string | boolean`); terminal phases map to `"cleared"` / `"failed"`; slider labels domain-specific; subtle dark scrims behind white HUD text.
6. Keep a graceful Canvas2D fallback when `rt.renderer === null` without spoofing hardware rendering.
7. Optional `window.__PRESSMAKE__.runSelfTests()` (sync or Promise) returning pass/fail checks for rule invariants; the playtest runner records it as `game_self_tests`.

## E. 3D Audio Workflow (`pressmake_audio` + `createThreeAudioBridge`)
1. **Generate theme-matched BGM & SFX whenever external audio is configured**: When the session's `pressmake_audio` tool guidance indicates active external `"music"` / `"sfx"` generation (ElevenLabs, MiniMax, fal.ai, or custom gateway), generate only the capabilities listed and match the file extension to the returned audio. For a format mismatch, collect the same operation ID with the corrected path.
   - **Music · 1 looping BGM track**: `pressmake_audio({ action: "music", prompt: "looping stylized fantasy arena battle theme, heroic percussion and strings, clean seamless loop", outputPath: "assets/audio/bgm-arena.mp3", durationSec: 30, instrumental: true, loop: true, waitSeconds: 0 })`
   - **SFX · 3–5 core gameplay cues**: e.g. `assets/audio/sfx-swing.mp3`, `assets/audio/sfx-hit.mp3`, `assets/audio/sfx-ult.mp3`, `assets/audio/sfx-victory.mp3` via `pressmake_audio({ action: "sfx", prompt: "...", outputPath: "assets/audio/sfx-hit.mp3", durationSec: 1.0 })`.
   - Collect any pending background media operations via `pressmake_asset({ action: "resume_media", kind: "music", operationId, outputPath })` (or `kind: "sfx"`) before final verification.
   - When only offline/procedural audio is active (no external API key), skip external calls and let `createThreeAudioBridge` fall back seamlessly to `combatJuice.audio` (or its built-in Web Audio synth) — or synthesize deterministic WAV files with `pressmake_audio({ action: "procedural", preset: "hit", outputPath: "assets/audio/sfx-hit.wav" })`.
2. **Wire in one block with `createThreeAudioBridge`**:
```ts
import {
  createCombatJuicePack,
  createOriginalThreeGame,
  createThreeAudioBridge,
} from "@pressmake/three-runtime";

const combatJuice = createCombatJuicePack();
const audio = createThreeAudioBridge({
  bgmUrl: "assets/audio/bgm-arena.mp3",
  bgmVolume: 0.34,
  sfxUrls: {
    swing: "assets/audio/sfx-swing.mp3",
    hit: "assets/audio/sfx-hit.mp3",
    ult: "assets/audio/sfx-ult.mp3",
    victory: "assets/audio/sfx-victory.mp3",
  },
  fallbackSynth: combatJuice.audio,
  autoUnlockOnGesture: false, // createOriginalThreeGame owns the gesture handler
});

const game = createOriginalThreeGame({
  container,
  title: "Sunlit Arena",
  onAudioUnlock(audioCtx) {
    void audio.unlock(audioCtx); // adopts context, loads buffers & fades in looping BGM
  },
  audioTelemetry: () => audio.getAudioTelemetry(), // 6-field AnalyserNode contract for playtest
  onReset() {
    combatJuice.reset();
    audio.reset(); // resets cue/peak counters while preserving decoded AudioBuffer cache
  },
  onFixedStep(ctx, dt) {
    // Combat feedback:
    // audio.playSfx("swing", { pitchJitter: 0.06 });
    // audio.playSfx("hit", { volume: 1.0 });
    // audio.playSfx("ult", { volume: 1.15, duckBgm: true }); // ducks BGM for 0.45s then restores
    void ctx; void dt;
  },
});
// HUD mute: audio.setMuted(!audio.isMuted());
// To switch music: audio.playBgm("assets/audio/bgm-boss.ogg");
// On teardown: audio.dispose(); combatJuice.dispose(); game.dispose();
```

Use `skipAudio: true` on `combatJuice.triggerHit`, `triggerSkill`, or `triggerKill` when the bridge plays that event. Route swing audio through the bridge directly. Dispose the bridge and the caller-owned combat pack at teardown.
