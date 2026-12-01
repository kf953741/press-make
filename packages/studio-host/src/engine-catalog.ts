import type { Godot4EngineOptions } from "@pressmake/engine-godot-4";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { Three3DEngineOptions } from "@pressmake/engine-three-3d";

export interface StudioEnginesOptions {
  phaser?: Phaser2DEngineOptions;
  three?: Three3DEngineOptions;
  godot?: Godot4EngineOptions;
}

export interface StudioTemplateCatalogItem {
  skeletonId: string;
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  name: string;
  nameZh: string;
  genre: string;
  aspect: "16:9" | "9:16";
  tagline: string;
  defaultSceneId: string;
  coverImage?: string;
  palette: readonly [string, string, string];
  highlights: readonly string[];
  starterPromptRecipes: readonly string[];
}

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

export const STUDIO_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = [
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
    highlights: ["实时手感滑条", "中途二选一升级", "高对比海浪轨迹"],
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
    tagline: "自动索敌射击 + 霓虹弹幕清屏 + 波次肉鸽三选一升级",
    defaultSceneId: "neon-arena",
    palette: ["#0B1026", "#22D3EE", "#F43F5E"],
    highlights: ["自动射击 + 磁吸经验", "脉冲清屏大招", "肉鸽升级卡牌"],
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
    tagline: "土狼时间 + 跳跃缓冲 + 空中冲刺的 3C 手感横版跑酷平台",
    defaultSceneId: "rooftop-run",
    palette: ["#1E1B4B", "#34D399", "#FBBF24"],
    highlights: ["土狼时间 & 输入缓冲", "空中冲刺穿障", "屋顶霓虹视差"],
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
    highlights: ["9:16 竖屏触控优先", "增益/减益算术门", "适配试玩广告导出"],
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
  },
  {
    skeletonId: "skyward-drift",
    engineId: "three-3d",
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
  },
  {
    skeletonId: "voxel-arena",
    engineId: "three-3d",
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
    highlights: ["纯 GDScript 原生工程", "17 MB 精简 Web 导出", "无缝切本地 Godot 编辑"],
    starterPromptRecipes: [
      "给灯笼主角增加跳跃蓄力缩放动画与落地萤火虫粒子特效",
      "新增移动浮木平台与高分连跳奖励机制",
      "加入夜空渐变背景与收集灯笼时的清脆风铃音阶递增",
    ],
  },
  {
    skeletonId: "puzzle-room-3d",
    engineId: "godot-4",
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
  },
] as const;

export function findStudioTemplate(skeletonId?: string): StudioTemplateCatalogItem | undefined {
  if (!skeletonId) return undefined;
  return STUDIO_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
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
    tagline: "内置 4 款 3D 可玩模板（云端滑翔 / 方块防御 / 苇灯邮航 / 极雪御行），支持 3D 点选与实时调参",
    defaultSkeletonId: "skyward-drift",
    defaultProjectName: "Skyward Drift",
    blankSkeletonId: "blank",
    blankProjectName: "My 3D Game",
    blankTagline: "纯净 Three.js WebGL 空白场景骨架，无预设关卡，自由搭建 3D 玩法",
    requiresLocalRuntime: false,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "three-3d"),
  },
  {
    engineId: "godot-4",
    displayName: "Godot 4",
    tagline: "内置 2 款 Godot 4 模板（灯笼跳跃 2D / 符文密室 3D，需本机 Godot 4.3+ 与 17 MB Web 模板）",
    defaultSkeletonId: "lantern-hopper",
    defaultProjectName: "Lantern Hopper",
    blankSkeletonId: "blank",
    blankProjectName: "My Godot Game",
    blankTagline: "纯净 Godot 4.3+ Compatibility 空白工程，随时用 AI 或本地 Godot 编辑",
    requiresLocalRuntime: true,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "godot-4"),
  },
] as const;

export function inferEngineIdForSkeleton(skeletonId?: string): "phaser-2d" | "three-3d" | "godot-4" {
  const matched = findStudioTemplate(skeletonId);
  if (matched) return matched.engineId;
  if (skeletonId === "skyward-drift" || skeletonId === "voxel-arena" || skeletonId === "reedlight-post" || skeletonId === "alpine-drift") return "three-3d";
  if (skeletonId === "lantern-hopper" || skeletonId === "puzzle-room-3d") return "godot-4";
  return "phaser-2d";
}

export function defaultSkeletonForEngine(engineId: string): string {
  if (engineId === "three-3d") return "skyward-drift";
  if (engineId === "godot-4") return "lantern-hopper";
  return "sunlit-cove";
}
