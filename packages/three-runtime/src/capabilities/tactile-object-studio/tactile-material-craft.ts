import type * as THREE from "three";
import {
  createCraftProceduralTextures,
  type CraftProceduralTextureSet,
  type CraftRenderQuality,
  type CraftSurfaceRole,
} from "../../craft/procedural-materials.js";
import { collectObjectMaterials } from "../../editable-props.js";
import type { BoundArtRecipeFamilyId } from "../../look-spec-adapter.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeMigrationResult,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";

export type TactileMaterialFinishId = "ceramic" | "ash-wood" | "brushed-brass" | "matte-stone";

export interface TactileMaterialPreset {
  readonly finish: TactileMaterialFinishId;
  readonly baseColor: string;
  readonly roughness: number;
  readonly metalness: number;
  readonly glazeSheen: number;
  readonly rimLightIntensity: number;
  readonly acousticTag: string;
}

export const TACTILE_MATERIAL_PRESETS: Readonly<Record<TactileMaterialFinishId, TactileMaterialPreset>> = {
  ceramic: {
    finish: "ceramic",
    baseColor: "#d97a54",
    roughness: 0.56,
    metalness: 0.04,
    glazeSheen: 0.35,
    rimLightIntensity: 1.05,
    acousticTag: "terracotta-clink",
  },
  "ash-wood": {
    finish: "ash-wood",
    baseColor: "#b88b5a",
    roughness: 0.72,
    metalness: 0.02,
    glazeSheen: 0.18,
    rimLightIntensity: 0.9,
    acousticTag: "warm-wood-knock",
  },
  "brushed-brass": {
    finish: "brushed-brass",
    baseColor: "#c69749",
    roughness: 0.3,
    metalness: 0.82,
    glazeSheen: 0.55,
    rimLightIntensity: 1.35,
    acousticTag: "brass-detent-ring",
  },
  "matte-stone": {
    finish: "matte-stone",
    baseColor: "#8b857e",
    roughness: 0.86,
    metalness: 0.0,
    glazeSheen: 0.08,
    rimLightIntensity: 0.85,
    acousticTag: "stone-thud",
  },
};

/** Apply a finish as one declared edit so the document, undo and restart agree. */
export function getTactileMaterialFinishPatch(finish: TactileMaterialFinishId) {
  const preset = TACTILE_MATERIAL_PRESETS[finish];
  return { materialFinish: finish, surfaceColor: preset.baseColor,
    surfaceRoughness: preset.roughness, surfaceMetalness: preset.metalness,
    glazeSheen: preset.glazeSheen, turntableRimLight: preset.rimLightIntensity };
}

export const TACTILE_MATERIAL_CRAFT_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "materialFinish",
    label: "材质工艺族群",
    ownerComponent: "tactile-material-craft",
    type: "string",
    options: ["ceramic", "ash-wood", "brushed-brass", "matte-stone"],
    defaultValue: "ceramic",
    applyPolicy: "live",
    dependencyDomains: ["material", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "surfaceColor",
    label: "主材质颜色",
    ownerComponent: "tactile-material-craft",
    type: "color",
    defaultValue: "#d97a54",
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
    aliases: ["color", "颜色"],
  },
  {
    key: "surfaceRoughness",
    label: "表面粗糙度",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0.08,
    max: 0.96,
    step: 0.02,
    defaultValue: 0.56,
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
    aliases: ["roughness", "粗糙度"],
  },
  {
    key: "surfaceMetalness",
    label: "金属质感",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0,
    max: 0.95,
    step: 0.01,
    defaultValue: 0.04,
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
    aliases: ["metalness"],
  },
  {
    key: "glazeSheen",
    label: "釉面微光泽",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0,
    max: 1.0,
    step: 0.05,
    defaultValue: 0.35,
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
  },
  {
    key: "turntableRimLight",
    label: "展台轮廓光强度",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0,
    max: 2.5,
    step: 0.05,
    defaultValue: 1.05,
    applyPolicy: "live",
    dependencyDomains: ["material", "scene"],
    impactScope: "declared_param",
  },
];

export interface TactileMaterialCraftState {
  readonly tick: number;
  readonly finish: TactileMaterialFinishId;
  readonly color: string;
  readonly roughness: number;
  readonly metalness: number;
  readonly glazeSheen: number;
  readonly rimLightIntensity: number;
  readonly effectiveRoughness: number;
  readonly artRecipeId: string;
  readonly acousticTag: string;
  readonly materialUpdatesApplied: number;
}

export interface TactileMaterialCraftOptions {
  readonly moduleId?: string;
  readonly targetObjectProvider?: () => THREE.Object3D | null;
  readonly rimLight?: THREE.Light;
  /** Synthesize and bind deterministic procedural micro-textures (ceramic/wood/brass/stone) in present(). */
  readonly enableProceduralTextures?: boolean;
  readonly quality?: CraftRenderQuality;
  readonly seed?: number;
  readonly onPresent?: (state: Readonly<TactileMaterialCraftState>, view: RuntimeViewContext) => void;
}

function isFinishId(v: unknown): v is TactileMaterialFinishId {
  return v === "ceramic" || v === "ash-wood" || v === "brushed-brass" || v === "matte-stone";
}

function finishToCraftSpec(finish: TactileMaterialFinishId): {
  readonly family: BoundArtRecipeFamilyId;
  readonly role: CraftSurfaceRole;
} {
  switch (finish) {
    case "brushed-brass":
      return { family: "tactile-clockwork-diorama", role: "primary" };
    case "ash-wood":
      return { family: "tactile-clockwork-diorama", role: "secondary" };
    case "matte-stone":
      return { family: "sunlit-craft-ceramic", role: "ground" };
    default:
      return { family: "sunlit-craft-ceramic", role: "primary" };
  }
}

/**
 * Composable PBR craft material & micro-lighting capability for tactile tabletop/studio objects.
 * Supports ceramic/wood/metal/stone material response, procedural micro-textures, live ArtRecipe palette
 * synchronization, and Three.js material patching.
 */
export function createTactileMaterialCraftCapability(
  options: TactileMaterialCraftOptions = {},
): RuntimeBehaviorModule<TactileMaterialCraftState> & { dispose(): void } {
  const moduleId = options.moduleId?.trim() || "cap.tactile-studio.material-craft";
  let activeProcedural: CraftProceduralTextureSet | null = null;
  let activeProceduralKey = "";
  let disposed = false;
  const originalMaps = new Map<THREE.MeshStandardMaterial,
    Pick<THREE.MeshStandardMaterial, "map" | "roughnessMap" | "normalMap" | "color">>();

  const restoreMaps = (material: THREE.MeshStandardMaterial) => {
    const original = originalMaps.get(material);
    if (!original || !activeProcedural) return;
    if (material.map === activeProcedural.albedoMap) {
      material.map = original.map;
      if (material.color.getHex() === 0xffffff) material.color.copy(original.color);
    }
    if (material.roughnessMap === activeProcedural.roughnessMap) material.roughnessMap = original.roughnessMap;
    if (material.normalMap === activeProcedural.normalMap) material.normalMap = original.normalMap;
    material.needsUpdate = true;
    originalMaps.delete(material);
  };

  const releaseProcedural = () => {
    for (const material of originalMaps.keys()) restoreMaps(material);
    activeProcedural?.dispose();
    activeProcedural = null;
    activeProceduralKey = "";
  };

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseProcedural();
    },
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["material.pbr_craft", "material.art_recipe_sync", "scene.turntable_rim_light"],
      declaredEditableProps: [],
      declaredParameters: TACTILE_MATERIAL_CRAFT_PARAMETERS,
    },

    init(ctx) {
      const finishRaw = ctx.getParam("materialFinish");
      const finish: TactileMaterialFinishId = isFinishId(finishRaw) ? finishRaw : "ceramic";
      const preset = TACTILE_MATERIAL_PRESETS[finish];
      const recipe = ctx.getArtRecipe();
      const color =
        typeof ctx.getParam("surfaceColor") === "string"
          ? (ctx.getParam("surfaceColor") as string)
          : (recipe?.palette.primary ?? preset.baseColor);
      const roughness =
        typeof ctx.getParam("surfaceRoughness") === "number"
          ? (ctx.getParam("surfaceRoughness") as number)
          : preset.roughness;
      const metalness =
        typeof ctx.getParam("surfaceMetalness") === "number"
          ? (ctx.getParam("surfaceMetalness") as number)
          : preset.metalness;
      const glazeSheen =
        typeof ctx.getParam("glazeSheen") === "number"
          ? (ctx.getParam("glazeSheen") as number)
          : preset.glazeSheen;
      const rimLightIntensity =
        typeof ctx.getParam("turntableRimLight") === "number"
          ? (ctx.getParam("turntableRimLight") as number)
          : preset.rimLightIntensity;

      return {
        tick: 0,
        finish,
        color,
        roughness,
        metalness,
        glazeSheen,
        rimLightIntensity,
        effectiveRoughness: Math.max(0.08, roughness - glazeSheen * 0.25),
        artRecipeId: recipe?.id ?? "sunlit-craft-ceramic",
        acousticTag: preset.acousticTag,
        materialUpdatesApplied: 0,
      };
    },

    step(state, _actions, _fixedDt, ctx): RuntimeBehaviorStepOutput<TactileMaterialCraftState> {
      const recipe = ctx.getArtRecipe();
      const recipeId = recipe?.id ?? state.artRecipeId;
      const recipeChanged = recipeId !== state.artRecipeId;

      // Visual parameters are authoritative document values. A family switch
      // must not silently overwrite them outside EditCommand/undo history.
      const { roughness, metalness, color } = state;

      return {
        state: {
          ...state,
          tick: ctx.tick,
          color,
          roughness,
          metalness,
          effectiveRoughness: Number(Math.max(0.08, roughness - state.glazeSheen * 0.25).toFixed(4)),
          artRecipeId: recipeId,
          materialUpdatesApplied: state.materialUpdatesApplied + (recipeChanged ? 1 : 0),
        },
        events: recipeChanged
          ? [
              {
                kind: "material_art_recipe_synced",
                tick: ctx.tick,
                sourceModuleId: moduleId,
                channel: "vfx",
                payload: { artRecipeId: recipeId, color, roughness, metalness },
              },
            ]
          : [],
      };
    },

    onParamChange(state, patch) {
      let finish = state.finish;
      let color = state.color;
      let roughness = state.roughness;
      let metalness = state.metalness;
      let glazeSheen = state.glazeSheen;
      let rimLightIntensity = state.rimLightIntensity;
      let acousticTag = state.acousticTag;

      if (isFinishId(patch.materialFinish)) {
        finish = patch.materialFinish;
        const preset = TACTILE_MATERIAL_PRESETS[finish];
        acousticTag = preset.acousticTag;
      }
      if (typeof patch.surfaceColor === "string") color = patch.surfaceColor;
      if (typeof patch.surfaceRoughness === "number") roughness = patch.surfaceRoughness;
      if (typeof patch.surfaceMetalness === "number") metalness = patch.surfaceMetalness;
      if (typeof patch.glazeSheen === "number") glazeSheen = patch.glazeSheen;
      if (typeof patch.turntableRimLight === "number") rimLightIntensity = patch.turntableRimLight;

      return {
        ...state,
        finish,
        color,
        roughness,
        metalness,
        glazeSheen,
        rimLightIntensity,
        acousticTag,
        effectiveRoughness: Number(Math.max(0.08, roughness - glazeSheen * 0.25).toFixed(4)),
        materialUpdatesApplied: state.materialUpdatesApplied + 1,
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return { moduleId, schemaVersion: 1, tick: state.tick, data: { ...state } };
    },

    restore(snap): TactileMaterialCraftState {
      return { ...(snap.data as TactileMaterialCraftState) };
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<TactileMaterialCraftState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported tactile-material-craft schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, viewContext) {
      if (disposed) return;
      const target = options.targetObjectProvider?.();
      if (!target) releaseProcedural();
      if (target) {
        if (options.enableProceduralTextures) {
          const procKey = `${readonlyState.finish}|${readonlyState.color}|${options.quality ?? "balanced"}|${options.seed ?? 202}`;
          if (procKey !== activeProceduralKey) {
            const spec = finishToCraftSpec(readonlyState.finish);
            const nextProcedural = createCraftProceduralTextures(spec.family, {
              role: spec.role,
              baseColor: readonlyState.color,
              quality: options.quality ?? "balanced",
              seed: options.seed ?? 202,
            });
            releaseProcedural();
            activeProcedural = nextProcedural;
            activeProceduralKey = procKey;
          }
        }
        const mats = collectObjectMaterials(target);
        const currentMaterials = new Set(mats);
        for (const material of originalMaps.keys()) {
          if (!currentMaterials.has(material)) restoreMaps(material);
        }
        for (const mat of mats) {
          const standard = mat as THREE.MeshStandardMaterial;
          const textured = standard.isMeshStandardMaterial ? activeProcedural : null;
          if (textured) {
            if (!originalMaps.has(standard)) {
              originalMaps.set(standard, {
                map: standard.map,
                roughnessMap: standard.roughnessMap,
                normalMap: standard.normalMap,
                color: standard.color.clone(),
              });
            }
            standard.map = textured.albedoMap;
            standard.roughnessMap = textured.roughnessMap;
            standard.normalMap = textured.normalMap;
          }
          if (mat.color && typeof mat.color.set === "function") {
            mat.color.set(textured ? "#ffffff" : readonlyState.color);
          }
          if (typeof mat.roughness === "number") {
            mat.roughness = readonlyState.effectiveRoughness;
          }
          if (typeof mat.metalness === "number") {
            mat.metalness = readonlyState.metalness;
          }
          mat.needsUpdate = true;
        }
      }
      if (options.rimLight) {
        options.rimLight.intensity = readonlyState.rimLightIntensity;
      }
      options.onPresent?.(readonlyState, viewContext);
    },

    getDiagnostics(state) {
      return {
        materialFinish: state.finish,
        surfaceColor: state.color,
        effectiveRoughness: state.effectiveRoughness,
        surfaceMetalness: state.metalness,
        artRecipeId: state.artRecipeId,
        materialUpdatesApplied: state.materialUpdatesApplied,
      };
    },
  };
}
