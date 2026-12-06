import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { createAtmosphericSkyRig } from "./atmosphere.js";
import {
  LIVE_ART_RECIPE_OBJECT_ID,
  LIVE_ART_RECIPE_OPTIONS,
  bindSceneLiveArtRecipe,
} from "./live-art-recipe.js";
import { BOUND_ART_RECIPE_FAMILY_IDS } from "./look-spec-adapter.js";

describe("bindSceneLiveArtRecipe", () => {
  it("keeps initial authored scene 100% untouched on bind, switches all 4 recipes distinctly, and restores baseline cleanly", () => {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#2867b2");
    scene.fog = new THREE.Fog("#7bdff2", 45, 220);

    const hemi = new THREE.HemisphereLight("#dff6ff", "#264653", 1.15);
    const sun = new THREE.DirectionalLight("#fff1c9", 1.35);
    const fill = new THREE.PointLight("#ffd495", 2.0, 30);
    scene.add(hemi, sun, fill);

    const heroMat = new THREE.MeshStandardMaterial({
      color: "#ff6b6b",
      roughness: 0.4,
      metalness: 0.15,
      emissive: "#552200",
      emissiveIntensity: 0.5,
    });
    const ignoredMat = new THREE.MeshStandardMaterial({ color: "#123456", roughness: 0.5 });
    ignoredMat.userData.pmIgnoreArtRecipe = true;
    scene.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), heroMat),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), ignoredMat),
    );

    const clearColor = new THREE.Color("#22579a");
    let clearAlpha = 1;
    const mockRenderer = {
      toneMappingExposure: 1.1,
      getClearColor: (target: THREE.Color) => target.copy(clearColor),
      getClearAlpha: () => clearAlpha,
      setClearColor: (color: THREE.ColorRepresentation, alpha = 1) => {
        clearColor.set(color);
        clearAlpha = alpha;
      },
    } as unknown as THREE.WebGLRenderer;

    const onApply = vi.fn();
    const binding = bindSceneLiveArtRecipe({
      scene,
      renderer: mockRenderer,
      onApply,
    });

    // Zero mutation at bind time!
    expect(binding.getCurrentId()).toBe("original");
    expect((scene.background as THREE.Color).getHexString()).toBe("2867b2");
    expect((scene.fog as THREE.Fog).color.getHexString()).toBe("7bdff2");
    expect((scene.fog as THREE.Fog).near).toBe(45);
    expect((scene.fog as THREE.Fog).far).toBe(220);
    expect(sun.color.getHexString()).toBe("fff1c9");
    expect(sun.intensity).toBe(1.35);
    expect(hemi.intensity).toBe(1.15);
    expect(heroMat.color.getHexString()).toBe("ff6b6b");
    expect(mockRenderer.toneMappingExposure).toBe(1.1);
    expect(onApply).not.toHaveBeenCalled();

    const desc = binding.getDescriptor("sky-archipelago");
    expect(desc).toMatchObject({
      sceneId: "sky-archipelago",
      objectId: LIVE_ART_RECIPE_OBJECT_ID,
      kind: "art_recipe",
      pickable: false,
      props: { artRecipeId: "original" },
    });
    expect(desc.editableProps[0]).toMatchObject({
      key: "artRecipeId",
      type: "string",
      group: "material",
      applyPolicy: "live",
      options: [...LIVE_ART_RECIPE_OPTIONS],
    });

    // Switch through all 4 recipes and verify distinct scene lighting/fog/material outputs without drift
    const seenBackgrounds = new Set<string>();
    const seenFogs = new Set<string>();
    const seenHeroColors = new Set<string>();

    for (const familyId of BOUND_ART_RECIPE_FAMILY_IDS) {
      expect(binding.apply(familyId)).toBe(familyId);
      expect(binding.getCurrentId()).toBe(familyId);
      expect(binding.getDescriptor().props.artRecipeId).toBe(familyId);
      seenBackgrounds.add((scene.background as THREE.Color).getHexString());
      seenFogs.add((scene.fog as THREE.Fog).color.getHexString());
      seenHeroColors.add(heroMat.color.getHexString());
      // Opt-out material stays untouched
      expect(ignoredMat.color.getHexString()).toBe("123456");
    }

    expect(seenBackgrounds.size).toBe(4);
    expect(seenFogs.size).toBe(4);
    expect(seenHeroColors.size).toBe(4);

    // Re-applying same recipe twice produces identical material color (no cumulative drift)
    binding.apply("sunlit-craft-ceramic");
    const firstCeramicHex = heroMat.color.getHexString();
    binding.apply("atmospheric-twilight-noir");
    binding.apply("sunlit-craft-ceramic");
    expect(heroMat.color.getHexString()).toBe(firstCeramicHex);

    // Restoring "original" restores every property identically
    expect(binding.apply("original")).toBe("original");
    expect((scene.background as THREE.Color).getHexString()).toBe("2867b2");
    expect((scene.fog as THREE.Fog).color.getHexString()).toBe("7bdff2");
    expect((scene.fog as THREE.Fog).near).toBe(45);
    expect((scene.fog as THREE.Fog).far).toBe(220);
    expect(sun.color.getHexString()).toBe("fff1c9");
    expect(sun.intensity).toBeCloseTo(1.35);
    expect(hemi.color.getHexString()).toBe("dff6ff");
    expect(hemi.groundColor.getHexString()).toBe("264653");
    expect(hemi.intensity).toBeCloseTo(1.15);
    expect(fill.color.getHexString()).toBe("ffd495");
    expect(fill.intensity).toBeCloseTo(2.0);
    expect(heroMat.color.getHexString()).toBe("ff6b6b");
    expect(heroMat.roughness).toBeCloseTo(0.4);
    expect(heroMat.metalness).toBeCloseTo(0.15);
    expect(heroMat.emissiveIntensity).toBeCloseTo(0.5);
    expect(mockRenderer.toneMappingExposure).toBeCloseTo(1.1);
    expect(clearColor.getHexString()).toBe("22579a");
    expect(onApply).toHaveBeenLastCalledWith(null, "original");
  });

  it("updates AtmosphericSkyRig uniforms, extra scenes, and null-fog restoration accurately", () => {
    const scene = new THREE.Scene();
    const skyRig = createAtmosphericSkyRig(scene, "desert-gold");
    const skyUniforms = (skyRig.skyMesh.material as THREE.ShaderMaterial).uniforms;
    const origZenith = (skyUniforms.uZenith!.value as THREE.Color).getHexString();
    const origHorizon = (skyUniforms.uHorizon!.value as THREE.Color).getHexString();
    const origSun = skyRig.sunLight.color.getHexString();

    const binding = bindSceneLiveArtRecipe({ scene, skyRig });
    binding.apply("atmospheric-twilight-noir");
    expect((skyUniforms.uZenith!.value as THREE.Color).getHexString()).toBe("0b1222");
    expect((skyUniforms.uHorizon!.value as THREE.Color).getHexString()).toBe("1b2e4a");
    expect(skyRig.sunLight.color.getHexString()).toBe("b8d4ff");

    binding.apply("original");
    expect((skyUniforms.uZenith!.value as THREE.Color).getHexString()).toBe(origZenith);
    expect((skyUniforms.uHorizon!.value as THREE.Color).getHexString()).toBe(origHorizon);
    expect(skyRig.sunLight.color.getHexString()).toBe(origSun);

    // Null-fog scene + extra scene restores fog=null cleanly
    const riverScene = new THREE.Scene();
    riverScene.background = new THREE.Color("#538d87");
    const bedScene = new THREE.Scene();
    bedScene.background = new THREE.Color("#4a7890");
    const riverBinding = bindSceneLiveArtRecipe({ scene: riverScene, extraScenes: [bedScene] });
    expect(riverScene.fog).toBeNull();
    riverBinding.apply("sunlit-craft-ceramic");
    expect(riverScene.fog).toBeInstanceOf(THREE.Fog);
    expect((bedScene.background as THREE.Color).getHexString()).not.toBe("4a7890");
    riverBinding.apply("original");
    expect(riverScene.fog).toBeNull();
    expect((riverScene.background as THREE.Color).getHexString()).toBe("538d87");
    expect((bedScene.background as THREE.Color).getHexString()).toBe("4a7890");
  });

  it("releases replaced props and captures fresh authored values after returning to the default", () => {
    const scene = new THREE.Scene();
    const background = new THREE.Color("#111111");
    scene.background = background;
    const light = new THREE.PointLight("#ffd495", 2);
    const material = new THREE.MeshStandardMaterial({ color: "#447799" });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    scene.add(mesh, light);

    const binding = bindSceneLiveArtRecipe({ scene });
    binding.apply("atmospheric-twilight-noir");
    expect(material.color.getHexString()).not.toBe("447799");
    scene.remove(mesh, light);
    binding.apply("sunlit-craft-ceramic");
    expect(material.color.getHexString()).toBe("447799");
    expect(light.intensity).toBe(2);

    binding.apply("original");
    expect(scene.background).toBe(background);
    scene.add(mesh, light);
    material.color.set("#229988");
    light.intensity = 3;
    binding.apply("kinetic-arcade-coastal");
    binding.apply("original");
    expect(material.color.getHexString()).toBe("229988");
    expect(light.intensity).toBe(3);
  });

  it("handles applyObjectPatch with strict StagePatchAck validation and rejects unknown values safely", () => {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#192536");
    const binding = bindSceneLiveArtRecipe({ scene });

    // Non-matching objectId returns null so callers can delegate to other handlers
    expect(binding.applyObjectPatch("hero-mech", { artRecipeId: "sunlit-craft-ceramic" })).toBeNull();

    // Valid patch returns schema-valid StagePatchAck
    const okRes = binding.applyObjectPatch(
      LIVE_ART_RECIPE_OBJECT_ID,
      { artRecipeId: "tactile-clockwork-diorama" },
      { documentRevision: 3, operationId: "op-art-3", applyPolicy: "live" },
    );
    expect(okRes).not.toBeNull();
    expect(okRes!.ok).toBe(true);
    expect(okRes!.appliedKeys).toEqual(["artRecipeId"]);
    expect(okRes!.props).toEqual({ artRecipeId: "tactile-clockwork-diorama" });
    expect(okRes!.ack).toEqual({
      ok: true,
      operationId: "op-art-3",
      appliedRevision: 3,
      entityId: LIVE_ART_RECIPE_OBJECT_ID,
      appliedProps: { artRecipeId: "tactile-clockwork-diorama" },
      applyPolicy: "live",
    });
    expect(binding.getCurrentId()).toBe("tactile-clockwork-diorama");

    // Invalid value fails closed without mutating current state
    const badRes = binding.applyObjectPatch(
      LIVE_ART_RECIPE_OBJECT_ID,
      { artRecipeId: "non-existent-style" },
      { documentRevision: 4, operationId: "op-art-4" },
    );
    expect(badRes!.ok).toBe(false);
    expect(badRes!.rejectedKeys).toEqual(["artRecipeId"]);
    expect(binding.getCurrentId()).toBe("tactile-clockwork-diorama");

    // Restore original via patch (simulating Cmd+Z undo)
    const undoRes = binding.applyObjectPatch(
      LIVE_ART_RECIPE_OBJECT_ID,
      { artRecipeId: "original" },
      { documentRevision: 5, operationId: "undo-5" },
    );
    expect(undoRes!.ok).toBe(true);
    expect(binding.getCurrentId()).toBe("original");
    expect((scene.background as THREE.Color).getHexString()).toBe("192536");
  });
});
