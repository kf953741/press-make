import type { CinemaLookPreset } from "./render-pipeline.js";
import type { StudioIblPreset } from "./studio-ibl.js";
import type { CelSkyOptions, WorldPresentationOptions } from "./world-presentation.js";

export type BoundLookPresetId =
  | "stylized-cel"
  | "pixel-diorama-3d"
  | "unbound-neon"
  | "godot-forward-plus"
  | "standard-pbr";

export type BoundIblPresetId = "golden-coast" | "night-city" | "alpine-day";

export type BoundWorldThemeId =
  | "coastal"
  | "cartoon-circuit"
  | "alpine"
  | "urban-neon"
  | "daylight-general";

export type BoundArtMedium = "paper" | "clay" | "diorama" | "painterly" | "low-poly";

export type BoundPostProcessGrade = "warm-anime" | "pixel-diorama" | "unbound-lens" | "aces-clean";

export type BoundOutlineMode = "hero-and-landmarks" | "depth-pixel" | "none";

export type BoundWetReflectionMode = "planar-coplanar" | "ssr-hybrid" | "ibl-only";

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

const LOOK_PRESET_SET = new Set<string>([
  "stylized-cel",
  "pixel-diorama-3d",
  "unbound-neon",
  "godot-forward-plus",
  "standard-pbr",
]);
const IBL_PRESET_SET = new Set<string>(["golden-coast", "night-city", "alpine-day"]);
const WORLD_THEME_SET = new Set<string>([
  "coastal",
  "cartoon-circuit",
  "alpine",
  "urban-neon",
  "daylight-general",
]);
const ART_MEDIUM_SET = new Set<string>(["paper", "clay", "diorama", "painterly", "low-poly"]);
const GRADE_SET = new Set<string>(["warm-anime", "pixel-diorama", "unbound-lens", "aces-clean"]);
const OUTLINE_SET = new Set<string>(["hero-and-landmarks", "depth-pixel", "none"]);
const WET_REFLECTION_SET = new Set<string>(["planar-coplanar", "ssr-hybrid", "ibl-only"]);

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
