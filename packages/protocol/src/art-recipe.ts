import { z } from "zod";
import {
  ArtMediumSchema,
  BoundThreeLookSpecSchema,
  IblPresetIdSchema,
  LookPresetIdSchema,
  LookSpecSchema,
  OutlineModeSchema,
  PostProcessGradeSchema,
  WetReflectionModeSchema,
  WorldThemeIdSchema,
  type ArtMedium,
  type BoundThreeLookSpec,
  type IblPresetId,
  type LookPresetId,
  type LookSpec,
  type OutlineMode,
  type PostProcessGrade,
  type WetReflectionMode,
  type WorldThemeId,
} from "./look-spec.js";

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const HexColorSchema = z.string().regex(HEX_COLOR_RE, "Expected #RRGGBB or #RRGGBBAA hex color");
const Vec3TupleSchema = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const UnitRangeSchema = z
  .tuple([z.number().finite().min(0).max(1), z.number().finite().min(0).max(1)])
  .refine(([lo, hi]) => lo <= hi, "Range min must be <= max");

/**
 * Canonical single-source-of-truth enum value lists shared between `@pressmake/protocol`
 * and the browser-safe `@pressmake/three-runtime` projection layer (guarded by parity tests).
 */
export const PROTOCOL_LOOK_ENUM_CATALOG = {
  lookPresets: LookPresetIdSchema.options,
  iblPresets: IblPresetIdSchema.options,
  worldThemes: WorldThemeIdSchema.options,
  artMedia: ArtMediumSchema.options,
  postProcessGrades: PostProcessGradeSchema.options,
  outlineModes: OutlineModeSchema.options,
  wetReflectionModes: WetReflectionModeSchema.options,
} as const;

export const ArtRecipeFamilyIdSchema = z.enum([
  "sunlit-craft-ceramic",
  "kinetic-arcade-coastal",
  "tactile-clockwork-diorama",
  "atmospheric-twilight-noir",
]);
export type ArtRecipeFamilyId = z.infer<typeof ArtRecipeFamilyIdSchema>;

export const ART_RECIPE_FAMILY_IDS = ArtRecipeFamilyIdSchema.options;

export const ArtRecipeShapeLanguageSchema = z
  .object({
    silhouetteStyle: z.string().trim().min(1).max(160),
    bevelProfile: z.enum(["soft-organic", "crisp-chamfer", "precision-machined", "sculpted-wedge"]),
    proportionScale: z.enum(["tabletop-intimate", "heroic-stylized", "miniature-diorama", "cinematic-grounded"]),
    detailDensity: z.enum(["restrained", "balanced", "intricate"]),
    primaryMotifs: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  })
  .strict();
export type ArtRecipeShapeLanguage = z.infer<typeof ArtRecipeShapeLanguageSchema>;

export const ArtRecipePaletteSchema = z
  .object({
    primary: HexColorSchema,
    secondary: HexColorSchema,
    accent: HexColorSchema,
    surfaceBase: HexColorSchema,
    shadowTint: HexColorSchema,
    highlightWarmth: HexColorSchema,
    skyZenith: HexColorSchema,
    skyHorizon: HexColorSchema,
    fogColor: HexColorSchema,
    hudInk: HexColorSchema,
    hudSurface: HexColorSchema,
  })
  .strict();
export type ArtRecipePalette = z.infer<typeof ArtRecipePaletteSchema>;

export const ArtRecipeMaterialRulesSchema = z
  .object({
    shadingModel: z.enum(["pbr-matte-craft", "stylized-cel", "miniature-lacquer", "wet-noir-pbr"]),
    baseRoughnessRange: UnitRangeSchema,
    baseMetalnessRange: UnitRangeSchema,
    outlines: OutlineModeSchema,
    wetReflections: WetReflectionModeSchema,
    textureScale: z.number().finite().positive().max(64),
    surfaceSignature: z.string().trim().min(1).max(240),
  })
  .strict();
export type ArtRecipeMaterialRules = z.infer<typeof ArtRecipeMaterialRulesSchema>;

export const ArtRecipeLightingRigSchema = z
  .object({
    lighting: z.enum(["daylight", "nocturnal"]),
    iblPreset: IblPresetIdSchema,
    sunDirection: Vec3TupleSchema,
    sunColor: HexColorSchema,
    sunIntensity: z.number().finite().positive().max(8),
    hemiSkyColor: HexColorSchema,
    hemiGroundColor: HexColorSchema,
    hemiIntensity: z.number().finite().min(0).max(4),
    shadowTint: HexColorSchema,
    fogColor: HexColorSchema,
    fogDensity: z.number().finite().min(0).max(0.05),
    fogWarmColor: HexColorSchema,
    fogCoolColor: HexColorSchema,
    iblIntensity: z.number().finite().min(0).max(3),
    exposure: z.number().finite().min(0.4).max(2.2),
    bloom: z.boolean(),
    useSkyDome: z.boolean(),
  })
  .strict();
export type ArtRecipeLightingRig = z.infer<typeof ArtRecipeLightingRigSchema>;

export const ArtRecipeCameraShotSchema = z
  .object({
    shotRole: z.enum(["opening", "core_action", "climax"]),
    fov: z.number().finite().min(20).max(105),
    distance: z.number().finite().positive().max(80),
    height: z.number().finite().min(-10).max(60),
    pitchDeg: z.number().finite().min(-85).max(85),
    yawOffsetDeg: z.number().finite().min(-180).max(180),
    portraitPullback: z.number().finite().min(0).max(12),
    compositionRule: z.string().trim().min(1).max(220),
  })
  .strict();
export type ArtRecipeCameraShot = z.infer<typeof ArtRecipeCameraShotSchema>;

export const ArtRecipeCameraCompositionSchema = z
  .object({
    opening: ArtRecipeCameraShotSchema,
    coreAction: ArtRecipeCameraShotSchema,
    climax: ArtRecipeCameraShotSchema,
  })
  .strict()
  .superRefine((comp, ctx) => {
    if (comp.opening.shotRole !== "opening") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'opening shot must have shotRole "opening"' });
    }
    if (comp.coreAction.shotRole !== "core_action") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'coreAction shot must have shotRole "core_action"' });
    }
    if (comp.climax.shotRole !== "climax") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'climax shot must have shotRole "climax"' });
    }
  });
export type ArtRecipeCameraComposition = z.infer<typeof ArtRecipeCameraCompositionSchema>;

export const ArtRecipeHudTypographySchema = z
  .object({
    displayFont: z.string().trim().min(1).max(96),
    bodyFont: z.string().trim().min(1).max(96),
    numericFont: z.string().trim().min(1).max(96),
    frameStyle: z.enum(["editorial-pill", "arcade-bezel", "brass-plaque", "noir-hairline"]),
    cornerRadiusPx: z.number().int().min(0).max(32),
    highContrastMinRatio: z.number().finite().min(3).max(21),
  })
  .strict();
export type ArtRecipeHudTypography = z.infer<typeof ArtRecipeHudTypographySchema>;

export const ArtRecipeMotionAudioCuesSchema = z
  .object({
    primaryImpulseCurve: z.enum(["tactile-ease", "snappy-arcade", "escapement-step", "cinematic-swell"]),
    secondaryMotionLagSec: z.number().finite().min(0).max(1),
    audioPalette: z.string().trim().min(1).max(160),
    impactSoundSignature: z.string().trim().min(1).max(160),
    ambientBed: z.string().trim().min(1).max(160),
  })
  .strict();
export type ArtRecipeMotionAudioCues = z.infer<typeof ArtRecipeMotionAudioCuesSchema>;

export const ArtRecipeAssetFamilyConstraintsSchema = z
  .object({
    scaleUnitMeters: z.number().finite().positive().max(10),
    maxForegroundBoxRatio: z.number().finite().min(0).max(1),
    allowedAssetRoles: z.array(z.string().trim().min(1).max(64)).min(1).max(16),
    heroSilhouetteRatioRange: UnitRangeSchema,
    recommendedArtKit: z.array(z.string().trim().min(1).max(120)).max(16),
    forbiddenArtKits: z.array(z.string().trim().min(1).max(120)).max(16),
    materialCohesionRule: z.string().trim().min(1).max(240),
  })
  .strict();
export type ArtRecipeAssetFamilyConstraints = z.infer<typeof ArtRecipeAssetFamilyConstraintsSchema>;

export const ArtRecipeSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().trim().min(1).max(128),
    family: ArtRecipeFamilyIdSchema,
    displayName: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(320),
    baseLookPreset: LookPresetIdSchema,
    artMedium: ArtMediumSchema.optional(),
    worldTheme: WorldThemeIdSchema,
    setting: z.enum(["land", "open-water"]).default("land"),
    postProcessGrade: PostProcessGradeSchema,
    shapeLanguage: ArtRecipeShapeLanguageSchema,
    palette: ArtRecipePaletteSchema,
    materialRules: ArtRecipeMaterialRulesSchema,
    lightingRig: ArtRecipeLightingRigSchema,
    cameraComposition: ArtRecipeCameraCompositionSchema,
    hudTypography: ArtRecipeHudTypographySchema,
    motionAndAudioCues: ArtRecipeMotionAudioCuesSchema,
    assetFamilyConstraints: ArtRecipeAssetFamilyConstraintsSchema,
    directorBrief: z.string().trim().min(1).max(800),
  })
  .strict();
export type ArtRecipe = z.infer<typeof ArtRecipeSchema>;
export type ArtRecipeInput = z.input<typeof ArtRecipeSchema>;

/**
 * Browser-safe JSON projection consumed directly by `@pressmake/three-runtime`
 * with zero Node/Zod dependencies so browser rendering never drifts from protocol definitions.
 */
export interface ProjectedRuntimeArtRecipeBinding {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly family: ArtRecipeFamilyId;
  readonly displayName: string;
  readonly lookSpec: BoundThreeLookSpec;
  readonly palette: ArtRecipePalette;
  readonly materialRules: ArtRecipeMaterialRules;
  readonly lightingRig: ArtRecipeLightingRig;
  readonly cameraComposition: ArtRecipeCameraComposition;
  readonly hudTypography: ArtRecipeHudTypography;
  readonly shapeLanguage: ArtRecipeShapeLanguage;
  readonly motionAndAudioCues: ArtRecipeMotionAudioCues;
  readonly assetFamilyConstraints: ArtRecipeAssetFamilyConstraints;
}

const RAW_ART_RECIPE_PRESETS: Readonly<Record<ArtRecipeFamilyId, ArtRecipeInput>> = {
  "sunlit-craft-ceramic": {
    schemaVersion: 1,
    id: "sunlit-craft-ceramic",
    family: "sunlit-craft-ceramic",
    displayName: "温润陶艺手作 (Sunlit Craft Ceramic)",
    summary:
      "Warm studio daylight across matte terracotta, raw stoneware, and satin kiln glazes with calm turntable framing.",
    baseLookPreset: "standard-pbr",
    artMedium: "clay",
    worldTheme: "daylight-general",
    setting: "land",
    postProcessGrade: "aces-clean",
    shapeLanguage: {
      silhouetteStyle: "Wheel-thrown organic curves, hand-pinched rims, and grounded kiln pedestals",
      bevelProfile: "soft-organic",
      proportionScale: "tabletop-intimate",
      detailDensity: "restrained",
      primaryMotifs: ["lathe-rib-rings", "terracotta-chamfer", "linen-workbench", "ceramic-glaze-lip"],
    },
    palette: {
      primary: "#d97a54",
      secondary: "#e8d9c5",
      accent: "#3d6e70",
      surfaceBase: "#efe4d4",
      shadowTint: "#5a463c",
      highlightWarmth: "#fff1dc",
      skyZenith: "#f3e6d3",
      skyHorizon: "#e6d8c7",
      fogColor: "#e6d8c7",
      hudInk: "#2d231d",
      hudSurface: "#faf4eb",
    },
    materialRules: {
      shadingModel: "pbr-matte-craft",
      baseRoughnessRange: [0.42, 0.88],
      baseMetalnessRange: [0.0, 0.08],
      outlines: "none",
      wetReflections: "ibl-only",
      textureScale: 1.2,
      surfaceSignature:
        "Matte clay body with subtle finger grooves; fired glaze bands drop roughness to satin sheen without plastic glare.",
    },
    lightingRig: {
      lighting: "daylight",
      iblPreset: "golden-coast",
      sunDirection: [0.58, 0.72, 0.38],
      sunColor: "#fff1dc",
      sunIntensity: 2.25,
      hemiSkyColor: "#f7ead9",
      hemiGroundColor: "#8c6d56",
      hemiIntensity: 0.84,
      shadowTint: "#5a463c",
      fogColor: "#e6d8c7",
      fogDensity: 0.00045,
      fogWarmColor: "#eedec9",
      fogCoolColor: "#cbbba9",
      iblIntensity: 0.9,
      exposure: 0.98,
      bloom: true,
      useSkyDome: true,
    },
    cameraComposition: {
      opening: {
        shotRole: "opening",
        fov: 40,
        distance: 4.8,
        height: 2.1,
        pitchDeg: 20,
        yawOffsetDeg: 28,
        portraitPullback: 1.4,
        compositionRule: "Intimate 3/4 craft-bench hero shot framing vessel silhouette against calm plaster wall.",
      },
      coreAction: {
        shotRole: "core_action",
        fov: 38,
        distance: 3.9,
        height: 1.65,
        pitchDeg: 14,
        yawOffsetDeg: 0,
        portraitPullback: 1.1,
        compositionRule: "Eye-level wheel profile keeping contour symmetry guide and hand/tool contact unobstructed.",
      },
      climax: {
        shotRole: "climax",
        fov: 35,
        distance: 4.2,
        height: 1.9,
        pitchDeg: 18,
        yawOffsetDeg: 45,
        portraitPullback: 1.3,
        compositionRule: "Warm rim-lit glaze showcase orbit highlighting fired luster and subtle rim highlights.",
      },
    },
    hudTypography: {
      displayFont: "'Fraunces', 'Songti SC', Georgia, serif",
      bodyFont: "'Plus Jakarta Sans', 'PingFang SC', sans-serif",
      numericFont: "'JetBrains Mono', monospace",
      frameStyle: "editorial-pill",
      cornerRadiusPx: 14,
      highContrastMinRatio: 7.0,
    },
    motionAndAudioCues: {
      primaryImpulseCurve: "tactile-ease",
      secondaryMotionLagSec: 0.12,
      audioPalette: "Wheel hum, wet-clay palm swish, wooden rib scrape, resonant kiln ceramic chime",
      impactSoundSignature: "Soft damped terracotta knock with short woody tail",
      ambientBed: "Quiet sunlit studio room tone with distant ceramic shelf settle",
    },
    assetFamilyConstraints: {
      scaleUnitMeters: 0.1,
      maxForegroundBoxRatio: 0.15,
      allowedAssetRoles: ["hero-vessel", "turntable-wheel", "sculpt-tool", "glaze-swatch", "workbench-prop"],
      heroSilhouetteRatioRange: [0.22, 0.56],
      recommendedArtKit: ["hdri/golden-coast.hdr"],
      forbiddenArtKits: ["models/coastal_kit.glb", "models/city_kit.glb", "models/hero_coupe.glb"],
      materialCohesionRule:
        "All props share warm stoneware/ash-wood roughness discipline; avoid harsh black outlines or neon bloom.",
    },
    directorBrief:
      "Sunlit Craft Ceramic family: warm studio PBR daylight, matte terracotta & satin glaze contrast, calm orbit camera, tactile wheel feedback, zero street/coastal kit leakage.",
  },

  "kinetic-arcade-coastal": {
    schemaVersion: 1,
    id: "kinetic-arcade-coastal",
    family: "kinetic-arcade-coastal",
    displayName: "明快动感街机 (Kinetic Arcade Coastal)",
    summary:
      "Sun-drenched stylized cel shading, luminous indigo shadows, high-readability silhouettes, and dynamic drift/action framing.",
    baseLookPreset: "stylized-cel",
    worldTheme: "cartoon-circuit",
    setting: "land",
    postProcessGrade: "warm-anime",
    shapeLanguage: {
      silhouetteStyle: "Chunky aerodynamic wedges, expressive bold arcs, and crisp horizon sightlines",
      bevelProfile: "sculpted-wedge",
      proportionScale: "heroic-stylized",
      detailDensity: "balanced",
      primaryMotifs: ["racing-chevrons", "banded-kerbs", "sweeping-arches", "luminous-cel-smoke"],
    },
    palette: {
      primary: "#2563eb",
      secondary: "#ff5a5f",
      accent: "#ffb703",
      surfaceBase: "#f4efe6",
      shadowTint: "#425180",
      highlightWarmth: "#fff5da",
      skyZenith: "#3b82f6",
      skyHorizon: "#c5dff4",
      fogColor: "#c5dff4",
      hudInk: "#111827",
      hudSurface: "#ffffff",
    },
    materialRules: {
      shadingModel: "stylized-cel",
      baseRoughnessRange: [0.35, 0.72],
      baseMetalnessRange: [0.05, 0.25],
      outlines: "hero-and-landmarks",
      wetReflections: "ibl-only",
      textureScale: 1.0,
      surfaceSignature:
        "3-step stylized cel ramp with luminous indigo-tinted shadows and crisp smooth inverted-hull hero outlines.",
    },
    lightingRig: {
      lighting: "daylight",
      iblPreset: "alpine-day",
      sunDirection: [0.48, 0.62, -0.62],
      sunColor: "#fff5da",
      sunIntensity: 2.65,
      hemiSkyColor: "#d9eeff",
      hemiGroundColor: "#637294",
      hemiIntensity: 0.92,
      shadowTint: "#425180",
      fogColor: "#c5dff4",
      fogDensity: 0.00042,
      fogWarmColor: "#d8eaf9",
      fogCoolColor: "#95bfe4",
      iblIntensity: 1.0,
      exposure: 0.98,
      bloom: true,
      useSkyDome: true,
    },
    cameraComposition: {
      opening: {
        shotRole: "opening",
        fov: 54,
        distance: 7.4,
        height: 3.0,
        pitchDeg: 16,
        yawOffsetDeg: 22,
        portraitPullback: 2.2,
        compositionRule: "Hero-flattering 3/4 establishing vista anchoring the first apex landmark on the horizon.",
      },
      coreAction: {
        shotRole: "core_action",
        fov: 60,
        distance: 5.8,
        height: 2.4,
        pitchDeg: 12,
        yawOffsetDeg: 0,
        portraitPullback: 2.0,
        compositionRule: "Responsive low-3/4 chase rig with lateral drift swing and +8deg surge FOV kick.",
      },
      climax: {
        shotRole: "climax",
        fov: 68,
        distance: 5.2,
        height: 2.1,
        pitchDeg: 10,
        yawOffsetDeg: -14,
        portraitPullback: 1.8,
        compositionRule: "Dynamic finish-gate sweep framing celebration ribbon spray and clean podium silhouette.",
      },
    },
    hudTypography: {
      displayFont: "'Space Grotesk', 'PingFang SC', sans-serif",
      bodyFont: "'Inter', 'PingFang SC', sans-serif",
      numericFont: "'JetBrains Mono', monospace",
      frameStyle: "arcade-bezel",
      cornerRadiusPx: 10,
      highContrastMinRatio: 7.5,
    },
    motionAndAudioCues: {
      primaryImpulseCurve: "snappy-arcade",
      secondaryMotionLagSec: 0.09,
      audioPalette: "Bright pitch-tracked motor hum, pitched drift scrub, crisp dual-harmonic boost snap",
      impactSoundSignature: "Punchy elastic bumper thump with quick recovery sweep",
      ambientBed: "Breezy sunlit open-air wind rush scaled to forward velocity",
    },
    assetFamilyConstraints: {
      scaleUnitMeters: 1.0,
      maxForegroundBoxRatio: 0.25,
      allowedAssetRoles: ["hero-actor", "rival-actor", "track-surface", "boost-pad", "landmark-arch"],
      heroSilhouetteRatioRange: [0.16, 0.36],
      recommendedArtKit: ["hdri/alpine-day.hdr"],
      forbiddenArtKits: ["models/city_kit.glb"],
      materialCohesionRule:
        "Maintain saturated focal actors against slightly cooler, higher-value ground surfaces for instant corner readability.",
    },
    directorBrief:
      "Kinetic Arcade Coastal family: crisp stylized-cel daylight, luminous colored shadows, readable bold silhouettes, low-3/4 responsive action camera with drift/boost feedback.",
  },

  "tactile-clockwork-diorama": {
    schemaVersion: 1,
    id: "tactile-clockwork-diorama",
    family: "tactile-clockwork-diorama",
    displayName: "精致微缩机关盒 (Tactile Clockwork Diorama)",
    summary:
      "Precision miniature brass-and-walnut puzzle box lighting, crisp cutaway diorama framing, and satisfying escapement snap feedback.",
    baseLookPreset: "standard-pbr",
    artMedium: "diorama",
    worldTheme: "daylight-general",
    setting: "land",
    postProcessGrade: "aces-clean",
    shapeLanguage: {
      silhouetteStyle: "Precision interlocking cogs, beveled hardwood frames, and clear mechanical pointers",
      bevelProfile: "precision-machined",
      proportionScale: "miniature-diorama",
      detailDensity: "intricate",
      primaryMotifs: ["brass-cog-teeth", "dovetail-box-frame", "enamel-dial-ticks", "cutaway-cross-section"],
    },
    palette: {
      primary: "#c69749",
      secondary: "#4a3525",
      accent: "#2a9d8f",
      surfaceBase: "#e9e2d4",
      shadowTint: "#4a516c",
      highlightWarmth: "#fff4e0",
      skyZenith: "#dce6f0",
      skyHorizon: "#e6edf4",
      fogColor: "#dce6f0",
      hudInk: "#1f1b18",
      hudSurface: "#f6f0e4",
    },
    materialRules: {
      shadingModel: "miniature-lacquer",
      baseRoughnessRange: [0.22, 0.65],
      baseMetalnessRange: [0.15, 0.85],
      outlines: "none",
      wetReflections: "ibl-only",
      textureScale: 1.5,
      surfaceSignature:
        "Brushed warm brass gears paired with satin walnut casing and crisp enamel state indicators for zero-ambiguity state reading.",
    },
    lightingRig: {
      lighting: "daylight",
      iblPreset: "alpine-day",
      sunDirection: [0.55, 0.76, 0.34],
      sunColor: "#fff4e0",
      sunIntensity: 2.4,
      hemiSkyColor: "#e4eef8",
      hemiGroundColor: "#78695e",
      hemiIntensity: 0.84,
      shadowTint: "#4a516c",
      fogColor: "#dce6f0",
      fogDensity: 0.00035,
      fogWarmColor: "#e6edf4",
      fogCoolColor: "#c0d2e6",
      iblIntensity: 0.92,
      exposure: 1.0,
      bloom: true,
      useSkyDome: false,
    },
    cameraComposition: {
      opening: {
        shotRole: "opening",
        fov: 36,
        distance: 8.6,
        height: 6.2,
        pitchDeg: 36,
        yawOffsetDeg: 35,
        portraitPullback: 2.4,
        compositionRule: "Elevated 3/4 miniature box overview revealing all coupled mechanisms and target chime latch.",
      },
      coreAction: {
        shotRole: "core_action",
        fov: 34,
        distance: 7.4,
        height: 5.8,
        pitchDeg: 40,
        yawOffsetDeg: 18,
        portraitPullback: 2.2,
        compositionRule: "High-legibility tabletop puzzle framing with zero wall occlusion and crisp click-target spacing.",
      },
      climax: {
        shotRole: "climax",
        fov: 32,
        distance: 6.2,
        height: 4.1,
        pitchDeg: 28,
        yawOffsetDeg: 0,
        portraitPullback: 1.8,
        compositionRule: "Focused brass vault reveal framing synchronized gear cascade and illuminated unlock chime.",
      },
    },
    hudTypography: {
      displayFont: "'Cormorant Garamond', 'Songti SC', serif",
      bodyFont: "'IBM Plex Sans', 'PingFang SC', sans-serif",
      numericFont: "'IBM Plex Mono', monospace",
      frameStyle: "brass-plaque",
      cornerRadiusPx: 6,
      highContrastMinRatio: 7.2,
    },
    motionAndAudioCues: {
      primaryImpulseCurve: "escapement-step",
      secondaryMotionLagSec: 0.05,
      audioPalette: "Crisp brass detent click, synchronized gear whirr, clear jam clack, warm music-box chime chord",
      impactSoundSignature: "Tight metallic click-stop with distinct dissonance on jammed state",
      ambientBed: "Soft horology workbench tick cadence",
    },
    assetFamilyConstraints: {
      scaleUnitMeters: 0.25,
      maxForegroundBoxRatio: 0.2,
      allowedAssetRoles: ["gear-node", "switch-lever", "relay-arm", "diorama-case", "chime-goal"],
      heroSilhouetteRatioRange: [0.3, 0.72],
      recommendedArtKit: ["hdri/alpine-day.hdr"],
      forbiddenArtKits: ["models/coastal_kit.glb", "models/city_kit.glb", "models/hero_coupe.glb"],
      materialCohesionRule:
        "Interactive brass/enamel elements pop with high specular clarity against matte walnut housing.",
    },
    directorBrief:
      "Tactile Clockwork Diorama family: crisp miniature brass-and-walnut PBR lighting, unobstructed 3/4 cutaway puzzle framing, mechanical escapement audio/motion feedback.",
  },

  "atmospheric-twilight-noir": {
    schemaVersion: 1,
    id: "atmospheric-twilight-noir",
    family: "atmospheric-twilight-noir",
    displayName: "氛围暮光剪影 (Atmospheric Twilight Noir)",
    summary:
      "Moody nocturnal blue-hour atmosphere, wet-surface planar reflections, warm amber beacons against deep indigo shadows.",
    baseLookPreset: "unbound-neon",
    worldTheme: "urban-neon",
    setting: "land",
    postProcessGrade: "unbound-lens",
    shapeLanguage: {
      silhouetteStyle: "Long dramatic silhouettes, crisp rim-lit architectural edges, and luminous destination beacons",
      bevelProfile: "crisp-chamfer",
      proportionScale: "cinematic-grounded",
      detailDensity: "balanced",
      primaryMotifs: ["wet-reflection-planes", "amber-window-beacons", "cyan-rim-silhouettes", "rain-streaks"],
    },
    palette: {
      primary: "#38bdf8",
      secondary: "#1e293b",
      accent: "#f59e0b",
      surfaceBase: "#111827",
      shadowTint: "#141d35",
      highlightWarmth: "#fcd34d",
      skyZenith: "#0b1222",
      skyHorizon: "#1b2e4a",
      fogColor: "#0b1222",
      hudInk: "#f8fafc",
      hudSurface: "#0f172a",
    },
    materialRules: {
      shadingModel: "wet-noir-pbr",
      baseRoughnessRange: [0.12, 0.52],
      baseMetalnessRange: [0.2, 0.75],
      outlines: "none",
      wetReflections: "planar-coplanar",
      textureScale: 1.0,
      surfaceSignature:
        "Rain-slicked low-roughness contact planes reflecting emissive amber/cyan waypoints without washing out dark silhouettes.",
    },
    lightingRig: {
      lighting: "nocturnal",
      iblPreset: "night-city",
      sunDirection: [0.42, 0.58, -0.7],
      sunColor: "#b8d4ff",
      sunIntensity: 1.65,
      hemiSkyColor: "#3a5680",
      hemiGroundColor: "#4a3328",
      hemiIntensity: 0.56,
      shadowTint: "#141d35",
      fogColor: "#0b1222",
      fogDensity: 0.0026,
      fogWarmColor: "#1b2e4a",
      fogCoolColor: "#0b1222",
      iblIntensity: 0.85,
      exposure: 1.04,
      bloom: true,
      useSkyDome: true,
    },
    cameraComposition: {
      opening: {
        shotRole: "opening",
        fov: 48,
        distance: 8.2,
        height: 2.8,
        pitchDeg: 12,
        yawOffsetDeg: 26,
        portraitPullback: 2.0,
        compositionRule: "Low silhouette establishing frame separating hero edge-light against glowing horizon windows.",
      },
      coreAction: {
        shotRole: "core_action",
        fov: 56,
        distance: 6.2,
        height: 2.2,
        pitchDeg: 10,
        yawOffsetDeg: 0,
        portraitPullback: 1.9,
        compositionRule: "Grounded tracking frame keeping wet reflections and warm beacon destinations legible.",
      },
      climax: {
        shotRole: "climax",
        fov: 50,
        distance: 5.4,
        height: 1.9,
        pitchDeg: 8,
        yawOffsetDeg: -20,
        portraitPullback: 1.6,
        compositionRule: "Dramatic rim-lit hero arrival framing glowing beacon reflection on damp ground.",
      },
    },
    hudTypography: {
      displayFont: "'Syne', 'PingFang SC', sans-serif",
      bodyFont: "'Inter', 'PingFang SC', sans-serif",
      numericFont: "'JetBrains Mono', monospace",
      frameStyle: "noir-hairline",
      cornerRadiusPx: 4,
      highContrastMinRatio: 8.0,
    },
    motionAndAudioCues: {
      primaryImpulseCurve: "cinematic-swell",
      secondaryMotionLagSec: 0.16,
      audioPalette: "Deep warm synth sub-pulse, crisp rain patter, resonant metallic echo on objective beacons",
      impactSoundSignature: "Low-passed cinematic thud with subtle wet-space reverb tail",
      ambientBed: "Soft nocturnal rain and distant low city breeze",
    },
    assetFamilyConstraints: {
      scaleUnitMeters: 1.0,
      maxForegroundBoxRatio: 0.25,
      allowedAssetRoles: ["hero-silhouette", "beacon-landmark", "wet-surface", "atmospheric-prop"],
      heroSilhouetteRatioRange: [0.16, 0.38],
      recommendedArtKit: ["hdri/night-city.hdr", "pbr/asphalt_diff.jpg", "pbr/dark_metal_diff.jpg"],
      forbiddenArtKits: ["models/coastal_kit.glb"],
      materialCohesionRule:
        "Reserve high-intensity emissive accents exclusively for interactive goals, beacons, and active state cues.",
    },
    directorBrief:
      "Atmospheric Twilight Noir family: nocturnal blue-hour lighting, wet coplanar reflections, sharp amber/cyan silhouette separation, restrained high-contrast hairline HUD.",
  },
};

export const ART_RECIPE_PRESETS: Readonly<Record<ArtRecipeFamilyId, ArtRecipe>> = {
  "sunlit-craft-ceramic": ArtRecipeSchema.parse(RAW_ART_RECIPE_PRESETS["sunlit-craft-ceramic"]),
  "kinetic-arcade-coastal": ArtRecipeSchema.parse(RAW_ART_RECIPE_PRESETS["kinetic-arcade-coastal"]),
  "tactile-clockwork-diorama": ArtRecipeSchema.parse(RAW_ART_RECIPE_PRESETS["tactile-clockwork-diorama"]),
  "atmospheric-twilight-noir": ArtRecipeSchema.parse(RAW_ART_RECIPE_PRESETS["atmospheric-twilight-noir"]),
};

function freezePresetTree(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const child of Object.values(value)) freezePresetTree(child);
  Object.freeze(value);
}
freezePresetTree(ART_RECIPE_PRESETS);

export interface ArtRecipeOverrides {
  readonly id?: string;
  readonly displayName?: string;
  readonly summary?: string;
  readonly worldTheme?: WorldThemeId;
  readonly setting?: "land" | "open-water";
  readonly palette?: Partial<ArtRecipePalette>;
  readonly materialRules?: Partial<ArtRecipeMaterialRules>;
  readonly lightingRig?: Partial<ArtRecipeLightingRig>;
  readonly cameraComposition?: {
    readonly opening?: Partial<ArtRecipeCameraShot>;
    readonly coreAction?: Partial<ArtRecipeCameraShot>;
    readonly climax?: Partial<ArtRecipeCameraShot>;
  };
  readonly hudTypography?: Partial<ArtRecipeHudTypography>;
  readonly motionAndAudioCues?: Partial<ArtRecipeMotionAudioCues>;
  readonly assetFamilyConstraints?: Partial<ArtRecipeAssetFamilyConstraints>;
  readonly directorBrief?: string;
}

export function getArtRecipePreset(
  family: ArtRecipeFamilyId,
  overrides?: ArtRecipeOverrides,
): ArtRecipe {
  const base = ART_RECIPE_PRESETS[family];
  if (!overrides) return base;
  return ArtRecipeSchema.parse({
    ...base,
    ...(overrides.id !== undefined ? { id: overrides.id } : {}),
    ...(overrides.displayName !== undefined ? { displayName: overrides.displayName } : {}),
    ...(overrides.summary !== undefined ? { summary: overrides.summary } : {}),
    ...(overrides.worldTheme !== undefined ? { worldTheme: overrides.worldTheme } : {}),
    ...(overrides.setting !== undefined ? { setting: overrides.setting } : {}),
    ...(overrides.directorBrief !== undefined ? { directorBrief: overrides.directorBrief } : {}),
    palette: { ...base.palette, ...(overrides.palette ?? {}) },
    materialRules: { ...base.materialRules, ...(overrides.materialRules ?? {}) },
    lightingRig: { ...base.lightingRig, ...(overrides.lightingRig ?? {}) },
    cameraComposition: {
      opening: { ...base.cameraComposition.opening, ...(overrides.cameraComposition?.opening ?? {}) },
      coreAction: { ...base.cameraComposition.coreAction, ...(overrides.cameraComposition?.coreAction ?? {}) },
      climax: { ...base.cameraComposition.climax, ...(overrides.cameraComposition?.climax ?? {}) },
    },
    hudTypography: { ...base.hudTypography, ...(overrides.hudTypography ?? {}) },
    motionAndAudioCues: { ...base.motionAndAudioCues, ...(overrides.motionAndAudioCues ?? {}) },
    assetFamilyConstraints: {
      ...base.assetFamilyConstraints,
      ...(overrides.assetFamilyConstraints ?? {}),
    },
  });
}

/**
 * Deterministic projection from an `ArtRecipe` into the legacy-compatible `LookSpec` contract.
 * Keeps `ArtRecipe` as the single authoritative visual source of truth.
 */
export function projectArtRecipeToLookSpec(recipe: ArtRecipe): LookSpec {
  const parsed = ArtRecipeSchema.parse(recipe);
  const cam = parsed.cameraComposition.coreAction;
  return LookSpecSchema.parse({
    schemaVersion: 1,
    presetId: parsed.baseLookPreset,
    ...(parsed.artMedium ? { artMedium: parsed.artMedium } : {}),
    iblPreset: parsed.lightingRig.iblPreset,
    worldTheme: parsed.worldTheme,
    postProcess: {
      bloom: parsed.lightingRig.bloom,
      grade: parsed.postProcessGrade,
    },
    outlines: parsed.materialRules.outlines,
    wetReflections: parsed.materialRules.wetReflections,
    recommendedArtKit: [...parsed.assetFamilyConstraints.recommendedArtKit],
    signatureVfx: `${parsed.materialRules.surfaceSignature} (${parsed.motionAndAudioCues.impactSoundSignature})`,
    cameraHint: `${cam.compositionRule} [fov=${cam.fov}, dist=${cam.distance}m, height=${cam.height}m, portraitPullback=+${cam.portraitPullback}m]`,
    directorBrief: parsed.directorBrief,
  });
}

/**
 * Deterministic projection from `ArtRecipe` to `BoundThreeLookSpec` (persisted `src/look-spec.json` contract).
 */
export function projectArtRecipeToBoundThreeLookSpec(recipe: ArtRecipe): BoundThreeLookSpec {
  const parsed = ArtRecipeSchema.parse(recipe);
  return BoundThreeLookSpecSchema.parse({
    schemaVersion: 1,
    presetId: parsed.baseLookPreset,
    iblPreset: parsed.lightingRig.iblPreset,
    worldTheme: parsed.worldTheme,
    lighting: parsed.lightingRig.lighting,
    setting: parsed.setting,
    ...(parsed.artMedium ? { artMedium: parsed.artMedium } : {}),
    postProcess: {
      bloom: parsed.lightingRig.bloom,
      grade: parsed.postProcessGrade,
    },
    outlines: parsed.materialRules.outlines,
    wetReflections: parsed.materialRules.wetReflections,
    directorBrief: parsed.directorBrief,
  });
}

/**
 * Produces a deterministic, zero-Zod JSON payload for `@pressmake/three-runtime` browser consumption.
 */
export function projectArtRecipeToRuntimeBinding(recipe: ArtRecipe): ProjectedRuntimeArtRecipeBinding {
  const parsed = ArtRecipeSchema.parse(recipe);
  return {
    schemaVersion: 1,
    id: parsed.id,
    family: parsed.family,
    displayName: parsed.displayName,
    lookSpec: projectArtRecipeToBoundThreeLookSpec(parsed),
    palette: { ...parsed.palette },
    materialRules: {
      ...parsed.materialRules,
      baseRoughnessRange: [parsed.materialRules.baseRoughnessRange[0], parsed.materialRules.baseRoughnessRange[1]],
      baseMetalnessRange: [parsed.materialRules.baseMetalnessRange[0], parsed.materialRules.baseMetalnessRange[1]],
    },
    lightingRig: {
      ...parsed.lightingRig,
      sunDirection: [
        parsed.lightingRig.sunDirection[0],
        parsed.lightingRig.sunDirection[1],
        parsed.lightingRig.sunDirection[2],
      ],
    },
    cameraComposition: {
      opening: { ...parsed.cameraComposition.opening },
      coreAction: { ...parsed.cameraComposition.coreAction },
      climax: { ...parsed.cameraComposition.climax },
    },
    hudTypography: { ...parsed.hudTypography },
    shapeLanguage: { ...parsed.shapeLanguage, primaryMotifs: [...parsed.shapeLanguage.primaryMotifs] },
    motionAndAudioCues: { ...parsed.motionAndAudioCues },
    assetFamilyConstraints: { ...parsed.assetFamilyConstraints,
      allowedAssetRoles: [...parsed.assetFamilyConstraints.allowedAssetRoles],
      heroSilhouetteRatioRange: [...parsed.assetFamilyConstraints.heroSilhouetteRatioRange],
      recommendedArtKit: [...parsed.assetFamilyConstraints.recommendedArtKit],
      forbiddenArtKits: [...parsed.assetFamilyConstraints.forbiddenArtKits] },
  };
}

const EXPLICIT_STYLE_PREF_PATTERNS: ReadonlyArray<readonly [ArtRecipeFamilyId, RegExp]> = [
  [
    "sunlit-craft-ceramic",
    /(?:(?:画风|视觉偏好)[：:]\s*(?:温暖粘土|温润陶艺手作)|\b(?:art\s+)?style\s*:\s*(?:warm\s+clay|sunlit\s+craft\s+ceramic)\b)/iu,
  ],
  [
    "kinetic-arcade-coastal",
    /(?:(?:画风|视觉偏好)[：:]\s*(?:明快卡通|明快动感街机)|\b(?:art\s+)?style\s*:\s*(?:bright\s+arcade|kinetic\s+arcade\s+coastal)\b)/iu,
  ],
  [
    "tactile-clockwork-diorama",
    /(?:(?:画风|视觉偏好)[：:]\s*(?:精致微缩|精致微缩机关盒)|\b(?:art\s+)?style\s*:\s*(?:miniature\s+craft|tactile\s+clockwork\s+diorama)\b)/iu,
  ],
  [
    "atmospheric-twilight-noir",
    /(?:(?:画风|视觉偏好)[：:]\s*(?:暮光氛围|氛围暮光剪影)|\b(?:art\s+)?style\s*:\s*(?:twilight\s+noir|atmospheric\s+twilight\s+noir)\b)/iu,
  ],
];

const ART_RECIPE_PROMPT_SUFFIX_RE =
  /(?:；(画风：[\p{Script=Han}]+)。|;\s*((?:Art\s+)?Style:\s*[A-Za-z][A-Za-z\s-]*)\.)$/iu;

export function readArtRecipePromptPreference(prompt: string): { family: ArtRecipeFamilyId; brief: string } | undefined {
  const suffix = ART_RECIPE_PROMPT_SUFFIX_RE.exec(prompt.trimEnd());
  if (!suffix) return undefined;
  const label = (suffix[1] ?? suffix[2])?.trim();
  if (!label) return undefined;
  const selected = EXPLICIT_STYLE_PREF_PATTERNS.find(([, pattern]) => pattern.exec(label)?.[0] === label);
  if (selected) return { family: selected[0], brief: prompt.slice(0, suffix.index) };
}

const CERAMIC_CRAFT_CUE =
  /陶艺|捏陶|陶轮|瓷器|陶器|黏土|粘土|手作|雕塑|花瓶|器皿|\b(?:ceramic|pottery|clay|wheel[- ]thrown|stoneware|sculpt(?:ing)?|terracotta|kiln)\b/i;
const CLOCKWORK_DIORAMA_CUE =
  /机关盒|齿轮|发条|座钟|钟表|微缩|解谜盒|八音盒|沙盘|\b(?:clockwork|gearbox|escapement|diorama|puzzle\s*box|music\s*box|miniature|horology|brass\s*clock)\b/i;
const TWILIGHT_NOIR_CUE =
  /暮光|午夜|雨夜|夜雨|剪影|霓虹|赛博|月光|深夜|屋顶送信|\b(?:twilight|noir|midnight|nocturnal|rainy?\s*night|neon|cyberpunk|moonlit|silhouette)\b/i;

/**
 * Deterministic visual family router for concise creator prompts.
 * Always yields one of the 4 curated, cohesive ArtRecipe presets.
 */
export function resolveArtRecipeForPrompt(prompt: string, artDirectionHint?: string): ArtRecipe {
  const combined = `${artDirectionHint ?? ""}\n${prompt}`.trim();
  const preference = readArtRecipePromptPreference(prompt);
  if (preference) return ART_RECIPE_PRESETS[preference.family];
  for (const [family, pattern] of EXPLICIT_STYLE_PREF_PATTERNS) {
    if (pattern.test(combined)) {
      return ART_RECIPE_PRESETS[family];
    }
  }
  if (CERAMIC_CRAFT_CUE.test(combined)) {
    return ART_RECIPE_PRESETS["sunlit-craft-ceramic"];
  }
  if (CLOCKWORK_DIORAMA_CUE.test(combined)) {
    return ART_RECIPE_PRESETS["tactile-clockwork-diorama"];
  }
  if (TWILIGHT_NOIR_CUE.test(combined)) {
    return ART_RECIPE_PRESETS["atmospheric-twilight-noir"];
  }
  return ART_RECIPE_PRESETS["kinetic-arcade-coastal"];
}

export type ArtRecipeCameraShotRoleAlias = "opening" | "core_action" | "climax" | "climax_result";

export interface ArtRecipeCraftSurfacePreset {
  readonly family: ArtRecipeFamilyId;
  readonly surfacePattern:
    | "ceramic-wheel-glaze"
    | "arcade-livery-track"
    | "clockwork-brushed-brass"
    | "twilight-wet-slate";
  readonly rimColor: string;
  readonly rimStrength: number;
  readonly skyBackdropStyle: "studio-loft" | "coastal-azure" | "horology-box" | "twilight-gradient";
  readonly defaultJuiceCue: "clay_sculpt_tick" | "drift_start" | "gear_lock_click" | "collision_thud";
  readonly lowCapabilityTextureSize: 64;
}

export const ART_RECIPE_CRAFT_SURFACE_PRESETS: Readonly<Record<ArtRecipeFamilyId, ArtRecipeCraftSurfacePreset>> = {
  "sunlit-craft-ceramic": {
    family: "sunlit-craft-ceramic",
    surfacePattern: "ceramic-wheel-glaze",
    rimColor: "#fff1dc",
    rimStrength: 0.28,
    skyBackdropStyle: "studio-loft",
    defaultJuiceCue: "clay_sculpt_tick",
    lowCapabilityTextureSize: 64,
  },
  "kinetic-arcade-coastal": {
    family: "kinetic-arcade-coastal",
    surfacePattern: "arcade-livery-track",
    rimColor: "#fff5da",
    rimStrength: 0.42,
    skyBackdropStyle: "coastal-azure",
    defaultJuiceCue: "drift_start",
    lowCapabilityTextureSize: 64,
  },
  "tactile-clockwork-diorama": {
    family: "tactile-clockwork-diorama",
    surfacePattern: "clockwork-brushed-brass",
    rimColor: "#fff4e0",
    rimStrength: 0.34,
    skyBackdropStyle: "horology-box",
    defaultJuiceCue: "gear_lock_click",
    lowCapabilityTextureSize: 64,
  },
  "atmospheric-twilight-noir": {
    family: "atmospheric-twilight-noir",
    surfacePattern: "twilight-wet-slate",
    rimColor: "#38bdf8",
    rimStrength: 0.62,
    skyBackdropStyle: "twilight-gradient",
    defaultJuiceCue: "collision_thud",
    lowCapabilityTextureSize: 64,
  },
};
freezePresetTree(ART_RECIPE_CRAFT_SURFACE_PRESETS);

/** Resolves any 3-shot camera role alias (`opening` | `core_action` | `climax` | `climax_result`) deterministically. */
export function getArtRecipeCameraShot(
  recipeOrFamily: ArtRecipe | ArtRecipeFamilyId,
  shotRole: ArtRecipeCameraShotRoleAlias,
): ArtRecipeCameraShot {
  const recipe = typeof recipeOrFamily === "string" ? ART_RECIPE_PRESETS[recipeOrFamily] : recipeOrFamily;
  if (shotRole === "opening") return recipe.cameraComposition.opening;
  if (shotRole === "climax" || shotRole === "climax_result") return recipe.cameraComposition.climax;
  return recipe.cameraComposition.coreAction;
}

/** Returns the local zero-network procedural material & rim preset for any ArtRecipe or visual family. */
export function getArtRecipeCraftSurfacePreset(
  recipeOrFamily: ArtRecipe | ArtRecipeFamilyId,
): ArtRecipeCraftSurfacePreset {
  if (typeof recipeOrFamily === "string") return ART_RECIPE_CRAFT_SURFACE_PRESETS[recipeOrFamily];
  const preset = ART_RECIPE_CRAFT_SURFACE_PRESETS[recipeOrFamily.family];
  return {
    ...preset,
    rimColor: recipeOrFamily.family === "atmospheric-twilight-noir"
      ? recipeOrFamily.palette.primary
      : recipeOrFamily.palette.highlightWarmth,
  };
}

export type {
  ArtMedium,
  IblPresetId,
  LookPresetId,
  OutlineMode,
  PostProcessGrade,
  WetReflectionMode,
  WorldThemeId,
};
