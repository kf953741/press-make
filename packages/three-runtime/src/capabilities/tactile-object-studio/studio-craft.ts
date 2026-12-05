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

export interface TactileStudioCraftSuiteOptions {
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

export interface TactileStudioCraftSuiteHandle {
  readonly vesselMaterial: CraftMaterialHandle;
  readonly workbenchMaterial: CraftMaterialHandle;
  readonly glazeAccentMaterial: CraftMaterialHandle;
  readonly skyBackdrop: CraftSkyBackdropHandle | null;
  readonly cameraStager: CraftCameraStagerHandle;
  readonly juice: CraftJuiceControllerHandle;
  setRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  setViewport(width: number, height: number): void;
  setReducedMotion(reduced: boolean): void;
  dispose(): void;
}

/**
 * Turnkey local high-craft audiovisual & 3-shot showcase bundle for Tactile Object Studio works:
 * - Handmade stoneware clay, kiln glaze accent, and linen/ash-wood workbench procedural PBR materials
 * - Warm studio loft sky dome synced to `ArtRecipe`
 * - 3-shot camera stager (`opening` workbench → `core_action` wheel profile → `climax_result` glaze reveal)
 * - Tactile Web Audio (`clay_sculpt_tick` / `error_jam_buzz` / `puzzle_solve_chime`) + ceramic sparkle bursts
 */
export function createTactileStudioCraftSuite(
  options: TactileStudioCraftSuiteOptions = {},
): TactileStudioCraftSuiteHandle {
  const recipe = options.recipe ?? "sunlit-craft-ceramic";
  const quality = options.quality ?? "balanced";
  const seed = options.seed ?? 202;

  const vesselMaterial = createCraftMaterial({ recipe, role: "primary", quality, seed });
  const workbenchMaterial = createCraftMaterial({ recipe, role: "ground", quality, seed: seed ^ 0x111 });
  const glazeAccentMaterial = createCraftMaterial({ recipe, role: "accent", quality, seed: seed ^ 0x222 });
  const skyBackdrop = options.scene ? createCraftSkyBackdrop(options.scene, recipe, { quality }) : null;

  const cameraStager = createCraftCameraStager({
    recipe,
    initialShot: options.initialShot ?? "opening",
    anchor: { position: [0, 0.85, 0], subjectRadius: 0.72 },
    ...(options.viewport ? { viewport: options.viewport } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
  });

  const juice = createCraftJuiceController({
    recipe,
    seed: seed ^ 0x333,
    cameraStager,
    ...(options.scene ? { scene: options.scene } : {}),
    ...(options.session ? { session: options.session } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
    ...(options.audioContext ? { audioContext: options.audioContext } : {}),
    ...(options.audioContextFactory ? { audioContextFactory: options.audioContextFactory } : {}),
  });

  let disposed = false;
  return {
    vesselMaterial,
    workbenchMaterial,
    glazeAccentMaterial,
    skyBackdrop,
    cameraStager,
    juice,
    setRecipe(next) {
      if (disposed) return;
      vesselMaterial.applyRecipe(next);
      workbenchMaterial.applyRecipe(next);
      glazeAccentMaterial.applyRecipe(next);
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
      vesselMaterial.dispose();
      workbenchMaterial.dispose();
      glazeAccentMaterial.dispose();
    },
  };
}
