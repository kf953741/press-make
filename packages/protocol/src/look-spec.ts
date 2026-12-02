import { z } from "zod";
import type { EngineId } from "./engine.js";

export const LookPresetIdSchema = z.enum([
  "stylized-cel",
  "unbound-neon",
  "godot-forward-plus",
  "standard-pbr",
]);
export type LookPresetId = z.infer<typeof LookPresetIdSchema>;

export const SceneAuditPolicySchema = z.object({
  lighting: z.enum(["daylight", "nocturnal"]),
  setting: z.enum(["land", "open-water"]),
}).strict();
export type SceneAuditPolicy = z.infer<typeof SceneAuditPolicySchema>;

export const IblPresetIdSchema = z.enum(["golden-coast", "night-city", "alpine-day"]);
export type IblPresetId = z.infer<typeof IblPresetIdSchema>;

export const PostProcessGradeSchema = z.enum(["warm-anime", "unbound-lens", "aces-clean"]);
export type PostProcessGrade = z.infer<typeof PostProcessGradeSchema>;

export const OutlineModeSchema = z.enum(["hero-and-landmarks", "none"]);
export type OutlineMode = z.infer<typeof OutlineModeSchema>;

export const WetReflectionModeSchema = z.enum(["planar-coplanar", "ssr-hybrid", "ibl-only"]);
export type WetReflectionMode = z.infer<typeof WetReflectionModeSchema>;

export const LookSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    presetId: LookPresetIdSchema,
    iblPreset: IblPresetIdSchema,
    postProcess: z
      .object({
        bloom: z.boolean(),
        grade: PostProcessGradeSchema,
      })
      .strict(),
    outlines: OutlineModeSchema,
    wetReflections: WetReflectionModeSchema,
    recommendedArtKit: z.array(z.string().min(1)),
    signatureVfx: z.string().min(1),
    cameraHint: z.string().min(1),
    directorBrief: z.string().min(1),
  })
  .strict();
export type LookSpec = z.infer<typeof LookSpecSchema>;

const ALPINE_CUE =
  /雪|雪山|极光|滑雪|冰川|阿尔卑斯|冬日|冰雪|\balpine\b|\bsnow(?:board(?:ing|s)?|y|fall)?\b|\bski(?:ing|s)?\b|\bglacier\b|\bwinter\b|\baurora\b|\bmountain\s+peak\b/i;

const DIRECT_WET_NEON_CUE =
  /赛博朋克|霓虹.*(?:夜|雨|都市|街道|赛车|漂移)|(?:雨夜|午夜|暴雨夜).*(?:飙车|赛车|漂移|霓虹|街头|都市|超跑)|极品飞车|街头飙车|午夜赛车|夜雨街头|\bcyberpunk\b|\bunbound\b|\bneed\s*for\s*speed\b|\bnfs\b|\bmidnight\s+(?:street|rac(?:e|er|ing)|drift|club|city|highway)\b|\bneon\s+(?:street|night|city|rain|drift|rac(?:e|er|ing)|highway|cyber|metropolis)\b|\b(?:wet|rainy?)\s+(?:night|neon|street|asphalt|city)\b|\bnight\s+(?:street|city|neon)\s*(?:rac(?:e|er|ing)|drift)?\b/i;

const NIGHT_OR_RAIN_CUE =
  /午夜|雨夜|夜雨|夜景|黑夜|夜晚|暴雨|湿地|湿滑|\bmidnight\b|\bnight(?:time)?\b|\brain(?:y|ing|storm)?\b|\bwet\b/i;

const NEON_OR_STREET_CUE =
  /霓虹|赛博|街头|都市|高架|飙车|超跑|氮气|\bneon\b|\bcyber\b|\bstreet\b|\bcity\b|\bexpressway\b|\bsupercar\b|\bdrift\b|\bnitro\b/i;

const EXPLICIT_GODOT_3D_CUE = /\bgodot(?:\s*4(?:\.\d+)?)?(?:\s*3d)?\b|\bgdscript\b/i;
const EXPLICIT_2D_CUE = /\b(?:godot4?\s*)?2d\b|二维/i;
const NOCTURNAL_CUE = /月光|月夜|夜幕|深夜|午夜|雨夜|夜晚|夜间|黑夜|\b(?:moonlit|moonlight|night(?:time)?|nocturnal|midnight)\b|\bafter dark\b/i;
const OPEN_WATER_CUE = /远洋|海上(?:航行|竞速)|\b(?:open (?:ocean|sea|water)|offshore (?:sailing|racing)|ocean skiff)\b/i;
const LAND_ROUTE_CUE = /公路|山路|越野|\b(?:road|asphalt|downhill|off-road|desert driving)\b/i;

export function resolveSceneAuditPolicy(
  prompt: string, lookPreset?: LookPresetId, archetypeId?: string,
): SceneAuditPolicy {
  const openWater = archetypeId === "ocean-skiff-3d" ||
    ((!archetypeId || archetypeId === "custom-3d-runtime") && OPEN_WATER_CUE.test(prompt) && !LAND_ROUTE_CUE.test(prompt));
  return {
    lighting: lookPreset === "unbound-neon" || NOCTURNAL_CUE.test(prompt) ? "nocturnal" : "daylight",
    setting: openWater ? "open-water" : "land",
  };
}

function hasWetNeonCue(text: string): boolean {
  return DIRECT_WET_NEON_CUE.test(text) || (NIGHT_OR_RAIN_CUE.test(text) && NEON_OR_STREET_CUE.test(text));
}

function inferIblForPrompt(text: string, fallback: IblPresetId): IblPresetId {
  if (hasWetNeonCue(text)) return "night-city";
  if (ALPINE_CUE.test(text)) return "alpine-day";
  return fallback;
}

export function getLookSpecForPreset(
  presetId: LookPresetId,
  opts?: { prompt?: string; iblPreset?: IblPresetId },
): LookSpec {
  const text = (opts?.prompt ?? "").trim();

  if (presetId === "godot-forward-plus") {
    const iblPreset = opts?.iblPreset ?? inferIblForPrompt(text, "golden-coast");
    const isNight = iblPreset === "night-city";
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "godot-forward-plus",
      iblPreset,
      postProcess: { bloom: true, grade: "aces-clean" },
      outlines: "none",
      wetReflections: isNight ? "ssr-hybrid" : "ibl-only",
      recommendedArtKit: isNight
        ? [
            "hdri/night-city.hdr",
            "pbr/asphalt_diff.jpg",
            "pbr/asphalt_nor.jpg",
            "pbr/asphalt_rough.jpg",
            "models/hero_coupe.glb",
            "models/city_kit.glb",
          ]
        : [
            `hdri/${iblPreset}.hdr`,
            "pbr/limestone_diff.jpg",
            "pbr/concrete_diff.jpg",
            "models/coastal_kit.glb",
            "models/hero_coupe.glb",
          ],
      signatureVfx: isNight
        ? "Godot Forward+ volumetric headlight cones + HDR plasma exhaust + collision-bouncing GPU sparks"
        : "Godot Forward+ volumetric sun shafts + ACES specular highlights + crisp GPU surface particles",
      cameraHint:
        "Native Forward+ chase or diorama camera with 4x MSAA + TAA, ACES Filmic tonemap, and clean horizon framing",
      directorBrief:
        "Use Godot 4 Forward+ desktop profile (ACES Filmic, IBL PanoramaSky, SSR, SSAO, selective HDR Glow) while preserving gl_compatibility Web export fallback.",
    });
  }

  if (presetId === "unbound-neon") {
    const iblPreset = opts?.iblPreset ?? "night-city";
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "unbound-neon",
      iblPreset,
      postProcess: { bloom: true, grade: "unbound-lens" },
      outlines: "none",
      wetReflections: "planar-coplanar",
      recommendedArtKit: [
        "hdri/night-city.hdr",
        "pbr/asphalt_diff.jpg",
        "pbr/asphalt_nor.jpg",
        "pbr/asphalt_rough.jpg",
        "models/hero_coupe.glb",
        "models/city_kit.glb",
      ],
      signatureVfx:
        "Calligraphic 3D slipstream graffiti wings + layered cobalt plasma exhaust + parabolic drift sparks (createUnboundGraffitiVfx)",
      cameraHint:
        "Low, aggressive wide chase camera with subtle speed-linked FOV kick and action-only lens blur (disabled under reducedMotion); pull back ~15% on 9:16 mobile",
      directorBrief:
        "Route A (Unbound Neon): Pair createCinemaPostPipeline('unbound-neon') + createStudioIblEnvironment('night-city') + createPlanarWetRoad (coplanar reflections on desktop, IBL fallback on mobile) + createUnboundGraffitiVfx. Never use plain BoxGeometry foreground city blocks.",
    });
  }

  if (presetId === "standard-pbr") {
    const iblPreset = opts?.iblPreset ?? inferIblForPrompt(text, "golden-coast");
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "standard-pbr",
      iblPreset,
      postProcess: { bloom: true, grade: "aces-clean" },
      outlines: "none",
      wetReflections: "ibl-only",
      recommendedArtKit: [
        `hdri/${iblPreset}.hdr`,
        "pbr/asphalt_diff.jpg",
        "pbr/concrete_diff.jpg",
        "pbr/dark_metal_diff.jpg",
        "models/hero_coupe.glb",
      ],
      signatureVfx: "Calibrated ACES emissive sparks, dust plumes, and soft feathered contact glow",
      cameraHint: "Balanced physically framed camera with clear subject separation and readable horizon landmark",
      directorBrief:
        "Standard PBR: Use createCinemaPostPipeline + createStudioIblEnvironment + tactile PBR maps and sculpted GLB/kitbash hero silhouettes; never ship bare un-postprocessed primitive boxes.",
    });
  }

  // Default Route B: stylized-cel (highest 75-85/100 cross-genre hit rate!)
  const iblPreset = opts?.iblPreset ?? (ALPINE_CUE.test(text) ? "alpine-day" : "golden-coast");
  return LookSpecSchema.parse({
    schemaVersion: 1,
    presetId: "stylized-cel",
    iblPreset,
    postProcess: { bloom: true, grade: "warm-anime" },
    outlines: "hero-and-landmarks",
    wetReflections: "ibl-only",
    recommendedArtKit: [
      `hdri/${iblPreset}.hdr`,
      "pbr/limestone_diff.jpg",
      "pbr/terracotta_diff.jpg",
      "models/coastal_kit.glb",
      "models/hero_coupe.glb",
    ],
    signatureVfx:
      "Two-pass merged-silhouette cel smoke (zero internal seams) + 3-step cel fire/spray ribbons + smooth inverted-hull ink outlines (createMergedCelSmoke, attachSmoothOutline)",
    cameraHint:
      "Hero-flattering 3/4 or dynamic chase camera anchoring a sculpted north-star landmark on the horizon; widen framing ~15% on portrait 9:16 mobile",
    directorBrief:
      "Route B (Stylized Cel Default): Pair createCinemaPostPipeline('stylized-cel') + createStudioIblEnvironment + createStylizedCelMaterial (3-step ramp + luminous colored shadows, never muddy black) + attachSmoothOutline on hero & landmarks + createMergedCelSmoke. Never ship un-postprocessed bare BoxGeometry cities.",
  });
}

/**
 * Deterministic art-direction resolver for 3D briefs:
 * - Explicit Godot 3D -> "godot-forward-plus" (Forward+ IBL + ACES + SSR/Volumetric preset)
 * - Strong wet-night / neon / midnight street / cyberpunk / NFS cues -> "unbound-neon" (Route A)
 * - Default for all other 3D briefs -> "stylized-cel" (Route B, highest cross-genre 75-85/100 hit rate)
 */
export function resolveLookSpecForPrompt(prompt: string, engineId?: EngineId): LookSpec {
  const text = prompt.trim();

  if (
    engineId === "godot-4" ||
    (!engineId && EXPLICIT_GODOT_3D_CUE.test(text) && !EXPLICIT_2D_CUE.test(text))
  ) {
    return getLookSpecForPreset("godot-forward-plus", { prompt: text });
  }

  if (hasWetNeonCue(text)) {
    return getLookSpecForPreset("unbound-neon", { prompt: text });
  }

  return getLookSpecForPreset("stylized-cel", { prompt: text });
}

export function getRecommendedArtKitMaterializeIds(spec: LookSpec): string[] {
  if (spec.presetId === "unbound-neon") {
    return [
      `hdri/${spec.iblPreset}`,
      "pbr/asphalt/diff",
      "pbr/asphalt/nor",
      "pbr/asphalt/rough",
      "pbr/dark_metal/diff",
      "pbr/dark_metal/nor",
      "pbr/dark_metal/rough",
      "models/city_kit",
    ];
  }
  if (spec.presetId === "godot-forward-plus") {
    return spec.iblPreset === "night-city"
      ? [
          "hdri/night-city",
          "pbr/asphalt/diff",
          "pbr/asphalt/nor",
          "pbr/asphalt/rough",
          "models/city_kit",
        ]
      : [
          `hdri/${spec.iblPreset}`,
          "pbr/limestone/diff",
          "pbr/concrete/diff",
          "models/coastal_kit",
        ];
  }
  if (spec.presetId === "standard-pbr") {
    return [
      `hdri/${spec.iblPreset}`,
      "pbr/asphalt/diff",
      "pbr/asphalt/nor",
      "pbr/asphalt/rough",
      "pbr/concrete/diff",
      "pbr/dark_metal/diff",
    ];
  }
  return [
    `hdri/${spec.iblPreset}`,
    "pbr/asphalt/diff",
    "pbr/asphalt/nor",
    "pbr/asphalt/rough",
    "pbr/limestone/diff",
    "pbr/limestone/nor",
    "pbr/limestone/rough",
    "models/coastal_kit",
  ];
}

export function formatLookSpecPromptBlock(spec: LookSpec): string {
  const materializeIds = getRecommendedArtKitMaterializeIds(spec);
  const runtimeModules =
    spec.presetId !== "godot-forward-plus"
      ? [
          "@pressmake/three-runtime/world-presentation (createWorldPresentation, createCelSky)",
          "@pressmake/three-runtime/terrain-surface (createTerrainSurface)",
          "@pressmake/three-runtime/path-surface (createPathSurface)",
          "@pressmake/three-runtime/facade-material (createWindowFacadeMaterial)",
          "@pressmake/three-runtime/hero-presentation (createHeroPresentation, createSignatureEffects)",
          "@pressmake/three-runtime/scene-dressing (createKitbashDressing)",
        ]
      : [];
  return [
    `<pressmake-look-spec preset="${spec.presetId}" ibl="${spec.iblPreset}" grade="${spec.postProcess.grade}" outlines="${spec.outlines}" wetReflections="${spec.wetReflections}">`,
    `Director Brief: ${spec.directorBrief}`,
    ...(runtimeModules.length > 0
      ? [`Recommended Phase 4 Runtime Modules: ${runtimeModules.join(", ")}`]
      : []),
    `Recommended Offline Art Kit: ${spec.recommendedArtKit.join(", ")}`,
    `One-Call Materialize IDs (pressmake_materialize_art_kit): ${JSON.stringify(materializeIds)}`,
    `Signature VFX: ${spec.signatureVfx}`,
    `Camera Hint: ${spec.cameraHint}`,
    `Quality Gate Telemetry Required: publish postProcessActive, iblLoaded, lookPreset="${spec.presetId}", heroAssetKind ("glb" | "kitbash" | "procedural-hero"), and keep foregroundBoxCityRatio <= 0.35 in window.__PRESSMAKE__.getSnapshot().metrics.`,
    ...(spec.presetId === "stylized-cel" || spec.presetId === "unbound-neon"
      ? ["Publish renderCapabilityTier from the active cinema post pipeline. The high-desktop, balanced-laptop and mobile-portrait tiers qualify."]
      : []),
    `</pressmake-look-spec>`,
  ].join("\n");
}
