import type * as THREE from "three";
import type { ContactBus } from "../../contact-bus.js";
import {
  createCraftCameraStager,
  type CraftCameraShotId,
  type CraftCameraStagerHandle,
  type CraftViewportSpec,
} from "../../craft/camera-staging.js";
import {
  createCraftJuiceController,
  type CraftAudioContextLike,
  type CraftJuiceControllerHandle,
} from "../../craft/juice-synth.js";
import {
  createCraftMaterial,
  createCraftSkyBackdrop,
  type CraftMaterialHandle,
  type CraftRenderQuality,
  type CraftSkyBackdropHandle,
} from "../../craft/procedural-materials.js";
import type { BoundArtRecipe, BoundArtRecipeFamilyId } from "../../look-spec-adapter.js";
import type { RuntimeSession } from "../../runtime-session.js";

export interface ActionDrivingCraftSuiteOptions {
  readonly scene?: THREE.Scene;
  readonly recipe?: BoundArtRecipe | BoundArtRecipeFamilyId;
  readonly quality?: CraftRenderQuality;
  readonly seed?: number;
  readonly initialShot?: CraftCameraShotId;
  readonly viewport?: CraftViewportSpec;
  readonly contactBus?: ContactBus;
  readonly session?: Pick<RuntimeSession, "effects">;
  readonly reducedMotion?: boolean;
  readonly audioContext?: CraftAudioContextLike;
  readonly audioContextFactory?: () => CraftAudioContextLike | null;
}

export interface ActionDrivingCraftSuiteHandle {
  readonly heroMaterial: CraftMaterialHandle;
  readonly trackMaterial: CraftMaterialHandle;
  readonly accentMaterial: CraftMaterialHandle;
  readonly skyBackdrop: CraftSkyBackdropHandle | null;
  readonly cameraStager: CraftCameraStagerHandle;
  readonly juice: CraftJuiceControllerHandle;
  setRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  setViewport(width: number, height: number): void;
  setReducedMotion(reduced: boolean): void;
  dispose(): void;
}

/**
 * Turnkey local high-craft audiovisual & 3-shot camera bundle for Action-Driving works:
 * - Seeded procedural racing livery & track surface materials (zero external assets)
 * - Atmospheric gradient sky dome synced to `ArtRecipe`
 * - Desktop 16:9 + portrait 9:16 3-shot camera stager (`opening` / `core_action` / `climax_result`)
 * - Procedural Web Audio + micro-particle + trauma + hitstop juice controller bound to session & ContactBus
 */
export function createActionDrivingCraftSuite(
  options: ActionDrivingCraftSuiteOptions = {},
): ActionDrivingCraftSuiteHandle {
  const recipe = options.recipe ?? "kinetic-arcade-coastal";
  const quality = options.quality ?? "balanced";
  const seed = options.seed ?? 101;

  const heroMaterial = createCraftMaterial({ recipe, role: "hero", quality, seed });
  const trackMaterial = createCraftMaterial({ recipe, role: "ground", quality, seed: seed ^ 0x123 });
  const accentMaterial = createCraftMaterial({ recipe, role: "accent", quality, seed: seed ^ 0x456 });
  const skyBackdrop = options.scene ? createCraftSkyBackdrop(options.scene, recipe, { quality }) : null;

  const cameraStager = createCraftCameraStager({
    recipe,
    initialShot: options.initialShot ?? "opening",
    ...(options.viewport ? { viewport: options.viewport } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
  });

  const juice = createCraftJuiceController({
    recipe,
    seed: seed ^ 0x789,
    cameraStager,
    ...(options.scene ? { scene: options.scene } : {}),
    ...(options.contactBus ? { contactBus: options.contactBus } : {}),
    ...(options.session ? { session: options.session } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
    ...(options.audioContext ? { audioContext: options.audioContext } : {}),
    ...(options.audioContextFactory ? { audioContextFactory: options.audioContextFactory } : {}),
  });

  let disposed = false;
  return {
    heroMaterial,
    trackMaterial,
    accentMaterial,
    skyBackdrop,
    cameraStager,
    juice,
    setRecipe(next) {
      if (disposed) return;
      heroMaterial.applyRecipe(next);
      trackMaterial.applyRecipe(next);
      accentMaterial.applyRecipe(next);
      skyBackdrop?.applyRecipe(next);
      cameraStager.setRecipe(next);
      juice.setRecipe(next);
    },
    setViewport(width, height) {
      if (disposed) return;
      cameraStager.setViewport(width, height);
    },
    setReducedMotion(reduced) {
      if (disposed) return;
      cameraStager.setReducedMotion(reduced);
      juice.setReducedMotion(reduced);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      juice.dispose();
      skyBackdrop?.dispose();
      heroMaterial.dispose();
      trackMaterial.dispose();
      accentMaterial.dispose();
    },
  };
}
