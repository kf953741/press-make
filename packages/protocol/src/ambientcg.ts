import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";

export const AMBIENTCG_ASSET_TYPES = [
  "material",
  "hdri",
  "decal",
  "terrain",
] as const;

export const AmbientCgAssetTypeSchema = z.enum(AMBIENTCG_ASSET_TYPES);
export type AmbientCgAssetType = z.infer<typeof AmbientCgAssetTypeSchema>;

export const AMBIENTCG_SORT_MODES = [
  "popular",
  "downloads",
  "latest",
  "oldest",
  "alphabet",
] as const;

export const AmbientCgSortModeSchema = z.enum(AMBIENTCG_SORT_MODES);
export type AmbientCgSortMode = z.infer<typeof AmbientCgSortModeSchema>;

export const AMBIENTCG_RESOLUTIONS = ["1K", "2K"] as const;
export const AmbientCgResolutionSchema = z.enum(AMBIENTCG_RESOLUTIONS);
export type AmbientCgResolution = z.infer<typeof AmbientCgResolutionSchema>;

export const AMBIENTCG_FORMATS = ["JPG", "PNG", "EXR", "HDR"] as const;
export const AmbientCgFormatSchema = z.enum(AMBIENTCG_FORMATS);
export type AmbientCgFormat = z.infer<typeof AmbientCgFormatSchema>;

export const AMBIENTCG_MAP_ROLES = [
  "color",
  "normalGL",
  "roughness",
  "metalness",
  "ambientOcclusion",
  "displacement",
  "opacity",
  "emission",
  "environment",
] as const;

export const AmbientCgMapRoleSchema = z.enum(AMBIENTCG_MAP_ROLES);
export type AmbientCgMapRole = z.infer<typeof AmbientCgMapRoleSchema>;

export const AMBIENTCG_ASSET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
export const AMBIENTCG_SLOT_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const AMBIENTCG_DEFAULT_LIMIT = 8;
export const AMBIENTCG_MAX_LIMIT = 20;
export const AMBIENTCG_DEFAULT_MAX_TEXTURE_DIMENSION = 2048;

export const AmbientCgAssetIdSchema = z
  .string()
  .trim()
  .regex(AMBIENTCG_ASSET_ID_RE, "assetId must be 1..80 alphanumeric/underscore/hyphen characters");

export function assertSafeAmbientCgOutputDir(rawOutputDir: string): string {
  const normalized = assertSafeRelativePosixPath(rawOutputDir.trim().replace(/\/+$/, ""));
  const lower = normalized.toLowerCase();
  if (!lower.startsWith("assets/")) {
    throw new Error(
      `PBR material outputDir must stay inside assets/ (e.g. "assets/textures/ambientcg/Asphalt033")`,
    );
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "." || seg === ".." || seg.toLowerCase() === ".git" || seg.toLowerCase() === ".pressmake")) {
    throw new Error(`PBR material outputDir contains a restricted path segment`);
  }
  return normalized;
}

export const SearchPbrMaterialsInputSchema = z
  .object({
    query: z.string().trim().min(1).max(160).optional(),
    ids: z.array(AmbientCgAssetIdSchema).min(1).max(AMBIENTCG_MAX_LIMIT).optional(),
    type: AmbientCgAssetTypeSchema.optional(),
    sort: AmbientCgSortModeSchema.optional(),
    limit: z.number().int().min(1).max(AMBIENTCG_MAX_LIMIT).optional(),
    offset: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

export type SearchPbrMaterialsInput = z.infer<typeof SearchPbrMaterialsInputSchema>;

export const FetchPbrMaterialInputSchema = z
  .object({
    assetId: AmbientCgAssetIdSchema,
    resolution: AmbientCgResolutionSchema.optional(),
    format: AmbientCgFormatSchema.optional(),
    outputDir: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .superRefine((val, ctx) => {
        try {
          assertSafeAmbientCgOutputDir(val);
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : "Invalid outputDir under assets/",
          });
        }
      })
      .optional(),
    updateManifest: z.boolean().optional(),
    writeCredits: z.boolean().optional(),
    slotPrefix: z
      .string()
      .trim()
      .regex(AMBIENTCG_SLOT_PREFIX_RE, "slotPrefix must be 1..64 alphanumeric/underscore/hyphen characters")
      .optional(),
  })
  .strict();

export type FetchPbrMaterialInput = z.infer<typeof FetchPbrMaterialInputSchema>;

const MapFilenameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((name) => !name.includes("/") && !name.includes("\\") && !name.includes(".."), "Map filename must be a plain basename");

const MapDimensionSchema = z
  .object({
    width: z.number().int().positive().max(16_384),
    height: z.number().int().positive().max(16_384),
  })
  .strict();

export const AmbientCgMaterialManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    provider: z.literal("ambientcg"),
    assetId: AmbientCgAssetIdSchema,
    title: z.string().trim().min(1).max(200),
    type: z.string().trim().min(1).max(40),
    resolution: AmbientCgResolutionSchema,
    format: AmbientCgFormatSchema,
    normalConvention: z.literal("OpenGL"),
    maps: z.record(AmbientCgMapRoleSchema, MapFilenameSchema),
    sha256s: z.record(AmbientCgMapRoleSchema, z.string().refine(isValidSha256Hex, "Must be lowercase 64-char SHA-256 hex")),
    dimensions: z.record(AmbientCgMapRoleSchema, MapDimensionSchema).optional(),
    bytes: z.record(AmbientCgMapRoleSchema, z.number().int().positive()).optional(),
    tags: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
    license: z.literal("CC0-1.0"),
    sourceUrl: z
      .string()
      .url()
      .max(500)
      .refine((u) => u.startsWith("https://ambientcg.com/"), "sourceUrl must point to https://ambientcg.com/"),
    fetchedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const mapKeys = Object.keys(manifest.maps);
    if (mapKeys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AmbientCgMaterialManifest must contain at least one extracted map",
      });
    }
    for (const key of mapKeys) {
      if (!Object.prototype.hasOwnProperty.call(manifest.sha256s, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing sha256 digest for map "${key}"`,
        });
      }
    }
    for (const key of Object.keys(manifest.sha256s)) {
      if (!Object.prototype.hasOwnProperty.call(manifest.maps, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unexpected sha256 digest without map entry "${key}"`,
        });
      }
    }
  });

export type AmbientCgMaterialManifest = z.infer<typeof AmbientCgMaterialManifestSchema>;
