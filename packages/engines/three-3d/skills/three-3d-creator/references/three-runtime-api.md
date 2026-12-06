---
name: three-runtime-api
description: Concise quick reference of verified @pressmake/three-runtime public exports, lifecycle callbacks, ArtRecipe, stylized cel/outline/VFX, actor animation, and craft helpers.
triggers: [three-runtime, api, original-game, onfixedstep, onreset, art-recipe, stylized-cel, outline, animation-graph, humanoid, craft, three-3d]
---

# `@pressmake/three-runtime` Public API Quick Reference

All symbols below are exported from `@pressmake/three-runtime` (and matching subpaths). Keep gameplay simulation deterministic inside `onFixedStep` / `onReset(ctx, seed)` and presentation-only work in `onFrame`.

## 1. Shell & Deterministic Game Loop (`@pressmake/three-runtime` / `/original-game`)

```ts
createOriginalThreeGame<TConfig>({
  container,            // HTMLElement | null
  lookSpec,             // src/look-spec.json -> auto-binds "world-art-recipe"
  config,               // src/config.json ({ schemaVersion, specs, values, playtestMode })
  title,
  shellOptions?,        // { cameraPosition?, cameraLookAt?, ... }
  touchActions?,        // [{ id, label, kind?: "button" | "hold", side?: "left" | "right", accent? }]
  onInit?(ctx),
  onReset?(ctx, seed),  // reset ALL simulation & entity state deterministically from seed / ctx.rng()
  onStart?(ctx),
  onFixedStep?(ctx, fixedDt, elapsed), // FIXED_DT = 1/60; all physics, AI, timers, gameplay transforms
  onFrame?(ctx, dt, elapsed),          // render/camera/VFX interpolation only (never diverge state!)
  onTuningChange?(values, changedKeys),
  onObjectPatch?(entityId, patch, ctx, meta),
  onTouchAction?(actionId, active),
  onAudioUnlock?(audioCtx?),
  getState?(ctx),       // -> { metrics?, recentEvents?, objects? }
  runSelfTests?(ctx),
}): OriginalThreeGameHandle<TConfig>
```

- `ctx`: `{ shell, scene, camera, renderer, phase, seed, sceneId, tick, elapsed, rng, tuning, getTuning, setTuning, setFocalObject, getOccluders, setPhase, setStatusText, pushEvent, isTouchActionActive, unlockAudio, start, pause, resume, restart, reset }`.
- `markStageSelectable(object3d, { objectId, kind, label, assetSlotId?, tuningKeys? })` tags clickable objects for stage picking.

## 2. Live ArtRecipe (`@pressmake/three-runtime` / `/live-art-recipe`)

```ts
LIVE_ART_RECIPE_OBJECT_ID // "world-art-recipe"
bindSceneLiveArtRecipe({
  scene,
  extraScenes?,
  renderer?,
  world?,               // WorldPresentationHandle
  skyRig?,              // AtmosphericSkyRig
  lights?,
  tintMaterials?,       // default true
  materialTintStrength?,
  fogMode?,             // "auto" | "preserve-null" | "exp2"
  exactWorldRigIntensities?,
  onApply?(recipe, recipeId),
}): LiveArtRecipeBinding // { descriptor, getCurrentId, getCurrentRecipe, getDescriptor, apply, applyObjectPatch, dispose }
```

- Curated families: `"sunlit-craft-ceramic"`, `"kinetic-arcade-coastal"`, `"tactile-clockwork-diorama"`, `"atmospheric-twilight-noir"` (plus `"original"`).

## 3. Stylized Cel, Smooth Outlines & Cel Smoke (`/cel-material`, `/stylized-vfx`)

```ts
createCelLightingController(opts?: CelLightingOptions): CelLightingController
createStylizedCelMaterial({
  color,
  scene?,               // auto-binds scene lighting controller
  lighting?,            // or explicit CelLightingController
  shadowTint?, midTint?, highlightTint?, sunWarmColor?,
  shadowThreshold?, highlightThreshold?, highlightLift?,
  halftoneShadows?,     // boolean | { scale?, intensity? }
}): StylizedCelMaterial

attachSmoothOutline(root: THREE.Object3D, opts?: {
  thickness?, minWidth?, maxWidth?, color?, maxDistance?, fogFactor?,
  scene?, lighting?, skipTransparent?, filter?(mesh),
}): SmoothOutlineHandle

createMergedCelSmoke(
  scene: THREE.Scene,
  bus?: ContactBus | null,
  opts?: MergedCelSmokeOptions, // { style?: "compact" | "bold-drift-plume", ... }
): MergedCelSmokeHandle
```

## 4. Actors, Animation Graph & Humanoid IK (`/actor-loader`, `/animation-graph`, `/rig`)

```ts
loadActorWithContract({
  glbUrl, contractUrl?, scene?, fallback?, onLoaded?,
}): { container: THREE.Group; getState(): LoadedGlbAsset; ready: Promise<LoadedGlbAsset>; dispose(): void }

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

createStylizedArticulatedRig(palette?: { suit?, accent?, scarf?, visor? }): THREE.Group
solveTwoBoneIk(rootPos, midPos, endPos, targetPos, poleHint?): TwoBoneIkSolution
```

## 5. Offline Craft Pack (`@pressmake/three-runtime/craft`)

```ts
createCraftProceduralTextures(recipeOrFamily, opts?: CraftProceduralTextureOptions): CraftProceduralTextureSet
createCraftMaterial(opts: CraftMaterialOptions): CraftMaterialHandle // { material, textures, setRecipe, dispose }
createCraftSkyBackdrop(scene, recipeOrFamily, opts?: CraftSkyBackdropOptions): CraftSkyBackdropHandle
applyCraftFinishToObject(object, recipeOrFamily, opts?: ApplyCraftFinishOptions): CraftObjectFinishHandle
createCraftCameraStager(options: CraftCameraStagerOptions): CraftCameraStagerHandle
createCraftAudioSynth(options?: CraftAudioSynthOptions): CraftAudioSynthHandle
createCraftJuiceController(options?: CraftJuiceControllerOptions): CraftJuiceControllerHandle
```

## 6. Editable Props & RuntimeSession (`/editable-props`, `/runtime-session`)

- `collectObjectMaterials(root)` collects visible mesh materials (skipping `visible === false` subtrees so hidden VFX/victory props never override the hero's primary color).
- `extractObject3dEditableState(obj)` / `applyObject3dEditablePatch(obj, patch)` power live inspector transform & material edits.
- `createRuntimeSession(options?)` provides deterministic `step`, `present`, `applyEditCommand`, `createBookmark`, and `replayFromBookmark`.
