import { z } from "zod";
import { assertSafeRelativePosixPath } from "./codec.js";

export const INFLATE_3D_PRESETS = ["sign", "sticker", "plush", "food", "pillow"] as const;
export type Inflate3DPresetId = (typeof INFLATE_3D_PRESETS)[number];
export const Inflate3DPresetIdSchema = z.enum(INFLATE_3D_PRESETS);

export const INFLATE_3D_PROFILES = ["round", "soft", "pillow", "flat", "cone"] as const;
export type Inflate3DProfile = (typeof INFLATE_3D_PROFILES)[number];
export const Inflate3DProfileSchema = z.enum(INFLATE_3D_PROFILES);

export const INFLATE_3D_BACK_MODES = ["mirror", "color"] as const;
export type Inflate3DBackMode = (typeof INFLATE_3D_BACK_MODES)[number];
export const Inflate3DBackModeSchema = z.enum(INFLATE_3D_BACK_MODES);

export const INFLATE_3D_ORIENTATIONS = ["upright", "flat"] as const;
export type Inflate3DOrientation = (typeof INFLATE_3D_ORIENTATIONS)[number];
export const Inflate3DOrientationSchema = z.enum(INFLATE_3D_ORIENTATIONS);

export const INFLATE_3D_BACKGROUND_MODES = ["auto", "alpha", "corner", "none"] as const;
export type Inflate3DBackgroundMode = (typeof INFLATE_3D_BACKGROUND_MODES)[number];
export const Inflate3DBackgroundModeSchema = z.enum(INFLATE_3D_BACKGROUND_MODES);

export const INFLATE_3D_PROVIDER = "pressmake-3d-inflate" as const;

export const INFLATE_3D_LIMITS = Object.freeze({
  defaultPreset: "plush" as Inflate3DPresetId,
  defaultHeightMeters: 1.0,
  minDimensionMeters: 0.01,
  maxDimensionMeters: 100,
  defaultMaxTriangles: 2500,
  minTriangles: 12,
  maxTriangles: 50_000,
  minThicknessMeters: 0.001,
  maxThicknessMeters: 10,
  minRelativeThickness: 0.005,
  maxRelativeThickness: 3.0,
  minTextureSize: 64,
  maxTextureSize: 2048,
  defaultTextureSize: 512,
  signDefaultTextureSize: 1024,
  minWorkDimension: 128,
  maxWorkDimension: 320,
  edgeBleedPx: 8,
});

export interface Inflate3DPresetSpec {
  readonly preset: Inflate3DPresetId;
  readonly profile: Inflate3DProfile;
  readonly thicknessMeters?: number;
  readonly relativeThickness?: number;
  readonly rim: number;
  readonly back: Inflate3DBackMode;
  readonly backScale: number;
  readonly textureSize: number;
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
}

export const INFLATE_3D_PRESET_SPECS: Readonly<Record<Inflate3DPresetId, Inflate3DPresetSpec>> = Object.freeze({
  sign: Object.freeze({
    preset: "sign",
    profile: "flat",
    thicknessMeters: 0.03,
    rim: 1.0,
    back: "color",
    backScale: 1.0,
    textureSize: INFLATE_3D_LIMITS.signDefaultTextureSize,
    roughnessFactor: 0.42,
    metallicFactor: 0.08,
  }),
  sticker: Object.freeze({
    preset: "sticker",
    profile: "flat",
    thicknessMeters: 0.006,
    rim: 1.0,
    back: "color",
    backScale: 1.0,
    textureSize: INFLATE_3D_LIMITS.defaultTextureSize,
    roughnessFactor: 0.35,
    metallicFactor: 0.02,
  }),
  plush: Object.freeze({
    preset: "plush",
    profile: "round",
    relativeThickness: 0.8,
    rim: 0.0,
    back: "mirror",
    backScale: 1.0,
    textureSize: INFLATE_3D_LIMITS.defaultTextureSize,
    roughnessFactor: 0.88,
    metallicFactor: 0.0,
  }),
  food: Object.freeze({
    preset: "food",
    profile: "round",
    relativeThickness: 0.7,
    rim: 0.0,
    back: "mirror",
    backScale: 1.0,
    textureSize: INFLATE_3D_LIMITS.defaultTextureSize,
    roughnessFactor: 0.55,
    metallicFactor: 0.02,
  }),
  pillow: Object.freeze({
    preset: "pillow",
    profile: "pillow",
    relativeThickness: 0.4,
    rim: 0.3,
    back: "mirror",
    backScale: 1.0,
    textureSize: INFLATE_3D_LIMITS.defaultTextureSize,
    roughnessFactor: 0.78,
    metallicFactor: 0.0,
  }),
});

const INFLATE_HEX_COLOR_RE = /^#?[0-9a-fA-F]{6}$/;

export const InflateImageTo3DFieldsShape = {
  preset: Inflate3DPresetIdSchema.optional(),
  widthMeters: z
    .number()
    .finite()
    .min(INFLATE_3D_LIMITS.minDimensionMeters)
    .max(INFLATE_3D_LIMITS.maxDimensionMeters)
    .optional(),
  heightMeters: z
    .number()
    .finite()
    .min(INFLATE_3D_LIMITS.minDimensionMeters)
    .max(INFLATE_3D_LIMITS.maxDimensionMeters)
    .optional(),
  maxTriangles: z
    .number()
    .int()
    .min(INFLATE_3D_LIMITS.minTriangles)
    .max(INFLATE_3D_LIMITS.maxTriangles)
    .optional(),
  profile: Inflate3DProfileSchema.optional(),
  thicknessMeters: z
    .number()
    .finite()
    .min(INFLATE_3D_LIMITS.minThicknessMeters)
    .max(INFLATE_3D_LIMITS.maxThicknessMeters)
    .optional(),
  relativeThickness: z
    .number()
    .finite()
    .min(INFLATE_3D_LIMITS.minRelativeThickness)
    .max(INFLATE_3D_LIMITS.maxRelativeThickness)
    .optional(),
  back: Inflate3DBackModeSchema.optional(),
  backColorHex: z
    .string()
    .trim()
    .regex(INFLATE_HEX_COLOR_RE, "backColorHex must be a 6-digit hex color")
    .optional(),
  backScale: z.number().finite().min(0).max(1).optional(),
  orient: Inflate3DOrientationSchema.optional(),
  backgroundMode: Inflate3DBackgroundModeSchema.optional(),
  textureSize: z
    .number()
    .int()
    .min(INFLATE_3D_LIMITS.minTextureSize)
    .max(INFLATE_3D_LIMITS.maxTextureSize)
    .optional(),
  name: z.string().trim().min(1).max(128).optional(),
} as const;

export const InflateImageTo3DConfigSchema = z
  .object(InflateImageTo3DFieldsShape)
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.widthMeters !== undefined && cfg.heightMeters !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["widthMeters"],
        message: "Specify at most one of widthMeters or heightMeters (aspect ratio is preserved automatically)",
      });
    }
    if (cfg.thicknessMeters !== undefined && cfg.relativeThickness !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["thicknessMeters"],
        message: "Specify at most one of thicknessMeters or relativeThickness",
      });
    }
  });

export type InflateImageTo3DConfig = z.input<typeof InflateImageTo3DConfigSchema>;

/**
 * Validates and normalizes an inflated 3D GLB destination path strictly inside `assets/models/.../*.glb`.
 * Rejects traversal, absolute paths, paths outside `assets/models/`, and non-`.glb` extensions.
 */
export function assertInflate3DModelsOutputPath(rawOutputPath: string): string {
  const trimmed = rawOutputPath.trim();
  if (!trimmed) {
    throw new Error("outputPath is required and must reside inside assets/models/*.glb");
  }
  const normalized = assertSafeRelativePosixPath(trimmed);
  if (!normalized.toLowerCase().startsWith("assets/models/") || normalized.length <= "assets/models/".length) {
    throw new Error(`Inflated 3D outputPath must reside under assets/models/ (got "${normalized}")`);
  }
  if (!normalized.toLowerCase().endsWith(".glb")) {
    throw new Error(`Inflated 3D outputPath must end with .glb (got "${normalized}")`);
  }
  return normalized;
}
