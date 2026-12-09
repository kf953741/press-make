import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AssetsManifestSchema,
  DeclaredParameterSpecSchema,
  DesignConstraintsSchema,
  ExperienceProbeSchema,
  GameConfigSchema,
  HarborPostLocalPlayablePlanMetadataSchema,
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  PersistedEditableDocumentSchema,
  getArtRecipePreset,
  readArtRecipePromptPreference,
  resolvePromptStart,
  type ArtRecipe,
  type ArtRecipeFamilyId,
  type AssetPlanItem,
  type DeclaredParameterSpec,
  type DirectorSpec,
  type EditableEntityBindingInput,
  type ExperienceProbe,
  type HarborPostLocalPlayablePlanMetadata,
  type LocalHarborPostPresetId,
  type LocalPlayablePilotSkeletonId,
  type LocalPlayablePlanMetadata,
  type PersistedEditableDocument,
  type ProjectedRuntimeArtRecipeBinding,
} from "@pressmake/protocol";
import {
  LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY,
  LOCAL_RULE_PUZZLE_MAX_PROMPT_CHARS,
  LOCAL_RULE_PUZZLE_PRESETS,
  applyClockworkBoardScaffoldHook,
  matchLocalRulePuzzleGrammar,
  verifyLocalRulePuzzlePlanEligibility,
  type LocalRulePuzzleGrammarInput,
  type LocalRulePuzzleGrammarMatch,
  type LocalRulePuzzlePlanEligibilityView,
  type LocalRulePuzzlePresetSpec,
} from "./local-rule-puzzle-preset.js";

export const LOCAL_HARBOR_POST_ART_RECIPE_FAMILY = "kinetic-arcade-coastal" as const satisfies ArtRecipeFamilyId;
export const LOCAL_HARBOR_POST_ARCHETYPE_ID = "harbor-delivery-pilot" as const;

export const HARBOR_POST_CAPABILITY_MODULES: readonly string[] = Object.freeze([
  "pilot.harbor-post.boat-sim",
  "pilot.harbor-post.reactive-water",
  "pilot.harbor-post.starter-presentation",
]);

function freezeParams(specs: readonly unknown[]): readonly DeclaredParameterSpec[] {
  return Object.freeze(
    specs.map((spec) => {
      const parsed = DeclaredParameterSpecSchema.parse(spec);
      for (const value of Object.values(parsed)) {
        if (Array.isArray(value)) Object.freeze(value);
      }
      return Object.freeze(parsed);
    }),
  );
}

export const HARBOR_POST_DECLARED_PARAMETERS: readonly DeclaredParameterSpec[] = freezeParams([
  {
    key: "boatTopSpeed",
    label: "小艇最大航速",
    ownerComponent: "pilot.harbor-post.boat-sim",
    type: "number",
    unit: "m/s",
    min: 5.5,
    max: 12.5,
    step: 0.5,
    defaultValue: 8.5,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "input"],
    impactScope: "declared_param",
    aliases: ["航速", "船速", "速度", "top speed", "boat speed"],
  },
  {
    key: "rudderTurnRate",
    label: "舵向转向灵敏度",
    ownerComponent: "pilot.harbor-post.boat-sim",
    type: "number",
    unit: "rad/s",
    min: 1.4,
    max: 3.4,
    step: 0.1,
    defaultValue: 2.2,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "input"],
    impactScope: "declared_param",
    aliases: ["舵向", "转向", "turn rate", "rudder"],
  },
  {
    key: "chaseDistance",
    label: "追尾镜头距离",
    ownerComponent: "pilot.harbor-post.starter-presentation",
    type: "number",
    unit: "m",
    min: 6,
    max: 20,
    step: 0.5,
    defaultValue: 9.5,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "相机距离", "拉远", "拉近", "chase distance"],
  },
  {
    key: "waterWaveStrength",
    label: "港湾波纹强度",
    ownerComponent: "pilot.harbor-post.reactive-water",
    type: "number",
    unit: "x",
    min: 0,
    max: 1.5,
    step: 0.05,
    defaultValue: 0.85,
    applyPolicy: "live",
    dependencyDomains: ["effects"],
    impactScope: "declared_param",
    aliases: ["水波", "波纹", "wave strength"],
  },
  {
    key: "reducedMotion",
    label: "减弱船体摇晃与镜头动效",
    ownerComponent: "pilot.harbor-post.starter-presentation",
    type: "boolean",
    defaultValue: false,
    applyPolicy: "live",
    dependencyDomains: ["camera", "effects"],
    impactScope: "declared_param",
    aliases: ["减弱晃动", "reduced motion"],
  },
]);

function freezeRecipeTree(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeRecipeTree(child);
  Object.freeze(value);
}

export const HARBOR_POST_ART_RECIPE: ArtRecipe = getArtRecipePreset(LOCAL_HARBOR_POST_ART_RECIPE_FAMILY, {
  id: "harbor-post-coastal",
  displayName: "明快港湾海滨 (Kinetic Arcade Coastal · Harbor)",
  summary:
    "Sunlit coastal harbor water with turquoise shallows, crisp vermilion mail launch silhouette, glowing golden buoy gates, and clean high-contrast HUD.",
  worldTheme: "coastal",
  setting: "open-water",
  palette: {
    primary: "#2563eb",
    secondary: "#e0533c",
    accent: "#f59e0b",
    surfaceBase: "#f4efe6",
    shadowTint: "#31496e",
    highlightWarmth: "#fff4d6",
    skyZenith: "#4c9be8",
    skyHorizon: "#d6edf8",
    fogColor: "#cbe6f6",
    hudInk: "#111827",
    hudSurface: "#f8fafc",
  },
  lightingRig: {
    lighting: "daylight",
    iblPreset: "golden-coast",
    sunDirection: [0.48, 0.65, -0.58],
    sunColor: "#fff4d6",
    sunIntensity: 2.5,
    hemiSkyColor: "#d9eeff",
    hemiGroundColor: "#426a7d",
    hemiIntensity: 0.96,
    shadowTint: "#31496e",
    fogColor: "#cbe6f6",
    fogDensity: 0.0042,
    fogWarmColor: "#dceff9",
    fogCoolColor: "#8ec3e6",
    iblIntensity: 0.95,
    exposure: 1.0,
    bloom: false,
    useSkyDome: true,
  },
  cameraComposition: {
    opening: {
      shotRole: "opening",
      fov: 50,
      distance: 11.0,
      height: 4.8,
      pitchDeg: 22,
      yawOffsetDeg: 24,
      portraitPullback: 2.6,
      compositionRule:
        "Sunlit coastal harbor establishing vista framing the moored mail launch at the origin pier with twin buoy gates and lighthouse ahead.",
    },
    coreAction: {
      shotRole: "core_action",
      fov: 54,
      distance: 9.5,
      height: 4.4,
      pitchDeg: 23,
      yawOffsetDeg: 0,
      portraitPullback: 2.6,
      compositionRule:
        "Responsive coastal chase framing keeping the mail launch, next buoy gate, and breakwater channel legible above bottom driving controls.",
    },
    climax: {
      shotRole: "climax",
      fov: 48,
      distance: 8.2,
      height: 3.6,
      pitchDeg: 18,
      yawOffsetDeg: -22,
      portraitPullback: 2.0,
      compositionRule:
        "Warm coastal post-dock arrival shot framing the moored launch beside the glowing harbor post lantern.",
    },
  },
  motionAndAudioCues: {
    primaryImpulseCurve: "snappy-arcade",
    secondaryMotionLagSec: 0.1,
    audioPalette: "Crisp harbor launch chime, upbeat buoy bell pass, damped wooden fender thump, warm dock delivery chord",
    impactSoundSignature: "Damped timber fender knock with quick water splash recovery",
    ambientBed: "Calm sunlit coastal cove air",
  },
  assetFamilyConstraints: {
    scaleUnitMeters: 1.0,
    maxForegroundBoxRatio: 0.25,
    allowedAssetRoles: ["hero-boat", "buoy-gate", "harbor-dock", "lighthouse-landmark", "reactive-water"],
    heroSilhouetteRatioRange: [0.16, 0.36],
    recommendedArtKit: ["hdri/golden-coast.hdr"],
    forbiddenArtKits: ["models/city_kit.glb", "models/hero_coupe.glb"],
    materialCohesionRule:
      "Keep the vermilion mail launch, golden buoy gates, and warm timber post dock clearly separated from turquoise coastal water.",
  },
  directorBrief:
    "Harbor Post Coastal variant of Kinetic Arcade Coastal: bounded reactive coastal water, sunlit harbor lighthouse & timber docks, vermilion mail boat, amber buoy gates, zero external assets.",
});
freezeRecipeTree(HARBOR_POST_ART_RECIPE);

export interface LocalHarborPostPresetSpec {
  readonly presetId: LocalHarborPostPresetId;
  readonly skeletonId: typeof LOCAL_HARBOR_POST_SKELETON_ID;
  readonly archetypeId: typeof LOCAL_HARBOR_POST_ARCHETYPE_ID;
  readonly defaultTitleZh: string;
  readonly defaultTitleEn: string;
  readonly eyebrow: string;
  readonly subtitleZh: string;
  readonly coreLoop: string;
  readonly keyChoices: readonly string[];
  readonly signatureMoment: string;
  readonly palette: readonly string[];
  readonly cameraNote: string;
  readonly readabilityHierarchy: readonly string[];
  readonly uiSafeZones: string;
  readonly audioMood: string;
  readonly audioEventCues: readonly string[];
  readonly experienceProbe: ExperienceProbe;
  readonly regressionProbes: readonly ExperienceProbe[];
  readonly editableDocument: PersistedEditableDocument;
  readonly capabilityModules: readonly string[];
  readonly declaredParameters: readonly DeclaredParameterSpec[];
  readonly artRecipe: ArtRecipe;
  readonly coreAction: string;
  readonly primaryOutcome: string;
  readonly errorRecoveryPath: string;
  readonly restartPath: string;
}

const HARBOR_EXPERIENCE_PROBE: ExperienceProbe = ExperienceProbeSchema.parse({
  action: "按住推进油门离开起始泊位（桌面按住上方向键，手机按住油门按钮）",
  expected: "邮递小艇驶离起始泊位、航速提升并触发出航提示音与尾流波纹",
  desktop: [{ type: "key", code: "ArrowUp", holdMs: 600 }],
  mobile: [{ type: "multiTap", points: [{ target: "throttle" }], holdMs: 600 }],
  metric: { name: "departedBerth", equals: true },
  settleMs: 140,
});

const HARBOR_GATE1_REGRESSION_PROBE: ExperienceProbe = ExperienceProbeSchema.parse({
  action: "持续推进直航穿过一号浮标门",
  expected: "小艇穿过一号浮标门，浮标进度推进至 1/2 并触发过标清脆钟声",
  desktop: [
    {
      type: "key",
      code: "ArrowUp",
      until: { condition: { operator: "eq", metric: "gate1Cleared", value: true }, timeoutMs: 4500 },
    },
  ],
  mobile: [
    {
      type: "multiTap",
      points: [{ target: "throttle" }],
      until: { condition: { operator: "eq", metric: "gate1Cleared", value: true }, timeoutMs: 4500 },
    },
  ],
  metric: { name: "gate1Cleared", equals: true },
  settleMs: 140,
});

function buildHarborEditableDocument(): PersistedEditableDocument {
  const entities: EditableEntityBindingInput[] = [
    {
      entityId: "boat-hull",
      sceneId: "main",
      label: "邮递小艇",
      kind: "player",
      tuningKeys: ["boatTopSpeed", "rudderTurnRate"],
      assetSlotId: null,
      editableProps: [
        {
          key: "color",
          label: "船体颜色",
          group: "material",
          type: "color",
          defaultValue: "#e0533c",
          applyPolicy: "live",
          aliases: ["颜色", "涂装", "船色", "色调", "color", "tint"],
        },
        {
          key: "roughness",
          label: "船体粗糙度",
          group: "material",
          type: "number",
          min: 0.12,
          max: 0.92,
          step: 0.04,
          defaultValue: 0.4,
          applyPolicy: "live",
          aliases: ["粗糙度", "光泽", "roughness"],
        },
        {
          key: "scale",
          label: "小艇缩放",
          group: "transform",
          type: "number",
          min: 0.75,
          max: 1.45,
          step: 0.05,
          unit: "x",
          defaultValue: 1,
          applyPolicy: "live",
          aliases: ["大小", "尺寸", "缩放", "scale"],
        },
      ],
      props: { color: "#e0533c", roughness: 0.4, scale: 1 },
      aliases: ["小艇", "小船", "船体", "船身", "邮船", "boat", "hull", "boat-hull"],
    },
    {
      entityId: "buoy-gate-1",
      sceneId: "main",
      label: "一号浮标门",
      kind: "prop",
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [
        {
          key: "color",
          label: "浮标颜色",
          group: "material",
          type: "color",
          defaultValue: "#f59e0b",
          applyPolicy: "live",
          aliases: ["颜色", "涂装", "color"],
        },
        {
          key: "scale",
          label: "浮标缩放",
          group: "transform",
          type: "number",
          min: 0.75,
          max: 1.4,
          step: 0.05,
          unit: "x",
          defaultValue: 1,
          applyPolicy: "live",
          aliases: ["大小", "尺寸", "缩放", "scale"],
        },
      ],
      props: { color: "#f59e0b", scale: 1 },
      aliases: ["一号浮标", "浮标1", "一号浮标门", "buoy 1", "buoy-gate-1"],
    },
    {
      entityId: "buoy-gate-2",
      sceneId: "main",
      label: "二号浮标门",
      kind: "prop",
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [
        {
          key: "color",
          label: "浮标颜色",
          group: "material",
          type: "color",
          defaultValue: "#f59e0b",
          applyPolicy: "live",
          aliases: ["颜色", "涂装", "color"],
        },
        {
          key: "scale",
          label: "浮标缩放",
          group: "transform",
          type: "number",
          min: 0.75,
          max: 1.4,
          step: 0.05,
          unit: "x",
          defaultValue: 1,
          applyPolicy: "live",
          aliases: ["大小", "尺寸", "缩放", "scale"],
        },
      ],
      props: { color: "#f59e0b", scale: 1 },
      aliases: ["二号浮标", "浮标2", "二号浮标门", "buoy 2", "buoy-gate-2"],
    },
    {
      entityId: "target-dock",
      sceneId: "main",
      label: "目标码头",
      kind: "prop",
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [
        {
          key: "color",
          label: "码头木色",
          group: "material",
          type: "color",
          defaultValue: "#c89b6e",
          applyPolicy: "live",
          aliases: ["颜色", "木色", "color"],
        },
      ],
      props: { color: "#c89b6e" },
      aliases: ["码头", "邮局码头", "终点码头", "dock", "target-dock"],
    },
    {
      entityId: "main-camera",
      sceneId: "main",
      label: "主镜头",
      kind: "camera",
      tuningKeys: ["chaseDistance"],
      assetSlotId: null,
      editableProps: [
        {
          key: "chaseDistance",
          label: "追尾距离",
          group: "camera",
          type: "number",
          min: 6,
          max: 20,
          step: 0.5,
          unit: "m",
          defaultValue: 9.5,
          applyPolicy: "live",
          aliases: ["距离", "拉远", "拉近", "镜头距离", "chase distance", "distance"],
        },
      ],
      props: { chaseDistance: 9.5 },
      aliases: ["镜头", "相机", "视角", "camera", "main-camera"],
    },
  ];

  return PersistedEditableDocumentSchema.parse({
    schemaVersion: 1,
    cameraEntityId: "main-camera",
    artRecipeId: LOCAL_HARBOR_POST_ART_RECIPE_FAMILY,
    entities,
    entityPatchOverlay: {},
  });
}

export const LOCAL_HARBOR_POST_PRESET: LocalHarborPostPresetSpec = Object.freeze({
  presetId: "harbor-delivery",
  skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
  archetypeId: LOCAL_HARBOR_POST_ARCHETYPE_ID,
  defaultTitleZh: "港湾送信",
  defaultTitleEn: "Harbor Post",
  eyebrow: "HARBOR POST / COASTAL DELIVERY",
  subtitleZh: "开小艇依次穿过 2 座浮标门，切弯减速将信件送到目标码头",
  coreLoop:
    "从起始泊位驾驶邮递小艇出航，依次穿过两座高辨识度浮标门，绕过灯塔岬角弯道并减速切弯，最终稳停在目标码头泊位送达信件；错过浮标或擦碰防波堤可安全掉头补过。",
  keyChoices: Object.freeze([
    "绕过灯塔岬角弯道前收油减速切入内弯，避免高速外漂错过二号浮标门或擦碰防波堤",
    "临近目标码头泊位提前减速稳停，在保证过标完整的前提下争取更高星级与更短航时",
  ]),
  signatureMoment:
    "穿过两座金色浮标门后切弯驶入东侧海湾，小艇在温暖灯笼亮起的目标码头泊位稳稳停靠并响起港湾邮铃和弦。",
  palette: Object.freeze(["#2563eb", "#e0533c", "#f59e0b", "#38b2c4", "#f8fafc"]),
  cameraNote:
    "明快海滨追尾三机位（开场总览 / 航行追尾 / 靠泊特写），竖屏自动拉远并让开底部紧凑驾驶触控区。",
  readabilityHierarchy: Object.freeze([
    "朱红色邮递小艇与船头信袋（最高前景对比度）",
    "双座带发光顶灯的金色浮标门与灯塔岬角转弯路标",
    "有界响应式青蓝港湾水面与温暖木质邮局码头",
  ]),
  uiSafeZones:
    "顶部紧凑显示浮标进度、航速与计时，底部保留左右舵/减速/油门单行触控区，中部完整让给港湾航道与小艇。",
  audioMood: "明快港湾启航提示、清脆浮标过门钟声、沉稳木质护舷擦碰与温暖靠泊送达和弦",
  audioEventCues: Object.freeze(["启航推进音效", "浮标过门钟鸣", "护舷擦碰低响", "码头送达和弦"]),
  experienceProbe: HARBOR_EXPERIENCE_PROBE,
  regressionProbes: Object.freeze([HARBOR_GATE1_REGRESSION_PROBE]),
  editableDocument: buildHarborEditableDocument(),
  capabilityModules: HARBOR_POST_CAPABILITY_MODULES,
  declaredParameters: HARBOR_POST_DECLARED_PARAMETERS,
  artRecipe: HARBOR_POST_ART_RECIPE,
  coreAction: "从起始泊位驾驶小艇出航，依次穿过两座浮标门并减速切弯驶向目标码头",
  primaryOutcome: "在目标码头泊位减速稳停送达信件，呈现送达结算并支持一键重开",
  errorRecoveryPath: "错过浮标门或擦碰防波堤边界时安全弹回且可掉头补过，绝不卡死或掉出水域",
  restartPath: "一键重开回到起始泊位并清零过标进度与航行计时",
});

// Defense-in-depth rejection guards for Harbor Post (in addition to 100%-consumption positive grammar)
const HARBOR_FORBIDDEN_NEGATION_RE =
  /不(?:要|用|使用|含|加|带|想)|别用|别加|禁止|无需|排除|\b(?:don'?t|do\s+not|without|avoid|exclude|no|never|not)\b/iu;
const HARBOR_FORBIDDEN_REFERENCE_RE =
  /墙上|海报|挂画|贴着|背景里|背景是|当背景|只是比喻|参考图|\b(?:poster|wallpaper|on\s+the\s+wall|background|metaphor)\b/iu;
const HARBOR_FORBIDDEN_SCOPE_OR_CROSS_GENRE_RE =
  /godot|phaser|\b2d\b|二维|像素|水墨|剪纸|赛博|霓虹|粘土|黏土|陶艺|微缩|黄铜|齿轮|机关盒|座钟|暮光|雨夜|水豚|摆渡|堆叠|钓鱼|海盗|炮战|赛车|卡丁车|漂移|氮气|联机|多人|对战|排行榜|开放世界|战役|卡牌|射击|弹幕|怪兽|boss|模板|二创|改编|苇灯邮航|阳光海湾|reedlight|sunlit|\b(?:multiplayer|online|pvp|co-?op|levels?|stages?|chapters?|pixel|watercolor|anime|neon|cyberpunk|clay|ceramic|noir|twilight|clockwork|gears?|puzzle\s*box|brass\s*clock|capybara|ferry|fishing|pirates?|cannon|racing|kart|drift|nitro|cards?|shooter|template|remix|adapt|upgrades?|shop)\b/iu;

const HARBOR_SUPPORTED_ART_HINT_RE =
  /^(?:kinetic-arcade-coastal|明快(?:动感)?(?:街机|卡通)?(?:海滨|港湾)?(?:风格|画风)?|海滨(?:明快|卡通)?(?:风格|画风)?|coastal(?:\s+arcade)?(?:\s+style)?|kinetic\s+arcade(?:\s+coastal)?)$/iu;

// Strict whole-sentence bilingual grammar for Harbor Post (100% token consumption)
const ZH_HARBOR_INTRO =
  "(?:请\\s*)?(?:(?:帮我|我想要?|我要|想要|给我)\\s*)?(?:(?:用|使用|基于)\\s*three(?:\\.js)?\\s*)?(?:(?:做|制作|创建|开发|造|来)\\s*(?:一款|一个|个)?)?\\s*";
const ZH_HARBOR_STYLE_AND_3D =
  "(?:(?:(?:用|使用|基于)\\s*three(?:\\.js)?\\s*)?(?:(?:three(?:\\.js)?\\s*)?(?:3d|三维)\\s*)?(?:(?:明快动感|明快卡通|明快海滨|卡通海滨|海滨明快|阳光海港|港湾明快|明快|卡通)(?:风格|画风|质感)?(?:的)?\\s*)?(?:(?:3d|三维)\\s*)?)";
const ZH_HARBOR_THEME_OPT =
  "(?:(?:港湾|海港|海湾|码头)?送信(?:的)?\\s*(?:(?:3d|三维)\\s*)?(?:(?:小)?游戏)?\\s*[，,、]?\\s*)?";
const ZH_HARBOR_BOAT_BUOY =
  "(?:驾驶|开着|开|操控)(?:一艘|一只|一条)?(?:邮递|送信)?(?:小艇|小船|快艇|邮船|轻艇)(?:依次)?(?:(?:穿过|通过|过)(?:两座|两个|双)?浮标(?:门)?|绕过(?:两座|两个|双)?浮标)\\s*(?:[，,、]|并|再|然后)?\\s*";
const ZH_HARBOR_DELIVER_DOCK =
  "(?:把|将)?(?:信件|邮件|包裹|信)(?:送达|送到|投递到?|寄到|送至)(?:目标|终点)?(?:邮局)?码头";
const ZH_HARBOR_TAIL =
  "(?:的)?\\s*(?:(?:three(?:\\.js)?\\s*)?(?:3d|三维)\\s*)?(?:(?:明快动感|明快卡通|明快海滨|卡通海滨|海滨|明快|卡通)(?:风格|画风|质感)?(?:的)?\\s*)?(?:(?:港湾|海港)?送信)?(?:(?:小)?游戏)?\\s*[。.!！]?$";

const ZH_HARBOR_POST_RE = new RegExp(
  `^${ZH_HARBOR_INTRO}${ZH_HARBOR_STYLE_AND_3D}${ZH_HARBOR_THEME_OPT}${ZH_HARBOR_BOAT_BUOY}${ZH_HARBOR_DELIVER_DOCK}${ZH_HARBOR_TAIL}`,
  "iu",
);

const EN_HARBOR_STYLE = "(?:kinetic\\s+arcade(?:\\s+coastal)?|coastal\\s+arcade|coastal|bright\\s+cartoon|arcade)";
const EN_HARBOR_ENGINE = "(?:3d|three\\.js)";
const EN_HARBOR_WRAPPER =
  `(?:(?:please\\s+)?(?:(?:make|build|create)\\s+)?(?:(?:a|an)\\s+)?(?:${EN_HARBOR_ENGINE}\\s+)?(?:${EN_HARBOR_STYLE}(?:\\s+style)?\\s+)?(?:${EN_HARBOR_ENGINE}\\s+)?(?:(?:harbor|harbour|coastal)\\s+)?(?:(?:mail|post|letter)\\s+)?(?:delivery\\s+)?(?:(?:mini[- ]?)?game\\s+)?(?:(?:using|with|in)\\s+(?:three\\.js|3d|${EN_HARBOR_STYLE}(?:\\s+style)?)\\s+)?(?:(?:where|in\\s+which)\\s+(?:i|you|the\\s+player|players)\\s+|to\\s+)?)`;
const EN_HARBOR_BOAT_BUOY =
  "(?:steer|pilot|drive|sail|guide)\\s+(?:(?:a|the)\\s+)?(?:(?:small|little|coastal|mail|post)\\s+)?(?:boat|skiff|launch)\\s+(?:through\\s+(?:(?:the|two|2)\\s+)?(?:buoy\\s+gates?|buoys)|past\\s+(?:(?:the|two|2)\\s+)?buoys)\\s+(?:and|to)\\s+";
const EN_HARBOR_DELIVER_DOCK =
  "deliver\\s+(?:(?:a|the)\\s+)?(?:letter|mail|post|parcel)\\s+to\\s+(?:(?:a|the)\\s+)?(?:(?:target|harbor|harbour|post|mail)\\s+)?dock";
const EN_HARBOR_TAIL =
  `(?:\\s+(?:(?:harbor|harbour)\\s+)?(?:mail\\s+)?(?:delivery\\s+)?(?:mini[- ]?)?game)?(?:\\s+(?:in|with|using)\\s+(?:3d|three\\.js|${EN_HARBOR_STYLE}(?:\\s+style)?))?\\s*[.!]?$`;

const EN_HARBOR_POST_RE = new RegExp(
  `^${EN_HARBOR_WRAPPER}${EN_HARBOR_BOAT_BUOY}${EN_HARBOR_DELIVER_DOCK}${EN_HARBOR_TAIL}`,
  "iu",
);

export interface LocalHarborPostGrammarMatch {
  readonly skeletonId: typeof LOCAL_HARBOR_POST_SKELETON_ID;
  readonly preset: LocalHarborPostPresetSpec;
  readonly language: "zh" | "en";
  readonly strippedBrief: string;
  readonly rawPrompt: string;
  readonly explicitArtRecipeFamily: typeof LOCAL_HARBOR_POST_ART_RECIPE_FAMILY;
}

export type LocalPlayablePilotGrammarMatch =
  | (LocalRulePuzzleGrammarMatch & { readonly skeletonId: typeof LOCAL_RULE_PUZZLE_SKELETON_ID })
  | LocalHarborPostGrammarMatch;

export interface LocalPlayablePilotPlanEligibilityView extends LocalRulePuzzlePlanEligibilityView {
  readonly capabilityModules: readonly string[];
}

// Use the same Unicode case folding as EN_HARBOR_POST_RE (e.g. K and K).
const EN_HARBOR_BUOY_PREFILTER_RE = /buoy/iu;
const EN_HARBOR_DOCK_PREFILTER_RE = /dock/iu;
const HARBOR_STYLE_DIRECTIVE_RE = /(?:画风|风格)\s*[：:]/u;
const LINE_BREAK_RE = /[\r\n]/;

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Strict whole-sentence bilingual positive grammar for the offline Harbor Post 3D pilot.
 * Fails closed on any unrecognized text, extra scope, cross-genre terms, negations,
 * reference/poster diversions, wrong engine, template remix, or unsupported art style.
 */
export function matchLocalHarborPostGrammar(
  input: LocalRulePuzzleGrammarInput,
): LocalHarborPostGrammarMatch | null {
  const rawPrompt = input.prompt;
  const trimmed = rawPrompt.trim();
  if (!trimmed || trimmed.length > LOCAL_RULE_PUZZLE_MAX_PROMPT_CHARS) {
    return null;
  }

  if (input.engineId && input.engineId !== "three-3d") {
    return null;
  }

  if (
    input.preferredArtRecipeFamily &&
    input.preferredArtRecipeFamily !== LOCAL_HARBOR_POST_ART_RECIPE_FAMILY
  ) {
    return null;
  }

  // Fast mathematically-necessary literal prefilter: every valid match requires
  // ("浮标" + "码头") for ZH or ("buoy" + "dock") for EN.
  const hasZhCue = trimmed.includes("浮标") && trimmed.includes("码头");
  const hasEnCue = EN_HARBOR_BUOY_PREFILTER_RE.test(trimmed) && EN_HARBOR_DOCK_PREFILTER_RE.test(trimmed);
  if (!hasZhCue && !hasEnCue) {
    return null;
  }

  const hint = input.artDirectionHint?.trim();
  if (hint && !HARBOR_SUPPORTED_ART_HINT_RE.test(hint)) {
    return null;
  }

  const preference = readArtRecipePromptPreference(trimmed);
  if (preference && preference.family !== LOCAL_HARBOR_POST_ART_RECIPE_FAMILY) {
    return null;
  }
  const rawBrief = preference ? preference.brief : trimmed;
  if (LINE_BREAK_RE.test(rawBrief)) {
    return null;
  }
  const strippedBrief = normalizeWhitespace(rawBrief);
  if (!strippedBrief) {
    return null;
  }

  // Reject stacked/unparsed style directives before matching.
  if (HARBOR_STYLE_DIRECTIVE_RE.test(strippedBrief)) {
    return null;
  }

  if (
    HARBOR_FORBIDDEN_NEGATION_RE.test(strippedBrief) ||
    HARBOR_FORBIDDEN_REFERENCE_RE.test(strippedBrief) ||
    HARBOR_FORBIDDEN_SCOPE_OR_CROSS_GENRE_RE.test(strippedBrief)
  ) {
    return null;
  }

  const language: "zh" | "en" | null = hasZhCue && ZH_HARBOR_POST_RE.test(strippedBrief)
    ? "zh"
    : hasEnCue && EN_HARBOR_POST_RE.test(strippedBrief)
      ? "en"
      : null;
  if (!language) {
    return null;
  }

  // Reject explicit template remixes before approving the local pilot preset.
  if (resolvePromptStart(strippedBrief).skeletonId !== "blank") {
    return null;
  }

  return {
    skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
    preset: LOCAL_HARBOR_POST_PRESET,
    language,
    strippedBrief,
    rawPrompt,
    explicitArtRecipeFamily: LOCAL_HARBOR_POST_ART_RECIPE_FAMILY,
  };
}

/**
 * Matches a prompt against the closed Host pilot table, requiring a UNIQUE match across pilots.
 */
export function matchLocalPlayablePilotGrammar(
  input: LocalRulePuzzleGrammarInput,
): LocalPlayablePilotGrammarMatch | null {
  let match: LocalPlayablePilotGrammarMatch | null = null;
  for (const entry of HOST_PILOT_REGISTRY_ENTRIES) {
    const candidate = entry.matchGrammar(input);
    if (!candidate) continue;
    if (match) return null;
    match = candidate;
  }
  return match;
}

export function verifyLocalHarborPostPlanEligibility(
  grammarMatch: LocalHarborPostGrammarMatch | null,
  plan: LocalPlayablePilotPlanEligibilityView,
): HarborPostLocalPlayablePlanMetadata | null {
  if (!grammarMatch) return null;
  if (plan.engineId !== "three-3d" || plan.dimension !== "3d") return null;
  if (plan.creationLane !== "capability_composition") return null;
  // Harbor MUST NOT be mislabeled as action-driving (nitro/drift) or any unrelated generic pack!
  if (plan.matchedCapabilityPacks.length !== 0) return null;
  if (
    plan.capabilityModules.length !== HARBOR_POST_CAPABILITY_MODULES.length ||
    HARBOR_POST_CAPABILITY_MODULES.some((mod, idx) => plan.capabilityModules[idx] !== mod)
  ) {
    return null;
  }
  if (
    plan.customModuleBudget.requiresCustomBehaviorModule ||
    plan.customModuleBudget.maxNewModules !== 0 ||
    plan.customModuleBudget.suggestedModuleIds.length !== 0
  ) {
    return null;
  }
  if (
    plan.intentRecord.stagedDelivery.hasDeferredExplicitScope ||
    plan.intentRecord.stagedDelivery.deferredPhases.length !== 0
  ) {
    return null;
  }
  if (
    plan.intentRecord.explicitRequirements.some(
      (req) => !req.deliveredInFirstPlayable || req.category === "exclusion",
    )
  ) {
    return null;
  }
  if (plan.artRecipeFamily !== LOCAL_HARBOR_POST_ART_RECIPE_FAMILY) {
    return null;
  }

  const title =
    grammarMatch.language === "en"
      ? grammarMatch.preset.defaultTitleEn
      : grammarMatch.preset.defaultTitleZh;

  return HarborPostLocalPlayablePlanMetadataSchema.parse({
    eligible: true,
    engineId: "three-3d",
    skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
    presetId: grammarMatch.preset.presetId,
    artRecipeFamily: LOCAL_HARBOR_POST_ART_RECIPE_FAMILY,
    title,
  });
}

export function verifyLocalPlayablePilotPlanEligibility(
  grammarMatch: LocalPlayablePilotGrammarMatch | null,
  plan: LocalPlayablePilotPlanEligibilityView,
): LocalPlayablePlanMetadata | null {
  if (!grammarMatch) return null;
  if (grammarMatch.skeletonId === LOCAL_RULE_PUZZLE_SKELETON_ID) {
    return verifyLocalRulePuzzlePlanEligibility(grammarMatch, plan);
  }
  return verifyLocalHarborPostPlanEligibility(grammarMatch, plan);
}

export type LocalPlayablePilotPresetSpec = LocalRulePuzzlePresetSpec | LocalHarborPostPresetSpec;

export function getLocalPlayablePilotPreset(
  meta: LocalPlayablePlanMetadata,
): LocalPlayablePilotPresetSpec {
  if (meta.skeletonId === LOCAL_RULE_PUZZLE_SKELETON_ID) {
    return LOCAL_RULE_PUZZLE_PRESETS[meta.presetId];
  }
  return LOCAL_HARBOR_POST_PRESET;
}

interface HostPilotRegistryEntry {
  readonly assetPlan: readonly AssetPlanItem[];
  matchGrammar(input: LocalRulePuzzleGrammarInput): LocalPlayablePilotGrammarMatch | null;
  applyScopedScaffoldHook(scaffoldTmp: string, preset: LocalPlayablePilotPresetSpec): Promise<void>;
}

const CLOCKWORK_LOCAL_ASSET_PLAN: readonly AssetPlanItem[] = Object.freeze([
  Object.freeze({
    id: "procedural-clockwork-board",
    kind: "procedural" as const,
    role: "自包含 Three.js 程序化黄铜齿轮与外壳几何、系统字体及程序化 Web Audio 音效",
    targetPath: "src/board.ts",
    fallback: "内建 @pressmake/three-runtime 钟表工艺套件与程序化几何/声效，零外部网络请求",
  }),
]);

export const HARBOR_LOCAL_ASSET_PLAN: readonly AssetPlanItem[] = Object.freeze([
  Object.freeze({
    id: "procedural-harbor-post",
    kind: "procedural" as const,
    role: "自包含 Three.js 程序化港湾小艇、浮标、灯塔与码头几何、有界响应式水面与事件合成音效",
    targetPath: "src/harbor-run.ts",
    fallback: "内建 @pressmake/three-runtime reactive-water 与 starter-presentation，零外部网络请求",
  }),
]);

const HOST_PILOT_REGISTRY: Readonly<Record<LocalPlayablePilotSkeletonId, HostPilotRegistryEntry>> =
  Object.freeze({
    [LOCAL_RULE_PUZZLE_SKELETON_ID]: Object.freeze({
      assetPlan: CLOCKWORK_LOCAL_ASSET_PLAN,
      matchGrammar(input: LocalRulePuzzleGrammarInput): LocalPlayablePilotGrammarMatch | null {
        const match = matchLocalRulePuzzleGrammar(input);
        return match ? { ...match, skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID } : null;
      },
      async applyScopedScaffoldHook(scaffoldTmp: string, preset: LocalPlayablePilotPresetSpec): Promise<void> {
        await applyClockworkBoardScaffoldHook(scaffoldTmp, preset as LocalRulePuzzlePresetSpec);
      },
    }),
    [LOCAL_HARBOR_POST_SKELETON_ID]: Object.freeze({
      assetPlan: HARBOR_LOCAL_ASSET_PLAN,
      matchGrammar: matchLocalHarborPostGrammar,
      async applyScopedScaffoldHook(scaffoldTmp: string): Promise<void> {
        const simPath = path.join(scaffoldTmp, "src/harbor-run.ts");
        await access(simPath);
      },
    }),
  });

const HOST_PILOT_REGISTRY_ENTRIES: readonly HostPilotRegistryEntry[] = Object.freeze(
  Object.values(HOST_PILOT_REGISTRY),
);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Shared private-scaffold initializer for ALL closed-table offline playable pilots.
 * Executes inside `.pressmake/.scaffold-tmp` prior to exclusive file promotion and runs
 * each pilot's scoped scaffold hook plus full schema validation of constraints, editable doc,
 * ArtRecipe, config, and assets manifest.
 */
export async function applyLocalPlayablePilotScaffold(params: {
  readonly scaffoldTmp: string;
  readonly localPlayable: LocalPlayablePlanMetadata;
  readonly preset: LocalPlayablePilotPresetSpec;
  readonly plan: {
    readonly firstPlayablePromptBlock: string;
    readonly compactDirectorSpec: DirectorSpec;
    readonly runtimeArtBinding: ProjectedRuntimeArtRecipeBinding;
  };
  readonly rawCreatorPrompt: string;
  readonly projectName: string;
}): Promise<void> {
  const { scaffoldTmp, localPlayable, preset, plan, rawCreatorPrompt, projectName } = params;
  const entry = HOST_PILOT_REGISTRY[localPlayable.skeletonId];
  const resolvedTitle = projectName.trim() || localPlayable.title;

  // 1. Run pilot-scoped scaffold hook (e.g. Clockwork `src/board.ts` preset marker or Harbor sim check).
  await entry.applyScopedScaffoldHook(scaffoldTmp, preset);

  // 2. Stamp preset title, preset ID, eyebrow & subtitle into `index.html` for accurate first paint.
  const htmlPath = path.join(scaffoldTmp, "index.html");
  const rawHtml = await readFile(htmlPath, "utf8");
  const stampedHtml = rawHtml
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(resolvedTitle)}</title>`)
    .replace(/data-preset="[^"]*"/, () => `data-preset="${preset.presetId}"`)
    .replace(
      /(id="hud-title">)[^<]*(<\/span>)/,
      (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(resolvedTitle)}${closeTag}`,
    )
    .replace(
      /(id="menu-eyebrow"[^>]*>)[^<]*(<\/p>)/,
      (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(preset.eyebrow)}${closeTag}`,
    )
    .replace(
      /(id="menu-title">)[^<]*(<\/h1>)/,
      (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(resolvedTitle)}${closeTag}`,
    )
    .replace(
      /(id="menu-subtitle"[^>]*>)[^<]*(<\/p>)/,
      (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(preset.subtitleZh)}${closeTag}`,
    );
  await writeFile(htmlPath, stampedHtml, "utf8");

  // 3. Emit schema-validated `design-constraints.json` with verbatim prompt, director hints & probes.
  const localAssetPlan = entry.assetPlan.map((item) => ({ ...item }));
  const designPath = path.join(scaffoldTmp, "design-constraints.json");
  const stampedDesign = DesignConstraintsSchema.parse({
    schemaVersion: 1,
    gameTitle: resolvedTitle,
    engineId: LOCAL_PLAYABLE_PILOTS[localPlayable.skeletonId].engineId,
    creatorRequest: rawCreatorPrompt,
    firstPlayablePrompt: plan.firstPlayablePromptBlock,
    coreFantasy: rawCreatorPrompt,
    coreLoop: preset.coreLoop,
    keyChoices: [...preset.keyChoices],
    lockedRules: [],
    visualDirection: {
      palette: [...preset.palette],
      camera: preset.cameraNote,
      readabilityHierarchy: [...preset.readabilityHierarchy],
      uiSafeZones: preset.uiSafeZones,
      referenceAssetHashes: [],
    },
    audioDirection: {
      mood: preset.audioMood,
      eventCues: [...preset.audioEventCues],
    },
    accessibility: {
      reducedMotionDefault: false,
      reducedFlashDefault: false,
    },
    archetypeId: preset.archetypeId,
    signatureMoment: preset.signatureMoment,
    directorSpec: {
      ...plan.compactDirectorSpec,
      assetPlan: localAssetPlan,
    },
    experienceProbe: preset.experienceProbe,
    regressionProbes: [...preset.regressionProbes],
    assetPlan: localAssetPlan,
    productionStage: "vertical-slice",
  });
  await writeFile(designPath, `${JSON.stringify(stampedDesign, null, 2)}\n`, "utf8");

  // 4. Emit schema-validated `src/editable-document.json` and `src/art-recipe.json`.
  const editableDocPath = path.join(scaffoldTmp, "src/editable-document.json");
  const stampedEditableDoc = PersistedEditableDocumentSchema.parse(preset.editableDocument);
  await writeFile(editableDocPath, `${JSON.stringify(stampedEditableDoc, null, 2)}\n`, "utf8");

  await writeFile(
    path.join(scaffoldTmp, "src/art-recipe.json"),
    `${JSON.stringify(plan.runtimeArtBinding, null, 2)}\n`,
    "utf8",
  );

  // 5. Schema-verify `src/config.json` and `src/assets.manifest.json` before promotion.
  const configPath = path.join(scaffoldTmp, "src/config.json");
  const validatedConfig = GameConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
  validatedConfig.playtestMode = "generic-interactive";
  await writeFile(configPath, `${JSON.stringify(validatedConfig, null, 2)}\n`, "utf8");

  const assetsManifestPath = path.join(scaffoldTmp, "src/assets.manifest.json");
  const validatedManifest = AssetsManifestSchema.parse(
    JSON.parse(await readFile(assetsManifestPath, "utf8")),
  );
  await writeFile(assetsManifestPath, `${JSON.stringify(validatedManifest, null, 2)}\n`, "utf8");
}
