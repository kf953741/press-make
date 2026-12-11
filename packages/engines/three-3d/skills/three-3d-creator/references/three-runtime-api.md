---
name: three-runtime-api
description: Concise quick reference of verified @pressmake/three-runtime public exports, lifecycle callbacks, ArtRecipe, stylized cel/outline/VFX, actor animation, and craft helpers.
triggers: [three-runtime, api, original-game, onfixedstep, onreset, art-recipe, stylized-cel, outline, animation-graph, humanoid, craft, three-3d, runtimesession, runtime-session, clockwork, audio, audio-bridge, bgm, sfx, reactive-water, bathymetry, caustics]
---

# `@pressmake/three-runtime` Public API Quick Reference

Each section gives the public import paths. Keep gameplay simulation deterministic inside `onFixedStep` and `onReset`, with presentation updates in `onFrame`. Any custom `while (accumulator >= FIXED_DT)` loop must use `@pressmake/game-sdk` `createFixedStepPresentation` (`capture()` per fixed step, `reset()` on spawn/restart, one `sample()` per render frame shared by actor, rivals, camera, and VFX) and continuous `renderTime += frameDt` for shake and ambient FX.

## 1. Shell & Deterministic Game Loop (`@pressmake/three-runtime` / `/original-game`)

```ts
createOriginalThreeGame<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
>(options: OriginalThreeGameOptions<TConfig>): OriginalThreeGameHandle<TConfig>
```

- Pass `title` and optional `container`, `lookSpec` (`src/look-spec.json` enables live `world-art-recipe`), `config`, `shellOptions` (`{ lightingPreset: "arena-crisp" | "hero-daylight" | "twilight-clash" }`), `touchActions`, `touchActionsMobileOnly` (defaults to `true`: shown only when real touch capability exists via `maxTouchPoints`/coarse pointer; never shown on mouse desktop), `outcomePresentation: "shell" | "custom"`, `customOutcome`, `audioTelemetry` (`() => combatJuice.getAudioTelemetry()`), `onCleanCoverToggle`, or `cleanCoverHudElements` (native `pressmake:capture-clean-cover` handshake).
- Lifecycle: `onInit(ctx)` builds the scene, `onReset(ctx, seed)` resets deterministic state from `seed`/`ctx.rng()`, `onFixedStep(ctx, dt, elapsed)` runs 60 Hz sim/physics/timers, `onFrame(ctx, dt, elapsed)` updates camera/presentation. Unhandled `onFixedStep`/`onFrame` or render faults log `[PM_SHELL_FRAME_ERROR]` / `[PM_SHELL_RENDER_ERROR]` once, lock sim, and show a recoverable error overlay with clean restart.
- Terminal outcome (single owner): call `ctx.setPhase("cleared" | "failed", { title, summary })` (detail MUST be an object; there is NO `ctx.setResult`). Default `outcomePresentation: "shell"` renders `.pm-orig-outcome` + `#btn-restart`; `outcomePresentation: "custom"` hides shell outcome while keeping shell HUD/audio/reset—register one visible root + real restart button via `customOutcome` or `ctx.registerCustomOutcome(...)`. Never render two outcome modals.
- `getState(ctx)` returns metrics/events/objects; `onTuningChange(values, changedKeys)` receives live edits (`ctx.tuning`). `markStageSelectable(object, { objectId, kind, label })` is exported from the package root.

## 1b. Bounded Reactive Water & Analytical Caustics (`@pressmake/three-runtime/reactive-water`)

Use `createReactiveWater` for rivers, ponds, pools, and coves with live wave-field ripples, wakes, bathymetry damping, optional refracted bed capture, planar reflection, and opt-in zero-extra-pass analytical shallow-water caustics:

```ts
import { createReactiveWater } from "@pressmake/three-runtime/reactive-water";

const water = createReactiveWater(scene, {
  renderer,
  bounds: [-8, -6, 8, 6], // [minX, minZ, maxX, maxZ] in metres (+Z -> +V)
  y: 0,
  depth: 1.2, // uniform number, (x, z) => level - bedHeight(x, z), or { texture, ownership?: "borrow" | "transfer" }
  contacts: { bus }, // default consumes water land/takeoff/carve events within 0.35 m of y
  optics: { bedScene }, // optional separate underwater bed scene; omit for tint-only ponds
  caustics: { intensity: 0.35, turbidity: 0.08 }, // opt-in analytical wave-curvature caustics (false/omit = compiled out)
});

// In 60 Hz fixed tick (before stepFixed):
water.recordWakePoint(boat.x, boat.z, boat.speed);
water.stepFixed(tick);
// Manual splashes: water.addImpulse(x, z, 0.3, 0.4, { ring: true });
// In render frame (after camera/transform updates, before renderer.render):
water.prepare(camera, { time, reducedMotion });
renderer.render(scene, camera);
// Wire water.resize(w, h, dpr), water.setPalette(palette), water.reset(), water.dispose() to lifecycle.
```

- **Automatic 3-tier fallback**: `gpu-full` (HalfFloat ping-pong waves + optional bed refraction + planar `Reflector`), `gpu-lite` (balanced/mobile, cheap Fresnel + procedural floor, zero extra optics FBOs), and `software` (SwiftShader/`low-capability`, zero persistent water FBOs, single scene mesh). Inspect via `water.getStatus()`.
- Positive depth is submerged, zero is shoreline and negative is dry. `surface.clipDry` defaults to `true`. Depth callbacks are sampled once at texel centers. A supplied `DataTexture` contains a CPU-backed red channel and is borrowed by default.
- Emit contact events before `stepFixed(tick)` with the matching tick number. The water keeps the oldest eight impulses for each tick. The optional `style` hooks compile into the surface shader. Prefix their uniforms with a game-specific name.

## 2. Live ArtRecipe (`@pressmake/three-runtime` / `/live-art-recipe`)

```ts
LIVE_ART_RECIPE_OBJECT_ID // "world-art-recipe"
bindSceneLiveArtRecipe(options: BindSceneLiveArtRecipeOptions): LiveArtRecipeBinding
```

- Pass `scene`, with optional `extraScenes`, `renderer`, `world`, `skyRig` or `lights`. Call `binding.apply(recipeId)` for direct changes and `binding.getDescriptor(sceneId?)` to expose the inspector control.
- Recipe IDs include `"original"`, `"sunlit-craft-ceramic"`, `"kinetic-arcade-coastal"`, `"tactile-clockwork-diorama"` and `"atmospheric-twilight-noir"`.

## 3. Stylized Cel, Smooth Outlines & Cel Smoke (`/cel-material`, `/stylized-vfx`)

```ts
createCelLightingController(opts?: CelLightingOptions): CelLightingController
createStylizedCelMaterial(opts: StylizedCelMaterialOptions): StylizedCelMaterial
attachSmoothOutline(root: THREE.Object3D, opts?: SmoothOutlineOptions): SmoothOutlineHandle

createMergedCelSmoke(
  scene: THREE.Scene,
  bus?: ContactBus | null,
  opts?: MergedCelSmokeOptions, // { style?: "compact" | "bold-drift-plume", ... }
): MergedCelSmokeHandle
```

## 3b. Commercial-Grade 3D GPU Skill VFX (`@pressmake/three-runtime` / `/vfx-presets`)

Prefer `createVfxLabManager` over hand-built spheres/rings/particles whenever a MOBA, ARPG, shooter, or racing game needs slashes, elemental spells, beams, portals, shields, impacts, dash trails, or level-up bursts:

```ts
import { createVfxLabManager } from "@pressmake/three-runtime/vfx-presets";

const vfx = createVfxLabManager(ctx.scene, {
  maxActiveInstances: 32,
  surfaceMode: "daylight", // default: premultiplied dual-blend + dark rim for bright sunlit arenas ("dark" for night/noir)
  contrastBoost: 1.0, // optional 0.5..2.0 daylight saturation/depth boost
  darkRim: 1.0, // optional 0.0..2.0 daylight dark contour rim strength
  warmup: ["crescent-slash", "flame-pillar", "frost-nova"],
  onScreenCue(cue) {
    // Optional: route cue.shakeAmp / cue.flashAmount to combatJuice without hijacking the camera
  },
});
// In combat/ability code:
vfx.spawn("crescent-slash", { position: [x, 0, z], rotationY: yaw, scale: 1.1, palette: "ember" });
// In onFixedStep / onFrame (pure deterministic sim time):
vfx.update(ctx.tick / 60);
// In onReset:
vfx.reset();
// When tearing down the scene:
vfx.dispose();
```

- **26 built-in `VfxPresetId` recipes**: `"arcane-comet"`, `"crescent-slash"`, `"flame-pillar"`, `"thunder-strike"`, `"mending-aura"`, `"toon-blast"`, `"rift-portal"`, `"spiral-ward"`, `"frost-nova"`, `"nova-beam"`, `"meteor-strike"`, `"petal-storm"`, `"holy-smite"`, `"hex-barrier"`, `"toxic-cloud"`, `"triple-slash"`, `"level-up"`, `"black-hole"`, `"dash-trail"`, `"tidal-geyser"`, `"manga-impact"`, `"speed-rush"`, `"menace-aura"`, `"ink-slash"`, `"fury-mark"`, `"heart-flutter"`.
- **10 one-click recolor `VfxPaletteId` palettes** (or pass a custom hex array like `["#1a0033", "#a855f7", "#fff0ff"]`): `"blood"`, `"ember"`, `"gold"`, `"toxic"`, `"jade"`, `"frost"`, `"azure"`, `"arcane"`, `"rose"`, `"ash"`.
- **Custom AI `.vfx.json` recipes**: Author via `pressmake_asset(action="create_vfx_recipe")` into `src/vfx/<slug>.vfx.json`, import statically (`import customVfx from "./vfx/<slug>.vfx.json"`), and register via `vfx.registerRecipe(customVfx)` (or `vfx.registerRecipe(id, doc)` / `vfx.registerRecipes(listOrRecord)`), then spawn with `vfx.spawn("<slug>", opts)`. Also supports ad-hoc pooled `vfx.spawnCustom(doc, opts)`, `vfx.hasRecipe(id)`, `vfx.listRecipes()`, `vfx.unregisterRecipe(id)` (zero-leak disposal), and `sanitizeVfxRecipe` / `parseVfxRecipe`. Full schema & verified examples in `references/custom-vfx-authoring.md`.
- Supports `attachTo?: THREE.Object3D`, `durationScale`, `loop`, `startTime`, and per-spawn `surfaceMode` / `contrastBoost` / `darkRim` overrides. On overflow the oldest effect detaches and its render resources return to the pool. PressMake's bounds helpers skip VFX nodes via `userData.ignoreBounds = true`.

## 4. Actors, Character Animation Controller, Unified Bone Sockets & Humanoid IK

Import `loadActorWithContract`, `createCharacterAnimationController`, `cloneCharacterVisual`, `resolveActorSockets`, `attachToSocket` and `getSocket` from the root or `/actor-loader`. Import `createActorAnimationGraph` from the root and the IK helpers from the root or `/rig`.

```ts
loadActorWithContract(opts: LoadActorWithContractOptions): {
  readonly container: THREE.Group;
  getState(): LoadedGlbAsset;
  readonly ready: Promise<LoadedGlbAsset>;
  dispose(): void;
}

createCharacterAnimationController(opts: CharacterAnimationControllerOptions): CharacterAnimationController
// opts: { visualRoot, simulationRoot?, clips?, contract?, clipMap?, moves?, contactBus?, strictClipBinding?, cloneVisual? }
// methods: setLocomotion({ speed, guarding }), playAction({ kind: "light"|"heavy"|"special"|"hit"|"ko", actionId }),
//          stepFixed({ tick, dt, hitStopped }), onMarker(listener), confirmHit({ actionId, targetId, simTick }),
//          attachToSocket(socket, obj, localGrip?), getSocket(socket), getAnimationDiagnostics(), rebindVisual(...), reset(), dispose()

resolveActorSockets(root: THREE.Object3D, opts?: ResolveActorSocketsOptions): ActorSocketResolver
// Canonical sockets: "rightHand" | "leftHand" | "chest" | "head" | "leftFoot" | "rightFoot" (maps legacy handRight/footLeft/etc.)
// Priority: explicit socketMap / Socket_*|Mount_*|Anchor_* -> unique boneMap/humanoid bone alias -> fixed rest local AABB anchor
attachToSocket(resolverOrRoot, socketName, object3D, localGrip?): SocketAttachmentHandle // idempotent detach(); caller owns asset disposal
getSocket(resolverOrRoot, socketName): THREE.Object3D | null // pass directly to vfx.spawn / vfx.spawnCustom({ attachTo })

createActorAnimationGraph(
  root: THREE.Object3D,
  clips: readonly THREE.AnimationClip[],
  options?: ActorAnimationGraphOptions,
): ActorAnimationGraph
// methods: transitionTo(slot, opts?), playOneShot(slot, opts?), update(dt), dispose()

createHumanoidPoseController(
  actorObject: THREE.Object3D,
  contract?: Partial<ActorContract>,
): HumanoidPoseController
// methods: updateLocomotion(input, dt), enforceFootLock(left, right), triggerHitStop(sec), triggerHitFlinch(dir, intensity, sec)

createStylizedArticulatedRig(palette?: {
  suit?: number; accent?: number; scarf?: number; visor?: number;
}): THREE.Group
solveTwoBoneIk(
  rootPos: RigVec3Like, midPos: RigVec3Like, endPos: RigVec3Like,
  targetPos: RigVec3Like, poleHint?: RigVec3Like,
): TwoBoneIkSolution
```

Pass `glbUrl` and optional `contractUrl`, `fallbackBuilder` or `onReady` to `loadActorWithContract`. Add the returned `container` to your scene.

## 5. Offline Craft Pack (`@pressmake/three-runtime/craft`)

```ts
createCraftProceduralTextures(
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId, opts?: CraftProceduralTextureOptions,
): CraftProceduralTextureSet
createCraftMaterial(opts: CraftMaterialOptions): CraftMaterialHandle
createCraftSkyBackdrop(
  scene: THREE.Scene, recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId, opts?: CraftSkyBackdropOptions,
): CraftSkyBackdropHandle
applyCraftFinishToObject(
  object: THREE.Object3D, recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId, opts?: ApplyCraftFinishOptions,
): CraftObjectFinishHandle
createCraftCameraStager(options: CraftCameraStagerOptions): CraftCameraStagerHandle
createCraftAudioSynth(options?: CraftAudioSynthOptions): CraftAudioSynthHandle
createCraftJuiceController(options?: CraftJuiceControllerOptions): CraftJuiceControllerHandle
```

`CraftMaterialHandle.applyRecipe(recipeOrFamily)` updates an existing craft material.

## 6. Combat Juice, Arena Lighting, Skill Indicators, World HUD & Static Batching

Import from `/combat-juice`, `/render-pipeline`, `/skill-indicators`, `/world-hud-overlay`, `/scene-dressing`, and `/camera`:

```ts
createCombatJuicePack(options?: CombatJuicePackOptions): CombatJuicePack
// methods: triggerSwing, triggerHit, triggerSkill, triggerKill, emitFloatingFeedback, getActiveFloatingFeedback, getAudioTelemetry, stepFixed, step, unlockAudio, setMuted, setReducedMotion, dispose

createGroundSkillIndicators(scene: THREE.Scene, opts?: GroundSkillIndicatorsOptions): GroundSkillIndicatorsHandle
// methods: showLine, hideLine, showCircle, hideCircle, showCone, hideCone, setRangeRing, removeRangeRing, spawnClickRipple, update, clear, dispose

createWorldHudOverlay(container: HTMLElement | null, camera: THREE.Camera, opts?: WorldHudOverlayOptions): WorldHudOverlayHandle
// safe DOM (no innerHTML): setHealthBar, syncHealthBars, syncFloatingFeedback, spawnFloatingText, setCleanCoverHidden, update, clear, dispose

mergeStaticProps(inputs: readonly StaticPropMergeInput[], opts?: MergeStaticPropsOptions): MergedStaticPropsResult
// merges geometries/entries/meshes into 1 indexed BufferGeometry + optional Mesh (prevents PRIMITIVE_DRESSING_SPAM)

createTopDownCamera(camera: THREE.PerspectiveCamera, opts?: TopDownCameraOptions): TopDownCamera
// setDistance(next, { immediate: true }) and reset(target, { distance }) snap lens distance cleanly without cold-start drift

createArenaLightingRig(scene: THREE.Scene, opts?: ArenaLightingRigOptions): ArenaLightingRigHandle
// presets: "arena-crisp" | "hero-daylight" | "twilight-clash" (prefer shellOptions.lightingPreset when using createOriginalThreeGame)
createContactShadowPool(scene: THREE.Scene, opts?: ContactShadowPoolOptions): ContactShadowPoolHandle
createGroundingContactShadow(opts?: GroundingContactShadowOptions): GroundingContactShadowHandle
applyCharacterRimReadability(material: THREE.MeshStandardMaterial, opts?: CharacterRimReadabilityOptions)
```

## 6b. 3D Audio Bridge for AI BGM/SFX + Procedural Fallback (`@pressmake/three-runtime` / `/audio-bridge`)

Use the active external `pressmake_audio` capabilities from tool guidance. Generate one looping track for `music` and three to five core cues for `sfx`. Use the returned format under `assets/audio/` and pass those paths to the bridge.

```ts
import { createCombatJuicePack, createOriginalThreeGame } from "@pressmake/three-runtime";
import { createThreeAudioBridge } from "@pressmake/three-runtime/audio-bridge";

const combatJuice = createCombatJuicePack();
const audio = createThreeAudioBridge({
  bgmUrl: "assets/audio/bgm-arena.mp3", // optional looping BGM (.mp3 / .wav / .ogg)
  bgmVolume: 0.34,
  sfxUrls: {
    swing: "assets/audio/sfx-swing.mp3",
    hit: "assets/audio/sfx-hit.mp3",
    ult: "assets/audio/sfx-ult.mp3",
    victory: "assets/audio/sfx-victory.mp3",
  },
  fallbackSynth: combatJuice.audio, // optional, owned by the game
  autoUnlockOnGesture: false, // the game shell handles the gesture
});

// Wire into createOriginalThreeGame:
// onAudioUnlock: (audioCtx) => { void audio.unlock(audioCtx); },
// audioTelemetry: () => audio.getAudioTelemetry(), // 6-field AnalyserNode metrics (audioMuted, audioUnlocked, audioContextState, audioCueCount, audioPeakDelta, audioOutputPeak)
// onReset: () => { combatJuice.reset(); audio.reset(); }, // preserves decoded AudioBuffer cache for instant restart
//
// In gameplay:
// audio.playSfx("swing", { pitchJitter: 0.06 });
// audio.playSfx("ult", { volume: 1.15, duckBgm: true, fallbackCue: "heavy_skill" }); // smoothly ducks BGM for 0.45s
// audio.setMuted(true) / audio.isMuted() / audio.stopBgm() / audio.startBgm() / audio.playBgm("assets/audio/bgm-boss.ogg") / audio.getStats() / audio.dispose()
```

- `createThreeAudioBridge` handles autoplay-safe first-gesture unlock, smooth BGM fade-in, decoded `AudioBuffer` caching across `reset()`, pitch jitter, BGM ducking, global mute, automatic fallback to `fallbackSynth` or built-in procedural synthesis when files are missing/loading/corrupt, and cancellation and node teardown in `dispose()`. The game disposes its own fallback synth.
- `getStats()` additionally reports `bgmLoaded`, `bgmPlaying`, `loadedSfxCues`, `failedSfxCues`, `bufferPlayedCount`, `fallbackPlayedCount`, `duckCount`, `lastCue`, and `audioRms`.

## 7. Editable Props & RuntimeSession (`/editable-props`, `/runtime-session`)

- `collectObjectMaterials(root)` collects visible mesh materials, skipping invisible ancestors, subtrees and materials.
- `extractObject3dEditableState(obj)` / `applyObject3dEditablePatch(obj, patch)` power live inspector transform & material edits.
- `createRuntimeSession(options?)` provides deterministic `step`, `present`, `applyEditCommand`, `createBookmark`, and `replayFromBookmark`.

### Clockwork RuntimeSession example

```ts
import type * as THREE from "three";
import { createRuntimeSession, type RuntimeEditCommandSource, type RuntimeGameDocument } from "@pressmake/three-runtime/runtime-session";
import { createClockworkPuzzleCraftSuite, createMechanismGraphCapability, createTurnOrTickPuzzleCapability } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";

export function mountClockwork(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
  const s = createRuntimeSession();
  const c = createClockworkPuzzleCraftSuite({ scene, recipe: "tactile-clockwork-diorama", session: s, viewport: { width: 1280, height: 720 } });
  const g = createMechanismGraphCapability({ nodes: [{ id: "g1", label: "Gear", kind: "gear", initialStep: 0, targetStep: 2, pos3D: [-1, 0.3, 0] }], edges: [] });
  const p = createTurnOrTickPuzzleCapability({ cameraStager: c.cameraStager });
  const doc: RuntimeGameDocument = {
    schemaVersion: 1, projectId: "vault", seed: 42, artRecipeId: "tactile-clockwork-diorama",
    inputActions: { schemaVersion: 1, actions: [{ actionId: "actuate:g1", label: "Turn", kind: "trigger", bindings: { keyboard: ["Space"], touch: ["turn"] } }] },
    entities: [{ entityId: "g1", label: "Gear", kind: "mechanism", editableProps: [{ key: "color", label: "Color", type: "color", group: "material", defaultValue: "#c69749", applyPolicy: "live" }] }],
    behaviorModules: [g.module.contract, p.contract],
  };
  s.load(doc, [g.module, p]);
  const bm = s.createBookmark("initial", "Open");
  const dt0 = 1 / 60; let acc = 0, turn = false;
  return {
    session: s, craft: c, bm,
    startFromGesture() { c.juice.unlockAudio(); c.cameraStager.setShot("core_action", { durationSec: 0.5 }); },
    turnGear() { turn = true; },
    setGearColor(color: string, op: string, src: RuntimeEditCommandSource = "inspector") {
      return s.applyEditCommand({ operationId: op, source: src, projectSessionEpoch: s.getProjectSessionEpoch(), expectedDocumentRevision: s.getDocumentRevision(), target: { kind: "entity_prop", entityId: "g1" }, patch: { color } });
    },
    stepFrame(dt: number) {
      const f = c.juice.consumeFrameDt(dt); acc += f.simDt;
      while (!f.frozen && acc >= dt0) { s.step(turn ? [{ tick: 0, actionId: "actuate:g1", value: 1, pressed: true }] : []); turn = false; acc -= dt0; }
      s.present(acc / dt0); c.cameraStager.step(f.vfxDt); c.cameraStager.applyToCamera(camera);
    },
    dispose: () => c.dispose(),
  };
}
```
