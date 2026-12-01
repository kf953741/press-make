import type { StudioEngineCatalogItem, StudioTemplateCatalogItem } from "./types.js";

export const FALLBACK_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = [
  {
    skeletonId: "sunlit-cove",
    engineId: "phaser-2d",
    name: "Sunlit Cove",
    nameZh: "阳光海湾",
    genre: "航海竞速",
    aspect: "16:9",
    tagline: "驾驶双体帆船穿越金色航标环，权衡安全水道与 2× 礁石险道",
    defaultSceneId: "cove-main",
    palette: ["#0EA5E9", "#FFD166", "#FF6B6B"],
    highlights: ["实时手感滑条", "中途二选一升级"],
    starterPromptRecipes: [
      "在海面加入动态漩涡与连击加速特效，并在穿过航标环时触发金色粒子",
      "增加暴风雨夜航模式，给帆船加上探照灯光束和闪电氛围音效",
      "新增一种可拾取的磁铁道具，自动吸附附近 220px 内的航标环积分",
    ],
  },
  {
    skeletonId: "neon-survivor",
    engineId: "phaser-2d",
    name: "Neon Survivor",
    nameZh: "霓虹幸存者",
    genre: "弹幕割草",
    aspect: "16:9",
    tagline: "自动索敌射击 + 霓虹弹幕清屏 + 波次肉鸽升级",
    defaultSceneId: "neon-arena",
    palette: ["#0B1026", "#22D3EE", "#F43F5E"],
    highlights: ["自动索敌射击", "脉冲清屏大招"],
    starterPromptRecipes: [
      "新增追踪导弹与环绕激光盾两种升级技能，并加入第 3 波精英 Boss",
      "强化击杀顿帧、屏幕微震与像素数字飘字，让割草反馈更爽快",
      "加入地面能量补给箱，击破后掉落全屏磁铁或限时狂暴射速",
    ],
  },
  {
    skeletonId: "pixel-dash",
    engineId: "phaser-2d",
    name: "Pixel Dash",
    nameZh: "像素跃迁",
    genre: "横版跳跃",
    aspect: "16:9",
    tagline: "土狼时间 + 跳跃缓冲 + 空中冲刺的 3C 手感横版跑酷",
    defaultSceneId: "rooftop-run",
    palette: ["#1E1B4B", "#34D399", "#FBBF24"],
    highlights: ["土狼时间 & 缓冲", "空中冲刺穿障"],
    starterPromptRecipes: [
      "加入二段跳残影与踩踏弹跳弹簧垫，让屋顶连跳更流畅",
      "增加可收集的隐藏金色星币路线，并加入实时速通计时器与 S 级评价",
      "把视觉主题改成赛博雨夜像素都市，加入雨滴粒子和霓虹招牌",
    ],
  },
  {
    skeletonId: "gate-rush",
    engineId: "phaser-2d",
    name: "Gate Rush",
    nameZh: "算术军团",
    genre: "9:16 竖屏试玩",
    aspect: "9:16",
    tagline: "单指左右滑动穿过 +5 / ×2 蓝色增益门，壮大军团击溃终点 Boss",
    defaultSceneId: "gate-highway",
    palette: ["#0F172A", "#38BDF8", "#FB7185"],
    highlights: ["9:16 竖屏触控", "增益算术门"],
    starterPromptRecipes: [
      "加入可射击的红色炸药桶与金枪升级门，让前排士兵火力翻倍",
      "强化士兵增殖弹跳动画和 Boss 血条击退感，加上爽快数字弹出",
      "新增两段加速坡道与连胜倍率，适合打包成 2MB 内的单文件试玩广告",
    ],
  },
  {
    skeletonId: "cozy-garden",
    engineId: "phaser-2d",
    name: "Cozy Garden",
    nameZh: "疗愈庭院",
    genre: "治愈建造沙盒",
    aspect: "16:9",
    tagline: "无压力自由拖拽铺设石板小径、曲线矮墙、温暖小屋与随风摇曳的花丛",
    defaultSceneId: "garden-glade",
    palette: ["#2D6A4F", "#F4A261", "#FAF3E0"],
    highlights: ["拖拽曲线建墙与拱门", "花丛微风物理摇曳"],
    starterPromptRecipes: [
      "加入可切换的石墙、木栅栏、池塘和小屋四把画刷，并在草地中加入飞舞的蝴蝶",
      "新增昼夜与黄金时段光照切换，入夜后小屋窗口自动亮起暖黄灯光与炊烟",
      "给建筑连接处增加藤蔓与花盆细节，并在每次放置时播放轻柔木琴音效",
    ],
  },
  {
    skeletonId: "skyward-drift",
    engineId: "three-3d",
    name: "Skyward Drift",
    nameZh: "云端滑翔 3D",
    genre: "3D 低多边形飞行",
    aspect: "16:9",
    tagline: "驾驶低多边形滑翔翼掠过浮空群岛，穿越金色气流环直抵圣殿",
    defaultSceneId: "sky-archipelago",
    palette: ["#1D4E89", "#7BDFF2", "#FFD166"],
    highlights: ["Three.js 3D 追尾视角", "3D 射线点击选中"],
    starterPromptRecipes: [
      "给滑翔翼添加双翼气流尾迹拖尾与穿过金环时的镜头速度线爆发",
      "新增黄昏金色晚霞光照预设与浮空风车岛装饰模型",
      "增加高空加速环链，连续穿过 3 个气流环触发超级俯冲倍率",
    ],
  },
  {
    skeletonId: "voxel-arena",
    engineId: "three-3d",
    name: "Voxel Arena",
    nameZh: "方块防御 3D",
    genre: "3D 方块塔防竞技",
    aspect: "16:9",
    tagline: "驾驶方格机甲巡防浮空要塞，自动激光与脉冲震荡守护星核",
    defaultSceneId: "voxel-bastion",
    palette: ["#0F172A", "#38BDF8", "#FB7185"],
    highlights: ["等距 3D 浮空要塞", "自动激光 + 脉冲"],
    starterPromptRecipes: [
      "新增可在要塞四角部署的自动炮塔与第 3 波巨型体素母舰 Boss",
      "加入击毁无人机时的体素方块爆裂碎片特效和连击能量条",
      "增加护盾充能水晶拾取物与机甲冲刺残影，提升 3D 战斗打击感",
    ],
  },
  {
    skeletonId: "reedlight-post",
    engineId: "three-3d",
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
  },
  {
    skeletonId: "alpine-drift",
    engineId: "three-3d",
    name: "Alpine Drift",
    nameZh: "极雪御行",
    genre: "3D 雪山滑雪动作",
    aspect: "16:9",
    tagline: "6 位原创 3D 英雄踩上巨剑/浮板/磁带极速速降，喷气跃起穿越雪岭光环",
    defaultSceneId: "alpine-ridge",
    coverImage: "./media/tpl-alpine-drift.webp",
    palette: ["#E8F4FF", "#1A2236", "#FF2244"],
    highlights: ["6 位原创 3D 英雄实时切换", "专属创意载具与喷气背包", "角色定制粒子与粉雪滑行"],
    starterPromptRecipes: [
      "加入雪崩追逐与连续跳台空翻加分机制，落地连击越高喷气充能越快",
      "新增极光夜滑天气模式，让雪面反射角色能量光晕并点亮沿途雪岭灯塔",
      "加入计时竞速幽灵回放与第 7 位原创机甲滑手，自定义他的专属浮空坐骑与特效",
    ],
  },
  {
    skeletonId: "lantern-hopper",
    engineId: "godot-4",
    name: "Lantern Hopper",
    nameZh: "灯笼跳跃",
    genre: "Godot 4 动作",
    aspect: "16:9",
    tagline: "原生 Godot 4.3+ GDScript 示例，支持本地 Godot 编辑器双向协作",
    defaultSceneId: "lantern-main",
    palette: ["#1E1B4B", "#F59E0B", "#EC4899"],
    highlights: ["纯 GDScript 工程", "17 MB Web 模板"],
    starterPromptRecipes: [
      "给灯笼主角增加跳跃蓄力缩放动画与落地萤火虫粒子特效",
      "新增移动浮木平台与高分连跳奖励机制",
      "加入夜空渐变背景与收集灯笼时的清脆风铃音阶递增",
    ],
  },
  {
    skeletonId: "puzzle-room-3d",
    engineId: "godot-4",
    name: "Rune Puzzle Room 3D",
    nameZh: "符文密室 3D",
    genre: "Godot 4 3D 解谜",
    aspect: "16:9",
    tagline: "Godot 4 Compatibility 3D 等距密室，点拖或键盘推动符文石块激活水晶机关",
    defaultSceneId: "puzzle-room-main",
    palette: ["#1E293B", "#38BDF8", "#FBBF24"],
    highlights: ["Compatibility 3D 单线程 Web", "点拖/键盘双操控"],
    starterPromptRecipes: [
      "新增第 2 间带冰面滑行方块和传送符文的 3D 密室关卡",
      "为石块落位压力板增加金色符文光柱、镜头轻震和清脆共鸣音效",
      "加入撤回上一步（Undo）与最佳步数星级评价面板",
    ],
  },
];

export function resolveTemplatesForEngine(
  catalog: readonly StudioEngineCatalogItem[],
  engineId: "phaser-2d" | "three-3d" | "godot-4",
): StudioTemplateCatalogItem[] {
  const matched = catalog.find((e) => e.engineId === engineId);
  if (matched?.templates && matched.templates.length > 0) {
    return [...matched.templates];
  }
  return FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === engineId);
}

export function findCatalogTemplateBySkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): StudioTemplateCatalogItem | undefined {
  if (!skeletonId || skeletonId === "blank") return undefined;
  for (const engine of catalog) {
    const found = engine.templates?.find((t) => t.skeletonId === skeletonId);
    if (found) return found;
  }
  return FALLBACK_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
}

export function resolveStarterPromptRecipes(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): string[] {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  if (tpl && tpl.starterPromptRecipes.length > 0) {
    return [...tpl.starterPromptRecipes];
  }
  return [
    "设计一个像素风俯视角地牢冒险游戏，带自动攻击、宝箱掉落与 3 个关卡",
    "做一个 9:16 竖屏节奏躲避小游戏，单指滑动控制角色并配清脆合成音效",
    "创建一个 Three.js 3D 低多边形赛道竞速游戏，带加速垫与计时排行榜",
  ];
}

export function applyStarterPrompt(draft: string, prompt: string, recipes: readonly string[]): string {
  const trimmed = draft.trim();
  if (!trimmed || recipes.includes(trimmed)) return prompt;
  if (draft.split("\n").some((line) => line.trim() === prompt)) return draft;
  return draft + (draft.endsWith("\n") ? "" : "\n") + prompt;
}

export function isPortraitSkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): boolean {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  return tpl?.aspect === "9:16";
}
