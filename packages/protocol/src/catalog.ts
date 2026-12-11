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
  readonly aspect: "16:9" | "9:16";
  readonly tagline: string;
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
    skeletonId: "sunlit-cove",
    engineId: "phaser-2d",
    archetypeId: "sailing-race-2d",
    name: "Sunlit Cove",
    nameZh: "阳光海湾",
    genre: "航海竞速",
    aspect: "16:9",
    tagline: "驾驶双体帆船穿越金色航标环，权衡安全水道与 2× 礁石险道",
    defaultSceneId: "cove-main",
    palette: ["#0EA5E9", "#FFD166", "#FF6B6B"],
    highlights: ["实时手感滑条", "中途二选一升级", "高对比海浪轨迹"],
    starterPromptRecipes: [
      "在海面加入动态漩涡与连击加速特效，并在穿过航标环时触发金色粒子",
      "增加暴风雨夜航模式，给帆船加上探照灯光束和闪电氛围音效",
      "新增一种可拾取的磁铁道具，自动吸附附近 220px 内的航标环积分",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "game-juice-tuning", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["sail", "steer", "boost", "collect"],
    cameraStyle: "top-down follow",
  },
  {
    skeletonId: "neon-survivor",
    engineId: "phaser-2d",
    archetypeId: "topdown-roguelike-2d",
    name: "Neon Survivor",
    nameZh: "霓虹幸存者",
    genre: "弹幕割草",
    aspect: "16:9",
    tagline: "自动索敌射击 + 霓虹弹幕清屏 + 波次肉鸽三选一升级",
    defaultSceneId: "neon-arena",
    palette: ["#0B1026", "#22D3EE", "#F43F5E"],
    highlights: ["自动索敌射击 + 磁吸经验", "脉冲清屏大招", "肉鸽升级卡牌"],
    starterPromptRecipes: [
      "新增追踪导弹与环绕激光盾两种升级技能，并加入第 3 波精英 Boss",
      "强化击杀顿帧、屏幕微震与像素数字飘字，让割草反馈更爽快",
      "加入地面能量补给箱，击破后掉落全屏磁铁或限时狂暴射速",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "roguelike-balance", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["dodge", "auto-fire", "pulse", "upgrade"],
    cameraStyle: "top-down arena",
  },
  {
    skeletonId: "pixel-dash",
    engineId: "phaser-2d",
    archetypeId: "platformer-3c-2d",
    name: "Pixel Dash",
    nameZh: "像素跃迁",
    genre: "横版跳跃",
    aspect: "16:9",
    tagline: "土狼时间 + 跳跃缓冲 + 空中冲刺的 3C 手感横版跑酷平台",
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
    aspect: "9:16",
    tagline: "3 关战役 · 射击养门进化武器 · 3 大战术技能与过关战地构筑，率领瓷甲战团决战黑曜巨神",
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
    skeletonId: "cozy-garden",
    engineId: "phaser-2d",
    archetypeId: "cozy-sandbox-2d",
    name: "Cozy Garden",
    nameZh: "疗愈庭院",
    genre: "沙盒建造",
    aspect: "16:9",
    tagline: "点击或拖拽涂绘弧形石墙、鹅卵石小径、红瓦小屋与随风摇曳的野花，实时调节暖阳与微风",
    defaultSceneId: "garden-glade",
    palette: ["#2D4A36", "#E8B86D", "#D97757"],
    highlights: ["自由点击/拖拽造景", "石墙跨径自动成拱", "暖阳与微风实时滑条"],
    starterPromptRecipes: [
      "加入池塘睡莲、木质小桥与夜间萤火虫灯光开关，让庭院支持日夜氛围切换",
      "新增可点击逗弄的庭院小羊与飞鸟，在玩家筑墙种花时跑过来围观互动",
      "增加石塔尖顶与藤蔓爬墙装饰笔刷，并支持一键拍照导出高清庭院明信片",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "game-ui-frontend", "game-playtest-qa"],
    coreVerbs: ["paint", "build", "decorate", "relax"],
    cameraStyle: "cozy isometric diorama",
  },
  {
    skeletonId: "skyward-drift",
    engineId: "three-3d",
    archetypeId: "sky-flight-3d",
    name: "Skyward Drift",
    nameZh: "云端滑翔 3D",
    genre: "3D 低多边形飞行",
    aspect: "16:9",
    tagline: "驾驶低多边形滑翔翼掠过浮空群岛，穿越金色气流环直抵云端圣殿",
    defaultSceneId: "sky-archipelago",
    palette: ["#1D4E89", "#7BDFF2", "#FFD166"],
    highlights: ["Three.js 3D 追尾视角", "3D 射线点击选中", "气流冲刺与倾角调参"],
    starterPromptRecipes: [
      "给滑翔翼添加双翼气流尾迹拖尾与穿过金环时的镜头速度线爆发",
      "新增黄昏金色晚霞光照预设与浮空风车岛装饰模型",
      "增加高空加速环链，连续穿过 3 个气流环触发超级俯冲倍率",
    ],
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["glide", "bank", "boost", "fly-through"],
    cameraStyle: "3rd-person dynamic chase",
  },
  {
    skeletonId: "voxel-arena",
    engineId: "three-3d",
    archetypeId: "arena-defense-3d",
    name: "Voxel Arena",
    nameZh: "方块防御 3D",
    genre: "3D 方块塔防竞技",
    aspect: "16:9",
    tagline: "驾驶方格机甲巡防浮空要塞，自动激光与脉冲震荡守护中央星核",
    defaultSceneId: "voxel-bastion",
    palette: ["#0F172A", "#38BDF8", "#FB7185"],
    highlights: ["等距 3D 浮空要塞", "自动索敌激光 + 脉冲", "波次机甲模组升级"],
    starterPromptRecipes: [
      "新增可在要塞四角部署的自动炮塔与第 3 波巨型体素母舰 Boss",
      "加入击毁无人机时的体素方块爆裂碎片特效和连击能量条",
      "增加护盾充能水晶拾取物与机甲冲刺残影，提升 3D 战斗打击感",
    ],
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "roguelike-balance", "game-playtest-qa"],
    coreVerbs: ["strafe", "shoot", "pulse", "defend"],
    cameraStyle: "isometric 3D arena",
  },
  {
    skeletonId: "reedlight-post",
    engineId: "three-3d",
    archetypeId: "cozy-ferry-3d",
    name: "Reedlight Post",
    nameZh: "苇灯邮航",
    genre: "3D 休闲摆渡",
    aspect: "16:9",
    tagline: "划船接上八只水豚，稳住摇晃的堆叠，把它们送到上游邮站",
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
    aspect: "16:9",
    tagline: "驾驭六位原创滑手与专属载具，在环形山谷滑过整片草甸、融雪河与粉雪脊",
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
    skeletonId: "sand-kite-rescue",
    engineId: "three-3d",
    archetypeId: "slope-glide-3d",
    name: "Sand Kite Rescue",
    nameZh: "沙海风筝救援",
    genre: "3D 滑沙救援动作",
    aspect: "16:9",
    tagline: "基于 @pressmake/three-runtime 独立打造：踩滑沙板拉起牵引风筝，在金沙沙丘间冲刺救援遇险旅人",
    defaultSceneId: "dune-basin",
    palette: ["#1D4E89", "#F9C784", "#F97316"],
    highlights: ["独立 @pressmake/three-runtime 底座", "关节动画与足锁 + 沙痕留存", "风筝拉升与沙暴救援抉择"],
    starterPromptRecipes: [
      "新增沙暴龙卷风危险区与双倍积分高险路线，给遇险旅人加上彩色信号烟雾弹",
      "切换成极光夜空配色并改成雪山营救模式，在营地灯塔点亮金色光柱",
      "加入可升级的滑沙翼帆与磁力绳索，连续营救 3 人触发超级疾风加速",
    ],
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["surf", "carve", "kite-lift", "rescue"],
    cameraStyle: "3rd-person anti-occlusion chase",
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
    aspect: "16:9",
    tagline: "在夜间玩具仓库挑战三辆对手车，出弯漂移加速，一圈定胜负",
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
    aspect: "16:9",
    tagline: "在霓虹雨夜闭合街道赛道与三辆对手超跑同场竞速，漂移蓄氮气、喷射超车冲线夺冠",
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
    aspect: "16:9",
    tagline: "原生 Godot 4.3+ GDScript 示例，支持本地 Godot 编辑器双向协作",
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
    aspect: "16:9",
    tagline: "Godot 4.3+ Compatibility 等距 3D 推箱解谜，点击拖拽或键盘推石激活符文压力板唤醒水晶",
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
    aspect: "16:9",
    tagline: "Godot 4.7+ 雨夜驾驶，原生 Forward+ 渲染和 WebGL2 试玩",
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
    skeletonId: "sand-kite-rescue",
    patterns: [
      /风筝.*沙|沙.*风筝|滑沙|冲沙|\bdunes?\b|\bsand\s*surf\b|\bdesert\s+kite\b|\bkite\s+rescue\b/i,
      /独立.*滑沙|\bsandboard\b/i,
    ],
    bonusPatterns: [/\b3d\b|立体|牵引|绳索|沙暴|旅人/i],
    directorHint:
      "Build on @pressmake/three-runtime (ProceduralHeightfield + SlopeGlideController + ContactBus + HumanoidPoseController + FollowCamera3C + ContactVfx + LayeredAudio) with bespoke rescue/objective mechanics.",
  },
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
    skeletonId: "skyward-drift",
    patterns: [/滑翔翼|滑翔|空战|飞行.*环|\bglider\b|\bsky\s*flight\b|\barchipelago\b|\bwingsuit\b/i],
    bonusPatterns: [/\b3d\b|云端|气流|圣殿/i],
    directorHint:
      "Use the 3D aerial flight archetype enhanced with @pressmake/three-runtime speed camera, wind mixer, and boost feedback.",
  },
  {
    skeletonId: "voxel-arena",
    patterns: [/体素|方块.*防御|机甲.*塔防|机甲.*射击|\b3d.*塔防|\b3d.*射击|\bvoxel\b|\bmech.*arena\b|\btower.*defense.*3d\b/i],
    bonusPatterns: [/波次|星核|激光|\b3d\b/i],
    directorHint:
      "Use the 3D isometric mech arena defense archetype with readable telegraphs and crisp hit feedback.",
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
  {
    skeletonId: "neon-survivor",
    patterns: [/割草|肉鸽|幸存者|弹幕.*生存|吸血鬼|\broguelike\b|\bsurvivor\b|\bbullet\s*heaven\b|\bhorde\b/i],
    directorHint: "Use the 2D top-down roguelike survivor archetype with wave escalation and upgrade drafting.",
  },
  {
    skeletonId: "cozy-garden",
    patterns: [/庭院|种花|建造.*沙盒|治愈.*建造|小镇.*涂绘|\bcozy\b|\bgarden\b|\bdiorama\b|\btownscaper\b|\bsandbox\s*build\b/i],
    directorHint: "Use the cozy interactive sandbox builder archetype with pointer-driven placement and ambient sliders.",
  },
  {
    skeletonId: "sunlit-cove",
    patterns: [/帆船|航海|海湾|竞速.*船|赛艇|\bsailing\b|\bcove\b|\bboat\s*race\b/i],
    directorHint: "Use the 2D sailing race archetype with risk/reward routes and mid-run upgrades.",
  },
];

/**
 * Deterministic one-sentence prompt router: maps a creator's natural-language prompt
 * to a potentially useful mechanic and engine. Project initialization independently resolves original versus remix.
 */
export function routePromptToArchetype(
  prompt: string,
  opts?: { preferredEngineId?: StudioEngineId; preferIndependent3DRuntime?: boolean; preferThreeRuntime?: boolean },
): PromptRouteDecision {
  const text = prompt.trim();
  const dimension = /\b(?:godot4?\s*)?2d\b|二维/i.test(text) ? 2 : /\b(?:godot4?\s*)?3d\b|三维|立体/i.test(text) ? 3 : undefined;
  const implicit2D = /像素|横版|肉鸽|文字冒险|图像小说|卡牌|棋盘|账簿|解谜绘本|\b(?:visual novels?|card games?|text adventures?|board games?)\b|\bpixel(?:[ -]art)?\b|\bplatformer\b|\bside[ -]?scroll|\broguelike\b|\bbullet\s*heaven\b/i.test(text);
  const engine = opts?.preferredEngineId ?? (/\bgodot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?\b|\bgdscript\b/i.test(text) ? "godot-4"
    : /\bphaser\b/i.test(text) ? "phaser-2d" : /\bthree(?:\.js)?\b|\bwebgpu\b/i.test(text) ? "three-3d"
    : dimension === 3 ? "three-3d" : dimension === 2 || implicit2D ? "phaser-2d" : undefined);
  const wants3D = dimension === 3 || /滑雪|滑沙|滑翔|赛车|飙车|超跑|极品飞车|水翼竞速|卡丁|跑跑卡丁车|马里奥赛车|第一人称|第三人称|开放世界|追尾视角|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\b/i.test(text);
  const wantsPortrait = /9:16|竖屏|试玩广告|单指/i.test(text);

  if ((!engine || engine === "three-3d") && dimension !== 2) {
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
    tagline: "内置 5 款可玩 2D 模板（航海/割草/横版跑酷/9:16 试玩/沙盒庭院），免 Key 试玩调参",
    defaultSkeletonId: "sunlit-cove",
    defaultProjectName: "Sunlit Cove",
    blankSkeletonId: "blank",
    blankProjectName: "My 2D Game",
    blankTagline: "纯净 Phaser 3 空白画布骨架，无预设玩法与素材，适合从零创作",
    requiresLocalRuntime: false,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "phaser-2d"),
  },
  {
    engineId: "three-3d",
    displayName: "Three.js 3D",
    tagline: "内置 7 款 3D 可玩模板（霓虹雨夜 / 云端滑翔 / 方块防御 / 苇灯邮航 / 极雪御行 / 沙海风筝救援 / 玩具仓库夜赛），支持 @pressmake/three-runtime 底座与实时调参",
    defaultSkeletonId: "sand-kite-rescue",
    defaultProjectName: "Sand Kite Rescue",
    blankSkeletonId: "blank",
    blankProjectName: "My 3D Game",
    blankTagline: "纯净 Three.js 空白场景骨架（可随时引入 @pressmake/three-runtime 底座）",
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
    blankTagline: "纯净 Godot 4.3+ Compatibility 空白工程，随时用 AI 或本地 Godot 编辑",
    requiresLocalRuntime: true,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "godot-4"),
  },
] as const;

