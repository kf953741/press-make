import * as THREE from "three";
import type { ThreeGameShellHandle } from "./game-shell.js";
import { BOUND_ART_RECIPE_FAMILY_IDS, coerceBoundArtRecipe } from "./look-spec-adapter.js";

export const LIVE_ART_RECIPE_OBJECT_ID = "world-art-recipe";

export function createLiveArtRecipe(shell: ThreeGameShellHandle) {
  const { scene, world } = shell;
  const { sunLight, hemiLight, lighting, sky } = world;
  const skyUniforms = sky?.domeMaterial.uniforms;
  const baseline = {
    background: scene.background,
    fog: scene.fog,
    sun: sunLight.color.clone(),
    sunIntensity: sunLight.intensity,
    hemiSky: hemiLight.color.clone(),
    hemiGround: hemiLight.groundColor.clone(),
    hemiIntensity: hemiLight.intensity,
    fogWarm: lighting.uniforms.uFogWarmColor.value.clone(),
    fogCool: lighting.uniforms.uFogCoolColor.value.clone(),
    shadow: lighting.uniforms.uShadowTint.value.clone(),
    zenith: skyUniforms?.uZenithCol?.value.clone(),
    midSky: skyUniforms?.uMidSkyCol?.value.clone(),
  };

  function apply(value: unknown): void {
    const recipe = coerceBoundArtRecipe(value);
    const rig = recipe?.lightingRig;
    sunLight.color.set(rig?.sunColor ?? baseline.sun);
    sunLight.intensity = rig?.sunIntensity ?? baseline.sunIntensity;
    hemiLight.color.set(rig?.hemiSkyColor ?? baseline.hemiSky);
    hemiLight.groundColor.set(rig?.hemiGroundColor ?? baseline.hemiGround);
    hemiLight.intensity = rig?.hemiIntensity ?? baseline.hemiIntensity;
    lighting.updateSunLight(lighting.uniforms.uSunDirWorld.value, sunLight.color, rig?.shadowTint ?? baseline.shadow, sunLight.intensity);
    lighting.updateFog(rig?.fogWarmColor ?? baseline.fogWarm, rig?.fogCoolColor ?? baseline.fogCool);
    scene.fog = rig ? new THREE.FogExp2(rig.fogColor, rig.fogDensity) : baseline.fog;
    if (skyUniforms) {
      if (recipe) {
        const { skyZenith, skyHorizon } = recipe.palette;
        const zenith = new THREE.Color(skyZenith);
        const horizon = new THREE.Color(skyHorizon);
        skyUniforms.uZenithCol?.value.set(zenith.r, zenith.g, zenith.b);
        skyUniforms.uMidSkyCol?.value.set(horizon.r, horizon.g, horizon.b);
      } else {
        skyUniforms.uZenithCol?.value.copy(baseline.zenith);
        skyUniforms.uMidSkyCol?.value.copy(baseline.midSky);
      }
    } else {
      scene.background = recipe ? new THREE.Color(recipe.palette.skyZenith) : baseline.background;
    }
  }

  const descriptor = {
    objectId: LIVE_ART_RECIPE_OBJECT_ID,
    kind: "art_recipe",
    label: "视觉家族",
    pickable: false,
    editableProps: [{
      key: "artRecipeId",
      type: "string" as const,
      group: "material" as const,
      options: ["original", ...BOUND_ART_RECIPE_FAMILY_IDS],
      defaultValue: "original",
      applyPolicy: "live" as const,
    }],
    props: { artRecipeId: "original" },
  };
  return { apply, descriptor };
}
