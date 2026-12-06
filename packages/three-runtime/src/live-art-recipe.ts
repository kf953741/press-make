import * as THREE from "three";
import type { AtmosphericSkyRig } from "./atmosphere.js";
import type {
  RuntimeEditApplyPolicy,
  RuntimeEditablePropSpec,
  RuntimeEditablePropValue,
  RuntimeObjectPatchMeta,
} from "./editable-props.js";
import type { ThreeGameShellHandle } from "./game-shell.js";
import {
  BOUND_ART_RECIPE_FAMILY_IDS,
  coerceBoundArtRecipe,
  type BoundArtRecipe,
  type BoundArtRecipeFamilyId,
} from "./look-spec-adapter.js";
import type { WorldPresentationHandle } from "./world-presentation.js";

export const LIVE_ART_RECIPE_OBJECT_ID = "world-art-recipe" as const;

export const LIVE_ART_RECIPE_OPTIONS = ["original", ...BOUND_ART_RECIPE_FAMILY_IDS] as const;
export type LiveArtRecipeValue = (typeof LIVE_ART_RECIPE_OPTIONS)[number];

export interface LiveArtRecipeDescriptor {
  readonly sceneId?: string;
  readonly objectId: typeof LIVE_ART_RECIPE_OBJECT_ID;
  readonly kind: "art_recipe";
  readonly label: string;
  readonly pickable: false;
  readonly editableProps: readonly RuntimeEditablePropSpec[];
  readonly props: { artRecipeId: LiveArtRecipeValue };
}

export interface LiveArtRecipeStageAck {
  readonly ok: boolean;
  readonly operationId?: string;
  readonly appliedRevision: number;
  readonly entityId: typeof LIVE_ART_RECIPE_OBJECT_ID;
  readonly appliedProps: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly applyPolicy: RuntimeEditApplyPolicy;
  readonly error?: string;
}

export interface LiveArtRecipePatchResponse {
  readonly ok: boolean;
  readonly objectId: typeof LIVE_ART_RECIPE_OBJECT_ID;
  readonly appliedKeys: string[];
  readonly rejectedKeys: string[];
  readonly props: { readonly artRecipeId: LiveArtRecipeValue };
  readonly appliedRevision: number;
  readonly applyPolicy: RuntimeEditApplyPolicy;
  readonly operationId?: string;
  readonly error?: string;
  readonly ack: LiveArtRecipeStageAck;
}

export interface BindSceneLiveArtRecipeOptions {
  readonly scene: THREE.Scene;
  readonly extraScenes?: readonly (THREE.Scene | null | undefined)[];
  readonly renderer?: THREE.WebGLRenderer | null;
  readonly world?: Pick<WorldPresentationHandle, "sunLight" | "hemiLight" | "lighting" | "sky"> | null;
  readonly skyRig?: Pick<AtmosphericSkyRig, "skyMesh" | "sunLight" | "hemiLight" | "rimLight"> | null;
  readonly lights?: readonly THREE.Light[];
  readonly tintMaterials?: boolean;
  readonly materialTintStrength?: number;
  readonly fogMode?: "auto" | "preserve-null" | "exp2";
  readonly exactWorldRigIntensities?: boolean;
  readonly onApply?: (recipe: BoundArtRecipe | null, recipeId: LiveArtRecipeValue) => void;
}

export interface LiveArtRecipeBinding {
  readonly descriptor: LiveArtRecipeDescriptor;
  getCurrentId(): LiveArtRecipeValue;
  getCurrentRecipe(): BoundArtRecipe | null;
  getDescriptor(sceneId?: string): LiveArtRecipeDescriptor;
  apply(value: unknown): LiveArtRecipeValue;
  applyObjectPatch(
    objectId: string,
    rawPatch: Readonly<Record<string, unknown>>,
    meta?: RuntimeObjectPatchMeta,
  ): LiveArtRecipePatchResponse | null;
  dispose(): void;
}

interface MaterialMoodGrade {
  readonly tintHex: string;
  readonly tintBlend: number;
  readonly satShift: number;
  readonly lightScale: number;
  readonly roughnessTarget?: number;
  readonly roughnessBlend?: number;
  readonly metalnessScale?: number;
  readonly metalnessAdd?: number;
  readonly emissiveScale: number;
  readonly keyIntensityScale: number;
  readonly hemiIntensityScale: number;
  readonly fillIntensityScale: number;
  readonly exposureScale: number;
  readonly fogRangeScale: number;
  readonly backgroundColor: "zenith" | "horizon" | "blend";
}

const FAMILY_MOOD_GRADES: Readonly<Record<BoundArtRecipeFamilyId, MaterialMoodGrade>> = {
  "sunlit-craft-ceramic": {
    tintHex: "#f2d8bc",
    tintBlend: 0.25,
    satShift: -0.05,
    lightScale: 1.03,
    roughnessTarget: 0.78,
    roughnessBlend: 0.35,
    metalnessScale: 0.55,
    emissiveScale: 0.92,
    keyIntensityScale: 1.04,
    hemiIntensityScale: 1.04,
    fillIntensityScale: 0.96,
    exposureScale: 1.0,
    fogRangeScale: 1.04,
    backgroundColor: "blend",
  },
  "kinetic-arcade-coastal": {
    tintHex: "#fff7e2",
    tintBlend: 0.12,
    satShift: 0.14,
    lightScale: 1.05,
    roughnessTarget: 0.52,
    roughnessBlend: 0.2,
    metalnessScale: 0.95,
    emissiveScale: 1.08,
    keyIntensityScale: 1.16,
    hemiIntensityScale: 1.12,
    fillIntensityScale: 1.08,
    exposureScale: 1.04,
    fogRangeScale: 1.15,
    backgroundColor: "zenith",
  },
  "tactile-clockwork-diorama": {
    tintHex: "#ead6b0",
    tintBlend: 0.22,
    satShift: -0.03,
    lightScale: 0.98,
    roughnessTarget: 0.34,
    roughnessBlend: 0.32,
    metalnessAdd: 0.14,
    emissiveScale: 1.0,
    keyIntensityScale: 1.08,
    hemiIntensityScale: 0.98,
    fillIntensityScale: 1.02,
    exposureScale: 1.01,
    fogRangeScale: 1.06,
    backgroundColor: "blend",
  },
  "atmospheric-twilight-noir": {
    tintHex: "#6f96ce",
    tintBlend: 0.3,
    satShift: 0.04,
    lightScale: 0.78,
    roughnessTarget: 0.24,
    roughnessBlend: 0.35,
    metalnessAdd: 0.12,
    emissiveScale: 1.32,
    keyIntensityScale: 0.74,
    hemiIntensityScale: 0.64,
    fillIntensityScale: 1.24,
    exposureScale: 0.94,
    fogRangeScale: 0.78,
    backgroundColor: "zenith",
  },
};

type TintableMaterial = THREE.Material & {
  color?: THREE.Color;
  emissive?: THREE.Color;
  emissiveIntensity?: number;
  roughness?: number;
  metalness?: number;
};

interface MaterialBaseline {
  readonly color?: THREE.Color;
  readonly emissive?: THREE.Color;
  readonly emissiveIntensity?: number;
  readonly roughness?: number;
  readonly metalness?: number;
}

interface LightBaseline {
  readonly color: THREE.Color;
  readonly groundColor?: THREE.Color;
  readonly intensity: number;
}

interface SceneBaseline {
  readonly background: THREE.Scene["background"];
  readonly fog: THREE.Scene["fog"];
}

interface SkyRigBaseline {
  readonly uZenith?: THREE.Color;
  readonly uHorizon?: THREE.Color;
  readonly uAir?: THREE.Color;
  readonly uSunColor?: THREE.Color;
  readonly sunColor: THREE.Color;
  readonly sunIntensity: number;
  readonly hemiSky: THREE.Color;
  readonly hemiGround: THREE.Color;
  readonly hemiIntensity: number;
  readonly rimColor: THREE.Color;
  readonly rimIntensity: number;
}

interface WorldBaseline {
  readonly sun: THREE.Color;
  readonly sunIntensity: number;
  readonly hemiSky: THREE.Color;
  readonly hemiGround: THREE.Color;
  readonly hemiIntensity: number;
  readonly fogWarm: THREE.Color;
  readonly fogCool: THREE.Color;
  readonly shadow: THREE.Color;
  readonly zenith?: THREE.Color;
  readonly midSky?: THREE.Color;
}

const VALID_OPTION_SET = new Set<string>(LIVE_ART_RECIPE_OPTIONS);
const tmpColor = new THREE.Color();
const tmpTint = new THREE.Color();
const tmpHsl = { h: 0, s: 0, l: 0 };

function isTintableLitMaterial(material: THREE.Material | null | undefined): material is TintableMaterial {
  if (!material) return false;
  if (material.userData?.pmIgnoreArtRecipe === true) return false;
  return (
    material instanceof THREE.MeshStandardMaterial ||
    material instanceof THREE.MeshPhysicalMaterial ||
    material instanceof THREE.MeshLambertMaterial ||
    material instanceof THREE.MeshPhongMaterial
  );
}

function shouldSkipObjectForMaterialTint(obj: THREE.Object3D): boolean {
  if (obj.userData?.pmIgnoreArtRecipe === true) return true;
  const role = obj.userData?.pressmakeRole;
  return role === "sky" || role === "vfx";
}

function resolveRecipeBackgroundColor(recipe: BoundArtRecipe, mode: MaterialMoodGrade["backgroundColor"]): THREE.Color {
  if (mode === "horizon") return new THREE.Color(recipe.palette.skyHorizon);
  if (mode === "blend") {
    return new THREE.Color(recipe.palette.skyZenith).lerp(new THREE.Color(recipe.palette.skyHorizon), 0.45);
  }
  return new THREE.Color(recipe.palette.skyZenith);
}

function createEditablePropSpec(): RuntimeEditablePropSpec {
  return {
    key: "artRecipeId",
    label: "画风",
    type: "string",
    group: "material",
    options: [...LIVE_ART_RECIPE_OPTIONS],
    defaultValue: "original",
    applyPolicy: "live",
  };
}

/**
 * Safely binds `world-art-recipe` live switching onto any Three.js scene
 * (with optional `WorldPresentationHandle`, `AtmosphericSkyRig`, extra scenes, and renderer).
 *
 * Zero-regression guarantee: calling `bindSceneLiveArtRecipe` never mutates any Three.js
 * scene property, light, fog, uniform, or material until a non-`"original"` recipe is applied.
 * Switching back to `"original"` restores every modified property to its exact original baseline.
 */
export function bindSceneLiveArtRecipe(options: BindSceneLiveArtRecipeOptions): LiveArtRecipeBinding {
  const {
    scene,
    renderer = null,
    world = null,
    skyRig = null,
    tintMaterials = true,
    materialTintStrength = 1,
    fogMode = "auto",
    exactWorldRigIntensities = false,
    onApply,
  } = options;

  const extraScenes = (options.extraScenes ?? []).filter((s): s is THREE.Scene => Boolean(s));
  const allScenes: THREE.Scene[] = [scene, ...extraScenes];
  const strength = Math.max(0, Math.min(1.5, Number.isFinite(materialTintStrength) ? materialTintStrength : 1));

  let currentId: LiveArtRecipeValue = "original";
  let lastAppliedRevision = 0;
  let hasCapturedBaseline = false;

  const sceneBaselines = new Map<THREE.Scene, SceneBaseline>();
  const lightBaselines = new Map<THREE.Light, LightBaseline>();
  const materialBaselines = new Map<TintableMaterial, MaterialBaseline>();
  let rendererBaseline: { exposure: number; clearColor: THREE.Color; clearAlpha: number } | null = null;
  let worldBaseline: WorldBaseline | null = null;
  let skyRigBaseline: SkyRigBaseline | null = null;

  const descriptor: LiveArtRecipeDescriptor = {
    objectId: LIVE_ART_RECIPE_OBJECT_ID,
    kind: "art_recipe",
    label: "画风",
    pickable: false,
    editableProps: [createEditablePropSpec()],
    props: { artRecipeId: "original" },
  };

  function captureRendererBaseline(): void {
    if (!renderer || rendererBaseline) return;
    const clearColor = new THREE.Color();
    if (typeof renderer.getClearColor === "function") {
      renderer.getClearColor(clearColor);
    }
    const clearAlpha = typeof renderer.getClearAlpha === "function" ? renderer.getClearAlpha() : 1;
    rendererBaseline = {
      exposure: typeof renderer.toneMappingExposure === "number" ? renderer.toneMappingExposure : 1,
      clearColor,
      clearAlpha,
    };
  }

  function captureWorldBaseline(): void {
    if (!world || worldBaseline) return;
    const skyUniforms = world.sky?.domeMaterial?.uniforms;
    worldBaseline = {
      sun: world.sunLight.color.clone(),
      sunIntensity: world.sunLight.intensity,
      hemiSky: world.hemiLight.color.clone(),
      hemiGround: world.hemiLight.groundColor.clone(),
      hemiIntensity: world.hemiLight.intensity,
      fogWarm: world.lighting.uniforms.uFogWarmColor.value.clone(),
      fogCool: world.lighting.uniforms.uFogCoolColor.value.clone(),
      shadow: world.lighting.uniforms.uShadowTint.value.clone(),
      ...(skyUniforms?.uZenithCol?.value ? { zenith: skyUniforms.uZenithCol.value.clone() } : {}),
      ...(skyUniforms?.uMidSkyCol?.value ? { midSky: skyUniforms.uMidSkyCol.value.clone() } : {}),
    };
  }

  function captureSkyRigBaseline(): void {
    if (!skyRig || skyRigBaseline) return;
    const mat = skyRig.skyMesh.material as THREE.ShaderMaterial | undefined;
    const uniforms = mat?.uniforms;
    skyRigBaseline = {
      ...(uniforms?.uZenith?.value instanceof THREE.Color ? { uZenith: uniforms.uZenith.value.clone() } : {}),
      ...(uniforms?.uHorizon?.value instanceof THREE.Color ? { uHorizon: uniforms.uHorizon.value.clone() } : {}),
      ...(uniforms?.uAir?.value instanceof THREE.Color ? { uAir: uniforms.uAir.value.clone() } : {}),
      ...(uniforms?.uSunColor?.value instanceof THREE.Color ? { uSunColor: uniforms.uSunColor.value.clone() } : {}),
      sunColor: skyRig.sunLight.color.clone(),
      sunIntensity: skyRig.sunLight.intensity,
      hemiSky: skyRig.hemiLight.color.clone(),
      hemiGround: skyRig.hemiLight.groundColor.clone(),
      hemiIntensity: skyRig.hemiLight.intensity,
      rimColor: skyRig.rimLight.color.clone(),
      rimIntensity: skyRig.rimLight.intensity,
    };
  }

  function snapshotDynamicSceneEntities(): void {
    const currentLights = new Set<THREE.Light>();
    const currentMaterials = new Set<TintableMaterial>();
    const reservedLights = new Set<THREE.Light>();
    if (world) {
      reservedLights.add(world.sunLight);
      reservedLights.add(world.hemiLight);
    }
    if (skyRig) {
      reservedLights.add(skyRig.sunLight);
      reservedLights.add(skyRig.hemiLight);
      reservedLights.add(skyRig.rimLight);
    }

    const collectLight = (light: THREE.Light) => {
      if (reservedLights.has(light)) return;
      currentLights.add(light);
      if (lightBaselines.has(light)) return;
      lightBaselines.set(light, {
        color: light.color.clone(),
        ...(light instanceof THREE.HemisphereLight ? { groundColor: light.groundColor.clone() } : {}),
        intensity: light.intensity,
      });
    };

    if (options.lights) {
      for (const light of options.lights) collectLight(light);
    }

    for (const targetScene of allScenes) {
      if (!sceneBaselines.has(targetScene)) {
        sceneBaselines.set(targetScene, {
          background: targetScene.background,
          fog: targetScene.fog,
        });
      }

      targetScene.traverse((obj) => {
        if (!options.lights && obj instanceof THREE.Light) {
          collectLight(obj);
        }
        if (!tintMaterials || shouldSkipObjectForMaterialTint(obj)) return;
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh || !mesh.material) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          if (!isTintableLitMaterial(mat)) continue;
          currentMaterials.add(mat);
          if (materialBaselines.has(mat)) continue;
          materialBaselines.set(mat, {
            ...(mat.color instanceof THREE.Color ? { color: mat.color.clone() } : {}),
            ...(mat.emissive instanceof THREE.Color ? { emissive: mat.emissive.clone() } : {}),
            ...(typeof mat.emissiveIntensity === "number" ? { emissiveIntensity: mat.emissiveIntensity } : {}),
            ...(typeof mat.roughness === "number" ? { roughness: mat.roughness } : {}),
            ...(typeof mat.metalness === "number" ? { metalness: mat.metalness } : {}),
          });
        }
      });
    }

    // A seed change can replace entire terrain and prop groups. Release their snapshots
    // after restoring any shared material or light that could be attached again later.
    for (const [light, base] of lightBaselines) {
      if (currentLights.has(light)) continue;
      restoreLight(light, base);
      lightBaselines.delete(light);
    }
    for (const [mat, base] of materialBaselines) {
      if (currentMaterials.has(mat)) continue;
      restoreMaterial(mat, base);
      materialBaselines.delete(mat);
    }
  }

  function ensureBaselineCaptured(): void {
    if (!hasCapturedBaseline) {
      captureRendererBaseline();
      captureWorldBaseline();
      captureSkyRigBaseline();
      hasCapturedBaseline = true;
    }
    snapshotDynamicSceneEntities();
  }

  function restoreBaseline(): void {
    if (!hasCapturedBaseline) return;

    for (const [targetScene, base] of sceneBaselines) {
      targetScene.background = base.background;
      targetScene.fog = base.fog;
    }

    if (renderer && rendererBaseline) {
      renderer.toneMappingExposure = rendererBaseline.exposure;
      if (typeof renderer.setClearColor === "function") {
        renderer.setClearColor(rendererBaseline.clearColor, rendererBaseline.clearAlpha);
      }
    }

    if (world && worldBaseline) {
      world.sunLight.color.copy(worldBaseline.sun);
      world.sunLight.intensity = worldBaseline.sunIntensity;
      world.hemiLight.color.copy(worldBaseline.hemiSky);
      world.hemiLight.groundColor.copy(worldBaseline.hemiGround);
      world.hemiLight.intensity = worldBaseline.hemiIntensity;
      world.lighting.updateSunLight(
        world.lighting.uniforms.uSunDirWorld.value,
        world.sunLight.color,
        worldBaseline.shadow,
        world.sunLight.intensity,
      );
      world.lighting.updateFog(worldBaseline.fogWarm, worldBaseline.fogCool);
      const skyUniforms = world.sky?.domeMaterial?.uniforms;
      if (skyUniforms) {
        if (worldBaseline.zenith) skyUniforms.uZenithCol?.value.copy(worldBaseline.zenith);
        if (worldBaseline.midSky) skyUniforms.uMidSkyCol?.value.copy(worldBaseline.midSky);
      }
    }

    if (skyRig && skyRigBaseline) {
      const mat = skyRig.skyMesh.material as THREE.ShaderMaterial | undefined;
      const uniforms = mat?.uniforms;
      if (uniforms) {
        if (skyRigBaseline.uZenith && uniforms.uZenith?.value instanceof THREE.Color) {
          uniforms.uZenith.value.copy(skyRigBaseline.uZenith);
        }
        if (skyRigBaseline.uHorizon && uniforms.uHorizon?.value instanceof THREE.Color) {
          uniforms.uHorizon.value.copy(skyRigBaseline.uHorizon);
        }
        if (skyRigBaseline.uAir && uniforms.uAir?.value instanceof THREE.Color) {
          uniforms.uAir.value.copy(skyRigBaseline.uAir);
        }
        if (skyRigBaseline.uSunColor && uniforms.uSunColor?.value instanceof THREE.Color) {
          uniforms.uSunColor.value.copy(skyRigBaseline.uSunColor);
        }
      }
      skyRig.sunLight.color.copy(skyRigBaseline.sunColor);
      skyRig.sunLight.intensity = skyRigBaseline.sunIntensity;
      skyRig.hemiLight.color.copy(skyRigBaseline.hemiSky);
      skyRig.hemiLight.groundColor.copy(skyRigBaseline.hemiGround);
      skyRig.hemiLight.intensity = skyRigBaseline.hemiIntensity;
      skyRig.rimLight.color.copy(skyRigBaseline.rimColor);
      skyRig.rimLight.intensity = skyRigBaseline.rimIntensity;
    }

    for (const [light, base] of lightBaselines) {
      restoreLight(light, base);
    }

    for (const [mat, base] of materialBaselines) {
      restoreMaterial(mat, base);
    }
  }

  function restoreLight(light: THREE.Light, base: LightBaseline): void {
    light.color.copy(base.color);
    if (light instanceof THREE.HemisphereLight && base.groundColor) {
      light.groundColor.copy(base.groundColor);
    }
    light.intensity = base.intensity;
  }

  function restoreMaterial(mat: TintableMaterial, base: MaterialBaseline): void {
    if (base.color && mat.color) mat.color.copy(base.color);
    if (base.emissiveIntensity !== undefined) mat.emissiveIntensity = base.emissiveIntensity;
    if (base.roughness !== undefined) mat.roughness = base.roughness;
    if (base.metalness !== undefined) mat.metalness = base.metalness;
  }

  function clearBaseline(): void {
    sceneBaselines.clear();
    lightBaselines.clear();
    materialBaselines.clear();
    rendererBaseline = null;
    worldBaseline = null;
    skyRigBaseline = null;
    hasCapturedBaseline = false;
  }

  function applyFogForScene(targetScene: THREE.Scene, recipe: BoundArtRecipe, grade: MaterialMoodGrade): void {
    const base = sceneBaselines.get(targetScene);
    const rig = recipe.lightingRig;
    if (fogMode === "exp2") {
      targetScene.fog = new THREE.FogExp2(rig.fogColor, rig.fogDensity);
      return;
    }
    const baseFog = base?.fog ?? null;
    if (baseFog instanceof THREE.Fog) {
      const near = Math.max(1, baseFog.near * grade.fogRangeScale);
      const far = Math.max(near + 10, baseFog.far * grade.fogRangeScale);
      targetScene.fog = new THREE.Fog(rig.fogColor, near, far);
      return;
    }
    if (baseFog instanceof THREE.FogExp2) {
      const density =
        recipe.family === "atmospheric-twilight-noir"
          ? Math.max(rig.fogDensity, baseFog.density * 1.15)
          : Math.min(baseFog.density * 0.92, Math.max(rig.fogDensity, baseFog.density * 0.65));
      targetScene.fog = new THREE.FogExp2(rig.fogColor, density);
      return;
    }
    if (fogMode === "preserve-null") {
      targetScene.fog = null;
      return;
    }
    // Primary scene with no authored fog gets a gentle atmospheric horizon haze without obscuring gameplay actors.
    if (targetScene === scene) {
      targetScene.fog = new THREE.Fog(rig.fogColor, 20 * grade.fogRangeScale, 68 * grade.fogRangeScale);
    }
  }

  function applyMaterialGrade(grade: MaterialMoodGrade): void {
    if (!tintMaterials || strength <= 0) return;
    tmpTint.set(grade.tintHex);
    const blend = Math.min(0.65, grade.tintBlend * strength);

    for (const [mat, base] of materialBaselines) {
      if (base.color && mat.color) {
        tmpColor.copy(base.color);
        tmpColor.getHSL(tmpHsl);
        const nextSat = THREE.MathUtils.clamp(tmpHsl.s + grade.satShift * strength, 0, 1);
        const nextLight = THREE.MathUtils.clamp(tmpHsl.l * (1 + (grade.lightScale - 1) * strength), 0.02, 0.98);
        tmpColor.setHSL(tmpHsl.h, nextSat, nextLight);
        tmpColor.lerp(tmpTint, blend);
        mat.color.copy(tmpColor);
      }
      if (base.roughness !== undefined && typeof mat.roughness === "number" && grade.roughnessTarget !== undefined) {
        const rBlend = Math.min(0.7, (grade.roughnessBlend ?? 0.25) * strength);
        mat.roughness = THREE.MathUtils.clamp(
          THREE.MathUtils.lerp(base.roughness, grade.roughnessTarget, rBlend),
          0.08,
          0.98,
        );
      }
      if (base.metalness !== undefined && typeof mat.metalness === "number") {
        let nextMetal = base.metalness;
        if (grade.metalnessScale !== undefined) {
          nextMetal = THREE.MathUtils.lerp(base.metalness, base.metalness * grade.metalnessScale, Math.min(1, strength));
        }
        if (grade.metalnessAdd !== undefined) {
          nextMetal += grade.metalnessAdd * strength;
        }
        mat.metalness = THREE.MathUtils.clamp(nextMetal, 0, 0.92);
      }
      if (
        base.emissive &&
        base.emissiveIntensity !== undefined &&
        typeof mat.emissiveIntensity === "number" &&
        (base.emissive.r > 0.001 || base.emissive.g > 0.001 || base.emissive.b > 0.001)
      ) {
        mat.emissiveIntensity = base.emissiveIntensity * (1 + (grade.emissiveScale - 1) * strength);
      }
    }
  }

  function apply(value: unknown): LiveArtRecipeValue {
    const recipe = coerceBoundArtRecipe(value);
    if (!recipe) {
      restoreBaseline();
      clearBaseline();
      currentId = "original";
      descriptor.props.artRecipeId = "original";
      onApply?.(null, "original");
      return "original";
    }

    ensureBaselineCaptured();
    const rig = recipe.lightingRig;
    const grade = FAMILY_MOOD_GRADES[recipe.family];

    // 1. WorldPresentationHandle (e.g. createThreeGameShell, toy-warehouse-night-race)
    if (world && worldBaseline) {
      world.sunLight.color.set(rig.sunColor);
      world.sunLight.intensity = exactWorldRigIntensities
        ? rig.sunIntensity
        : worldBaseline.sunIntensity * grade.keyIntensityScale;
      world.hemiLight.color.set(rig.hemiSkyColor);
      world.hemiLight.groundColor.set(rig.hemiGroundColor);
      world.hemiLight.intensity = exactWorldRigIntensities
        ? rig.hemiIntensity
        : worldBaseline.hemiIntensity * grade.hemiIntensityScale;
      world.lighting.updateSunLight(
        world.lighting.uniforms.uSunDirWorld.value,
        world.sunLight.color,
        rig.shadowTint,
        world.sunLight.intensity,
      );
      world.lighting.updateFog(rig.fogWarmColor, rig.fogCoolColor);
      const skyUniforms = world.sky?.domeMaterial?.uniforms;
      if (skyUniforms) {
        const zenith = new THREE.Color(recipe.palette.skyZenith);
        const horizon = new THREE.Color(recipe.palette.skyHorizon);
        skyUniforms.uZenithCol?.value.set(zenith.r, zenith.g, zenith.b);
        skyUniforms.uMidSkyCol?.value.set(horizon.r, horizon.g, horizon.b);
      } else {
        scene.background = exactWorldRigIntensities
          ? new THREE.Color(recipe.palette.skyZenith)
          : resolveRecipeBackgroundColor(recipe, grade.backgroundColor);
      }
    }

    // 2. AtmosphericSkyRig (e.g. sand-kite-rescue)
    if (skyRig && skyRigBaseline) {
      const mat = skyRig.skyMesh.material as THREE.ShaderMaterial | undefined;
      const uniforms = mat?.uniforms;
      const zenith = new THREE.Color(recipe.palette.skyZenith);
      const horizon = new THREE.Color(recipe.palette.skyHorizon);
      if (uniforms) {
        if (uniforms.uZenith?.value instanceof THREE.Color) uniforms.uZenith.value.copy(zenith);
        if (uniforms.uHorizon?.value instanceof THREE.Color) uniforms.uHorizon.value.copy(horizon);
        if (uniforms.uAir?.value instanceof THREE.Color) {
          uniforms.uAir.value.copy(horizon).lerp(zenith, 0.48);
        }
        if (uniforms.uSunColor?.value instanceof THREE.Color) {
          uniforms.uSunColor.value.set(rig.sunColor);
        }
      }
      scene.background = horizon.clone();
      skyRig.sunLight.color.set(rig.sunColor);
      skyRig.sunLight.intensity = skyRigBaseline.sunIntensity * grade.keyIntensityScale;
      skyRig.hemiLight.color.set(rig.hemiSkyColor);
      skyRig.hemiLight.groundColor.set(rig.hemiGroundColor);
      skyRig.hemiLight.intensity = skyRigBaseline.hemiIntensity * grade.hemiIntensityScale;
      skyRig.rimLight.color.set(
        recipe.family === "atmospheric-twilight-noir" ? recipe.palette.primary : recipe.palette.highlightWarmth,
      );
      skyRig.rimLight.intensity = skyRigBaseline.rimIntensity * grade.fillIntensityScale;
    }

    // 3. Standalone Scene background (when neither world sky dome nor skyRig manages it)
    if (!world && !skyRig) {
      scene.background = resolveRecipeBackgroundColor(recipe, grade.backgroundColor);
    }

    // 4. Extra scenes background (e.g. reedlight-post underwater bed)
    for (const extra of extraScenes) {
      const base = sceneBaselines.get(extra);
      if (base?.background instanceof THREE.Color) {
        extra.background = base.background.clone().lerp(new THREE.Color(rig.fogColor), 0.35);
      }
    }

    // 5. Fog across primary and extra scenes
    for (const targetScene of allScenes) {
      applyFogForScene(targetScene, recipe, grade);
    }

    // 6. Renderer exposure & clearColor
    if (renderer && rendererBaseline) {
      renderer.toneMappingExposure = THREE.MathUtils.clamp(
        rendererBaseline.exposure * grade.exposureScale,
        0.55,
        1.8,
      );
      if (scene.background instanceof THREE.Color && typeof renderer.setClearColor === "function") {
        renderer.setClearColor(scene.background, rendererBaseline.clearAlpha);
      }
    }

    // 7. Standalone scene lights (auto-discovered or explicitly provided)
    let pointLightIdx = 0;
    for (const [light, base] of lightBaselines) {
      if (light instanceof THREE.HemisphereLight) {
        light.color.set(rig.hemiSkyColor);
        light.groundColor.set(rig.hemiGroundColor);
        light.intensity = base.intensity * grade.hemiIntensityScale;
      } else if (light instanceof THREE.DirectionalLight) {
        light.color.set(rig.sunColor);
        light.intensity = base.intensity * grade.keyIntensityScale;
      } else if (light instanceof THREE.AmbientLight) {
        light.color.set(rig.hemiSkyColor);
        light.intensity = base.intensity * grade.hemiIntensityScale;
      } else if (light instanceof THREE.PointLight || light instanceof THREE.SpotLight) {
        const accentHex = pointLightIdx % 2 === 0 ? recipe.palette.highlightWarmth : recipe.palette.accent;
        pointLightIdx += 1;
        light.color.copy(base.color).lerp(new THREE.Color(accentHex), 0.55);
        light.intensity = base.intensity * grade.fillIntensityScale;
      }
    }

    // 8. Key materials atmosphere grade
    applyMaterialGrade(grade);

    currentId = recipe.family;
    descriptor.props.artRecipeId = recipe.family;
    onApply?.(recipe, recipe.family);
    return recipe.family;
  }

  function applyObjectPatch(
    objectId: string,
    rawPatch: Readonly<Record<string, unknown>>,
    meta?: RuntimeObjectPatchMeta,
  ): LiveArtRecipePatchResponse | null {
    if (objectId !== LIVE_ART_RECIPE_OBJECT_ID) return null;
    const rev =
      typeof meta?.documentRevision === "number" &&
      Number.isSafeInteger(meta.documentRevision) &&
      meta.documentRevision >= 0
        ? meta.documentRevision
        : lastAppliedRevision + 1;
    const operationId =
      typeof meta?.operationId === "string" && meta.operationId.trim()
        ? meta.operationId.trim()
        : undefined;
    const applyPolicy: RuntimeEditApplyPolicy = meta?.applyPolicy === "next_restart" ? "next_restart" : "live";

    const rejectedKeys: string[] = [];
    let nextArtRecipeId: LiveArtRecipeValue | undefined;
    for (const [key, val] of Object.entries(rawPatch ?? {})) {
      if (key === "artRecipeId" && typeof val === "string" && VALID_OPTION_SET.has(val)) {
        nextArtRecipeId = val as LiveArtRecipeValue;
      } else {
        rejectedKeys.push(key);
      }
    }

    if (!nextArtRecipeId) {
      const error = "Invalid or missing artRecipeId value";
      const ack: LiveArtRecipeStageAck = {
        ok: false,
        ...(operationId ? { operationId } : {}),
        appliedRevision: rev,
        entityId: LIVE_ART_RECIPE_OBJECT_ID,
        appliedProps: {},
        applyPolicy,
        error,
      };
      return {
        ok: false,
        objectId: LIVE_ART_RECIPE_OBJECT_ID,
        appliedKeys: [],
        rejectedKeys: rejectedKeys.length > 0 ? rejectedKeys : ["artRecipeId"],
        props: { artRecipeId: currentId },
        appliedRevision: rev,
        applyPolicy,
        ...(operationId ? { operationId } : {}),
        error,
        ack,
      };
    }

    const applied = apply(nextArtRecipeId);
    lastAppliedRevision = Math.max(lastAppliedRevision, rev);
    const props = { artRecipeId: applied };
    const ack: LiveArtRecipeStageAck = {
      ok: true,
      ...(operationId ? { operationId } : {}),
      appliedRevision: rev,
      entityId: LIVE_ART_RECIPE_OBJECT_ID,
      appliedProps: { artRecipeId: applied },
      applyPolicy,
    };
    return {
      ok: true,
      objectId: LIVE_ART_RECIPE_OBJECT_ID,
      appliedKeys: ["artRecipeId"],
      rejectedKeys,
      props,
      appliedRevision: rev,
      applyPolicy,
      ...(operationId ? { operationId } : {}),
      ack,
    };
  }

  return {
    descriptor,
    getCurrentId: () => currentId,
    getCurrentRecipe: () => (currentId === "original" ? null : coerceBoundArtRecipe(currentId)),
    getDescriptor: (sceneId?: string) => ({
      ...(sceneId ? { sceneId } : {}),
      objectId: LIVE_ART_RECIPE_OBJECT_ID,
      kind: "art_recipe",
      label: "画风",
      pickable: false,
      editableProps: descriptor.editableProps,
      props: { artRecipeId: currentId },
    }),
    apply,
    applyObjectPatch,
    dispose: clearBaseline,
  };
}

export function createLiveArtRecipe(shell: ThreeGameShellHandle) {
  const binding = bindSceneLiveArtRecipe({
    scene: shell.scene,
    world: shell.world,
    tintMaterials: false,
    fogMode: "exp2",
    exactWorldRigIntensities: true,
  });
  return {
    apply: (value: unknown): void => {
      binding.apply(value);
    },
    descriptor: binding.descriptor,
  };
}
