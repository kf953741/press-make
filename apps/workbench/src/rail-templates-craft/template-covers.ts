import type { StudioTemplateCatalogItem } from "../types.js";

/**
 * Canonical mapping from built-in template skeletonId to bundled 16:9 cover filename
 * under `./media/` (assembled by `apps/workbench/scripts/build.mjs`).
 */
export const KNOWN_TEMPLATE_COVER_FILES: Readonly<Record<string, string>> = {
  "sunlit-cove": "tpl-sunlit-cove.png",
  "neon-survivor": "tpl-neon-survivor.png",
  "pixel-dash": "tpl-pixel-dash.webp",
  "gate-rush": "tpl-gate-rush.webp",
  "cozy-garden": "tpl-cozy-garden.webp",
  "skyward-drift": "tpl-skyward-drift.webp",
  "voxel-arena": "tpl-voxel-arena.png",
  "reedlight-post": "tpl-reedlight-post.webp",
  "sand-kite-rescue": "tpl-sand-kite-rescue.webp",
  "toy-warehouse-night-race": "tpl-toy-warehouse-night-race.webp",
  "lantern-hopper": "tpl-lantern-hopper.webp",
  "puzzle-room-3d": "tpl-puzzle-room-3d.webp",
  "forward-plus-3d": "tpl-forward-plus-3d.webp",
};

export const KNOWN_TEMPLATE_COVER_IMAGES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(KNOWN_TEMPLATE_COVER_FILES).map(([skeletonId, filename]) => [
      skeletonId,
      `./media/${filename}`,
    ]),
  ),
);

export function resolveTemplateCoverImage(
  template: Pick<StudioTemplateCatalogItem, "skeletonId"> & { coverImage?: string | null | undefined },
): string | null {
  if (typeof template.coverImage === "string" && template.coverImage.trim().length > 0) {
    return template.coverImage.trim();
  }
  const key = typeof template.skeletonId === "string" ? template.skeletonId.trim() : "";
  if (!key || key === "blank") return null;
  return KNOWN_TEMPLATE_COVER_IMAGES[key] ?? null;
}

export interface ProjectCoverCandidate {
  coverDataUrl?: string | null | undefined;
  previewImage?: string | null | undefined;
  skeletonId?: string | null | undefined;
}

/**
 * Unified project cover resolver for Left Rail & Projects Hub:
 * 1. Explicit persisted coverDataUrl (from `.pressmake/cover.*` or desktop scan)
 * 2. Optional previewImage field
 * 3. Known built-in template 16:9 cover (never applied to `blank` projects)
 */
export function resolveProjectCoverUrl(project: ProjectCoverCandidate): string | null {
  const direct = project.coverDataUrl?.trim();
  if (direct) return direct;
  const preview = project.previewImage?.trim();
  if (preview) return preview;
  const skeletonId = project.skeletonId?.trim();
  if (!skeletonId || skeletonId === "blank") return null;
  return KNOWN_TEMPLATE_COVER_IMAGES[skeletonId] ?? null;
}

export function engineShortDimensionLabel(engineId: string): string {
  if (engineId === "three-3d") return "3D";
  if (engineId === "godot-4") return "Godot";
  return "2D";
}
