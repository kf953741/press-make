import type * as THREE from "three";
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

export interface ClockworkPuzzleCraftSuiteOptions {
  readonly scene?: THREE.Scene;
  readonly recipe?: BoundArtRecipe | BoundArtRecipeFamilyId;
  readonly quality?: CraftRenderQuality;
  readonly seed?: number;
  readonly initialShot?: CraftCameraShotId;
  readonly viewport?: CraftViewportSpec;
  readonly session?: Pick<RuntimeSession, "effects">;
  readonly reducedMotion?: boolean;
  readonly audioContext?: CraftAudioContextLike;
  readonly audioContextFactory?: () => CraftAudioContextLike | null;
}

export interface ClockworkPuzzleCraftSuiteHandle {
  readonly brassMaterial: CraftMaterialHandle;
  readonly caseMaterial: CraftMaterialHandle;
  readonly enamelAccentMaterial: CraftMaterialHandle;
  readonly skyBackdrop: CraftSkyBackdropHandle | null;
  readonly cameraStager: CraftCameraStagerHandle;
  readonly juice: CraftJuiceControllerHandle;
  setRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  setViewport(width: number, height: number): void;
  setReducedMotion(reduced: boolean): void;
  dispose(): void;
}

/**
 * Turnkey local high-craft audiovisual & 3-shot diorama bundle for Rule-Puzzle Mechanics works:
 * - Brushed brass mechanism, satin walnut case, and enamel indicator procedural PBR materials
 * - Horology studio backdrop synced to `ArtRecipe`
 * - 3-shot camera stager (`opening` box overview → `core_action` tabletop view → `climax_result` vault reveal)
 * - Escapement click / jam buzz / music-box solve chime procedural Web Audio + micro-particles + hitstop
 */
export function createClockworkPuzzleCraftSuite(
  options: ClockworkPuzzleCraftSuiteOptions = {},
): ClockworkPuzzleCraftSuiteHandle {
  const recipe = options.recipe ?? "tactile-clockwork-diorama";
  const quality = options.quality ?? "balanced";
  const seed = options.seed ?? 303;

  const brassMaterial = createCraftMaterial({ recipe, role: "primary", quality, seed });
  const caseMaterial = createCraftMaterial({ recipe, role: "secondary", quality, seed: seed ^ 0x105 });
  const enamelAccentMaterial = createCraftMaterial({ recipe, role: "accent", quality, seed: seed ^ 0x209 });
  const skyBackdrop = options.scene ? createCraftSkyBackdrop(options.scene, recipe, { quality }) : null;

  const cameraStager = createCraftCameraStager({
    recipe,
    initialShot: options.initialShot ?? "opening",
    anchor: { position: [0, 0.45, 0], subjectRadius: 2.35 },
    ...(options.viewport ? { viewport: options.viewport } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
  });

  const juice = createCraftJuiceController({
    recipe,
    seed: seed ^ 0x30f,
    cameraStager,
    ...(options.scene ? { scene: options.scene } : {}),
    ...(options.session ? { session: options.session } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
    ...(options.audioContext ? { audioContext: options.audioContext } : {}),
    ...(options.audioContextFactory ? { audioContextFactory: options.audioContextFactory } : {}),
  });

  let disposed = false;
  return {
    brassMaterial,
    caseMaterial,
    enamelAccentMaterial,
    skyBackdrop,
    cameraStager,
    juice,
    setRecipe(next) {
      if (disposed) return;
      brassMaterial.applyRecipe(next);
      caseMaterial.applyRecipe(next);
      enamelAccentMaterial.applyRecipe(next);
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
      brassMaterial.dispose();
      caseMaterial.dispose();
      enamelAccentMaterial.dispose();
    },
  };
}
