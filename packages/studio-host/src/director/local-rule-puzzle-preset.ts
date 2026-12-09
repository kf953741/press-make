import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ClockworkLocalPlayablePlanMetadataSchema,
  ExperienceProbeSchema,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  LocalPlayablePlanMetadataSchema,
  LocalRulePuzzlePresetIdSchema,
  PersistedEditableDocumentSchema,
  readArtRecipePromptPreference,
  resolvePromptStart,
  type ArtRecipeFamilyId,
  type ClockworkLocalPlayablePlanMetadata,
  type EditableEntityBindingInput,
  type ExperienceProbe,
  type LocalPlayablePlanMetadata,
  type LocalRulePuzzlePresetId,
  type PersistedEditableDocument,
} from "@pressmake/protocol";

export {
  ClockworkLocalPlayablePlanMetadataSchema,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  LocalPlayablePlanMetadataSchema,
  LocalRulePuzzlePresetIdSchema,
  type ClockworkLocalPlayablePlanMetadata,
  type LocalPlayablePlanMetadata,
  type LocalRulePuzzlePresetId,
};

export const LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY = "tactile-clockwork-diorama" as const satisfies ArtRecipeFamilyId;
export const LOCAL_RULE_PUZZLE_MAX_PROMPT_CHARS = 4000;

export interface LocalRulePuzzleGrammarInput {
  readonly prompt: string;
  readonly engineId?: "phaser-2d" | "three-3d" | "godot-4";
  readonly artDirectionHint?: string;
  readonly preferredArtRecipeFamily?: ArtRecipeFamilyId;
}

export interface LocalRulePuzzlePresetSpec {
  readonly presetId: LocalRulePuzzlePresetId;
  readonly archetypeId: "rule-puzzle-mechanics";
  readonly defaultTitleZh: string;
  readonly defaultTitleEn: string;
  readonly eyebrow: string;
  readonly subtitleZh: string;
  readonly canonicalPlanningBrief: string;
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
}

export interface LocalRulePuzzleGrammarMatch {
  readonly preset: LocalRulePuzzlePresetSpec;
  readonly language: "zh" | "en";
  readonly strippedBrief: string;
  readonly rawPrompt: string;
  readonly explicitArtRecipeFamily: typeof LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY;
}

export interface LocalRulePuzzlePlanEligibilityView {
  readonly engineId: string;
  readonly dimension: string;
  readonly creationLane: string;
  readonly matchedCapabilityPacks: readonly string[];
  readonly artRecipeFamily: string;
  readonly customModuleBudget: {
    readonly requiresCustomBehaviorModule: boolean;
    readonly maxNewModules: number;
    readonly suggestedModuleIds: readonly string[];
  };
  readonly intentRecord: {
    readonly explicitRequirements: readonly {
      readonly category: string;
      readonly deliveredInFirstPlayable: boolean;
    }[];
    readonly stagedDelivery: {
      readonly hasDeferredExplicitScope: boolean;
      readonly deferredPhases: readonly unknown[];
    };
  };
}

function makeGearEditableProps(defaultColor: string, defaultRoughness: number) {
  return [
    {
      key: "color",
      label: "黄铜颜色",
      group: "material" as const,
      type: "color" as const,
      defaultValue: defaultColor,
      applyPolicy: "live" as const,
      aliases: ["颜色", "涂装", "色调", "color", "tint"],
    },
    {
      key: "roughness",
      label: "材质粗糙度",
      group: "material" as const,
      type: "number" as const,
      min: 0.08,
      max: 0.96,
      step: 0.04,
      defaultValue: defaultRoughness,
      applyPolicy: "live" as const,
      aliases: ["粗糙度", "光泽", "磨砂", "roughness"],
    },
    {
      key: "scale",
      label: "齿轮缩放",
      group: "transform" as const,
      type: "number" as const,
      min: 0.6,
      max: 1.8,
      step: 0.05,
      unit: "x",
      defaultValue: 1,
      applyPolicy: "live" as const,
      aliases: ["大小", "尺寸", "缩放", "scale"],
    },
  ];
}

function buildEditableDocument(params: {
  gearALabel: string;
  gearBLabel: string;
  lockLabel: string;
  caseLabel: string;
  gearAColor: string;
  gearBColor: string;
  lockColor: string;
  caseColor: string;
  caseAliases: readonly string[];
}): PersistedEditableDocument {
  const entities: EditableEntityBindingInput[] = [
    {
      entityId: "gear-a",
      sceneId: "main",
      label: params.gearALabel,
      kind: "prop",
      tuningKeys: ["cascadeCooldownTicks", "hintGlowEnabled"],
      assetSlotId: null,
      editableProps: makeGearEditableProps(params.gearAColor, 0.28),
      props: { color: params.gearAColor, roughness: 0.28, scale: 1 },
      aliases: ["齿轮A", "齿轮 A", "主动轮", "左齿轮", "gear a", "gear-a"],
    },
    {
      entityId: "gear-b",
      sceneId: "main",
      label: params.gearBLabel,
      kind: "prop",
      tuningKeys: ["cascadeCooldownTicks", "hintGlowEnabled"],
      assetSlotId: null,
      editableProps: makeGearEditableProps(params.gearBColor, 0.32),
      props: { color: params.gearBColor, roughness: 0.32, scale: 1 },
      aliases: ["齿轮B", "齿轮 B", "传动轮", "中齿轮", "gear b", "gear-b"],
    },
    {
      entityId: "lock-l",
      sceneId: "main",
      label: params.lockLabel,
      kind: "prop",
      tuningKeys: ["jamPenaltyEnabled", "hintGlowEnabled"],
      assetSlotId: null,
      editableProps: makeGearEditableProps(params.lockColor, 0.24),
      props: { color: params.lockColor, roughness: 0.24, scale: 1 },
      aliases: ["锁栓", "机关锁", "锁栓L", "右齿轮", "lock", "lock l", "lock-l"],
    },
    {
      entityId: "case-body",
      sceneId: "main",
      label: params.caseLabel,
      kind: "prop",
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [
        {
          key: "color",
          label: "外壳颜色",
          group: "material",
          type: "color",
          defaultValue: params.caseColor,
          applyPolicy: "live",
          aliases: ["颜色", "木色", "色调", "color"],
        },
        {
          key: "roughness",
          label: "外壳粗糙度",
          group: "material",
          type: "number",
          min: 0.12,
          max: 0.96,
          step: 0.04,
          defaultValue: 0.56,
          applyPolicy: "live",
          aliases: ["粗糙度", "roughness"],
        },
        {
          key: "scale",
          label: "外壳缩放",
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
      props: { color: params.caseColor, roughness: 0.56, scale: 1 },
      aliases: [...params.caseAliases],
    },
    {
      entityId: "main-camera",
      sceneId: "main",
      label: "主镜头",
      kind: "camera",
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [
        {
          key: "zoom",
          label: "镜头缩放",
          group: "camera",
          type: "number",
          min: 0.65,
          max: 1.75,
          step: 0.05,
          unit: "x",
          defaultValue: 1,
          applyPolicy: "live",
          aliases: ["缩放", "拉近", "拉远", "距离", "camera zoom"],
        },
      ],
      props: { zoom: 1 },
      aliases: ["镜头", "相机", "视角", "camera", "main-camera"],
    },
  ];

  return PersistedEditableDocumentSchema.parse({
    schemaVersion: 1,
    cameraEntityId: "main-camera",
    artRecipeId: LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY,
    entities,
    entityPatchOverlay: {},
  });
}

const PUZZLE_BOX_PROBE: ExperienceProbe = ExperienceProbeSchema.parse({
  action: "旋转主动黄铜轮 A（桌面按 1 键，手机点按齿轮 A 按钮）",
  expected: "主动黄铜轮 A 前进至第 1 齿并带动耦合轮 B 同步前进，步数增加且触发棘轮声效",
  desktop: [{ type: "key", code: "Digit1" }],
  mobile: [{ type: "tap", at: { target: "gear-a" } }],
  metric: { name: "gearAStep", equals: 1 },
  settleMs: 120,
});

const PUZZLE_BOX_SOLVE_PROBE: ExperienceProbe = ExperienceProbeSchema.parse({
  action: "等待棘轮冷却后按 A → B 顺序解开机关盒",
  expected: "A、B、L 对齐至目标刻度 (1, 2, 1)，机关盒盖开启并进入通关结算",
  desktop: [
    { type: "key", code: "Digit1" },
    { type: "wait", until: { condition: { operator: "eq", metric: "movesUsed", value: 1 }, timeoutMs: 1500 } },
    { type: "wait", until: { condition: { operator: "eq", metric: "cooldownTicksRemaining", value: 0 }, timeoutMs: 1500 } },
    { type: "key", code: "Digit2" },
    { type: "wait", until: { condition: { operator: "eq", metric: "solved", value: true }, timeoutMs: 1500 } },
  ],
  mobile: [
    { type: "tap", at: { target: "gear-a" } },
    { type: "wait", until: { condition: { operator: "eq", metric: "movesUsed", value: 1 }, timeoutMs: 1500 } },
    { type: "wait", until: { condition: { operator: "eq", metric: "cooldownTicksRemaining", value: 0 }, timeoutMs: 1500 } },
    { type: "tap", at: { target: "gear-b" } },
    { type: "wait", until: { condition: { operator: "eq", metric: "solved", value: true }, timeoutMs: 1500 } },
  ],
  metric: { name: "solved", equals: true },
  settleMs: 120,
});

const BRASS_CLOCK_PROBE: ExperienceProbe = ExperienceProbeSchema.parse({
  action: "转动发条驱动轮 A（桌面按 1 键，手机点按齿轮 A 按钮）",
  expected: "发条驱动轮 A 前进并带动擒纵轮 B 从第 1 齿推进至第 2 齿，触发齿轮咔哒声",
  desktop: [{ type: "key", code: "Digit1" }],
  mobile: [{ type: "tap", at: { target: "gear-a" } }],
  metric: { name: "gearBStep", equals: 2 },
  settleMs: 120,
});

const BRASS_CLOCK_SOLVE_PROBE: ExperienceProbe = ExperienceProbeSchema.parse({
  action: "等待棘轮冷却后按 A → A 顺序修好黄铜座钟",
  expected: "A、B、L 对齐至目标刻度 (2, 3, 1)，黄铜座钟指针复位报时并通关",
  desktop: [
    { type: "key", code: "Digit1" },
    { type: "wait", until: { condition: { operator: "eq", metric: "movesUsed", value: 1 }, timeoutMs: 1500 } },
    { type: "wait", until: { condition: { operator: "eq", metric: "cooldownTicksRemaining", value: 0 }, timeoutMs: 1500 } },
    { type: "key", code: "Digit1" },
    { type: "wait", until: { condition: { operator: "eq", metric: "solved", value: true }, timeoutMs: 1500 } },
  ],
  mobile: [
    { type: "tap", at: { target: "gear-a" } },
    { type: "wait", until: { condition: { operator: "eq", metric: "movesUsed", value: 1 }, timeoutMs: 1500 } },
    { type: "wait", until: { condition: { operator: "eq", metric: "cooldownTicksRemaining", value: 0 }, timeoutMs: 1500 } },
    { type: "tap", at: { target: "gear-a" } },
    { type: "wait", until: { condition: { operator: "eq", metric: "solved", value: true }, timeoutMs: 1500 } },
  ],
  metric: { name: "solved", equals: true },
  settleMs: 120,
});

export const LOCAL_RULE_PUZZLE_PRESETS: Readonly<Record<LocalRulePuzzlePresetId, LocalRulePuzzlePresetSpec>> = Object.freeze({
  "puzzle-box": Object.freeze({
    presetId: "puzzle-box",
    archetypeId: "rule-puzzle-mechanics",
    defaultTitleZh: "黄铜机关盒",
    defaultTitleEn: "Brass Puzzle Box",
    eyebrow: "CLOCKWORK / PUZZLE BOX",
    subtitleZh: "4 步预算 · 旋转耦合齿轮对齐 (1, 2, 1) 打开胡桃木机关盒",
    canonicalPlanningBrief: "做一个 3D 微缩黄铜机关盒游戏，旋转耦合齿轮在限定步数内对齐所有齿位解锁并支持撤销恢复",
    coreLoop: "观察三枚联动齿轮刻度，按顺序拨动齿轮 A 与齿轮 B，在 4 步内将 (A, B, L) 对齐至 (1, 2, 1) 打开机关盒；若误触卡死可立即撤回恢复。",
    keyChoices: [
      "齿轮 A 会同时带动齿轮 B；选择先拨 A 再拨 B 对齐锁栓，避免连续拨 A 触发 (2, 2) 咬死",
      "在 4 步预算内权衡撤回恢复与重新规划，避免只拨齿轮 B 耗尽步数",
    ],
    signatureMoment: "锁栓 L 在第 2 齿阈值到位弹开，胡桃木机关盒顶盖缓缓掀开并响起清脆八音盒钟鸣。",
    palette: ["#c69749", "#4a3525", "#2a9d8f", "#e9e2d4", "#fff4e0"],
    cameraNote: "高可读性微缩工作台三分之四俯视镜头，竖屏自动拉远确保三枚齿轮与底栏零遮挡。",
    readabilityHierarchy: [
      "三枚带刻度指针的拉丝黄铜齿轮 A / B 与锁栓 L",
      "胡桃木鸠尾机关盒机身、目标刻线与卡死红光环",
      "柔和钟表工坊背景与底部紧凑步数/撤回操作条",
    ],
    uiSafeZones: "顶部紧凑显示步数与目标刻度，底部保留单行三键触控区，中部完整让给 3D 机关盒。",
    audioMood: "清脆机械棘轮咔哒声、互锁卡死低鸣与机关解锁和弦钟音",
    audioEventCues: ["齿轮步进咔哒", "互锁卡死警示", "撤回复位轻响", "机关盒解锁钟鸣"],
    experienceProbe: PUZZLE_BOX_PROBE,
    regressionProbes: [PUZZLE_BOX_SOLVE_PROBE],
    editableDocument: buildEditableDocument({
      gearALabel: "主动黄铜轮 A",
      gearBLabel: "耦合传动轮 B",
      lockLabel: "机关盒锁栓 L",
      caseLabel: "胡桃木机关盒",
      gearAColor: "#d4a24c",
      gearBColor: "#c58f3d",
      lockColor: "#2a9d8f",
      caseColor: "#5a3d28",
      caseAliases: ["机关盒", "木盒", "盒身", "puzzle box", "box", "case-body"],
    }),
  }),
  "brass-clock": Object.freeze({
    presetId: "brass-clock",
    archetypeId: "rule-puzzle-mechanics",
    defaultTitleZh: "黄铜座钟",
    defaultTitleEn: "Brass Mantel Clock",
    eyebrow: "HOROLOGY / BRASS CLOCK",
    subtitleZh: "4 步预算 · 转动发条齿轮对齐 (2, 3, 1) 修好黄铜座钟",
    canonicalPlanningBrief: "做一个 3D 微缩黄铜座钟修复游戏，旋转耦合齿轮在限定步数内对齐所有齿位解锁钟声并支持撤销恢复",
    coreLoop: "观察黄铜座钟初始偏位刻度 (0, 1, 0)，在 4 步内通过齿轮 A 联动擒纵轮 B 推进至目标 (2, 3, 1) 修好座钟报时；误触卡死时一键撤回恢复。",
    keyChoices: [
      "识别初始偏移 (0, 1, 0) 后连续推动发条轮 A 联动到位，避免 A → B 落入 (1, 3) 咬死",
      "在 4 步预算内利用撤回脱离卡死，避免盲目只转 B 轮耗尽步数",
    ],
    signatureMoment: "擒纵轮在第 3 齿触发报时锁栓，象牙表盘指针回正报时并奏响黄铜座钟和鸣。",
    palette: ["#d8aa52", "#3e2723", "#2b9389", "#f4ecd8", "#fff4e0"],
    cameraNote: "高可读性微缩钟表匠工作台镜头，完整呈现座钟拱顶表盘与下方联动齿轮组。",
    readabilityHierarchy: [
      "发条驱动轮 A、擒纵传动轮 B 与座钟报时栓 L",
      "红木拱顶座钟机身、象牙罗马表盘与对齐指示环",
      "柔和钟表工坊背景与底部紧凑操作栏",
    ],
    uiSafeZones: "顶部紧凑显示步数与目标刻度，底部保留单行三键触控区，中部完整呈现黄铜座钟与齿轮。",
    audioMood: "温润钟表擒纵滴答、咬齿低频警示与黄铜座钟整点报时和弦",
    audioEventCues: ["发条齿轮步进", "擒纵卡死蜂鸣", "撤回步进复位", "座钟修好报时"],
    experienceProbe: BRASS_CLOCK_PROBE,
    regressionProbes: [BRASS_CLOCK_SOLVE_PROBE],
    editableDocument: buildEditableDocument({
      gearALabel: "发条驱动轮 A",
      gearBLabel: "擒纵传动轮 B",
      lockLabel: "座钟报时栓 L",
      caseLabel: "红木黄铜座钟",
      gearAColor: "#dfb156",
      gearBColor: "#c8923a",
      lockColor: "#2b9389",
      caseColor: "#462b23",
      caseAliases: ["黄铜座钟", "座钟", "钟壳", "表壳", "brass clock", "clock", "case-body"],
    }),
  }),
});

// Defense-in-depth rejection guards (in addition to whole-sentence positive consumption!)
const FORBIDDEN_NEGATION_RE =
  /不(?:要|用|使用|含|加|带|想)|别用|别加|禁止|无需|排除|\b(?:don'?t|do\s+not|without|avoid|exclude|no|never|not)\b/iu;
const FORBIDDEN_REFERENCE_RE =
  /墙上|海报|挂画|贴着|背景里|背景是|当背景|只是比喻|参考图|\b(?:poster|wallpaper|on\s+the\s+wall|background|metaphor)\b/iu;
const FORBIDDEN_ENGINE_OR_SCOPE_RE =
  /godot|phaser|\b2d\b|二维|像素|水墨|剪纸|赛博|霓虹|卡通|粘土|黏土|陶艺|暮光|港湾|小艇|浮标|送信|码头|水豚|联机|多人|对战|排行榜|开放世界|战役|卡牌|射击|弹幕|怪兽|boss|模板|二创|改编|\b(?:multiplayer|online|pvp|co-?op|levels?|stages?|chapters?|pixel|watercolor|anime|cartoon|neon|cyberpunk|clay|ceramic|noir|harbor|harbour|buoys?|boat|dock|cards?|shooter|template|remix|adapt)\b/iu;

const SUPPORTED_ART_HINT_RE =
  /^(?:tactile-clockwork-diorama|精致微缩(?:机关盒)?|黄铜(?:机械|微缩|发条)?(?:风格|画风)?|clockwork(?:\s+diorama)?|brass\s+clockwork(?:\s+style)?)$/iu;

// --- Strict Whole-Sentence Positive Bilingual Grammar (100% token consumption) ---
// Chinese: <opt-intro> <opt-3d/style> <gear-action> <preset-goal> <opt-tail>
const ZH_ENGINE_OR_3D = "(?:(?:用|使用|基于)\\s*three(?:\\.js)?\\s*)?(?:(?:three(?:\\.js)?\\s*)?(?:3d|三维)\\s*)?";
const ZH_STYLE_MOD =
  "(?:(?:精致微缩|微缩黄铜|黄铜微缩|黄铜机械|机械黄铜|黄铜发条|发条黄铜|复古黄铜|机械机关|钟表微缩|黄铜|微缩|发条|机械)(?:风格|画风|质感)?(?:的)?\\s*)?";
const ZH_INTRO =
  "(?:请\\s*)?(?:(?:帮我|我想要?|我要|想要|给我)\\s*)?(?:(?:用|使用|基于)\\s*three(?:\\.js)?\\s*)?(?:(?:做|制作|创建|开发|造|来)\\s*(?:一款|一个|个)?)?\\s*";
const ZH_GEAR_ACTION =
  "(?:旋转|转动|拨动|拧动|转)(?:耦合)?(?:黄铜|发条|机械)?齿轮(?:来|去|以|并)?\\s*";
const ZH_PUZZLE_BOX_GOAL =
  "(?:打开|开启|解开|解锁|破解)(?:一个|一座|这只|这个)?(?:微缩)?(?:黄铜|发条|机械|木质|胡桃木)?(?:机关盒|解谜盒|密码盒|发条盒)";
const ZH_BRASS_CLOCK_GOAL =
  "(?:修好|修复|修|校准|调好|重启)(?:一台|一座|这台|这座|一个)?(?:微缩)?(?:黄铜|发条|机械|复古)?(?:座钟|钟表|发条钟|机械钟|台钟)";
const ZH_TAIL =
  "(?:的)?\\s*(?:(?:three(?:\\.js)?\\s*)?(?:3d|三维)\\s*)?(?:(?:精致微缩|微缩黄铜|黄铜机械|黄铜发条|黄铜|微缩|发条|机械)(?:风格|画风|质感)?(?:的)?\\s*)?(?:(?:机关)?(?:解谜)?(?:小)?游戏)?\\s*(?:[，,；;]\\s*(?:画风|风格)[：:]\\s*(?:精致微缩|精致微缩机关盒|黄铜机械|黄铜微缩))?\\s*[。.!！]?$";

const ZH_PUZZLE_BOX_RE = new RegExp(
  `^${ZH_INTRO}${ZH_ENGINE_OR_3D}${ZH_STYLE_MOD}${ZH_GEAR_ACTION}${ZH_PUZZLE_BOX_GOAL}${ZH_TAIL}`,
  "iu",
);
const ZH_BRASS_CLOCK_RE = new RegExp(
  `^${ZH_INTRO}${ZH_ENGINE_OR_3D}${ZH_STYLE_MOD}${ZH_GEAR_ACTION}${ZH_BRASS_CLOCK_GOAL}${ZH_TAIL}`,
  "iu",
);

// English: <opt-intro> <opt-game-wrapper> <gear-action> <preset-goal> <opt-tail>
const EN_STYLE = "(?:brass\\s+clockwork|tactile\\s+clockwork(?:\\s+diorama)?|clockwork|brass|miniature)";
const EN_ENGINE = "(?:3d|three\\.js)";
const EN_WRAPPER =
  `(?:(?:please\\s+)?(?:(?:make|build|create)\\s+)?(?:(?:a|an)\\s+)?(?:${EN_ENGINE}\\s+)?(?:${EN_STYLE}(?:\\s+style)?\\s+)?(?:${EN_ENGINE}\\s+)?(?:(?:rule[- ]?)?puzzle\\s+)?(?:(?:mini[- ]?)?game\\s+)?(?:(?:using|with|in)\\s+(?:three\\.js|3d|${EN_STYLE}(?:\\s+style)?)\\s+)?(?:(?:where|in\\s+which)\\s+(?:you|the\\s+player|players)\\s+|to\\s+)?)`;
const EN_GEAR_ACTION =
  "(?:rotate|turn|spin|twist|actuate)\\s+(?:(?:a|the)\\s+)?(?:coupled\\s+)?(?:(?:brass|clockwork)\\s+)?gears?\\s+(?:to|and)\\s+";
const EN_PUZZLE_BOX_GOAL =
  "(?:open|unlock|solve)\\s+(?:(?:a|an|the)\\s+)?(?:miniature\\s+)?(?:brass\\s+|clockwork\\s+|mechanical\\s+|wooden\\s+)?puzzle\\s*box";
const EN_BRASS_CLOCK_GOAL =
  "(?:repair|fix|restore|mend)\\s+(?:(?:a|an|the)\\s+)?(?:miniature\\s+)?(?:clockwork\\s+|mechanical\\s+|antique\\s+)?(?:brass\\s+mantel\\s+clock|brass\\s+clock|mantel\\s+clock|table\\s+clock)";
const EN_TAIL =
  `(?:\\s+(?:rule[- ]?)?(?:puzzle\\s+)?(?:mini[- ]?)?game)?(?:\\s+(?:in|with|using)\\s+(?:3d|three\\.js|${EN_STYLE}(?:\\s+style)?))?\\s*[.!]?$`;

const EN_PUZZLE_BOX_RE = new RegExp(`^${EN_WRAPPER}${EN_GEAR_ACTION}${EN_PUZZLE_BOX_GOAL}${EN_TAIL}`, "iu");
const EN_BRASS_CLOCK_RE = new RegExp(`^${EN_WRAPPER}${EN_GEAR_ACTION}${EN_BRASS_CLOCK_GOAL}${EN_TAIL}`, "iu");

const ZH_CLOCK_GOAL_NOUN_PREFILTER_RE = /座钟|钟表|发条钟|机械钟|台钟/;
const EN_CLOCKWORK_GEAR_PREFILTER_RE = /gear/i;
const EN_CLOCKWORK_BOX_PREFILTER_RE = /box/i;
const EN_CLOCKWORK_CLOCK_PREFILTER_RE = /clock/i;

function normalizeBriefWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Strict whole-sentence bilingual positive grammar for the two offline clockwork rule-puzzle pilot presets.
 * Fails closed on any unrecognized tokens, negations, background mentions, wrong engine, extra scope,
 * template adaptation, or unsupported art style.
 */
export function matchLocalRulePuzzleGrammar(
  input: LocalRulePuzzleGrammarInput,
): LocalRulePuzzleGrammarMatch | null {
  const rawPrompt = input.prompt;
  const trimmed = rawPrompt.trim();
  if (!trimmed || trimmed.length > LOCAL_RULE_PUZZLE_MAX_PROMPT_CHARS) {
    return null;
  }

  if (input.engineId && input.engineId !== "three-3d") {
    return null;
  }

  if (input.preferredArtRecipeFamily && input.preferredArtRecipeFamily !== LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY) {
    return null;
  }

  // Fast mathematically-necessary literal prefilter: every valid match requires
  // ("齿轮" followed by "盒" or a clock noun) for ZH or ("gear" + ("box"|"clock")) for EN.
  const zhGearIdx = trimmed.indexOf("齿轮");
  const afterZhGear = zhGearIdx >= 0 ? trimmed.slice(zhGearIdx + 2) : "";
  const hasZhBox = afterZhGear.includes("盒");
  const hasZhClock = afterZhGear.length > 0 && ZH_CLOCK_GOAL_NOUN_PREFILTER_RE.test(afterZhGear);
  const hasEnGear = EN_CLOCKWORK_GEAR_PREFILTER_RE.test(trimmed);
  const hasEnBox = hasEnGear && EN_CLOCKWORK_BOX_PREFILTER_RE.test(trimmed);
  const hasEnClock = hasEnGear && EN_CLOCKWORK_CLOCK_PREFILTER_RE.test(trimmed);
  if (!hasZhBox && !hasZhClock && !hasEnBox && !hasEnClock) {
    return null;
  }

  const hint = input.artDirectionHint?.trim();
  if (hint && !SUPPORTED_ART_HINT_RE.test(hint)) {
    return null;
  }

  // Parse the recognized style picker suffix via the canonical protocol parser first.
  const preference = readArtRecipePromptPreference(trimmed);
  if (preference && preference.family !== LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY) {
    return null;
  }
  const strippedBrief = normalizeBriefWhitespace(preference ? preference.brief : trimmed);
  if (!strippedBrief) {
    return null;
  }

  // Defense-in-depth rejection checks (grammar also rejects unconsumed text).
  if (
    FORBIDDEN_NEGATION_RE.test(strippedBrief) ||
    FORBIDDEN_REFERENCE_RE.test(strippedBrief) ||
    FORBIDDEN_ENGINE_OR_SCOPE_RE.test(strippedBrief)
  ) {
    return null;
  }

  let matched: { readonly preset: LocalRulePuzzlePresetSpec; readonly language: "zh" | "en" } | null = null;
  if (hasZhBox && ZH_PUZZLE_BOX_RE.test(strippedBrief)) {
    matched = { preset: LOCAL_RULE_PUZZLE_PRESETS["puzzle-box"], language: "zh" };
  } else if (hasZhClock && ZH_BRASS_CLOCK_RE.test(strippedBrief)) {
    matched = { preset: LOCAL_RULE_PUZZLE_PRESETS["brass-clock"], language: "zh" };
  } else if (hasEnBox && EN_PUZZLE_BOX_RE.test(strippedBrief)) {
    matched = { preset: LOCAL_RULE_PUZZLE_PRESETS["puzzle-box"], language: "en" };
  } else if (hasEnClock && EN_BRASS_CLOCK_RE.test(strippedBrief)) {
    matched = { preset: LOCAL_RULE_PUZZLE_PRESETS["brass-clock"], language: "en" };
  }

  if (!matched) {
    return null;
  }

  // Reject any explicit template adaptation before approving local pilot presets.
  if (resolvePromptStart(strippedBrief).skeletonId !== "blank") {
    return null;
  }

  return {
    preset: matched.preset,
    language: matched.language,
    strippedBrief,
    rawPrompt,
    explicitArtRecipeFamily: LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY,
  };
}

/**
 * Verifies that BOTH the strict whole-sentence grammar AND the resulting FastFirstPlayablePlan
 * satisfy every single local-playable invariant (shared between planning and project creation).
 */
export function verifyLocalRulePuzzlePlanEligibility(
  grammarMatch: LocalRulePuzzleGrammarMatch | null,
  plan: LocalRulePuzzlePlanEligibilityView,
): ClockworkLocalPlayablePlanMetadata | null {
  if (!grammarMatch) return null;
  if (plan.engineId !== "three-3d" || plan.dimension !== "3d") return null;
  if (plan.creationLane !== "capability_composition") return null;
  if (
    plan.matchedCapabilityPacks.length !== 1 ||
    plan.matchedCapabilityPacks[0] !== "rule-puzzle-mechanics"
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
  if (plan.artRecipeFamily !== LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY) {
    return null;
  }

  const title =
    grammarMatch.language === "en"
      ? grammarMatch.preset.defaultTitleEn
      : grammarMatch.preset.defaultTitleZh;

  return ClockworkLocalPlayablePlanMetadataSchema.parse({
    eligible: true,
    engineId: "three-3d",
    skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
    presetId: grammarMatch.preset.presetId,
    artRecipeFamily: LOCAL_RULE_PUZZLE_ART_RECIPE_FAMILY,
    title,
  });
}

/**
 * Clockwork-scoped scaffold hook: stamps the active preset ID into `src/board.ts`
 * inside the private `.pressmake/.scaffold-tmp` directory prior to exclusive promotion.
 */
export async function applyClockworkBoardScaffoldHook(
  scaffoldTmp: string,
  preset: LocalRulePuzzlePresetSpec,
): Promise<void> {
  const boardPath = path.join(scaffoldTmp, "src/board.ts");
  const boardSource = await readFile(boardPath, "utf8");
  const presetMarker = 'export const ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = "puzzle-box";';
  if (!boardSource.includes(presetMarker)) {
    throw new Error(`Template "${LOCAL_RULE_PUZZLE_SKELETON_ID}" missing ACTIVE_CLOCKWORK_PRESET_ID marker`);
  }
  await writeFile(
    boardPath,
    boardSource.replace(
      presetMarker,
      `export const ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = ${JSON.stringify(preset.presetId)};`,
    ),
    "utf8",
  );
}
