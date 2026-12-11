import { resolveLookSpecForPrompt, type LookPresetId } from "./look-spec.js";

export type StudioEngineId = "phaser-2d" | "three-3d" | "godot-4";

export type ArchetypeId =
  | "slope-glide-3d"
  | "ocean-skiff-3d"
  | "street-racer-3d"
  | "sky-flight-3d"
  | "cozy-ferry-3d"
  | "arena-defense-3d"
  | "sailing-race-2d"
  | "topdown-roguelike-2d"
  | "platformer-3c-2d"
  | "vertical-runner-9x16"
  | "cozy-sandbox-2d"
  | "godot-action-2d"
  | "godot-puzzle-3d"
  | "godot-forward-plus-3d"
  | "custom-3d-runtime"
  | "custom-2d-runtime";

export interface CanonicalTemplateSpec {
  readonly skeletonId: string;
  readonly engineId: StudioEngineId;
  readonly archetypeId: ArchetypeId;
  readonly name: string;
  readonly nameZh: string;
  readonly genre: string;
  readonly genreEn?: string;
  readonly aspect: "16:9" | "9:16";
  readonly tagline: string;
  readonly taglineEn?: string;
  readonly defaultSceneId: string;
  readonly coverImage?: string;
  readonly palette: readonly [string, string, string];
  readonly highlights: readonly string[];
  readonly starterPromptRecipes: readonly string[];
  readonly runtimePackages: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly coreVerbs: readonly string[];
  readonly cameraStyle: string;
  readonly requiresSurfaceTrails?: boolean;
  readonly requiresAnimatedRig?: boolean;
  readonly minimumGodotVersion?: string;
}

/**
 * Single authoritative catalog consumed by BOTH Studio Host (`engine-catalog.ts`)
 * and Quiet Workbench (`template-catalog.ts`), plus the One-Sentence Prompt Router
 * and Agent Skill Injector. Zero catalog drift across packages.
 */
export const CANONICAL_TEMPLATE_CATALOG: readonly CanonicalTemplateSpec[] = [
  {
    skeletonId: "pixel-dash",
    engineId: "phaser-2d",
    archetypeId: "platformer-3c-2d",
    name: "Pixel Dash",
    nameZh: "像素跃迁",
    genre: "横版跳跃",
    genreEn: "Side-Scrolling Platformer",
    aspect: "16:9",
    tagline: "土狼时间 + 跳跃缓冲 + 空中冲刺的 3C 手感横版跑酷平台",
    taglineEn: "Crisp 3C rooftop platformer with coyote time, jump buffering, and mid-air dash.",
    defaultSceneId: "rooftop-run",
    palette: ["#1E1B4B", "#34D399", "#FBBF24"],
    highlights: ["土狼时间 & 输入缓冲", "空中冲刺穿障", "屋顶霓虹视差"],
    starterPromptRecipes: [
      "加入二段跳残影与踩踏弹跳弹簧垫，让屋顶连跳更流畅",
      "增加可收集的隐藏金色星币路线，并加入实时速通计时器与 S 级评价",
      "把视觉主题改成赛博雨夜像素都市，加入雨滴粒子和霓虹招牌",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "platformer-3c", "sprite-2d-pipeline", "game-playtest-qa"],
    coreVerbs: ["run", "jump", "air-dash", "platform"],
    cameraStyle: "side-scrolling parallax",
  },
  {
    skeletonId: "gate-rush",
    engineId: "phaser-2d",
    archetypeId: "vertical-runner-9x16",
    name: "Gatefront Legion",
    nameZh: "星门战团",
    genre: "9:16 战团战役",
    genreEn: "9:16 Legion Campaign",
    aspect: "9:16",
    tagline: "3 关战役 · 射击养门进化武器 · 3 大战术技能与过关战地构筑，率领瓷甲战团决战黑曜巨神",
    taglineEn: "3-stage 9:16 campaign with charge-shooting multiplier gates, 4-tier weapon evolution, tactical skills, and boss clashes.",
    defaultSceneId: "gate-highway",
    palette: ["#0F172A", "#38BDF8", "#F5B95B"],
    highlights: ["3 关战役 · 多阶段机制 Boss", "射击养门 · 4 阶武器进化", "3 槽战术技能 · 战地三选一"],
    starterPromptRecipes: [
      "新增第 4 关「星穹圣殿」与双子巨像 Boss，加入电浆迫击炮支援技能",
      "为战地强化池新增「纳米修复」与「激光折射」词条，提升高难战役构筑深度",
      "把视觉主题改成极昼浮空雪峰天桥，加入暴风雪粒子与寒冰星门特效",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "playable-ad-9x16", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["swipe", "shoot-charge", "tactical-skills", "boss-clash"],
    cameraStyle: "9:16 vertical runner",
  },
  {
    skeletonId: "reedlight-post",
    engineId: "three-3d",
    archetypeId: "cozy-ferry-3d",
    name: "Reedlight Post",
    nameZh: "苇灯邮航",
    genre: "3D 休闲摆渡",
    genreEn: "Cozy River Ferry",
    aspect: "16:9",
    tagline: "划船接上八只水豚，稳住摇晃的堆叠，把它们送到上游邮站",
    taglineEn: "Row eight balancing capybaras upriver to the reedlight mail post.",
    defaultSceneId: "main",
    coverImage: "./media/tpl-reedlight-post.webp",
    palette: ["#246F98", "#49A9C5", "#DBC49A"],
    highlights: ["水豚惯性堆叠与落水救援", "浅滩折射、倒影与柔光焦散", "键盘与触屏划船"],
    starterPromptRecipes: [
      "在上游加一条浅水支流，布置新的接客浮台和一段需要慢划的弯道",
      "增加黄昏场景，让码头灯笼点亮，并在水面留下暖色倒影",
      "为水豚设计不同的性格和重量，让接客顺序影响堆叠与转弯",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "game-playtest-qa"],
    coreVerbs: ["row", "balance", "pickup", "deliver"],
    cameraStyle: "3rd-person river follow",
  },
  {
    skeletonId: "alpine-drift",
    engineId: "three-3d",
    archetypeId: "slope-glide-3d",
    name: "Alpine Drift",
    nameZh: "极雪御行",
    genre: "3D 雪山滑雪动作",
    genreEn: "Alpine Ski Action",
    aspect: "16:9",
    tagline: "驾驭六位原创滑手与专属载具，在环形山谷滑过整片草甸、融雪河与粉雪脊",
    taglineEn: "Carve meadows, meltwater creeks, and powder ridges with six original riders and signature boards.",
    defaultSceneId: "alpine-ridge",
    coverImage: "./media/tpl-alpine-drift.webp",
    palette: ["#E8F4FF", "#668631", "#DDA469"],
    highlights: ["六位原创 3D 滑手与专属载具", "整片草甸、雪脊与沙坡自由走线", "喷气飞跃与空中特技"],
    starterPromptRecipes: [
      "加入雪崩追逐与连续跳台空翻加分机制，落地连击越高喷气充能越快",
      "新增极光夜滑天气模式，让雪面反射角色能量光晕并点亮沿途雪岭灯塔",
      "加入计时竞速幽灵回放与第 7 位原创机甲滑手，自定义他的专属浮空坐骑与特效",
    ],
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["carve", "ski", "jetpack", "air-trick"],
    cameraStyle: "3rd-person speed chase",
    requiresSurfaceTrails: true,
    requiresAnimatedRig: true,
  },
  {
    skeletonId: "toy-warehouse-night-race",
    engineId: "three-3d",
    archetypeId: "street-racer-3d",
    name: "Toy Warehouse Night Race",
    nameZh: "玩具仓库夜赛",
    genre: "3D 卡丁车漂移竞速",
    genreEn: "Kart Drift Racing",
    aspect: "16:9",
    tagline: "在夜间玩具仓库挑战三辆对手车，出弯漂移加速，一圈定胜负",
    taglineEn: "Challenge three rival karts inside an after-hours toy warehouse with drift boosts and tight corners.",
    defaultSceneId: "main",
    coverImage: "./media/tpl-toy-warehouse-night-race.webp",
    palette: ["#192536", "#FFCC58", "#62EFCE"],
    highlights: ["可换车身与车手", "漂移蓄力、加速带与完赛排名", "键盘与触屏竞速"],
    starterPromptRecipes: [
      "把玩具仓库改成热带海岛赛道，保持漂移手感、检查点和真实排名",
      "为不同级别的车手调难度，增加新手驾驶提示和漂移训练",
      "换成新的原创车身与车手，保留四轮转向、座位挂点和追尾可见性",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "game-playtest-qa"],
    coreVerbs: ["steer", "accelerate", "drift", "boost"],
    cameraStyle: "3rd-person kart chase",
    requiresSurfaceTrails: true,
  },
  {
    skeletonId: "unbound-nightline",
    engineId: "three-3d",
    archetypeId: "custom-3d-runtime",
    name: "Unbound Nightline",
    nameZh: "霓虹雨夜",
    genre: "街头竞速 · 闭合赛道",
    genreEn: "Street Racing · Closed Circuit",
    aspect: "16:9",
    tagline: "在霓虹雨夜闭合街道赛道与三辆对手超跑同场竞速，漂移蓄氮气、喷射超车冲线夺冠",
    taglineEn: "Drift through rain-slick neon streets, build nitro, and outrace three rivals on a closed circuit.",
    defaultSceneId: "nightline",
    coverImage: "./media/tpl-unbound-nightline.webp",
    palette: ["#121B2D", "#FA3188", "#C8FF2E"],
    highlights: ["2.2km 闭合霓虹赛道", "四车同场漂移竞速", "湿路镜面反射", "漫画氮气光翼"],
    starterPromptRecipes: [
      "把赛道夜景改为午夜霓虹暴雨氛围，加大雨丝密度和湿路水花反光，保留四车竞速与漂移蓄氮气",
      "把对手车速度再拉快一档并增加一条隧道捷径岔路，保持湿路倒影和漫画光翼特效",
      "增加夜晚警察追缉警灯闪烁氛围和更多加速垫，保留两圈冲线排名与小地图",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["steer", "accelerate", "drift", "boost"],
    cameraStyle: "third-person street racing chase",
  },
  {
    skeletonId: "lantern-hopper",
    engineId: "godot-4",
    archetypeId: "godot-action-2d",
    name: "Lantern Hopper",
    nameZh: "灯笼跳跃",
    genre: "Godot 4 动作",
    genreEn: "Godot 4 Action",
    aspect: "16:9",
    tagline: "原生 Godot 4.3+ GDScript 示例，支持本地 Godot 编辑器双向协作",
    taglineEn: "Native Godot 4.3+ GDScript sample with two-way local Godot editor workflow.",
    defaultSceneId: "lantern-main",
    palette: ["#1E1B4B", "#F59E0B", "#EC4899"],
    highlights: ["纯 GDScript 原生工程", "17 MB 精简 Web 导出", "无缝切本地 Godot 编辑"],
    starterPromptRecipes: [
      "给灯笼主角增加跳跃蓄力缩放动画与落地萤火虫粒子特效",
      "新增移动浮木平台与高分连跳奖励机制",
      "加入夜空渐变背景与收集灯笼时的清脆风铃音阶递增",
    ],
    runtimePackages: ["godot-4"],
    recommendedSkills: ["game-studio", "godot-4-creator", "platformer-3c", "sprite-2d-pipeline", "game-playtest-qa"],
    coreVerbs: ["hop", "charge-jump", "collect"],
    cameraStyle: "2D follow",
  },
  {
    skeletonId: "puzzle-room-3d",
    engineId: "godot-4",
    archetypeId: "godot-puzzle-3d",
    name: "Puzzle Room 3D",
    nameZh: "符文密室 3D",
    genre: "Godot 4 3D解谜",
    genreEn: "Godot 4 3D Puzzle",
    aspect: "16:9",
    tagline: "Godot 4.3+ Compatibility 等距 3D 推箱解谜，点击拖拽或键盘推石激活符文压力板唤醒水晶",
    taglineEn: "Isometric 3D block-pushing puzzle in Godot 4.3+ Compatibility renderer.",
    defaultSceneId: "puzzle-room-main",
    palette: ["#182236", "#38BDF8", "#FBBF24"],
    highlights: ["GL Compatibility 3D 渲染", "免虚拟摇杆直触拖拽", "镜头缩放与符文辉光调参"],
    starterPromptRecipes: [
      "新增第 2 间双层升降机关密室与激光折射棱镜，并加入通关步数星级评价",
      "给推动符文石箱加上石屑扬尘粒子、压板激光连线与清脆水晶共振音效",
      "加入撤销上一步（Z 键）按钮与 3D 视角旋转微调，让解谜观察更顺手",
    ],
    runtimePackages: ["godot-4"],
    recommendedSkills: ["game-studio", "godot-4-creator", "3d-asset-pipeline", "game-playtest-qa"],
    coreVerbs: ["push", "activate", "solve"],
    cameraStyle: "isometric 3D room",
  },
  {
    skeletonId: "forward-plus-3d",
    engineId: "godot-4",
    archetypeId: "godot-forward-plus-3d",
    name: "Forward+ High-Craft 3D",
    nameZh: "霓虹夜行 3D",
    genre: "Godot 4 3D 驾驶",
    genreEn: "Godot 4 3D Driving",
    aspect: "16:9",
    tagline: "Godot 4.7+ 雨夜驾驶，原生 Forward+ 渲染和 WebGL2 试玩",
    taglineEn: "Rainy-night driving in Godot 4.7+ with native Forward+ rendering and WebGL2 play.",
    defaultSceneId: "forward-plus-main",
    minimumGodotVersion: "4.7",
    palette: ["#081120", "#38BDF8", "#F59E0B"],
    highlights: ["雨夜与金色海岸光照", "氮气加速与追车镜头", "原生 Forward+ 截帧"],
    starterPromptRecipes: [
      "给雨夜高速路加入弯道与计时赛",
      "为氮气超车加入路段计时和奖励",
      "加一段由霓虹灯标记的沿海捷径",
    ],
    runtimePackages: ["godot-4"],
    recommendedSkills: ["game-studio", "godot-4-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["steer", "drift", "boost"],
    cameraStyle: "chase camera",
  },
] as const;

export interface PromptRouteDecision {
  readonly archetypeId: ArchetypeId;
  readonly engineId: StudioEngineId;
  readonly skeletonId: string;
  readonly lookPreset?: LookPresetId;
  readonly confidence: number;
  readonly matchedCues: readonly string[];
  readonly runtimePackages: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly directorHint: string;
}

interface RouteRule {
  readonly skeletonId: string;
  readonly patterns: readonly RegExp[];
  readonly bonusPatterns?: readonly RegExp[];
  readonly directorHint: string;
}

const THREE_RUNTIME_ROUTES = {
  "street-racer-3d": {
    archetypeId: "street-racer-3d",
    requiresAnimatedRig: false,
    requiresSurfaceTrails: true,
    directorHint:
      "For driving, consider SplineRoadTrack and ArcadeCarController from @pressmake/three-runtime. Choose camera, road surface, vehicle type, rivals and feedback from the creator’s request.",
  },
  "ocean-skiff-3d": {
    archetypeId: "ocean-skiff-3d",
    requiresAnimatedRig: true,
    requiresSurfaceTrails: true,
    directorHint:
      "For watercraft, consider OceanWaveField, HydrofoilSkiffController, createOceanSurface and createRibbonWakeSystem from @pressmake/three-runtime. Design the environment, craft and objectives for this brief.",
  },
} as const;

export function findThreeRuntimeArchetype(archetypeId?: string) {
  if (archetypeId === "street-racer-3d" || archetypeId === "ocean-skiff-3d") return THREE_RUNTIME_ROUTES[archetypeId];
  return undefined;
}

function makeRuntimeRoute(
  archetype: NonNullable<ReturnType<typeof findThreeRuntimeArchetype>>,
  matchedCues: string[],
  confidence: number,
  lookPreset?: LookPresetId,
): PromptRouteDecision {
  return {
    archetypeId: archetype.archetypeId,
    engineId: "three-3d",
    skeletonId: "blank",
    ...(lookPreset ? { lookPreset } : {}),
    confidence,
    matchedCues,
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: withUniversalUiSkill([
      "game-studio",
      "three-3d-creator",
      "3d-asset-pipeline",
      "visual-juice-vfx",
      "game-playtest-qa",
    ]),
    directorHint: archetype.directorHint,
  };
}

const PROMPT_ROUTE_RULES: readonly RouteRule[] = [
  {
    skeletonId: "alpine-drift",
    patterns: [/滑雪|雪场计时赛|雪山速降|粉雪|单板|速降|雪岭|\bsnowboard(?:ing|s)?\b|\bski(?:ing|s)?\b|\balpine\b|\bdownhill\b/i],
    bonusPatterns: [/喷气|英雄|切换|\b3d\b|\bwebgpu\b/i],
    directorHint:
      "Use Alpine Drift's high-speed carving and jetpack archetype. Keep terrain transitions, tuning sliders, and live telemetry.",
  },
  {
    skeletonId: "reedlight-post",
    patterns: [/划船|摆渡|漂流|船夫|灯笼.*船|\bferry\b|\bcapybara\b|\briver.*boat\b|\bcanoe\b/i],
    bonusPatterns: [/治愈|堆叠|水面|\b3d\b|邮站/i],
    directorHint:
      "Use the 3D river-ferry & inertia-stacking archetype with stylized water reflections and warm lighting.",
  },
  {
    skeletonId: "puzzle-room-3d",
    patterns: [/密室.*解谜|\b3d.*推箱|推箱子.*3d\b|符文.*密室|\bsokoban.*3d\b|\bpuzzle.*room\b/i],
    directorHint: "Use the Godot 4 3D isometric puzzle room archetype.",
  },
  {
    skeletonId: "lantern-hopper",
    patterns: [/平台跳跃|横版跳跃|灯笼.*跳跃|\bplatformer\b/i],
    directorHint: "Use the native Godot 4 2D action platformer archetype.",
  },
  {
    skeletonId: "gate-rush",
    patterns: [/星门战团|星门.*战团|试玩广告|买量|算术门|军团.*跑酷|单指.*滑动|\bgatefront\s*legion\b|\bplayable\s*ad\b|\bgate\s*rush\b|\bcrowd\s*runner\b/i],
    directorHint: "Use the 9:16 Gatefront Legion campaign runner archetype with shoot-to-charge gates, 3 tactical skills, and post-boss field upgrades.",
  },
  {
    skeletonId: "pixel-dash",
    patterns: [/横版|平台跳跃|像素.*跑酷|跑酷|跳跃.*冲刺|\bplatformer\b|\bside[ -]?scroll(?:er|ing)?\b|\bpixel.*dash\b|\brooftop\b/i],
    directorHint: "Use the 2D 3C platformer archetype with coyote time, jump buffering, and air dash.",
  },
];

const ROUTING_BACKGROUND_REF_RE =
  /(?:墙上|海报|挂画|贴着|背景里|类似.*但不是|只是比喻|\b(?:poster|wallpaper|on the wall|metaphor)\b)/iu;

const NEGATED_ENGINE_OR_DIM_CUE_RE =
  /(?:不要|不用|不是|别用|别做|无需|不需|不想要|非)\s*(?:做?成?|用)?\s*(?:2d|3d|二维|三维|立体|phaser(?:\s*2d)?|three(?:\.?js)?(?:\s*3d)?|godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?)|\b(?:not|no|without|avoid|instead\s+of|rather\s+than|don't\s+use|do\s+not\s+use|never\s+use)\s+(?:a\s+|an\s+|in\s+)?(?:2d|3d|phaser(?:\s*2d)?|three(?:\.?js)?(?:\s*3d)?|godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?)\b/giu;

const NEGATED_3D_CUE_RE =
  /(?:不要|不用|不是|别用|别做|无需|不需|不想要|非)\s*(?:做?成?|用)?\s*(?:3d|三维|立体)|\b(?:not|no|without|avoid|instead\s+of|rather\s+than)\s+(?:a\s+|an\s+|in\s+)?3d\b/iu;

const EXPLICIT_GODOT_ENGINE_RE = /\bgodot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?\b|\bgdscript\b/iu;
const EXPLICIT_PHASER_ENGINE_RE = /\bphaser(?:\s*2d)?\b/iu;
const EXPLICIT_THREE_ENGINE_RE =
  /\bthree\.js\b|\bthreejs\b|\bthree-3d\b|\bwebgpu\b|(?:使用|用|选用|基于|引擎\s*[:：])\s*three\b|\b(?:use|using|build\s+(?:it\s+)?(?:with|in))\s+three\b(?:\s*3d\b|\s*engine\b|$)/iu;

export const EXPLICIT_2D_DIMENSION_RE = /\b(?:godot4?\s*)?2d\b|二维/iu;
export const EXPLICIT_3D_DIMENSION_RE = /\b(?:godot4?\s*)?3d\b|三维|立体/iu;

/**
 * Style, perspective, and classic 2D gameplay cues that strongly imply 2D (`phaser-2d`)
 * whenever the creator did not explicitly ask for 3D or another engine.
 */
export const IMPLICIT_2D_STYLE_OR_GENRE_RE =
  /像素|横版|竖屏|俯视|侧视|平面(?:游戏|视角|风格|卡通|插画|矢量)|版画|水墨|剪纸|绘本|图像小说|视觉小说|文字冒险|互动小说|书信|账簿|账册|平台跳跃|横版跳跃|肉鸽|卡牌|牌组构筑|构筑卡牌|吸血鬼幸存者|幸存者割草|弹幕|清版动作|银河恶魔城|俄罗斯方块|贪吃蛇|推箱子|消消乐|三消|连连看|扫雷|拼图|数独|华容道|合成大西瓜|棋盘|战棋|象棋|围棋|五子棋|跳棋|井字棋|国际象棋|飞行棋|桌游|大富翁|纸牌|扑克|麻将|斗地主|打砖块|弹球|接水果|找茬|塔防|放置挂机|点击放置|下落式音游|试玩广告|星门战团|\b2048\b|\bpixel(?:[ -]art)?\b|\bside[ -]?scroll(?:er|ing)?\b|\btop[ -]?down\b|\bvisual\s+novels?\b|\btext\s+adventures?\b|\binteractive\s+fiction\b|\bwatercolor\b|\bpaper[- ]cut\b|\bwoodblock\b|\bplatformer\b|\bmetroidvania\b|\broguelike\b|\broguelite\b|\bdeck[- ]?builder\b|\bcard\s+(?:games?|battlers?|roguelikes?)\b|\bbullet\s*(?:heaven|hell)\b|\bvampire\s+survivors?\b|\bsurvivors?[- ]like\b|\bshmup\b|\btetris\b|\bsnake\s+game\b|\bsokoban\b|\bmatch[- ]?3\b|\bminesweeper\b|\bjigsaw\b|\bsudoku\b|\bchess\b|\bcheckers\b|\bboard\s+games?\b|\btabletop\b|\btic[- ]?tac[- ]?toe\b|\bbreakout\b|\barkanoid\b|\bpong\b|\bpinball\b|\bsolitaire\b|\bmahjong\b|\btower\s+defense\b|\bidle\s+(?:clicker|games?)\b|\bclicker\b|\bplayable\s+ad\b|\bgatefront\s+legion\b/iu;

/** Car-soccer & vehicular arena combat cues (3D arena, never closed-circuit road track). */
const VEHICLE_ARENA_3D_RE =
  /火箭联盟|车球|汽车足球|赛车足球|战车足球|足球赛车|撞车大赛|碰碰车(?:竞技场|大赛|对战)|载具(?:对战|竞技|格斗|战斗)|战车对战|坦克对战|坦克世界|装甲车对战|(?:汽车|赛车|载具|竞速)竞技场|\brocket\s+league\b|\bcar\s+(?:soccer|football)\b|\bsoccer\s+cars?\b|\bvehic(?:le|ular)\s+(?:combat|arena|battle|soccer)\b|\bdemolition\s+derby\b|\bbumper\s+cars?\s+arena\b|\btank\s+(?:battle|arena|combat)\b|\bworld\s+of\s+tanks\b|\bbattle\s+cars?\b|\barena\s+(?:racer|racing|soccer|derby|combat)\b/iu;

/**
 * Authoritative bilingual natural-3D genre, perspective, and iconic 3D IP cues shared by BOTH
 * `routePromptToArchetype` (`@pressmake/protocol`) and `planFastFirstPlayable` (`@pressmake/studio-host`).
 */
export const NATURAL_3D_CUE_PATTERNS: readonly RegExp[] = [
  // Camera / 3D perspective
  /第一人称|第三人称|追尾视角|越肩视角|驾驶舱视角|环绕视角|\b(?:first|third|1st|3rd)[- ]person\b|\bover[- ]the[- ]shoulder\b|\bchase\s*cam(?:era)?\b|\bcockpit\s*view\b|\bfree[- ]cam\b/iu,
  // Car soccer & vehicular arena combat
  VEHICLE_ARENA_3D_RE,
  // Racing, driving, extreme snow/skate, and watercraft
  /滑雪|滑沙|滑翔|单板|雪山速降|速降|翼装飞行|极限滑板|滑板公园|赛车|飙车|超跑|极品飞车|跑跑卡丁车|马里奥赛车|卡丁车|卡丁|极限竞速|地平线.*(?:赛车|竞速)|方程式赛车|拉力赛|越野(?:车|赛|竞速|驾驶)?|漂移|摩托车|机车竞速|摩托竞速|竞速|计时赛|公路赛|街头赛|驾驶模拟|模拟驾驶|卡车模拟|公交模拟|水翼(?:艇|竞速)?|快艇|摩托艇|赛艇|皮划艇|冲浪|划船|摆渡|小艇|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\b|\bneed\s+for\s+speed\b|\bforza\b|\bgran\s+turismo\b|\bformula\s*1\b|\b(?:street|drift|car|circuit|rally|arcade|off[- ]?road|moto|motorcycle|bike|boat|jet[- ]?ski|speed[- ]?boat)\s*rac(?:e[rs]?|ing)\b|\brace\s*cars?\b|\bdrifting\b|\bdrift\s+(?:game|challenge|king|arena)\b|\boff[- ]?road\s+(?:driving|truck|jeep|sim(?:ulator)?)\b|\bmotorcycle\b|\bmotocross\b|\bsuperbike\b|\bdriving\s+sim(?:ulator)?\b|\btruck\s+sim(?:ulator)?\b|\bsnowboard(?:ing|s)?\b|\bski(?:ing|s)?\b|\bdownhill\b|\bskateboard(?:ing)?\s+(?:park|sim|game)\b|\bhydrofoils?\b|\bspeedboats?\b|\bjet[- ]?skis?\b|\bpowerboats?\b|\bocean\s+surf(?:ing)?\b/iu,
  // Ball sports & stadium / arena venues
  /足球|篮球|网球|羽毛球|乒乓球|排球|棒球|橄榄球|冰球|高尔夫|保龄球|台球|桌球|斯诺克|点球大战|街头篮球|球场|体育场|体育馆|竞技场|角斗场|\bsoccer\b|\bfootball\b|\bbasketball\b|\btennis\b|\bbadminton\b|\bping[- ]?pong\b|\btable\s+tennis\b|\bvolleyball\b|\bbaseball\b|\brugby\b|\bhockey\b|\bgolf\b|\bbowling\b|\bbilliards?\b|\bsnooker\b|\bpool\s+(?:table|hall|game|cue)\b|\bstadium\b|\bballpark\b|\bsports?\s+arena\b|\bcolosseum\b|\bgladiator\s+arena\b|\bfifa\b|\bnba\b/iu,
  // Shooters (FPS/TPS/Battle Royale), mecha, flight & air/space combat
  /吃鸡|大逃杀|绝地求生|和平精英|第一人称射击|第三人称射击|战术射击|英雄射击|枪战|狙击手|狙击精英|反恐精英|穿越火线|守望先锋|无畏契约|使命召唤|彩虹六号|逃离塔科夫|暗区突围|三角洲行动|喷射战士|斯普拉遁|堡垒之夜|机甲|高达|装甲核心|泰坦陨落|空战|飞行模拟|模拟飞行|飞行(?:游戏|竞速|特技|驾驶)|战斗机|战机空战|太空战机|星际战机|太空狗斗|无人机竞速|穿越机|直升机|开飞机|驾驶飞机|皇牌空战|战争雷霆|\bfps\b|\btps\b|\bfirst[- ]person\s+shoot(?:er|ing)\b|\bthird[- ]person\s+shoot(?:er|ing)\b|\btactical\s+shoot(?:er|ing)\b|\bhero\s+shoot(?:er|ing)\b|\bbattle\s+royale\b|\bpubg\b|\bfortnite\b|\bapex\s+legends\b|\bvalorant\b|\boverwatch\b|\bcounter[- ]?strike\b|\bcs2\b|\bcsgo\b|\bcall\s+of\s+duty\b|\bdoom\b|\bhalo\b|\bquake\b|\bsplatoon\b|\bsniper\s+(?:game|sim(?:ulator)?|elite|mission|shooter)\b|\bextraction\s+shooter\b|\bmecha?\b|\bgundam\b|\barmored\s+core\b|\btitanfall\b|\bdogfight(?:ing|s)?\b|\bair\s+combat\b|\baerial\s+combat\b|\bflight\s+sim(?:ulator|ulation)?\b|\bfighter\s+jet\b|\bspace\s+(?:fighter|combat|dogfight|sim(?:ulator)?)\b|\bstarfighter\b|\bdrone\s+rac(?:e[rs]?|ing)\b|\bfpv\s+drone\b|\bace\s+combat\b|\bhelicopter\s+(?:sim(?:ulator)?|combat|flight)\b/iu,
  // 3D runners, MOBA, action RPG / soulslike, open-world & voxel sandbox IPs
  /地铁跑酷|神庙逃亡|镜之边缘|糖豆人|蛋仔派对|人类一败涂地|猛兽派对|动物派对|王者荣耀|英雄联盟|刀塔|原神|鸣潮|塞尔达|旷野之息|王国之泪|黑神话|艾尔登法环|黑暗之魂|黑魂|只狼|魂类|类魂|怪物猎人|鬼泣|战神|刺客信条|侠盗猎车|赛博朋克\s*2077|荒野大镖客|开放世界|沙盒建造|方块建造|体素(?:世界|沙盒|建造|竞技场)|我的世界|迷你世界|罗布乐思|乐高世界|生存建造|无人深空|深海迷航|幻兽帕鲁|太空工程师|城市天际线|\bsubway\s+surfers?\b|\btemple\s+run\b|\bmirror'?s\s+edge\b|\bfall\s+guys\b|\bhuman\s+fall\s+flat\b|\bparty\s+animals\b|\bgang\s+beasts\b|\bmoba\b|\bleague\s+of\s+legends\b|\bdota\s*2?\b|\bhonor\s+of\s+kings\b|\barena\s+of\s+valor\b|\bgenshin(?:\s+impact)?\b|\bzelda\b|\bsouls[- ]?like\b|\bdark\s+souls\b|\belden\s+ring\b|\bsekiro\b|\bmonster\s+hunter\b|\bcyberpunk\s*2077\b|\bopen[- ]world\b|\bminecraft\b|\broblox\b|\bvoxel\s+(?:sandbox|world|builder|craft(?:ing)?|arena|game)\b|\bsandbox\s+(?:builder|building|survival|world)\b|\bsubnautica\b|\bpalworld\b|\bgta\b|\bgrand\s+theft\s+auto\b|\bcities\s+skylines\b/iu,
  // Tactile 3D craft & miniature diorama genres (parity with FastFirstPlayableDirector)
  /座钟|陶轮|陶艺|黏土|粘土|金缮|高架|屋顶.*送信|月面|星轨|折纸.*小岛|机关盒|\bpottery\b|\bclay\s+wheel\b|\bkintsugi\b|\bclockwork\b|\bpuzzle\s+box\b|\bmoon\s+rover\b/iu,
];

export function matchesNatural3DCue(text: string): boolean {
  return NATURAL_3D_CUE_PATTERNS.some((pattern) => pattern.test(text));
}

export function detectPromptExplicitEngine(text: string): StudioEngineId | undefined {
  if (EXPLICIT_GODOT_ENGINE_RE.test(text)) return "godot-4";
  if (EXPLICIT_PHASER_ENGINE_RE.test(text)) return "phaser-2d";
  if (EXPLICIT_THREE_ENGINE_RE.test(text)) return "three-3d";
  return undefined;
}

function extractPositiveRoutingText(prompt: string): string {
  return prompt
    .replace(NEGATED_ENGINE_OR_DIM_CUE_RE, " ")
    .split(/[，。；！？,;!?\n]+/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0 && !ROUTING_BACKGROUND_REF_RE.test(clause))
    .join("，");
}

export interface PromptEngineDimensionIntent {
  readonly explicitEngine?: StudioEngineId;
  readonly explicitDimension?: "2d" | "3d";
  readonly implicit2D: boolean;
  readonly natural3D: boolean;
  readonly dimension: "2d" | "3d";
  readonly engineId: StudioEngineId;
}

/**
 * Single authoritative 2D/3D engine & dimension classifier shared by both
 * `routePromptToArchetype` (`@pressmake/protocol`) and `planFastFirstPlayable` (`@pressmake/studio-host`).
 *
 * Priority:
 * 1. Explicit engine (`preferredEngineId` / `explicitEngine` / Godot / Phaser / Three.js)
 * 2. Explicit dimension (`2D`/`二维` vs `3D`/`三维`/`立体`, honoring explicit 3D negation)
 * 3. `force3D` (e.g. verified 3D offline pilot match)
 * 4. Implicit 2D style, perspective, or classic 2D genre (`像素`, `横版`, `俯视`, `卡牌`, `消消乐`, ...)
 * 5. Natural 3D genre, perspective, or iconic 3D IP (`火箭联盟`, `Rocket League`, `地铁跑酷`, `空战`, `MOBA`, ...)
 * 6. Fallback `"2d"` / `"phaser-2d"` for unspecified abstract/UI/2D prompts
 */
export function classifyPromptEngineAndDimension(
  prompt: string,
  opts?: {
    readonly preferredEngineId?: StudioEngineId;
    readonly explicitEngine?: StudioEngineId;
    readonly rawPrompt?: string;
    readonly force3D?: boolean;
  },
): PromptEngineDimensionIntent {
  const rawSource = opts?.rawPrompt ?? prompt;
  const effectiveText = opts?.rawPrompt !== undefined ? prompt.trim() : extractPositiveRoutingText(prompt);

  const detectedEngine = detectPromptExplicitEngine(effectiveText);
  const explicitEngine = opts?.preferredEngineId ?? opts?.explicitEngine ?? detectedEngine;

  const hasExplicit2D = EXPLICIT_2D_DIMENSION_RE.test(effectiveText);
  const hasExplicit3D = EXPLICIT_3D_DIMENSION_RE.test(effectiveText);
  const negated3D = NEGATED_3D_CUE_RE.test(rawSource);
  const explicitDimension: "2d" | "3d" | undefined =
    hasExplicit2D && !hasExplicit3D ? "2d"
    : hasExplicit3D && !hasExplicit2D ? "3d"
    : hasExplicit2D ? "2d"
    : undefined;

  const implicit2D = IMPLICIT_2D_STYLE_OR_GENRE_RE.test(effectiveText);
  const natural3D = matchesNatural3DCue(effectiveText);

  const dimension: "2d" | "3d" = (() => {
    if (explicitEngine === "phaser-2d") return "2d";
    if (explicitEngine === "three-3d") return "3d";
    if (explicitDimension) return explicitDimension;
    if (negated3D && !hasExplicit3D) return "2d";
    if (opts?.force3D) return "3d";
    if (implicit2D) return "2d";
    if (natural3D) return "3d";
    return "2d";
  })();

  const engineId: StudioEngineId = explicitEngine ?? (dimension === "3d" ? "three-3d" : "phaser-2d");

  return {
    ...(explicitEngine ? { explicitEngine } : {}),
    ...(explicitDimension ? { explicitDimension } : {}),
    implicit2D,
    natural3D,
    dimension,
    engineId,
  };
}

/**
 * Deterministic one-sentence prompt router: maps a creator's natural-language prompt
 * to a potentially useful mechanic and engine. Project initialization independently resolves original versus remix.
 */
export function routePromptToArchetype(
  prompt: string,
  opts?: { preferredEngineId?: StudioEngineId; preferIndependent3DRuntime?: boolean; preferThreeRuntime?: boolean },
): PromptRouteDecision {
  const text = prompt.trim();
  const intent = classifyPromptEngineAndDimension(text, {
    ...(opts?.preferredEngineId ? { preferredEngineId: opts.preferredEngineId } : {}),
  });
  const dimension = intent.explicitDimension === "2d" ? 2 : intent.explicitDimension === "3d" ? 3 : undefined;
  const engine =
    intent.explicitEngine ??
    (intent.dimension === "3d" ? "three-3d" : intent.explicitDimension === "2d" || intent.implicit2D ? "phaser-2d" : undefined);
  const wants3D = intent.dimension === "3d";
  const wantsPortrait = /9:16|竖屏|试玩广告|单指/i.test(text);

  if ((!engine || engine === "three-3d") && dimension !== 2 && !VEHICLE_ARENA_3D_RE.test(text)) {
    const street = text.match(/跑跑卡丁车|卡丁车|马里奥赛车|极品飞车|赛车|飙车|漂移.*氮气|氮气.*漂移|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\s*(?:rac(?:e[rs]?|ing)|drift|game)?\b|\bneed\s*for\s*speed\b|\b(?:street|drift|car)\s*rac(?:e[rs]?|ing)\b|\brace\s*cars?\b/gi) ?? [];
    const streetDetails = text.match(/超跑|卡丁|\bnfs\b|\bsupercars?\b|\bnitro\b|\basphalt\b|\bkarts?\b/gi) ?? [];
    const ocean = text.match(/水翼(?:艇|竞速)?|海上.*冲浪|\bhydrofoils?\b|\btidebreaker\b|\bocean\s*surf(?:ing)?\b|\bwave[ -]rid(?:e[rs]?|ing)\b/gi) ?? [];
    const oceanDetails = text.match(/海蚀拱门|点亮灯塔|灯塔|\bsea\s*arch\b|\blighthouses?\b/gi) ?? [];
    const runtimeMatch = (
      id: keyof typeof THREE_RUNTIME_ROUTES, strong: string[], details: string[], corroboration: RegExp,
    ) => {
      const supportingCue = corroboration.exec(text)?.[0];
      if (!strong.length && !(details.length && supportingCue)) return undefined;
      const cues = [...new Set([...strong, ...details, ...(supportingCue ? [supportingCue] : [])])];
      return makeRuntimeRoute(
        THREE_RUNTIME_ROUTES[id],
        cues,
        Math.min(96, 72 + cues.length * 8) / 100,
        resolveLookSpecForPrompt(text, "three-3d").presetId,
      );
    };
    const streetRoute = runtimeMatch("street-racer-3d", street, streetDetails, /漂移|\b(?:drift|drifting|racing|roadster)\b/i);
    const oceanRoute = runtimeMatch("ocean-skiff-3d", ocean, oceanDetails, /海浪|海上|快艇|\b(?:ocean|waves?|skiff|motorboat)\b/i);
    if (streetRoute && (!oceanRoute || street.length >= ocean.length)) return streetRoute;
    if (oceanRoute) return oceanRoute;
  }

  let best: { tpl: CanonicalTemplateSpec; score: number } | null = null;

  for (const rule of PROMPT_ROUTE_RULES) {
    const tpl = CANONICAL_TEMPLATE_CATALOG.find((t) => t.skeletonId === rule.skeletonId);
    if (!tpl) continue;
    if (engine && tpl.engineId !== engine) continue;
    if (!engine && tpl.engineId === "godot-4") continue;
    if (engine === "godot-4" && dimension && !tpl.archetypeId.endsWith(dimension + "d")) continue;

    let score = 0;
    for (const pat of rule.patterns) {
      const m = pat.exec(text);
      if (m) {
        score += 3;
      }
    }
    if (score === 0) continue;
    for (const pat of rule.bonusPatterns ?? []) {
      const m = pat.exec(text);
      if (m) {
        score += 1;
      }
    }
    if (wants3D && tpl.engineId === "three-3d") score += 1.5;
    if (wantsPortrait && tpl.aspect === "9:16") score += 2;

    if (!best || score > best.score) {
      best = { tpl, score };
    }
  }

  if (!best) {
    const engineId = engine ?? (wants3D ? "three-3d" : "phaser-2d");
    const is3d = engineId === "three-3d" || (engineId === "godot-4" && dimension === 3);
    return {
      engineId, skeletonId: "blank", archetypeId: is3d ? "custom-3d-runtime" : "custom-2d-runtime",
      ...(is3d ? { lookPreset: resolveLookSpecForPrompt(text, engineId).presetId } : {}),
      confidence: 0, matchedCues: [],
      runtimePackages: engineId === "three-3d" ? ["three", "@pressmake/three-runtime"] : engineId === "phaser-2d" ? ["phaser"] : [],
      recommendedSkills: withUniversalUiSkill(withEngineCoreSkill(engineId, [
        "game-studio",
        ...(is3d ? ["3d-asset-pipeline"] : ["sprite-2d-pipeline", "game-juice-tuning"]),
        "game-playtest-qa",
      ])),
      directorHint: "Derive the player interaction, camera, art and acceptance criteria from the creator’s brief.",
    };
  }
  const tpl = best.tpl;
  const rule = PROMPT_ROUTE_RULES.find(item => item.skeletonId === tpl.skeletonId)!;
  const matchedCues = [...rule.patterns, ...(rule.bonusPatterns ?? [])].flatMap(pattern => {
    const match = pattern.exec(text);
    return match ? [match[0]] : [];
  });
  const confidence = Math.min(0.98, 0.55 + best.score * 0.1);
  const is3dTemplate = tpl.engineId === "three-3d" || (tpl.engineId === "godot-4" && tpl.archetypeId.endsWith("3d"));
  return {
    archetypeId: tpl.archetypeId, engineId: tpl.engineId, skeletonId: tpl.skeletonId,
    ...(is3dTemplate ? { lookPreset: resolveLookSpecForPrompt(text, tpl.engineId).presetId } : {}),
    confidence: Number(confidence.toFixed(2)),
    matchedCues, runtimePackages: tpl.runtimePackages,
    recommendedSkills: withUniversalUiSkill(tpl.recommendedSkills), directorHint: rule.directorHint,
  };
}

export interface PromptStartDecision {
  readonly engineId: StudioEngineId;
  readonly skeletonId: string;
  readonly archetypeId?: ArchetypeId;
  readonly lookPreset?: LookPresetId;
}

/** A typed original brief borrows capabilities, never an example game's locked rules. */
export function resolvePromptStart(prompt: string, preferredEngineId?: StudioEngineId): PromptStartDecision {
  const route = routePromptToArchetype(prompt, preferredEngineId ? { preferredEngineId } : {});
  const text = prompt.trim().toLowerCase();
  const namedRemix = CANONICAL_TEMPLATE_CATALOG.find(template => {
    if (preferredEngineId && template.engineId !== preferredEngineId) return false;
    return [template.skeletonId, template.name.toLowerCase(), template.nameZh].some(name => {
      const index = text.indexOf(name);
      if (index < 0) return false;
      const prefix = text.slice(0, index).trimEnd();
      const suffix = text.slice(index + name.length).trimStart();
      return text === name || /^(?:请)?(?:使用|选用|改编|基于|从|在)\s*[《「【]?$/u.test(prefix) &&
        /^(?:[》」】]?\s*(?:模板|示例|二创|改编|的基础上))/u.test(suffix) ||
        /^(?:(?:please )?(?:remix|adapt)|(?:please )?(?:use|start from|build on)(?: the)?)\s*$/.test(prefix) &&
          (!suffix || /^(?:template\b|starter\b|and\b|into\b|[,，.])/i.test(suffix)) ||
        !prefix && /^(?:模板| template)\s*(?:$|[，,。])/i.test(text.slice(index + name.length));
    });
  });
  if (namedRemix) return { engineId: namedRemix.engineId, skeletonId: namedRemix.skeletonId };
  const is3d = route.engineId === "three-3d" || (route.engineId === "godot-4" && route.archetypeId.endsWith("3d")) ||
    route.archetypeId === "custom-3d-runtime";
  const archetypeId = findThreeRuntimeArchetype(route.archetypeId)?.archetypeId ??
    (is3d ? "custom-3d-runtime" : "custom-2d-runtime");
  const lookPreset = is3d ? (route.lookPreset ?? resolveLookSpecForPrompt(prompt, route.engineId).presetId) : undefined;
  return { engineId: route.engineId, skeletonId: "blank", archetypeId, ...(lookPreset ? { lookPreset } : {}) };
}

/** The engine-owned core skill every project on that engine must receive (template, blank or routed). */
export const ENGINE_CORE_SKILL: Readonly<Record<StudioEngineId, string>> = {
  "phaser-2d": "phaser-2d",
  "three-3d": "three-3d-creator",
  "godot-4": "godot-4-creator",
};

/** Universal Game UI & mobile-native controls skill promoted across all creation paths. */
export const UNIVERSAL_UI_SKILL = "game-ui-frontend";

/** Returns `skills` with `game-ui-frontend` inserted right before `game-playtest-qa` (or at end) when missing. */
export function withUniversalUiSkill(skills: readonly string[]): readonly string[] {
  if (skills.includes(UNIVERSAL_UI_SKILL)) return skills;
  const next = [...skills];
  const qaIdx = next.indexOf("game-playtest-qa");
  if (qaIdx >= 0) next.splice(qaIdx, 0, UNIVERSAL_UI_SKILL);
  else next.push(UNIVERSAL_UI_SKILL);
  return next;
}

/** Returns `skills` with the engine core skill inserted right after `game-studio` (or first) when missing. */
export function withEngineCoreSkill(engineId: string | undefined, skills: readonly string[]): readonly string[] {
  const core = engineId ? ENGINE_CORE_SKILL[engineId as StudioEngineId] : undefined;
  if (!core || skills.includes(core)) return skills;
  const next = [...skills];
  const studioIdx = next.indexOf("game-studio");
  next.splice(studioIdx >= 0 ? studioIdx + 1 : 0, 0, core);
  return next;
}

export interface SkillSelectionResult {
  readonly route: PromptRouteDecision;
  readonly skillSlugs: readonly string[];
  readonly runtimePackages: readonly string[];
}

/**
 * Selects the exact set of Studio + Engine skills to inject for a given user prompt or skeleton,
 * while preserving any explicitly user-invoked skills (`/skill-slug`).
 */
export function resolveArchetypeSkills(params: {
  prompt?: string;
  engineId?: StudioEngineId;
  skeletonId?: string;
  archetypeId?: string;
  lookPreset?: LookPresetId;
  explicitSkills?: readonly string[];
}): SkillSelectionResult {
  const matchedTemplate = params.skeletonId
    ? CANONICAL_TEMPLATE_CATALOG.find((t) => t.skeletonId === params.skeletonId)
    : undefined;

  const runtimeArchetype = params.engineId === undefined || params.engineId === "three-3d"
    ? findThreeRuntimeArchetype(params.archetypeId)
    : undefined;
  const is3dTemplate = matchedTemplate
    ? matchedTemplate.engineId === "three-3d" || (matchedTemplate.engineId === "godot-4" && matchedTemplate.archetypeId.endsWith("3d"))
    : false;
  let route: PromptRouteDecision = runtimeArchetype
    ? makeRuntimeRoute(
        runtimeArchetype,
        [runtimeArchetype.archetypeId],
        1,
        params.lookPreset ?? resolveLookSpecForPrompt(params.prompt ?? "", "three-3d").presetId,
      )
    : matchedTemplate
    ? {
        archetypeId: matchedTemplate.archetypeId,
        engineId: matchedTemplate.engineId,
        skeletonId: matchedTemplate.skeletonId,
        ...(is3dTemplate
          ? { lookPreset: params.lookPreset ?? resolveLookSpecForPrompt(params.prompt ?? matchedTemplate.name, matchedTemplate.engineId).presetId }
          : {}),
        confidence: 1,
        matchedCues: [matchedTemplate.skeletonId],
        runtimePackages: matchedTemplate.runtimePackages,
        recommendedSkills: matchedTemplate.recommendedSkills,
        directorHint: `Follow ${matchedTemplate.name} (${matchedTemplate.archetypeId}) vertical-slice architecture.`,
      }
    : routePromptToArchetype(params.prompt ?? "", {
        ...(params.engineId ? { preferredEngineId: params.engineId } : {}),
      });

  const recommendedSkills = withUniversalUiSkill(withEngineCoreSkill(route.engineId, route.recommendedSkills));
  if (recommendedSkills !== route.recommendedSkills) route = { ...route, recommendedSkills };

  const merged = new Set<string>();
  for (const slug of params.explicitSkills ?? []) {
    if (slug.trim()) merged.add(slug.trim().toLowerCase());
  }

  for (const slug of route.recommendedSkills) merged.add(slug);
  return {
    route,
    skillSlugs: [...merged],
    runtimePackages: route.runtimePackages,
  };
}

export type StudioTemplateCatalogItem = CanonicalTemplateSpec;

export interface StudioEngineCatalogItem {
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  displayName: string;
  tagline: string;
  defaultSkeletonId: string;
  defaultProjectName: string;
  blankSkeletonId: string;
  blankProjectName: string;
  blankTagline: string;
  requiresLocalRuntime: boolean;
  templates: readonly StudioTemplateCatalogItem[];
}

export const STUDIO_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = CANONICAL_TEMPLATE_CATALOG;

export function findStudioTemplate(skeletonId?: string): StudioTemplateCatalogItem | undefined {
  if (!skeletonId) return undefined;
  return STUDIO_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
}

export function minimumGodotVersionForTemplate(skeletonId?: string): string {
  return findStudioTemplate(skeletonId)?.minimumGodotVersion ?? "4.3";
}

export function meetsGodotMinimumVersion(version: string | undefined, minimum: string): boolean {
  const installed = /^(\d+)\.(\d+)/.exec(version ?? "");
  const [major, minor] = minimum.split(".").map(Number);
  if (!installed || major === undefined || minor === undefined) return false;
  return Number(installed[1]) > major || (Number(installed[1]) === major && Number(installed[2]) >= minor);
}

export const STUDIO_ENGINE_CATALOG: readonly StudioEngineCatalogItem[] = [
  {
    engineId: "phaser-2d",
    displayName: "Phaser 2D",
    tagline: "内置 2 款可玩 2D 旗舰模板（像素跃迁 / 星门战团），免 Key 试玩调参",
    defaultSkeletonId: "pixel-dash",
    defaultProjectName: "Pixel Dash",
    blankSkeletonId: "blank",
    blankProjectName: "My 2D Game",
    blankTagline: "纯净 2D 空白画布，轻快流畅，适合横竖屏与像素游戏",
    requiresLocalRuntime: false,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "phaser-2d"),
  },
  {
    engineId: "three-3d",
    displayName: "Three.js 3D",
    tagline: "内置 4 款 3D 旗舰可玩模板（苇灯邮航 / 霓虹雨夜 / 玩具仓库夜赛 / 极雪御行），支持 @pressmake/three-runtime 底座与实时调参",
    defaultSkeletonId: "reedlight-post",
    defaultProjectName: "Reedlight Post",
    blankSkeletonId: "blank",
    blankProjectName: "My 3D Game",
    blankTagline: "纯净 3D 立体场景，开箱即用，适合赛车、探索与动作游戏",
    requiresLocalRuntime: false,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "three-3d"),
  },
  {
    engineId: "godot-4",
    displayName: "Godot 4",
    tagline: "灯笼跳跃 2D、符文密室 3D（Godot 4.3+）及霓虹夜行 3D（Godot 4.7+），均需对应的单线程 Web 模板",
    defaultSkeletonId: "lantern-hopper",
    defaultProjectName: "Lantern Hopper",
    blankSkeletonId: "blank",
    blankProjectName: "My Godot Game",
    blankTagline: "纯净 Godot 4 空白工程，随时用 AI 或本机 Godot 编辑",
    requiresLocalRuntime: true,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "godot-4"),
  },
] as const;

