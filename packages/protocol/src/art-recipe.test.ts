import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ART_RECIPE_CRAFT_SURFACE_PRESETS,
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  ArtRecipeSchema,
  BoundThreeLookSpecSchema,
  LookSpecSchema,
  PROTOCOL_LOOK_ENUM_CATALOG,
  getArtRecipeCameraShot,
  getArtRecipeCraftSurfacePreset,
  getArtRecipePreset,
  projectArtRecipeToBoundThreeLookSpec,
  projectArtRecipeToLookSpec,
  projectArtRecipeToRuntimeBinding,
  resolveArtRecipeForPrompt,
} from "./index.js";

describe("ArtRecipe visual family contracts & deterministic LookSpec projection", () => {
  it("provides 4 distinct, aesthetically complete ArtRecipe families with 3-shot camera composition", () => {
    expect(ART_RECIPE_FAMILY_IDS).toEqual([
      "sunlit-craft-ceramic",
      "kinetic-arcade-coastal",
      "tactile-clockwork-diorama",
      "atmospheric-twilight-noir",
    ]);

    const seenPrimaryColors = new Set<string>();
    const seenShadingModels = new Set<string>();
    const seenFrameStyles = new Set<string>();

    for (const familyId of ART_RECIPE_FAMILY_IDS) {
      const recipe = ART_RECIPE_PRESETS[familyId];
      expect(ArtRecipeSchema.parse(recipe)).toEqual(recipe);
      expect(recipe.id).toBe(familyId);
      expect(recipe.family).toBe(familyId);

      // 3 mandatory shots: opening, coreAction, climax
      expect(recipe.cameraComposition.opening.shotRole).toBe("opening");
      expect(recipe.cameraComposition.coreAction.shotRole).toBe("core_action");
      expect(recipe.cameraComposition.climax.shotRole).toBe("climax");

      seenPrimaryColors.add(recipe.palette.primary);
      seenShadingModels.add(recipe.materialRules.shadingModel);
      seenFrameStyles.add(recipe.hudTypography.frameStyle);
    }

    // All 4 families must be visually differentiated across palette, shading model, and HUD typography
    expect(seenPrimaryColors.size).toBe(4);
    expect(seenShadingModels.size).toBe(4);
    expect(seenFrameStyles.size).toBe(4);
  });

  it("deterministically projects every ArtRecipe into valid LookSpec, BoundThreeLookSpec, and runtime binding", () => {
    for (const familyId of ART_RECIPE_FAMILY_IDS) {
      const recipe = getArtRecipePreset(familyId);
      const lookSpec = projectArtRecipeToLookSpec(recipe);
      const boundSpec = projectArtRecipeToBoundThreeLookSpec(recipe);
      const binding = projectArtRecipeToRuntimeBinding(recipe);

      expect(LookSpecSchema.parse(lookSpec)).toEqual(lookSpec);
      expect(BoundThreeLookSpecSchema.parse(boundSpec)).toEqual(boundSpec);
      expect(lookSpec.presetId).toBe(recipe.baseLookPreset);
      expect(lookSpec.iblPreset).toBe(recipe.lightingRig.iblPreset);
      expect(lookSpec.outlines).toBe(recipe.materialRules.outlines);
      expect(lookSpec.wetReflections).toBe(recipe.materialRules.wetReflections);
      expect(boundSpec.lighting).toBe(recipe.lightingRig.lighting);
      expect(binding.lookSpec).toEqual(boundSpec);
      expect(binding.lightingRig).toEqual(recipe.lightingRig);
      expect(binding.cameraComposition).toEqual(recipe.cameraComposition);
    }

    // Composable override preserves family defaults while applying validated tweaks
    const customCeramic = getArtRecipePreset("sunlit-craft-ceramic", {
      id: "kiln-celadon-ceramic",
      palette: { primary: "#7ca59a" },
      lightingRig: { exposure: 1.05 },
      cameraComposition: { coreAction: { distance: 3.4 } },
    });
    expect(customCeramic.id).toBe("kiln-celadon-ceramic");
    expect(customCeramic.palette.primary).toBe("#7ca59a");
    expect(customCeramic.lightingRig.exposure).toBe(1.05);
    expect(customCeramic.cameraComposition.coreAction.distance).toBe(3.4);
    expect(customCeramic.cameraComposition.opening.distance).toBe(4.8);
  });

  it("routes natural-language creator prompts deterministically to matching visual families", () => {
    expect(resolveArtRecipeForPrompt("在陶轮上捏制温润的陶艺花瓶").family).toBe("sunlit-craft-ceramic");
    expect(resolveArtRecipeForPrompt("做一个黄铜齿轮微缩机关盒解谜").family).toBe("tactile-clockwork-diorama");
    expect(resolveArtRecipeForPrompt("雨夜霓虹剪影屋顶送信").family).toBe("atmospheric-twilight-noir");
    expect(resolveArtRecipeForPrompt("阳光明快的3D漂移竞速赛道").family).toBe("kinetic-arcade-coastal");
    // Explicit plain-language style preference suffix overrides incidental keywords in prompt text
    expect(resolveArtRecipeForPrompt("雨夜陶艺赛车；画风：明快卡通。").family).toBe("kinetic-arcade-coastal");
    expect(resolveArtRecipeForPrompt("阳光赛车；画风：温暖粘土。").family).toBe("sunlit-craft-ceramic");
    expect(resolveArtRecipeForPrompt("阳光赛车；画风：精致微缩。").family).toBe("tactile-clockwork-diorama");
    expect(resolveArtRecipeForPrompt("阳光赛车；画风：暮光氛围。").family).toBe("atmospheric-twilight-noir");
  });

  it("keeps art-recipe.ts browser-safe with zero node:* imports and exposes canonical enum catalog", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "art-recipe.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(PROTOCOL_LOOK_ENUM_CATALOG.lookPresets).toContain("standard-pbr");
    expect(PROTOCOL_LOOK_ENUM_CATALOG.artMedia).toContain("clay");
  });

  it("exposes backward-compatible 3-shot camera alias lookup and local procedural craft surface presets", () => {
    const patterns = new Set<string>();
    for (const familyId of ART_RECIPE_FAMILY_IDS) {
      const recipe = getArtRecipePreset(familyId);
      expect(getArtRecipeCameraShot(recipe, "opening")).toEqual(recipe.cameraComposition.opening);
      expect(getArtRecipeCameraShot(recipe, "core_action")).toEqual(recipe.cameraComposition.coreAction);
      expect(getArtRecipeCameraShot(recipe, "climax")).toEqual(recipe.cameraComposition.climax);
      expect(getArtRecipeCameraShot(recipe, "climax_result")).toEqual(recipe.cameraComposition.climax);

      const craftPreset = getArtRecipeCraftSurfacePreset(familyId);
      expect(craftPreset).toEqual(ART_RECIPE_CRAFT_SURFACE_PRESETS[familyId]);
      expect(craftPreset.lowCapabilityTextureSize).toBe(64);
      patterns.add(craftPreset.surfacePattern);
    }
    expect(patterns.size).toBe(4);
  });
});
