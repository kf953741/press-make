import type { CinemaLookPreset } from "./render-pipeline.js";
import type { StudioIblPreset } from "./studio-ibl.js";
import type { CelSkyOptions, WorldPresentationOptions } from "./world-presentation.js";

export const BOUND_LOOK_PRESET_IDS = [
  "stylized-cel",
  "pixel-diorama-3d",
  "unbound-neon",
  "godot-forward-plus",
  "standard-pbr",
] as const;
export type BoundLookPresetId = (typeof BOUND_LOOK_PRESET_IDS)[number];

export const BOUND_IBL_PRESET_IDS = ["golden-coast", "night-city", "alpine-day"] as const;
export type BoundIblPresetId = (typeof BOUND_IBL_PRESET_IDS)[number];

export const BOUND_WORLD_THEME_IDS = [
  "coastal",
  "cartoon-circuit",
  "alpine",
  "urban-neon",
  "daylight-general",
] as const;
export type BoundWorldThemeId = (typeof BOUND_WORLD_THEME_IDS)[number];

export const BOUND_ART_MEDIUM_IDS = ["paper", "clay", "diorama", "painterly", "low-poly"] as const;
export type BoundArtMedium = (typeof BOUND_ART_MEDIUM_IDS)[number];

export const BOUND_POST_PROCESS_GRADES = [
  "warm-anime",
  "pixel-diorama",
  "unbound-lens",
  "aces-clean",
] as const;
export type BoundPostProcessGrade = (typeof BOUND_POST_PROCESS_GRADES)[number];

export const BOUND_OUTLINE_MODES = ["hero-and-landmarks", "depth-pixel", "none"] as const;
export type BoundOutlineMode = (typeof BOUND_OUTLINE_MODES)[number];

export const BOUND_WET_REFLECTION_MODES = ["planar-coplanar", "ssr-hybrid", "ibl-only"] as const;
export type BoundWetReflectionMode = (typeof BOUND_WET_REFLECTION_MODES)[number];

export const BOUND_ART_RECIPE_FAMILY_IDS = [
  "sunlit-craft-ceramic",
  "kinetic-arcade-coastal",
  "tactile-clockwork-diorama",
  "atmospheric-twilight-noir",
] as const;
export type BoundArtRecipeFamilyId = (typeof BOUND_ART_RECIPE_FAMILY_IDS)[number];

export const BOUND_LOOK_ENUM_CATALOG = {
  lookPresets: BOUND_LOOK_PRESET_IDS,
  iblPresets: BOUND_IBL_PRESET_IDS,
  worldThemes: BOUND_WORLD_THEME_IDS,
  artMedia: BOUND_ART_MEDIUM_IDS,
  postProcessGrades: BOUND_POST_PROCESS_GRADES,
  outlineModes: BOUND_OUTLINE_MODES,
  wetReflectionModes: BOUND_WET_REFLECTION_MODES,
} as const;

/**
 * Browser-safe LookSpec contract matching a project's `src/look-spec.json`.
 * Zero Node/Zod runtime dependencies so it bundles cleanly into offline HTML.
 */
export interface BoundThreeLookSpec {
  readonly schemaVersion?: 1;
  readonly presetId?: BoundLookPresetId;
  readonly iblPreset?: BoundIblPresetId;
  readonly worldTheme?: BoundWorldThemeId;
  readonly lighting?: "daylight" | "nocturnal";
  readonly setting?: "land" | "open-water";
  readonly artMedium?: BoundArtMedium;
  readonly postProcess?: {
    readonly bloom?: boolean;
    readonly grade?: BoundPostProcessGrade;
  };
  readonly outlines?: BoundOutlineMode;
  readonly wetReflections?: BoundWetReflectionMode;
  readonly directorBrief?: string;
}

/** Accepts either a strictly typed `BoundThreeLookSpec` or a raw JSON import (`import lookSpec from "./look-spec.json"`). */
export type BoundThreeLookSpecInput =
  | BoundThreeLookSpec
  | {
      readonly schemaVersion?: number;
      readonly presetId?: string;
      readonly iblPreset?: string;
      readonly worldTheme?: string;
      readonly lighting?: string;
      readonly setting?: string;
      readonly artMedium?: string;
      readonly postProcess?: { readonly bloom?: boolean; readonly grade?: string };
      readonly outlines?: string;
      readonly wetReflections?: string;
      readonly directorBrief?: string;
    };

const LOOK_PRESET_SET = new Set<string>(BOUND_LOOK_PRESET_IDS);
const IBL_PRESET_SET = new Set<string>(BOUND_IBL_PRESET_IDS);
const WORLD_THEME_SET = new Set<string>(BOUND_WORLD_THEME_IDS);
const ART_MEDIUM_SET = new Set<string>(BOUND_ART_MEDIUM_IDS);
const GRADE_SET = new Set<string>(BOUND_POST_PROCESS_GRADES);
const OUTLINE_SET = new Set<string>(BOUND_OUTLINE_MODES);
const WET_REFLECTION_SET = new Set<string>(BOUND_WET_REFLECTION_MODES);
const ART_RECIPE_FAMILY_SET = new Set<string>(BOUND_ART_RECIPE_FAMILY_IDS);

/**
 * Safely normalizes an untyped JSON import (`import lookSpec from "./look-spec.json"`)
 * into a valid `BoundThreeLookSpec` without throwing on unknown or missing fields.
 */
export function coerceBoundThreeLookSpec(raw: unknown): BoundThreeLookSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const ppRaw = r.postProcess && typeof r.postProcess === "object" && !Array.isArray(r.postProcess)
    ? (r.postProcess as Record<string, unknown>)
    : undefined;
  const postProcess = ppRaw
    ? {
        ...(typeof ppRaw.bloom === "boolean" ? { bloom: ppRaw.bloom } : {}),
        ...(typeof ppRaw.grade === "string" && GRADE_SET.has(ppRaw.grade)
          ? { grade: ppRaw.grade as BoundPostProcessGrade }
          : {}),
      }
    : undefined;

  return {
    ...(r.schemaVersion === 1 ? { schemaVersion: 1 as const } : {}),
    ...(typeof r.presetId === "string" && LOOK_PRESET_SET.has(r.presetId)
      ? { presetId: r.presetId as BoundLookPresetId }
      : {}),
    ...(typeof r.iblPreset === "string" && IBL_PRESET_SET.has(r.iblPreset)
      ? { iblPreset: r.iblPreset as BoundIblPresetId }
      : {}),
    ...(typeof r.worldTheme === "string" && WORLD_THEME_SET.has(r.worldTheme)
      ? { worldTheme: r.worldTheme as BoundWorldThemeId }
      : {}),
    ...(r.lighting === "daylight" || r.lighting === "nocturnal" ? { lighting: r.lighting } : {}),
    ...(r.setting === "land" || r.setting === "open-water" ? { setting: r.setting } : {}),
    ...(typeof r.artMedium === "string" && ART_MEDIUM_SET.has(r.artMedium)
      ? { artMedium: r.artMedium as BoundArtMedium }
      : {}),
    ...(postProcess && Object.keys(postProcess).length > 0 ? { postProcess } : {}),
    ...(typeof r.outlines === "string" && OUTLINE_SET.has(r.outlines)
      ? { outlines: r.outlines as BoundOutlineMode }
      : {}),
    ...(typeof r.wetReflections === "string" && WET_REFLECTION_SET.has(r.wetReflections)
      ? { wetReflections: r.wetReflections as BoundWetReflectionMode }
      : {}),
    ...(typeof r.directorBrief === "string" && r.directorBrief.trim()
      ? { directorBrief: r.directorBrief.trim() }
      : {}),
  };
}

/** Maps a BoundThreeLookSpec presetId to a WebGL2 CinemaLookPreset. */
export function resolveWebGlLookPreset(spec?: BoundThreeLookSpec | null): CinemaLookPreset {
  const id = spec?.presetId;
  if (id === "stylized-cel" || id === "pixel-diorama-3d" || id === "unbound-neon" || id === "standard-pbr") {
    return id;
  }
  if (id === "godot-forward-plus") {
    return "standard-pbr";
  }
  if (spec?.lighting === "nocturnal" && spec?.worldTheme === "urban-neon") {
    return "unbound-neon";
  }
  if (spec?.artMedium) {
    return "standard-pbr";
  }
  return "stylized-cel";
}

function resolveGradeExposure(grade: BoundPostProcessGrade | undefined, fallback: number): number {
  switch (grade) {
    case "warm-anime":
      return 0.97;
    case "unbound-lens":
      return 1.04;
    case "pixel-diorama":
      return 1.0;
    case "aces-clean":
      return 1.0;
    default:
      return fallback;
  }
}

/**
 * Translates any `BoundThreeLookSpec` (typically imported from `src/look-spec.json`) into
 * high-craft `createWorldPresentation` / `createThreeGameShell` defaults:
 * - Maps `presetId` -> `look` (`godot-forward-plus` falls back cleanly to `standard-pbr` on WebGL2).
 * - Always enables directional shadows (`enableShadows: true`) with tuned raking sun/moon angles.
 * - Configures atmospheric sky, fog, IBL preset, and bounce fill for daylight, nocturnal, and
 *   tactile studio art media (`clay`, `paper`, `diorama`, `painterly`, `low-poly`).
 *
 * Caller-supplied options in `createThreeGameShell` always take precedence over these defaults.
 */
export function resolveShellOptionsFromLookSpec(
  spec?: BoundThreeLookSpecInput | null,
): Partial<WorldPresentationOptions> {
  const s = spec ? coerceBoundThreeLookSpec(spec) : {};
  const look = resolveWebGlLookPreset(s);
  const isDiorama =
    s.artMedium === "diorama" || look === "pixel-diorama-3d" || s.postProcess?.grade === "pixel-diorama";
  const isNocturnal =
    s.lighting === "nocturnal" ||
    (s.lighting === undefined &&
      (look === "unbound-neon" || s.worldTheme === "urban-neon" || s.iblPreset === "night-city"));

  // 1. Nocturnal scenes (e.g., rainy rooftop night delivery, moon rover, neon city):
  // deep atmospheric night sky/fog (#0b1222), crisp cool moonlight + subtle warm fill contrast
  // so emissive landmarks (like lit destination windows) pop clearly.
  if (isNocturnal) {
    const sky: boolean | CelSkyOptions = isDiorama
      ? false
      : {
          preset: "night-city",
          cloudQuality: "mobile",
          cloudCount: 3,
          sunDiscIntensity: 0.42,
        };
    return {
      look,
      preset: s.iblPreset ?? "night-city",
      enableShadows: true,
      sunDirection: [0.42, 0.58, -0.70],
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
      exposure: resolveGradeExposure(s.postProcess?.grade, 1.02),
      sky,
      ...(look === "pixel-diorama-3d" ? { pixelDiorama: { outline: s.outlines !== "none", dither: true } } : {}),
    };
  }

  // 2. Tactile studio / tabletop art media (clay, paper, diorama, painterly):
  // warm studio-friendly daylight, soft shadows, and balanced matte contrast.
  if (s.artMedium === "clay") {
    return {
      look,
      preset: s.iblPreset ?? "golden-coast",
      enableShadows: true,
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
      shadowExtent: 18,
      shadowNormalBias: 0.04,
      iblIntensity: 0.9,
      exposure: resolveGradeExposure(s.postProcess?.grade, 0.98),
      sky: {
        preset: "golden-hour",
        cloudQuality: "off",
        sunDiscIntensity: 0.12,
      },
    };
  }

  if (s.artMedium === "paper") {
    return {
      look,
      preset: s.iblPreset ?? "golden-coast",
      enableShadows: true,
      sunDirection: [0.64, 0.62, 0.45],
      sunColor: "#fff7e8",
      sunIntensity: 2.35,
      hemiSkyColor: "#f5f0e6",
      hemiGroundColor: "#9c8d7b",
      hemiIntensity: 0.86,
      shadowTint: "#585266",
      fogColor: "#efe7d8",
      fogDensity: 0.00038,
      fogWarmColor: "#f4ecde",
      fogCoolColor: "#d8d0c4",
      shadowExtent: 20,
      shadowNormalBias: 0.04,
      iblIntensity: 0.88,
      exposure: resolveGradeExposure(s.postProcess?.grade, 1.0),
      sky: {
        preset: "golden-hour",
        cloudQuality: "off",
        sunDiscIntensity: 0.14,
      },
    };
  }

  if (isDiorama) {
    const preset: StudioIblPreset = s.iblPreset ?? (look === "pixel-diorama-3d" ? "alpine-day" : "golden-coast");
    return {
      look,
      preset,
      enableShadows: true,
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
      shadowExtent: 22,
      shadowNormalBias: 0.04,
      iblIntensity: 0.92,
      exposure: resolveGradeExposure(s.postProcess?.grade, 1.0),
      sky: false,
      ...(look === "pixel-diorama-3d" ? { pixelDiorama: { outline: s.outlines !== "none", dither: true } } : {}),
    };
  }

  if (s.artMedium === "painterly") {
    return {
      look,
      preset: s.iblPreset ?? "golden-coast",
      enableShadows: true,
      sunDirection: [0.56, 0.54, -0.63],
      sunColor: "#ffe9c6",
      sunIntensity: 2.3,
      hemiSkyColor: "#f2e2c8",
      hemiGroundColor: "#6b5d7a",
      hemiIntensity: 0.88,
      shadowTint: "#4c4368",
      fogColor: "#dfd0bc",
      fogDensity: 0.00055,
      fogWarmColor: "#ebd7bd",
      fogCoolColor: "#b2a7be",
      iblIntensity: 0.9,
      exposure: resolveGradeExposure(s.postProcess?.grade, 0.98),
      sky: {
        preset: "golden-hour",
        cloudQuality: "mobile",
        cloudCount: 3,
        sunDiscIntensity: 0.4,
      },
    };
  }

  // 3. Daylight outdoor / craft / puzzle themes:
  if (s.worldTheme === "coastal") {
    const preset: StudioIblPreset = s.iblPreset ?? "golden-coast";
    return {
      look,
      preset,
      enableShadows: true,
      sunDirection: [0.54, 0.34, -0.77],
      sunColor: "#ffdca8",
      sunIntensity: 2.7,
      hemiSkyColor: "#ffdcb0",
      hemiGroundColor: "#535886",
      hemiIntensity: 0.9,
      shadowTint: "#4c4778",
      fogColor: "#e6a47c",
      fogDensity: 0.00052,
      fogWarmColor: "#f2b384",
      fogCoolColor: "#7b9ec8",
      iblIntensity: 1.0,
      exposure: resolveGradeExposure(s.postProcess?.grade, 0.97),
      sky: {
        preset: preset === "alpine-day" ? "alpine-day" : "golden-hour",
      },
    };
  }

  if (s.worldTheme === "alpine") {
    const preset: StudioIblPreset = s.iblPreset ?? "alpine-day";
    return {
      look,
      preset,
      enableShadows: true,
      sunDirection: [0.52, 0.46, -0.72],
      sunColor: "#fff2d6",
      sunIntensity: 2.75,
      hemiSkyColor: "#cfe8ff",
      hemiGroundColor: "#5b6d94",
      hemiIntensity: 0.94,
      shadowTint: "#3c4e7c",
      fogColor: "#b4d4ee",
      fogDensity: 0.00046,
      fogWarmColor: "#c6ddf0",
      fogCoolColor: "#8cb6dc",
      iblIntensity: 1.04,
      exposure: resolveGradeExposure(s.postProcess?.grade, 0.99),
      sky: {
        preset: "alpine-day",
      },
    };
  }

  if (s.worldTheme === "cartoon-circuit") {
    const preset: StudioIblPreset = s.iblPreset ?? "alpine-day";
    return {
      look,
      preset,
      enableShadows: true,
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
      exposure: resolveGradeExposure(s.postProcess?.grade, 0.98),
      sky: {
        preset: preset === "golden-coast" ? "golden-hour" : "alpine-day",
      },
    };
  }

  // Default / daylight-general / low-poly:
  const preset: StudioIblPreset =
    s.iblPreset ?? (look === "standard-pbr" ? "alpine-day" : "golden-coast");
  const skyMood = preset === "alpine-day" ? "alpine-day" : "golden-hour";
  const cleanStudioSky = look === "standard-pbr" && s.artMedium !== "low-poly";
  return {
    look,
    preset,
    enableShadows: true,
    sunDirection: [0.56, 0.66, 0.50],
    sunColor: preset === "golden-coast" ? "#ffe9c4" : "#fff3dd",
    sunIntensity: s.artMedium === "low-poly" ? 2.55 : 2.6,
    hemiSkyColor: preset === "golden-coast" ? "#f7dfc2" : "#d8e9fa",
    hemiGroundColor: preset === "golden-coast" ? "#64587d" : "#5e6880",
    hemiIntensity: 0.88,
    shadowTint: preset === "golden-coast" ? "#4e4873" : "#42537a",
    fogColor: preset === "golden-coast" ? "#e2c09e" : "#c8d9eb",
    fogDensity: 0.00044,
    fogWarmColor: preset === "golden-coast" ? "#ebc9a4" : "#d6e5f2",
    fogCoolColor: preset === "golden-coast" ? "#98a9cc" : "#9cb8d6",
    iblIntensity: 0.98,
    exposure: resolveGradeExposure(s.postProcess?.grade, look === "stylized-cel" ? 0.97 : 1.0),
    sky: cleanStudioSky
      ? {
          preset: skyMood,
          cloudQuality: "off",
          sunDiscIntensity: 0.22,
        }
      : {
          preset: skyMood,
          cloudQuality: "mobile",
          cloudCount: 4,
        },
  };
}

// --- Browser-Safe ArtRecipe Projection & Presets (Parity-Guarded against @pressmake/protocol) ---

export interface BoundArtRecipePalette {
  readonly primary: string;
  readonly secondary: string;
  readonly accent: string;
  readonly surfaceBase: string;
  readonly shadowTint: string;
  readonly highlightWarmth: string;
  readonly skyZenith: string;
  readonly skyHorizon: string;
  readonly fogColor: string;
  readonly hudInk: string;
  readonly hudSurface: string;
}

export interface BoundArtRecipeMaterialRules {
  readonly shadingModel: "pbr-matte-craft" | "stylized-cel" | "miniature-lacquer" | "wet-noir-pbr";
  readonly baseRoughnessRange: readonly [number, number];
  readonly baseMetalnessRange: readonly [number, number];
  readonly outlines: BoundOutlineMode;
  readonly wetReflections: BoundWetReflectionMode;
  readonly textureScale: number;
  readonly surfaceSignature: string;
}

export interface BoundArtRecipeLightingRig {
  readonly lighting: "daylight" | "nocturnal";
  readonly iblPreset: BoundIblPresetId;
  readonly sunDirection: readonly [number, number, number];
  readonly sunColor: string;
  readonly sunIntensity: number;
  readonly hemiSkyColor: string;
  readonly hemiGroundColor: string;
  readonly hemiIntensity: number;
  readonly shadowTint: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly fogWarmColor: string;
  readonly fogCoolColor: string;
  readonly iblIntensity: number;
  readonly exposure: number;
  readonly bloom: boolean;
  readonly useSkyDome: boolean;
}

export interface BoundArtRecipeCameraShot {
  readonly shotRole: "opening" | "core_action" | "climax";
  readonly fov: number;
  readonly distance: number;
  readonly height: number;
  readonly pitchDeg: number;
  readonly yawOffsetDeg: number;
  readonly portraitPullback: number;
  readonly compositionRule: string;
}

export interface BoundArtRecipeCameraComposition {
  readonly opening: BoundArtRecipeCameraShot;
  readonly coreAction: BoundArtRecipeCameraShot;
  readonly climax: BoundArtRecipeCameraShot;
}

export interface BoundArtRecipeHudTypography {
  readonly displayFont: string;
  readonly bodyFont: string;
  readonly numericFont: string;
  readonly frameStyle: "editorial-pill" | "arcade-bezel" | "brass-plaque" | "noir-hairline";
  readonly cornerRadiusPx: number;
  readonly highContrastMinRatio: number;
}

export interface BoundArtRecipe {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly family: BoundArtRecipeFamilyId;
  readonly displayName: string;
  readonly lookSpec: BoundThreeLookSpec;
  readonly palette: BoundArtRecipePalette;
  readonly materialRules: BoundArtRecipeMaterialRules;
  readonly lightingRig: BoundArtRecipeLightingRig;
  readonly cameraComposition: BoundArtRecipeCameraComposition;
  readonly hudTypography: BoundArtRecipeHudTypography;
  readonly shapeLanguage: {
    readonly silhouetteStyle: string;
    readonly bevelProfile: "soft-organic" | "crisp-chamfer" | "precision-machined" | "sculpted-wedge";
    readonly proportionScale: "tabletop-intimate" | "heroic-stylized" | "miniature-diorama" | "cinematic-grounded";
    readonly detailDensity: "restrained" | "balanced" | "intricate";
    readonly primaryMotifs: readonly string[];
  };
  readonly motionAndAudioCues: {
    readonly primaryImpulseCurve: "tactile-ease" | "snappy-arcade" | "escapement-step" | "cinematic-swell";
    readonly secondaryMotionLagSec: number;
    readonly audioPalette: string;
    readonly impactSoundSignature: string;
    readonly ambientBed: string;
  };
  readonly assetFamilyConstraints: {
    readonly scaleUnitMeters: number;
    readonly maxForegroundBoxRatio: number;
    readonly allowedAssetRoles: readonly string[];
    readonly heroSilhouetteRatioRange: readonly [number, number];
    readonly recommendedArtKit: readonly string[];
    readonly forbiddenArtKits: readonly string[];
    readonly materialCohesionRule: string;
  };
}

export const RUNTIME_ART_RECIPE_BINDINGS: Readonly<Record<BoundArtRecipeFamilyId, BoundArtRecipe>> = {
  "sunlit-craft-ceramic": {
    shapeLanguage: {
      "silhouetteStyle": "Wheel-thrown organic curves, hand-pinched rims, and grounded kiln pedestals",
      "bevelProfile": "soft-organic",
      "proportionScale": "tabletop-intimate",
      "detailDensity": "restrained",
      "primaryMotifs": [
        "lathe-rib-rings",
        "terracotta-chamfer",
        "linen-workbench",
        "ceramic-glaze-lip"
      ]
    },
    motionAndAudioCues: {
      "primaryImpulseCurve": "tactile-ease",
      "secondaryMotionLagSec": 0.12,
      "audioPalette": "Wheel hum, wet-clay palm swish, wooden rib scrape, resonant kiln ceramic chime",
      "impactSoundSignature": "Soft damped terracotta knock with short woody tail",
      "ambientBed": "Quiet sunlit studio room tone with distant ceramic shelf settle"
    },
    assetFamilyConstraints: {
      "scaleUnitMeters": 0.1,
      "maxForegroundBoxRatio": 0.15,
      "allowedAssetRoles": [
        "hero-vessel",
        "turntable-wheel",
        "sculpt-tool",
        "glaze-swatch",
        "workbench-prop"
      ],
      "heroSilhouetteRatioRange": [
        0.22,
        0.56
      ],
      "recommendedArtKit": [
        "hdri/golden-coast.hdr"
      ],
      "forbiddenArtKits": [
        "models/coastal_kit.glb",
        "models/city_kit.glb",
        "models/hero_coupe.glb"
      ],
      "materialCohesionRule": "All props share warm stoneware/ash-wood roughness discipline; avoid harsh black outlines or neon bloom."
    },
    schemaVersion: 1,
    id: "sunlit-craft-ceramic",
    family: "sunlit-craft-ceramic",
    displayName: "温润陶艺手作 (Sunlit Craft Ceramic)",
    lookSpec: {
      schemaVersion: 1,
      presetId: "standard-pbr",
      iblPreset: "golden-coast",
      worldTheme: "daylight-general",
      lighting: "daylight",
      setting: "land",
      artMedium: "clay",
      postProcess: { bloom: true, grade: "aces-clean" },
      outlines: "none",
      wetReflections: "ibl-only",
      directorBrief:
        "Sunlit Craft Ceramic family: warm studio PBR daylight, matte terracotta & satin glaze contrast, calm orbit camera, tactile wheel feedback, zero street/coastal kit leakage.",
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
  },
  "kinetic-arcade-coastal": {
    shapeLanguage: {
      "silhouetteStyle": "Chunky aerodynamic wedges, expressive bold arcs, and crisp horizon sightlines",
      "bevelProfile": "sculpted-wedge",
      "proportionScale": "heroic-stylized",
      "detailDensity": "balanced",
      "primaryMotifs": [
        "racing-chevrons",
        "banded-kerbs",
        "sweeping-arches",
        "luminous-cel-smoke"
      ]
    },
    motionAndAudioCues: {
      "primaryImpulseCurve": "snappy-arcade",
      "secondaryMotionLagSec": 0.09,
      "audioPalette": "Bright pitch-tracked motor hum, pitched drift scrub, crisp dual-harmonic boost snap",
      "impactSoundSignature": "Punchy elastic bumper thump with quick recovery sweep",
      "ambientBed": "Breezy sunlit open-air wind rush scaled to forward velocity"
    },
    assetFamilyConstraints: {
      "scaleUnitMeters": 1,
      "maxForegroundBoxRatio": 0.25,
      "allowedAssetRoles": [
        "hero-actor",
        "rival-actor",
        "track-surface",
        "boost-pad",
        "landmark-arch"
      ],
      "heroSilhouetteRatioRange": [
        0.16,
        0.36
      ],
      "recommendedArtKit": [
        "hdri/alpine-day.hdr"
      ],
      "forbiddenArtKits": [
        "models/city_kit.glb"
      ],
      "materialCohesionRule": "Maintain saturated focal actors against slightly cooler, higher-value ground surfaces for instant corner readability."
    },
    schemaVersion: 1,
    id: "kinetic-arcade-coastal",
    family: "kinetic-arcade-coastal",
    displayName: "明快动感街机 (Kinetic Arcade Coastal)",
    lookSpec: {
      schemaVersion: 1,
      presetId: "stylized-cel",
      iblPreset: "alpine-day",
      worldTheme: "cartoon-circuit",
      lighting: "daylight",
      setting: "land",
      postProcess: { bloom: true, grade: "warm-anime" },
      outlines: "hero-and-landmarks",
      wetReflections: "ibl-only",
      directorBrief:
        "Kinetic Arcade Coastal family: crisp stylized-cel daylight, luminous colored shadows, readable bold silhouettes, low-3/4 responsive action camera with drift/boost feedback.",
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
  },
  "tactile-clockwork-diorama": {
    shapeLanguage: {
      "silhouetteStyle": "Precision interlocking cogs, beveled hardwood frames, and clear mechanical pointers",
      "bevelProfile": "precision-machined",
      "proportionScale": "miniature-diorama",
      "detailDensity": "intricate",
      "primaryMotifs": [
        "brass-cog-teeth",
        "dovetail-box-frame",
        "enamel-dial-ticks",
        "cutaway-cross-section"
      ]
    },
    motionAndAudioCues: {
      "primaryImpulseCurve": "escapement-step",
      "secondaryMotionLagSec": 0.05,
      "audioPalette": "Crisp brass detent click, synchronized gear whirr, clear jam clack, warm music-box chime chord",
      "impactSoundSignature": "Tight metallic click-stop with distinct dissonance on jammed state",
      "ambientBed": "Soft horology workbench tick cadence"
    },
    assetFamilyConstraints: {
      "scaleUnitMeters": 0.25,
      "maxForegroundBoxRatio": 0.2,
      "allowedAssetRoles": [
        "gear-node",
        "switch-lever",
        "relay-arm",
        "diorama-case",
        "chime-goal"
      ],
      "heroSilhouetteRatioRange": [
        0.3,
        0.72
      ],
      "recommendedArtKit": [
        "hdri/alpine-day.hdr"
      ],
      "forbiddenArtKits": [
        "models/coastal_kit.glb",
        "models/city_kit.glb",
        "models/hero_coupe.glb"
      ],
      "materialCohesionRule": "Interactive brass/enamel elements pop with high specular clarity against matte walnut housing."
    },
    schemaVersion: 1,
    id: "tactile-clockwork-diorama",
    family: "tactile-clockwork-diorama",
    displayName: "精致微缩机关盒 (Tactile Clockwork Diorama)",
    lookSpec: {
      schemaVersion: 1,
      presetId: "standard-pbr",
      iblPreset: "alpine-day",
      worldTheme: "daylight-general",
      lighting: "daylight",
      setting: "land",
      artMedium: "diorama",
      postProcess: { bloom: true, grade: "aces-clean" },
      outlines: "none",
      wetReflections: "ibl-only",
      directorBrief:
        "Tactile Clockwork Diorama family: crisp miniature brass-and-walnut PBR lighting, unobstructed 3/4 cutaway puzzle framing, mechanical escapement audio/motion feedback.",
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
  },
  "atmospheric-twilight-noir": {
    shapeLanguage: {
      "silhouetteStyle": "Long dramatic silhouettes, crisp rim-lit architectural edges, and luminous destination beacons",
      "bevelProfile": "crisp-chamfer",
      "proportionScale": "cinematic-grounded",
      "detailDensity": "balanced",
      "primaryMotifs": [
        "wet-reflection-planes",
        "amber-window-beacons",
        "cyan-rim-silhouettes",
        "rain-streaks"
      ]
    },
    motionAndAudioCues: {
      "primaryImpulseCurve": "cinematic-swell",
      "secondaryMotionLagSec": 0.16,
      "audioPalette": "Deep warm synth sub-pulse, crisp rain patter, resonant metallic echo on objective beacons",
      "impactSoundSignature": "Low-passed cinematic thud with subtle wet-space reverb tail",
      "ambientBed": "Soft nocturnal rain and distant low city breeze"
    },
    assetFamilyConstraints: {
      "scaleUnitMeters": 1,
      "maxForegroundBoxRatio": 0.25,
      "allowedAssetRoles": [
        "hero-silhouette",
        "beacon-landmark",
        "wet-surface",
        "atmospheric-prop"
      ],
      "heroSilhouetteRatioRange": [
        0.16,
        0.38
      ],
      "recommendedArtKit": [
        "hdri/night-city.hdr",
        "pbr/asphalt_diff.jpg",
        "pbr/dark_metal_diff.jpg"
      ],
      "forbiddenArtKits": [
        "models/coastal_kit.glb"
      ],
      "materialCohesionRule": "Reserve high-intensity emissive accents exclusively for interactive goals, beacons, and active state cues."
    },
    schemaVersion: 1,
    id: "atmospheric-twilight-noir",
    family: "atmospheric-twilight-noir",
    displayName: "氛围暮光剪影 (Atmospheric Twilight Noir)",
    lookSpec: {
      schemaVersion: 1,
      presetId: "unbound-neon",
      iblPreset: "night-city",
      worldTheme: "urban-neon",
      lighting: "nocturnal",
      setting: "land",
      postProcess: { bloom: true, grade: "unbound-lens" },
      outlines: "none",
      wetReflections: "planar-coplanar",
      directorBrief:
        "Atmospheric Twilight Noir family: nocturnal blue-hour lighting, wet coplanar reflections, sharp amber/cyan silhouette separation, restrained high-contrast hairline HUD.",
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
  },
};

export function isBoundArtRecipeFamilyId(value: unknown): value is BoundArtRecipeFamilyId {
  return typeof value === "string" && ART_RECIPE_FAMILY_SET.has(value);
}

function freezeRecipeTree(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeRecipeTree(child);
  Object.freeze(value);
}
freezeRecipeTree(RUNTIME_ART_RECIPE_BINDINGS);

export function getRuntimeArtRecipeBinding(family: BoundArtRecipeFamilyId): BoundArtRecipe {
  return structuredClone(RUNTIME_ART_RECIPE_BINDINGS[family]);
}

export function coerceBoundArtRecipe(raw: unknown): BoundArtRecipe | null {
  if (typeof raw === "string" && isBoundArtRecipeFamilyId(raw)) {
    return getRuntimeArtRecipeBinding(raw);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const family = isBoundArtRecipeFamilyId(r.family)
    ? r.family
    : isBoundArtRecipeFamilyId(r.id)
      ? r.id
      : null;
  if (!family) return null;
  const fallback = RUNTIME_ART_RECIPE_BINDINGS[family];
  const lookSpec = r.lookSpec ? { ...fallback.lookSpec, ...coerceBoundThreeLookSpec(r.lookSpec) } : fallback.lookSpec;
  const rawLighting =
    r.lightingRig && typeof r.lightingRig === "object" && !Array.isArray(r.lightingRig)
      ? (r.lightingRig as Partial<BoundArtRecipeLightingRig>)
      : undefined;
  const rawPalette =
    r.palette && typeof r.palette === "object" && !Array.isArray(r.palette)
      ? (r.palette as Partial<BoundArtRecipePalette>)
      : undefined;
  const result = {
    ...fallback,
    id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : fallback.id,
    displayName:
      typeof r.displayName === "string" && r.displayName.trim() ? r.displayName.trim() : fallback.displayName,
    lookSpec,
    palette: { ...fallback.palette, ...(rawPalette ?? {}) },
    lightingRig: { ...fallback.lightingRig, ...(rawLighting ?? {}) },
  };
  // Preserve every field of the authoritative protocol projection, including
  // custom composition/material overrides; never retain caller-owned arrays.
  for (const field of ["materialRules", "cameraComposition", "hudTypography", "shapeLanguage", "motionAndAudioCues", "assetFamilyConstraints"] as const) {
    const rawField = r[field];
    if (rawField && typeof rawField === "object" && !Array.isArray(rawField)) {
      Object.assign(result, { [field]: { ...fallback[field], ...rawField } });
    }
  }
  return structuredClone(result);
}

/**
 * Translates a `BoundArtRecipe` (or family ID) deterministically into `WorldPresentationOptions`,
 * driven directly by the recipe's authoritative `lightingRig` and projected `lookSpec`.
 */
export function resolveShellOptionsFromArtRecipe(
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId | null | undefined,
): Partial<WorldPresentationOptions> {
  const recipe =
    typeof recipeOrFamily === "string"
      ? RUNTIME_ART_RECIPE_BINDINGS[recipeOrFamily]
      : recipeOrFamily ?? undefined;
  if (!recipe) return resolveShellOptionsFromLookSpec(undefined);

  const base = resolveShellOptionsFromLookSpec(recipe.lookSpec);
  const rig = recipe.lightingRig;
  const skyMood: CelSkyOptions["preset"] =
    rig.lighting === "nocturnal"
      ? "night-city"
      : rig.iblPreset === "alpine-day"
        ? "alpine-day"
        : "golden-hour";
  return {
    ...base,
    look: resolveWebGlLookPreset(recipe.lookSpec),
    preset: rig.iblPreset,
    enableShadows: true,
    sunDirection: [rig.sunDirection[0], rig.sunDirection[1], rig.sunDirection[2]],
    sunColor: rig.sunColor,
    sunIntensity: rig.sunIntensity,
    hemiSkyColor: rig.hemiSkyColor,
    hemiGroundColor: rig.hemiGroundColor,
    hemiIntensity: rig.hemiIntensity,
    shadowTint: rig.shadowTint,
    fogColor: rig.fogColor,
    fogDensity: rig.fogDensity,
    fogWarmColor: rig.fogWarmColor,
    fogCoolColor: rig.fogCoolColor,
    iblIntensity: rig.iblIntensity,
    exposure: rig.exposure,
    bloom: rig.bloom,
    sky: rig.useSkyDome
      ? {
          preset: skyMood,
          cloudQuality: recipe.lookSpec.artMedium === "clay" ? "off" : "mobile",
          ...(recipe.lookSpec.artMedium === "clay" ? { sunDiscIntensity: 0.12 } : { cloudCount: 3 }),
        }
      : false,
  };
}

// Keep this browser-only projection in parity with protocol/src/art-recipe.ts.
export interface BoundArtRecipeCraftSurfacePreset {
  readonly family: BoundArtRecipeFamilyId;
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

export const RUNTIME_ART_RECIPE_CRAFT_SURFACE_PRESETS: Readonly<Record<BoundArtRecipeFamilyId, BoundArtRecipeCraftSurfacePreset>> = {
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
freezeRecipeTree(RUNTIME_ART_RECIPE_CRAFT_SURFACE_PRESETS);

export function getBoundArtRecipeCraftSurfacePreset(
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId,
): BoundArtRecipeCraftSurfacePreset {
  if (typeof recipeOrFamily === "string") return RUNTIME_ART_RECIPE_CRAFT_SURFACE_PRESETS[recipeOrFamily];
  const preset = RUNTIME_ART_RECIPE_CRAFT_SURFACE_PRESETS[recipeOrFamily.family];
  return {
    ...preset,
    rimColor: recipeOrFamily.family === "atmospheric-twilight-noir"
      ? recipeOrFamily.palette.primary
      : recipeOrFamily.palette.highlightWarmth,
  };
}

export type BoundArtRecipeShotAlias = "opening" | "core_action" | "climax" | "climax_result";

/** Resolves any of the 3 ArtRecipe camera shots (`opening` | `core_action` | `climax_result`) cleanly in browser runtime. */
export function getBoundArtRecipeCameraShot(
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId,
  shotRole: BoundArtRecipeShotAlias,
): BoundArtRecipeCameraShot {
  const recipe =
    typeof recipeOrFamily === "string" ? RUNTIME_ART_RECIPE_BINDINGS[recipeOrFamily] : recipeOrFamily;
  if (shotRole === "opening") return recipe.cameraComposition.opening;
  if (shotRole === "climax" || shotRole === "climax_result") return recipe.cameraComposition.climax;
  return recipe.cameraComposition.coreAction;
}
