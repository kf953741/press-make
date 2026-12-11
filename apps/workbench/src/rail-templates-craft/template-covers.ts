import type { StudioTemplateCatalogItem } from "../types.js";

/**
 * Canonical mapping from built-in template skeletonId to bundled 16:9 cover filename
 * under `./media/` (assembled by `apps/workbench/scripts/build.mjs`).
 */
export const KNOWN_TEMPLATE_COVER_FILES: Readonly<Record<string, string>> = {
  "harbor-post-pilot": "tpl-harbor-post-pilot.webp",
  "sunlit-cove": "tpl-sunlit-cove.png",
  "neon-survivor": "tpl-neon-survivor.png",
  "pixel-dash": "tpl-pixel-dash.webp",
  "gate-rush": "tpl-gate-rush.webp",
  "cozy-garden": "tpl-cozy-garden.webp",
  "skyward-drift": "tpl-skyward-drift.webp",
  "voxel-arena": "tpl-voxel-arena.png",
  "reedlight-post": "tpl-reedlight-post.webp",
  "alpine-drift": "tpl-alpine-drift.webp",
  "sand-kite-rescue": "tpl-sand-kite-rescue.webp",
  "toy-warehouse-night-race": "tpl-toy-warehouse-night-race.webp",
  "unbound-nightline": "tpl-unbound-nightline.webp",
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

const BUNDLED_COVER_URL = /^\.\/media\/[a-z0-9][a-z0-9._-]*\.(?:png|jpe?g|webp)$/i;
const RASTER_COVER_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i;
const MAX_COVER_DATA_URL_LENGTH = 256 * 1024 + "data:image/jpeg;base64,".length;

function resolveCoverSource(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length > MAX_COVER_DATA_URL_LENGTH) return null;
  const source = value.trim();
  return BUNDLED_COVER_URL.test(source) || RASTER_COVER_DATA_URL.test(source) ? source : null;
}

export function resolveTemplateCoverImage(
  template: Pick<StudioTemplateCatalogItem, "skeletonId"> & { coverImage?: string | null | undefined },
): string | null {
  const key = typeof template.skeletonId === "string" ? template.skeletonId.trim() : "";
  const bundled = Object.hasOwn(KNOWN_TEMPLATE_COVER_IMAGES, key) ? KNOWN_TEMPLATE_COVER_IMAGES[key] : null;
  return resolveCoverSource(template.coverImage) ?? bundled ?? null;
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
  return resolveCoverSource(project.coverDataUrl) ?? resolveCoverSource(project.previewImage) ??
    resolveTemplateCoverImage({ skeletonId: project.skeletonId ?? "" });
}

export function engineShortDimensionLabel(engineId: string): string {
  if (engineId === "three-3d") return "3D";
  if (engineId === "godot-4") return "Godot";
  return "2D";
}
