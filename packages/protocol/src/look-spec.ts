import { z } from "zod";
import type { EngineId } from "./engine.js";

export const LookPresetIdSchema = z.enum([
  "stylized-cel",
  "pixel-diorama-3d",
  "unbound-neon",
  "godot-forward-plus",
  "standard-pbr",
]);
export type LookPresetId = z.infer<typeof LookPresetIdSchema>;
export const ArtMediumSchema = z.enum(["paper", "clay", "diorama", "painterly", "low-poly"]);
export type ArtMedium = z.infer<typeof ArtMediumSchema>;
const RealisticSurfaceFamilySchema = z.enum(["concrete", "dark_metal"]);
type RealisticSurfaceFamily = z.infer<typeof RealisticSurfaceFamilySchema>;
const PBR_CHANNELS = ["diff", "nor", "rough"] as const;

export const WorldThemeIdSchema = z.enum([
  "coastal",
  "cartoon-circuit",
  "alpine",
  "urban-neon",
  "daylight-general",
]);
export type WorldThemeId = z.infer<typeof WorldThemeIdSchema>;

export const BriefFidelityPolicySchema = z.object({
  worldTheme: WorldThemeIdSchema,
  excludeCoastalKit: z.boolean().default(false),
  requiresVisibleDriver: z.boolean().default(false),
  requiresCohesiveFleet: z.boolean().default(false),
}).strict();
export type BriefFidelityPolicy = z.infer<typeof BriefFidelityPolicySchema>;

export const SceneAuditCameraStyleSchema = z.enum(["third-person", "top-down-arena"]);
export type SceneAuditCameraStyle = z.infer<typeof SceneAuditCameraStyleSchema>;

export const SceneAuditPolicySchema = z.object({
  lighting: z.enum(["daylight", "nocturnal"]),
  setting: z.enum(["land", "open-water"]),
  worldTheme: WorldThemeIdSchema.optional(),
  artMedium: ArtMediumSchema.optional(),
  cameraStyle: SceneAuditCameraStyleSchema.optional(),
  briefFidelity: BriefFidelityPolicySchema.optional(),
}).strict();
export type SceneAuditPolicy = z.infer<typeof SceneAuditPolicySchema>;

export const IblPresetIdSchema = z.enum(["golden-coast", "night-city", "alpine-day"]);
export type IblPresetId = z.infer<typeof IblPresetIdSchema>;

export const PostProcessGradeSchema = z.enum(["warm-anime", "pixel-diorama", "unbound-lens", "aces-clean"]);
export type PostProcessGrade = z.infer<typeof PostProcessGradeSchema>;

export const OutlineModeSchema = z.enum(["hero-and-landmarks", "depth-pixel", "none"]);
export type OutlineMode = z.infer<typeof OutlineModeSchema>;

export const WetReflectionModeSchema = z.enum(["planar-coplanar", "ssr-hybrid", "ibl-only"]);
export type WetReflectionMode = z.infer<typeof WetReflectionModeSchema>;

export const LookSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    presetId: LookPresetIdSchema,
    artMedium: ArtMediumSchema.optional(),
    realisticSurfaceFamilies: z.array(RealisticSurfaceFamilySchema).max(2).optional(),
    iblPreset: IblPresetIdSchema,
    worldTheme: WorldThemeIdSchema.optional(),
    cameraStyle: SceneAuditCameraStyleSchema.optional(),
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

export const BoundThreeLookSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    presetId: LookPresetIdSchema,
    iblPreset: IblPresetIdSchema,
    worldTheme: WorldThemeIdSchema.optional(),
    lighting: z.enum(["daylight", "nocturnal"]).default("daylight"),
    setting: z.enum(["land", "open-water"]).default("land"),
    artMedium: ArtMediumSchema.optional(),
    cameraStyle: SceneAuditCameraStyleSchema.optional(),
    postProcess: z
      .object({
        bloom: z.boolean(),
        grade: PostProcessGradeSchema,
      })
      .strict(),
    outlines: OutlineModeSchema,
    wetReflections: WetReflectionModeSchema,
    directorBrief: z.string().min(1).optional(),
  })
  .strict();
export type BoundThreeLookSpec = z.infer<typeof BoundThreeLookSpecSchema>;

const ALPINE_CUE =
  /雪|雪山|极光|滑雪|冰川|阿尔卑斯|冬日|冰雪|\balpine\b|\bsnow(?:board(?:ing|s)?|y|fall)?\b|\bski(?:ing|s)?\b|\bglacier\b|\bwinter\b|\baurora\b|\bmountain\s+peak\b/i;

const EXPLICIT_NO_COASTAL_CUE =
  /不要(?:海边|海岸|海滨|沙滩|大海|地中海)|非海滨|别做(?:海边|海岸|海滨)|\b(?:no|not|without|avoid)\s+(?:beach|coast(?:al)?|seaside|ocean|mediterranean)\b|\bnon[- ]coastal\b/i;

const EXPLICIT_NO_NEON_OR_NIGHT_CUE =
  /(?:不要|别做|避免|不含|非)[^，,。！？；\n]{0,40}(?:赛博|霓虹|雨夜|午夜|夜景|黑夜|夜晚)|\b(?:avoid|no|not|without|never|exclude)\b[^.!?;。\n]{0,80}(?:\bcyberpunk\b|\bneon\b|\bwet\s*night\b|\bmidnight\b|\bunbound\b|\bnight(?:time)?\b|\bnocturnal\b)/i;

const EXPLICIT_COASTAL_CUE =
  /海边|海滨|海岸|海湾|沙滩|海岛|地中海|悬崖海|海蚀拱门|水翼|\bcoastal\b|\bbeach\b|\bseaside\b|\bmediterranean\b|\bharbor\b|\bharbour\b|\bisland\b|\bamalfi\b|\briviera\b|\bcove\b|\bsea\s*arch\b|\bhydrofoil\b|\bocean\s*(?:skiff|surf|road|coast)\b/i;

const CARTOON_CIRCUIT_CUE =
  /跑跑卡丁车|卡丁车|卡丁|马里奥赛车|马车|糖果赛道|卡通赛道|游乐园赛道|玩具赛车|Q版.*赛车|赛车.*Q版|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\b|\bcartoon\s+(?:rac(?:e[rs]?|ing)|circuit|track|drift)\b|\btoy\s+rac(?:e[rs]?|ing)\b/i;

const VISIBLE_DRIVER_CUE =
  /跑跑卡丁车|卡丁车|卡丁|车手|驾驶员|角色.*(?:赛车|卡丁)|(?:赛车|卡丁).*角色|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\b|\bchibi\s+(?:driver|racer|pilot)\b|\bkart\s+(?:driver|racer|pilot)\b/i;

const RACING_FLEET_CUE =
  /跑跑卡丁车|卡丁车|卡丁|赛车|竞速|飙车|漂移|车手|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\b|\b(?:street|drift|car|arcade)\s*rac(?:e[rs]?|ing)\b/i;

const DIRECT_WET_NEON_CUE =
  /赛博朋克|霓虹.*(?:夜|雨|都市|街道|赛车|漂移)|(?:雨夜|午夜|暴雨夜).*(?:飙车|赛车|漂移|霓虹|街头|都市|超跑)|极品飞车|街头飙车|午夜赛车|夜雨街头|\bcyberpunk\b|\bunbound\b|\bneed\s*for\s*speed\b|\bnfs\b|\bmidnight\s+(?:street|rac(?:e|er|ing)|drift|club|city|highway)\b|\bneon\s+(?:street|night|city|rain|drift|rac(?:e|er|ing)|highway|cyber|metropolis)\b|\b(?:wet|rainy?)\s+(?:night|neon|street|asphalt|city)\b|\bnight\s+(?:street|city|neon)\s*(?:rac(?:e|er|ing)|drift)?\b/i;

const NIGHT_OR_RAIN_CUE =
  /午夜|雨夜|夜雨|夜景|黑夜|夜晚|暴雨|湿地|湿滑|\bmidnight\b|\bnight(?:time)?\b|\brain(?:y|ing|storm)?\b|\bwet\b/i;

const NEON_OR_STREET_CUE =
  /霓虹|赛博|街头|都市|高架|飙车|超跑|氮气|\bneon\b|\bcyber\b|\bstreet\b|\bcity\b|\bexpressway\b|\bsupercar\b|\bdrift\b|\bnitro\b/i;

const EXPLICIT_GODOT_3D_CUE = /\bgodot(?:\s*4(?:\.\d+)?)?(?:\s*3d)?\b|\bgdscript\b/i;
const EXPLICIT_2D_CUE = /\b(?:godot4?\s*)?2d\b|二维/i;
const PIXEL_DIORAMA_CUE =
  /(?:3d\s*像素|像素\s*3d|像素微缩|像素沙盘|像素立体|微缩像素|hd[- ]?2d|体素微缩|体素沙盘|浮空像素岛)|\b(?:3d\s+pixel[- ]?art|pixel[- ]?art\s+(?:3d|diorama|island|arena|stadium|court|flying|helicopter|jet|fighter|submarine|coaster|fairground|park|tennis|padel|basketball|volleyball|hockey|boxing|brawl(?:er)?)|voxel\s+(?:diorama|island|arena)|hd[- ]?2d|doll['’]?s[- ]?house\s+cutaway)\b/i;
const NOCTURNAL_CUE =
  /月光|月夜|夜幕|深夜|午夜|雨夜|夜雨|夜晚|夜间|夜景|黑夜|\b(?:moonlit|moonlight|night(?:time)?|nocturnal|midnight|after dark)\b/i;
const DAYLIGHT_CUE =
  /白天|白昼|晴天|阳光|日光|日出|彩虹|\b(?:daylight|daytime|in broad daylight|sunlit|sunny|sunrise|rainbows?)\b/i;
const LUNAR_SURFACE_CUE =
  /月面|月球|\b(?:moon(?:['’]s)?\s+surface|lunar\s+(?:surface|rover|base|colony|landing|landscape|mission))\b/i;
const WET_ROOFTOP_CUE =
  /雨后[^。！？\n]{0,24}(?:屋顶|楼顶)|(?:屋顶|楼顶)[^。！？\n]{0,24}雨后|\b(?:wet|rainy)\s+rooftops?\b/i;
const LIT_WINDOW_CUE = /亮(?:着)?灯的?窗|\b(?:lit|glowing|illuminated)\s+windows?\b/i;
const OPEN_WATER_CUE = /远洋|海上(?:航行|竞速)|\b(?:open (?:ocean|sea|water)|offshore (?:sailing|racing)|ocean skiff)\b/i;
const LAND_ROUTE_CUE = /公路|山路|越野|\b(?:road|asphalt|downhill|off-road|desert driving)\b/i;
const TOP_DOWN_ARENA_CUE =
  /王者荣耀|王者峡谷|类王者|英雄联盟|俯视角[^，,。！？；\n]{0,12}(?:竞技|对战|战斗|英雄|推塔|中路|动作|格斗|MOBA|峡谷)|俯拍竞技|中路(?:对战|竞技|推塔|对决|MOBA)|兵线[^。！？；\n]{0,20}(?:防御塔|推塔)|(?:防御塔|推塔)[^。！？；\n]{0,20}兵线|\bmoba\b|\btop[- ]?down[- ]?(?:arena|brawler|moba|hero(?:\s+arena)?|action\s+arena|combat\s+arena)\b|\b(?:honor\s+of\s+kings|league\s+of\s+legends|arena\s+of\s+valor|dota)\b|\btower[- ]?push(?:ing|er)?\b|\blane\s+(?:push(?:ing|er)?|battle|brawler|moba)\b/i;
const NON_TOP_DOWN_CAMERA_CUE =
  /第一人称|第三人称|越肩(?:视角|镜头)|\b(?:first|third|1st|3rd)[ -]person\b|\bover[- ]the[- ]shoulder\b|\bchase camera\b/i;
const REALISTIC_ART_CUE = /写实|实拍感|逼真材质|照片级|摄影级|\b(?:photo[- ]?real(?:istic|ism)?|realistic (?:art|visuals|rendering|materials|lighting)|cinematic realism|physically based materials)\b/i;
const CINEMATIC_QUALITY_CUE = /电影级|电影感|大片质感|(?:^|[^a-z0-9])(?:3a|aaa)(?![a-z0-9])|\b(?:film[- ]grade|cinematic (?:art|visuals|rendering|lighting))\b/i;
const REALISTIC_SURFACES: readonly [RealisticSurfaceFamily, RegExp][] = [
  ["concrete", /混凝土|清水砼|\bconcrete\b/i],
  ["dark_metal", /深色金属|深色钢|磨损钢|裸露钢|锈蚀钢|工业钢|钢板|\b(?:dark|worn|industrial|weathered|exposed|brushed|painted|rusty|rusted)\s+(?:steel|metal)\b/i],
];
const DISTINCT_MEDIA = [
  ["paper", /剪纸|纸雕|纸艺|折纸|纸板风|\b(?:paper[- ]?craft|paper[- ]cut|cut[- ]paper|origami|paper sculpture)\b/i,
    "Use layered cut edges, folds, visible thickness and soft contact shadows; paper bending, layering or unfolding should communicate the core mechanic."],
  ["clay", /黏土|粘土|橡皮泥|\b(?:claymation|plasticine|clay (?:art|style|sculpture|stop motion))\b/i,
    "Use rounded hand-sculpted forms, slight fingerprints, matte roughness and soft shadows; squash, dents or seams should give readable gameplay feedback."],
  ["diorama", /微缩|沙盘微景|模型场景风|\b(?:diorama|miniature (?:set|world|scene)|scale model style)\b/i,
    "Build a coherent miniature set with consistent scale cues and a readable cross-section or frame; keep interactive parts sharp, especially on portrait screens."],
  ["painterly", /水墨|水彩|油画风|手绘风|\b(?:ink wash|watercolou?r|painterly|oil painting style)\b/i,
    "Use a consistent painted edge, brush texture and value hierarchy; carry the requested medium into materials, UI framing and the core action response."],
  ["low-poly", /低多边形|低模风|\b(?:low[- ]poly|PS1[- ](?:era|style|inspired)|retro polygonal)\b/i,
    "Use intentional silhouettes, grouped facets and a limited palette rather than unfinished primitives; give the target and hazards unique shapes and contrast. If period effects are requested, apply them to the 3D world selectively; keep controls and text crisp and offer reduced motion."],
] as const;
type DistinctMedium = typeof DISTINCT_MEDIA[number];
function findDistinctMedium(affirmative: string): DistinctMedium | undefined {
  return DISTINCT_MEDIA
    .map((entry) => ({ entry, index: affirmative.search(entry[1]) }))
    .filter(({ index }) => index >= 0)
    .sort((a, b) => a.index - b.index)[0]?.entry;
}

function stripNegatedClauses(text: string): string {
  return text
    .replace(/\b(?:avoid|without|exclude|never\s+use|no|not)\b[^.!?;|\n。！？；]{0,120}/gi, " ")
    .replace(/(?:不要做|不要|别做|避免|不含|排除)[^，,。！？；|\n的]{0,24}/g, " ");
}

function affirmativeArtDirection(text: string): string {
  // Preserve a positive restatement after an explicit clause break ("no cel, use photorealism")
  // without treating the tail of a list ("avoid cyberpunk, neon, wet night") as affirmative.
  return stripNegatedClauses(text.replace(/[,，]\s*(?=(?:use|choose|prefer|make)\b|改用|选用|采用)/gi, "； "));
}

function inferNocturnalLighting(prompt: string, lookPreset?: LookPresetId, artDirectionHint?: string): boolean {
  const explicitLighting = (text: string) => {
    const affirmative = affirmativeArtDirection(text);
    if (NOCTURNAL_CUE.test(affirmative)) return true;
    if (DAYLIGHT_CUE.test(affirmative)) return false;
    return undefined;
  };
  const affirmative = affirmativeArtDirection(prompt);
  return explicitLighting(artDirectionHint ?? "") ?? explicitLighting(prompt) ?? (
    lookPreset === "unbound-neon" || LUNAR_SURFACE_CUE.test(affirmative) ||
    (WET_ROOFTOP_CUE.test(affirmative) && LIT_WINDOW_CUE.test(affirmative) &&
      !EXPLICIT_NO_NEON_OR_NIGHT_CUE.test(`${artDirectionHint ?? ""}\n${prompt}`))
  );
}

export function resolveCameraStyleForPrompt(
  prompt: string,
  artDirectionHint?: string,
): SceneAuditCameraStyle | undefined {
  const hint = affirmativeArtDirection(artDirectionHint ?? "");
  if (NON_TOP_DOWN_CAMERA_CUE.test(hint)) return undefined;
  if (TOP_DOWN_ARENA_CUE.test(hint)) return "top-down-arena";
  const affirmative = affirmativeArtDirection(prompt);
  if (NON_TOP_DOWN_CAMERA_CUE.test(affirmative)) return undefined;
  return TOP_DOWN_ARENA_CUE.test(affirmative) ? "top-down-arena" : undefined;
}

export function resolveSceneAuditPolicy(
  prompt: string,
  lookPreset?: LookPresetId,
  archetypeId?: string,
  artDirectionHint?: string,
): SceneAuditPolicy {
  const combined = `${artDirectionHint ?? ""}\n${prompt}`.trim();
  const affirmative = affirmativeArtDirection(combined);
  const openWater = archetypeId === "ocean-skiff-3d" ||
    ((!archetypeId || archetypeId === "custom-3d-runtime") && OPEN_WATER_CUE.test(affirmative) && !LAND_ROUTE_CUE.test(affirmative));
  const medium = lookPreset === "standard-pbr" ? findDistinctMedium(affirmative) : undefined;
  const cameraStyle = resolveCameraStyleForPrompt(prompt, artDirectionHint);
  return {
    lighting: inferNocturnalLighting(prompt, lookPreset, artDirectionHint) ? "nocturnal" : "daylight",
    setting: openWater ? "open-water" : "land",
    ...(medium ? { artMedium: medium[0] } : {}),
    ...(cameraStyle ? { cameraStyle } : {}),
  };
}

function hasWetNeonCue(text: string): boolean {
  const affirmative = affirmativeArtDirection(text);
  if (!affirmative.trim()) return false;
  if (DAYLIGHT_CUE.test(affirmative) && !NOCTURNAL_CUE.test(affirmative)) return false;
  if (EXPLICIT_NO_NEON_OR_NIGHT_CUE.test(text) && !DIRECT_WET_NEON_CUE.test(affirmative) && !(NIGHT_OR_RAIN_CUE.test(affirmative) && NEON_OR_STREET_CUE.test(affirmative))) {
    return false;
  }
  return DIRECT_WET_NEON_CUE.test(affirmative) || (NIGHT_OR_RAIN_CUE.test(affirmative) && NEON_OR_STREET_CUE.test(affirmative));
}

export function resolveWorldThemeForPrompt(
  prompt: string,
  lookPreset?: LookPresetId,
  artDirectionHint?: string,
): WorldThemeId {
  const combined = `${artDirectionHint ?? ""}\n${prompt}`.trim();
  const affirmative = affirmativeArtDirection(combined);
  const explicitNoCoastal = EXPLICIT_NO_COASTAL_CUE.test(combined);
  if (lookPreset === "unbound-neon" || hasWetNeonCue(combined)) return "urban-neon";
  if (ALPINE_CUE.test(affirmative)) return "alpine";
  // Explicit user location/art-direction coastal cues win (e.g. "海边卡丁车" / "海滨卡丁车") unless negated ("不要海边").
  if (!explicitNoCoastal && EXPLICIT_COASTAL_CUE.test(affirmative)) return "coastal";
  if (CARTOON_CIRCUIT_CUE.test(affirmative)) return "cartoon-circuit";
  return "daylight-general";
}

export function resolveBriefFidelityPolicy(
  prompt: string,
  lookPreset?: LookPresetId,
  artDirectionHint?: string,
): BriefFidelityPolicy {
  const combined = `${artDirectionHint ?? ""}\n${prompt}`.trim();
  const affirmative = affirmativeArtDirection(combined);
  const worldTheme = resolveWorldThemeForPrompt(prompt, lookPreset, artDirectionHint);
  const excludeCoastalKit =
    EXPLICIT_NO_COASTAL_CUE.test(combined) ||
    worldTheme === "cartoon-circuit" ||
    worldTheme === "alpine" ||
    worldTheme === "urban-neon";
  return BriefFidelityPolicySchema.parse({
    worldTheme,
    excludeCoastalKit,
    requiresVisibleDriver: VISIBLE_DRIVER_CUE.test(affirmative),
    requiresCohesiveFleet: RACING_FLEET_CUE.test(affirmative),
  });
}

export function resolveProjectSceneAuditPolicy(
  prompt: string,
  lookPreset?: LookPresetId,
  archetypeId?: string,
  artDirectionHint?: string,
): SceneAuditPolicy {
  const base = resolveSceneAuditPolicy(prompt, lookPreset, archetypeId, artDirectionHint);
  const trimmed = `${prompt ?? ""}${artDirectionHint ?? ""}`.trim();
  if (!trimmed) return base;
  const briefFidelity = resolveBriefFidelityPolicy(prompt, lookPreset, artDirectionHint);
  return {
    ...base,
    worldTheme: briefFidelity.worldTheme,
    briefFidelity,
  };
}

export function resolveThemeArtKitMaterializeIds(
  presetId: LookPresetId,
  iblPreset: IblPresetId,
  worldTheme?: WorldThemeId,
): string[] {
  if (presetId === "standard-pbr" || presetId === "pixel-diorama-3d") return [`hdri/${iblPreset}`];
  if (presetId === "unbound-neon" || worldTheme === "urban-neon") {
    return [
      `hdri/${iblPreset}`,
      "pbr/asphalt/diff",
      "pbr/asphalt/nor",
      "pbr/asphalt/rough",
      "pbr/dark_metal/diff",
      "pbr/dark_metal/nor",
      "pbr/dark_metal/rough",
      "models/city_kit",
    ];
  }
  if (presetId === "godot-forward-plus") {
    if (iblPreset === "night-city") {
      return [
        "hdri/night-city",
        "pbr/asphalt/diff",
        "pbr/asphalt/nor",
        "pbr/asphalt/rough",
        "models/city_kit",
      ];
    }
    return worldTheme === "coastal"
      ? [`hdri/${iblPreset}`, "pbr/limestone/diff", "pbr/concrete/diff", "models/coastal_kit"]
      : [`hdri/${iblPreset}`, "pbr/concrete/diff"];
  }
  if (worldTheme === "cartoon-circuit") {
    // Crisp cartoon daylight IBL only; pair with PathSurface surfaceStyle:"stylized-circuit" and cartoon-circuit dressing.
    return [`hdri/${iblPreset}`];
  }
  if (worldTheme === "alpine") {
    return [
      `hdri/${iblPreset}`,
      "pbr/limestone/diff",
      "pbr/limestone/nor",
      "pbr/limestone/rough",
    ];
  }
  if (worldTheme === "coastal") {
    return [
      `hdri/${iblPreset}`,
      "pbr/asphalt/diff",
      "pbr/asphalt/nor",
      "pbr/asphalt/rough",
      "pbr/limestone/diff",
      "pbr/limestone/nor",
      "pbr/limestone/rough",
      "models/coastal_kit",
    ];
  }
  // Neutral daylight-general: NEVER force Mediterranean coastal_kit onto non-coastal prompts.
  return [
    `hdri/${iblPreset}`,
    "pbr/concrete/diff",
    "pbr/concrete/nor",
    "pbr/concrete/rough",
  ];
}

function inferIblForPrompt(text: string, fallback: IblPresetId): IblPresetId {
  if (hasWetNeonCue(text)) return "night-city";
  if (ALPINE_CUE.test(affirmativeArtDirection(text))) return "alpine-day";
  return fallback;
}

export function getLookSpecForPreset(
  presetId: LookPresetId,
  opts?: {
    prompt?: string;
    iblPreset?: IblPresetId;
    worldTheme?: WorldThemeId;
    artDirectionHint?: string;
    artMedium?: ArtMedium | null;
    cameraStyle?: SceneAuditCameraStyle | null;
    lighting?: SceneAuditPolicy["lighting"];
  },
): LookSpec {
  const text = (opts?.prompt ?? "").trim();
  const worldTheme = opts?.worldTheme ?? resolveWorldThemeForPrompt(text, presetId, opts?.artDirectionHint);
  const cameraStyle: SceneAuditCameraStyle | undefined =
    opts?.cameraStyle === null
      ? undefined
      : opts?.cameraStyle ?? resolveCameraStyleForPrompt(text, opts?.artDirectionHint);
  const isTopDownArena = cameraStyle === "top-down-arena";
  const topDownArenaCameraHint =
    "45° top-down tactical arena camera (createTopDownCamera) framing the hero, lane landmarks, minions/turrets, and ground skill indicators; keep hero viewport width >= 0.055 and widen ~15% on portrait 9:16 mobile";

  if (presetId === "godot-forward-plus") {
    const iblPreset = opts?.iblPreset ?? inferIblForPrompt(`${opts?.artDirectionHint ?? ""}\n${text}`.trim(), "golden-coast");
    const isNight = iblPreset === "night-city";
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "godot-forward-plus",
      iblPreset,
      worldTheme,
      ...(cameraStyle ? { cameraStyle } : {}),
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
        : worldTheme === "coastal"
          ? [
              `hdri/${iblPreset}.hdr`,
              "pbr/limestone_diff.jpg",
              "pbr/concrete_diff.jpg",
              "models/coastal_kit.glb",
              "models/hero_coupe.glb",
            ]
          : [
              `hdri/${iblPreset}.hdr`,
              "pbr/concrete_diff.jpg",
            ],
      signatureVfx: isNight
        ? "Godot Forward+ volumetric headlight cones + HDR plasma exhaust + collision-bouncing GPU sparks"
        : "Godot Forward+ volumetric sun shafts + ACES specular highlights + crisp GPU surface particles",
      cameraHint: isTopDownArena
        ? "Native Forward+ 45° top-down tactical arena camera with 4x MSAA + TAA, ACES Filmic tonemap, and readable hero/lane/skill-indicator framing"
        : "Native Forward+ chase or diorama camera with 4x MSAA + TAA, ACES Filmic tonemap, and clean horizon framing",
      directorBrief:
        "Use Godot 4 Forward+ desktop profile (ACES Filmic, IBL PanoramaSky, SSR, SSAO, selective HDR Glow) while preserving gl_compatibility Web export fallback.",
    });
  }

  const isNight = opts?.lighting === undefined
    ? inferNocturnalLighting(text, presetId, opts?.artDirectionHint)
    : opts.lighting === "nocturnal";

  if (presetId === "unbound-neon") {
    const iblPreset = opts?.iblPreset ?? (isNight ? "night-city" : "golden-coast");
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "unbound-neon",
      iblPreset,
      worldTheme,
      ...(cameraStyle ? { cameraStyle } : {}),
      postProcess: { bloom: true, grade: "unbound-lens" },
      outlines: "none",
      wetReflections: "planar-coplanar",
      recommendedArtKit: [
        `hdri/${iblPreset}.hdr`,
        "pbr/asphalt_diff.jpg",
        "pbr/asphalt_nor.jpg",
        "pbr/asphalt_rough.jpg",
        "models/hero_coupe.glb",
        "models/city_kit.glb",
      ],
      signatureVfx:
        "Calligraphic 3D slipstream graffiti wings + layered cobalt plasma exhaust + parabolic drift sparks (createUnboundGraffitiVfx)",
      cameraHint: isTopDownArena
        ? topDownArenaCameraHint
        : "Low, aggressive wide chase camera with subtle speed-linked FOV kick and action-only lens blur (disabled under reducedMotion); pull back ~15% on 9:16 mobile",
      directorBrief:
        `Route A (Unbound Neon): Pair createCinemaPostPipeline('unbound-neon') + createStudioIblEnvironment('${iblPreset}') + createPlanarWetRoad (coplanar reflections on desktop, IBL fallback on mobile) + createUnboundGraffitiVfx. Never use plain BoxGeometry foreground city blocks.`,
    });
  }

  if (presetId === "pixel-diorama-3d") {
    const iblPreset =
      opts?.iblPreset ??
      (isNight
        ? "night-city"
        : worldTheme === "coastal"
          ? "golden-coast"
          : "alpine-day");
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "pixel-diorama-3d",
      iblPreset,
      worldTheme,
      ...(cameraStyle ? { cameraStyle } : {}),
      postProcess: { bloom: false, grade: "pixel-diorama" },
      outlines: "depth-pixel",
      wetReflections: "ibl-only",
      recommendedArtKit: [`hdri/${iblPreset}.hdr`],
      signatureVfx:
        "Low-res pixel target (NearestFilter, adjustable 1-6px art pixel) + depth-based dark outlines + fixed 90-color OKLab palette snap + 4x4 Bayer dithering + doll's-house cutaway for camera-occluding walls/stands (createPixelDioramaPipeline, createCutawayController)",
      cameraHint:
        "Crisp orthographic 31° isometric or switchable chase/overhead diorama camera with pixel-snapped motion and automatic near-wall cutaway so action is never occluded on desktop or 9:16 mobile",
      directorBrief:
        "Route C (Pixel Diorama 3D / HD-2D): Pair createWorldPresentation('pixel-diorama-3d') or createPixelDioramaPipeline (low-res NearestFilter target, depth outlines, 90-color OKLab palette quantization, 4x4 Bayer dither) + createCutawayController (lift/fade camera-facing walls/stands) + sunlit shadows and crisp voxel/pixel canvas textures merged by material.",
    });
  }

  if (presetId === "standard-pbr") {
    const affirmative = affirmativeArtDirection(`${opts?.artDirectionHint ?? ""}\n${text}`);
    const medium = opts?.artMedium === null
      ? undefined
      : opts?.artMedium
        ? DISTINCT_MEDIA.find(([id]) => id === opts.artMedium)
        : findDistinctMedium(affirmative);
    const iblPreset = opts?.iblPreset ?? (isNight
      ? "night-city" : worldTheme === "coastal" ? "golden-coast" : "alpine-day");
    const realisticSurfaceFamilies = medium ? []
      : REALISTIC_SURFACES.filter(([, cue]) => cue.test(affirmative)).map(([family]) => family);
    return LookSpecSchema.parse({
      schemaVersion: 1,
      presetId: "standard-pbr",
      ...(medium ? { artMedium: medium[0] } : {}),
      ...(realisticSurfaceFamilies.length ? { realisticSurfaceFamilies } : {}),
      iblPreset,
      worldTheme,
      ...(cameraStyle ? { cameraStyle } : {}),
      postProcess: { bloom: true, grade: "aces-clean" },
      outlines: "none",
      wetReflections: "ibl-only",
      recommendedArtKit: [
        `hdri/${iblPreset}.hdr`,
        ...realisticSurfaceFamilies.flatMap((family) => PBR_CHANNELS.map((channel) => `pbr/${family}_${channel}.jpg`)),
      ],
      signatureVfx: medium ? "Use restrained, material-specific feedback tied to the core interaction; skip stock sparks, ink outlines and neon trails."
        : "Use physically motivated action feedback (light, dust, water or contact), not permanent bloom, motion blur or screen shake.",
      cameraHint: isTopDownArena
        ? topDownArenaCameraHint
        : "Choose framing and camera response for the mechanic; keep the player, next objective and hazard readable during input, on desktop and in portrait.",
      directorBrief: [
        "Use createCinemaPostPipeline(renderer, scene, camera, { preset: 'standard-pbr' }) with neutral ACES/bloom and createStudioIblEnvironment. Retain the requested lighting, surfaces and silhouette instead of warm cel grading or preset vehicle/road/city assets.",
        medium ? medium[2] : "Build coherent scale, physically grounded material response and motivated key/fill lighting. Use original or suitable detailed meshes for what the player sees up close.",
        ...(isTopDownArena ? ["Frame the battleground from a 45° top-down tactical arena camera with clear team silhouettes, grounded shadows, and crisp ground skill indicators."] : []),
        ...(realisticSurfaceFamilies.length ? ["Use the requested offline surface maps selectively at a consistent world scale. Albedo is sRGB; normal and roughness maps are linear. Keep the hero and actionable features distinguishable from repeated background material; don't confuse texture detail with physical traversal or collision."] : []),
        "Spend the budget on one polished playable loop: build a clear focal point, reveal the objective through the environment, and show the same craft during movement and action rather than only on the title screen.",
      ].join(" "),
    });
  }

  // Default Route B: stylized-cel (theme-decoupled — NEVER force coastal_kit onto non-coastal worlds!)
  const iblPreset =
    opts?.iblPreset ??
    (isNight
      ? "night-city"
      : worldTheme === "alpine" || worldTheme === "cartoon-circuit"
        ? "alpine-day"
        : "golden-coast");
  const recommendedArtKit =
    worldTheme === "coastal"
      ? [
          `hdri/${iblPreset}.hdr`,
          "pbr/asphalt_diff.jpg",
          "pbr/limestone_diff.jpg",
          "pbr/terracotta_diff.jpg",
          "models/coastal_kit.glb",
        ]
      : worldTheme === "cartoon-circuit"
        ? [`hdri/${iblPreset}.hdr`]
        : worldTheme === "alpine"
          ? [`hdri/${iblPreset}.hdr`, "pbr/limestone_diff.jpg"]
          : [`hdri/${iblPreset}.hdr`, "pbr/concrete_diff.jpg"];

  const directorBrief =
    worldTheme === "cartoon-circuit"
      ? `Route B (Stylized Cel — Cartoon Circuit): Use createWorldPresentation with look 'stylized-cel' and preset '${iblPreset}', createPathSurface({ surfaceStyle:'stylized-circuit', boostPads:true }), and createKitbashDressing({ style:'cartoon-circuit' }). For kart racing consider KartDriftController. When the creator requests a visible driver or rivals, use mountSeatedDriver for the seated character and shared assets for a cohesive fleet. NEVER import coastal_kit or dark realistic cracked asphalt.`
      : worldTheme === "coastal"
        ? "Route B (Stylized Cel — Coastal): Pair createCinemaPostPipeline('stylized-cel') + createStudioIblEnvironment + createStylizedCelMaterial (3-step ramp + luminous colored shadows) + attachSmoothOutline on hero & landmarks + createMergedCelSmoke + coastal_kit."
        : isTopDownArena
          ? "Route B (Stylized Cel — Top-Down Arena / MOBA): Pair createCinemaPostPipeline('stylized-cel') + createStudioIblEnvironment + createTopDownCamera + createStylizedCelMaterial (3-step ramp + luminous colored shadows, never muddy black) + cast shadows. Keep blue/red team silhouettes, lane terrain, turrets, and ground skill indicators high-contrast and readable from a 45° top-down angle; batch static scenery props to avoid primitive dressing spam."
          : "Route B (Stylized Cel): Pair createCinemaPostPipeline('stylized-cel') + createStudioIblEnvironment + createStylizedCelMaterial (3-step ramp + luminous colored shadows, never muddy black) + attachSmoothOutline on hero & landmarks + createMergedCelSmoke. Match scenery and materials to the creator's exact theme — do NOT default to Mediterranean coastal villas or gritty dark asphalt unless requested.";

  return LookSpecSchema.parse({
    schemaVersion: 1,
    presetId: "stylized-cel",
    iblPreset,
    worldTheme,
    ...(cameraStyle ? { cameraStyle } : {}),
    postProcess: { bloom: true, grade: "warm-anime" },
    outlines: "hero-and-landmarks",
    wetReflections: "ibl-only",
    recommendedArtKit,
    signatureVfx:
      "Two-pass merged-silhouette cel smoke (zero internal seams) + 3-step cel fire/spray ribbons + smooth inverted-hull ink outlines (createMergedCelSmoke, attachSmoothOutline)",
    cameraHint: isTopDownArena
      ? topDownArenaCameraHint
      : "Hero-flattering 3/4 or dynamic chase camera anchoring a sculpted north-star landmark on the horizon; widen framing ~15% on portrait 9:16 mobile",
    directorBrief,
  });
}

/**
 * Deterministic art-direction resolver for 3D briefs:
 * - Explicit Godot 3D -> "godot-forward-plus" (Forward+ IBL + ACES + SSR/Volumetric preset)
 * - Explicit medium or realism -> clean PBR base, with brief-specific art direction
 * - Strong wet-night / neon / midnight street / cyberpunk / NFS cues -> "unbound-neon"
 * - General cinematic polish request -> clean PBR; remaining briefs -> "stylized-cel"
 */
export function resolveLookSpecForPrompt(
  prompt: string,
  engineId?: EngineId,
  artDirectionHint?: string,
): LookSpec {
  const text = prompt.trim();
  const combined = `${artDirectionHint ?? ""}\n${text}`.trim();

  if (
    engineId === "godot-4" ||
    (!engineId && EXPLICIT_GODOT_3D_CUE.test(combined) && !EXPLICIT_2D_CUE.test(combined))
  ) {
    return getLookSpecForPreset("godot-forward-plus", { prompt: text, ...(artDirectionHint ? { artDirectionHint } : {}) });
  }

  const affirmative = affirmativeArtDirection(combined);
  const presetId = PIXEL_DIORAMA_CUE.test(affirmative)
    ? "pixel-diorama-3d"
    : findDistinctMedium(affirmative) || REALISTIC_ART_CUE.test(affirmative)
      ? "standard-pbr"
      : hasWetNeonCue(combined)
        ? "unbound-neon"
        : CINEMATIC_QUALITY_CUE.test(affirmative) &&
            !/卡通|卡丁|赛璐璐|Q版|\b(?:cartoon|cel[- ]shad(?:ed|ing)|chibi|anime)\b/i.test(affirmative)
          ? "standard-pbr"
          : "stylized-cel";
  return getLookSpecForPreset(presetId, { prompt: text, ...(artDirectionHint ? { artDirectionHint } : {}) });
}

export function buildBoundThreeLookSpec(params: {
  prompt?: string;
  lookPreset?: LookPresetId;
  worldTheme?: WorldThemeId;
  sceneAuditPolicy?: SceneAuditPolicy;
  artDirectionHint?: string;
} = {}): BoundThreeLookSpec {
  const prompt = params.prompt?.trim() ?? "";
  const artDirectionHint = params.artDirectionHint?.trim() || undefined;
  const worldThemeHint = params.worldTheme ?? params.sceneAuditPolicy?.worldTheme;
  const presetId = params.lookPreset ?? resolveLookSpecForPrompt(prompt, "three-3d", artDirectionHint).presetId;
  const auditPolicy =
    params.sceneAuditPolicy ??
    resolveProjectSceneAuditPolicy(prompt, presetId, undefined, artDirectionHint);
  const worldTheme = worldThemeHint ?? auditPolicy.worldTheme;
  const baseSpec = getLookSpecForPreset(presetId, {
    prompt,
    ...(artDirectionHint ? { artDirectionHint } : {}),
    ...(worldTheme ? { worldTheme } : {}),
    lighting: auditPolicy.lighting,
    artMedium: auditPolicy.artMedium ?? null,
    cameraStyle: auditPolicy.cameraStyle ?? null,
  });

  return BoundThreeLookSpecSchema.parse({
    schemaVersion: 1,
    presetId,
    iblPreset: baseSpec.iblPreset,
    ...(baseSpec.worldTheme ? { worldTheme: baseSpec.worldTheme } : {}),
    lighting: auditPolicy.lighting,
    setting: auditPolicy.setting,
    ...(baseSpec.artMedium ? { artMedium: baseSpec.artMedium } : {}),
    ...(baseSpec.cameraStyle ? { cameraStyle: baseSpec.cameraStyle } : {}),
    postProcess: baseSpec.postProcess,
    outlines: baseSpec.outlines,
    wetReflections: baseSpec.wetReflections,
    ...(baseSpec.directorBrief ? { directorBrief: baseSpec.directorBrief } : {}),
  });
}

export function getRecommendedArtKitMaterializeIds(spec: LookSpec): string[] {
  if (spec.presetId === "standard-pbr" && !spec.artMedium) {
    return [`hdri/${spec.iblPreset}`, ...new Set((spec.realisticSurfaceFamilies ?? [])
      .flatMap((family) => PBR_CHANNELS.map((channel) => `pbr/${family}/${channel}`)))];
  }
  return resolveThemeArtKitMaterializeIds(spec.presetId, spec.iblPreset, spec.worldTheme);
}

export function formatLookSpecPromptBlock(spec: LookSpec, toolSurface: "unified" | "legacy" = "unified"): string {
  const materializeIds = getRecommendedArtKitMaterializeIds(spec);
  const materializeTool = toolSurface === "legacy"
    ? "pressmake_materialize_art_kit"
    : 'pressmake_asset (action: "materialize_art_kit")';
  const topDownArenaModules =
    spec.cameraStyle === "top-down-arena" && spec.presetId !== "godot-forward-plus"
      ? [
          "@pressmake/three-runtime/camera (createTopDownCamera)",
          "@pressmake/three-runtime/combat-juice (createCombatJuicePack)",
        ]
      : [];
  const runtimeModules = [
    ...(spec.presetId === "pixel-diorama-3d"
      ? [
          "@pressmake/three-runtime/pixel-diorama (createPixelDioramaPipeline, createCutawayController)",
          "@pressmake/three-runtime/world-presentation (createWorldPresentation)",
          "@pressmake/three-runtime/hero-presentation (createHeroPresentation, createSignatureEffects)",
          "@pressmake/three-runtime/vfx-audio (createLayeredAudioEngine)",
        ]
      : spec.presetId === "standard-pbr"
        ? [
            "@pressmake/three-runtime/render-pipeline (createCinemaPostPipeline)",
            "@pressmake/three-runtime/studio-ibl (createStudioIblEnvironment)",
            "@pressmake/three-runtime/world-presentation (createWorldPresentation, optional; supply lighting/background appropriate to the scene)",
          ]
        : spec.presetId !== "godot-forward-plus"
          ? [
              "@pressmake/three-runtime/world-presentation (createWorldPresentation, createCelSky)",
              "@pressmake/three-runtime/terrain-surface (createTerrainSurface)",
              "@pressmake/three-runtime/path-surface (createPathSurface)",
              "@pressmake/three-runtime/mirror-water (createMirrorWaterSurface)",
              "@pressmake/three-runtime/facade-material (createWindowFacadeMaterial)",
              "@pressmake/three-runtime/hero-presentation (createHeroPresentation, mountSeatedDriver, createSignatureEffects)",
              "@pressmake/three-runtime/scene-dressing (createKitbashDressing)",
              "@pressmake/three-runtime/stylized-vfx (createComicOnomatopoeiaSystem)",
              ...(spec.worldTheme === "cartoon-circuit"
                ? ["@pressmake/three-runtime/kart-drift-physics (KartDriftController)"]
                : []),
            ]
          : []),
    ...topDownArenaModules,
  ];
  return [
    `<pressmake-look-spec preset="${spec.presetId}" ibl="${spec.iblPreset}"${spec.worldTheme ? ` theme="${spec.worldTheme}"` : ""}${spec.artMedium ? ` artMedium="${spec.artMedium}"` : ""}${spec.cameraStyle ? ` cameraStyle="${spec.cameraStyle}"` : ""} grade="${spec.postProcess.grade}" outlines="${spec.outlines}" wetReflections="${spec.wetReflections}">`,
    `Director Brief: ${spec.directorBrief}`,
    ...(runtimeModules.length > 0
      ? [`Recommended Phase 4 Runtime Modules: ${runtimeModules.join(", ")}`]
      : []),
    `Recommended Offline Art Kit: ${spec.recommendedArtKit.join(", ")}`,
    `One-Call Materialize IDs (${materializeTool}): ${JSON.stringify(materializeIds)}`,
    `Signature VFX: ${spec.signatureVfx}`,
    `Camera Hint: ${spec.cameraHint}`,
    `Quality Gate Telemetry Required: publish postProcessActive, iblLoaded, lookPreset="${spec.presetId}", heroAssetKind ("glb" | "kitbash" | "procedural-hero"), and keep foregroundBoxCityRatio <= 0.35 in window.__PRESSMAKE__.getSnapshot().metrics.`,
    ...(spec.presetId !== "godot-forward-plus"
      ? ["Publish renderCapabilityTier from the active cinema post pipeline. The high-desktop, balanced-laptop and mobile-portrait tiers qualify."]
      : []),
    `</pressmake-look-spec>`,
  ].join("\n");
}
