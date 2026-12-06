---
name: three-runtime-api
description: Concise quick reference of verified @pressmake/three-runtime public exports, lifecycle callbacks, ArtRecipe, stylized cel/outline/VFX, actor animation, and craft helpers.
triggers: [three-runtime, api, original-game, onfixedstep, onreset, art-recipe, stylized-cel, outline, animation-graph, humanoid, craft, three-3d]
---

# `@pressmake/three-runtime` Public API Quick Reference

Each section gives the public import paths. Keep gameplay simulation deterministic inside `onFixedStep` and `onReset`, with presentation updates in `onFrame`.

## 1. Shell & Deterministic Game Loop (`@pressmake/three-runtime` / `/original-game`)

```ts
createOriginalThreeGame<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
>(options: OriginalThreeGameOptions<TConfig>): OriginalThreeGameHandle<TConfig>
```

- Pass `title` and the optional `container`, `lookSpec`, `config`, `shellOptions`, or `touchActions` in the options object. Pass `src/look-spec.json` as `lookSpec` for the shell's live `world-art-recipe` control when using the built-in loop.
- Use `onInit(ctx)` to create the scene, `onReset(ctx, seed)` to reset simulation and entities from the seed or `ctx.rng()`, and `onFixedStep(ctx, dt, elapsed)` for physics, AI, timers and gameplay transforms at 60 Hz. `onFrame(ctx, dt, elapsed)` handles camera and presentation updates.
- `getState(ctx)` can return metrics, recent events and objects. `onTuningChange(values, changedKeys)` receives live tuning edits. Read local tuning values through `ctx.tuning`.
- `markStageSelectable(object, { objectId, kind, label })` is exported from the package root and returns the tagged object.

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

## 4. Actors, Animation Graph & Humanoid IK

Import `loadActorWithContract` from the root or `/actor-loader`, `createActorAnimationGraph` from the root, and the IK helpers from the root or `/rig`.

```ts
loadActorWithContract(opts: LoadActorWithContractOptions): {
  readonly container: THREE.Group;
  getState(): LoadedGlbAsset;
  readonly ready: Promise<LoadedGlbAsset>;
  dispose(): void;
}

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

## 6. Combat Juice & Arena Lighting (`/combat-juice`, `/render-pipeline`)

```ts
createCombatJuicePack(options?: CombatJuicePackOptions): CombatJuicePack
// methods: triggerSwing, triggerHit, triggerSkill, triggerKill, emitFloatingFeedback, stepFixed, step, unlockAudio, setMuted, setReducedMotion, dispose

createArenaLightingRig(scene: THREE.Scene, opts?: ArenaLightingRigOptions): ArenaLightingRigHandle
// presets: "arena-crisp" | "hero-daylight" | "twilight-clash"
createContactShadowPool(scene: THREE.Scene, opts?: ContactShadowPoolOptions): ContactShadowPoolHandle
createGroundingContactShadow(opts?: GroundingContactShadowOptions): GroundingContactShadowHandle
applyCharacterRimReadability(material: THREE.MeshStandardMaterial, opts?: CharacterRimReadabilityOptions)
```

## 7. Editable Props & RuntimeSession (`/editable-props`, `/runtime-session`)

- `collectObjectMaterials(root)` collects visible mesh materials, skipping invisible ancestors, subtrees and materials.
- `extractObject3dEditableState(obj)` / `applyObject3dEditablePatch(obj, patch)` power live inspector transform & material edits.
- `createRuntimeSession(options?)` provides deterministic `step`, `present`, `applyEditCommand`, `createBookmark`, and `replayFromBookmark`.
