import type {
  MechanismEdgeDef,
  MechanismNodeDef,
} from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";

export type ClockworkPresetId = "puzzle-box" | "brass-clock";

/**
 * Stamped by `initStudioProject` inside private scaffold before CAS baseline sealing.
 */
export const ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = "puzzle-box";

export interface ClockworkPresetBoardConfig {
  readonly presetId: ClockworkPresetId;
  readonly defaultTitle: string;
  readonly eyebrow: string;
  readonly subtitle: string;
  readonly ruleSummary: string;
  readonly solvedHeadline: string;
  readonly solvedDetail: string;
  readonly failedHeadline: string;
  readonly failedDetail: string;
  readonly jammedBanner: string;
  readonly caseVariant: "puzzle-box" | "brass-clock";
  readonly detentSteps: 4;
  readonly moveBudget: 4;
  readonly parMoves: 2;
  readonly nodes: readonly MechanismNodeDef[];
  readonly edges: readonly MechanismEdgeDef[];
  readonly defaultColors: {
    readonly gearA: string;
    readonly gearB: string;
    readonly lockL: string;
    readonly caseBody: string;
  };
}

export const CLOCKWORK_PRESET_CONFIGS: Readonly<Record<ClockworkPresetId, ClockworkPresetBoardConfig>> = {
  "puzzle-box": {
    presetId: "puzzle-box",
    defaultTitle: "黄铜机关盒",
    eyebrow: "CLOCKWORK / PUZZLE BOX",
    subtitle: "4 步预算 · 旋转耦合齿轮对齐 (1, 2, 1) 打开胡桃木机关盒",
    ruleSummary: "A 联动 B · B 到第 2 齿推动锁栓 L · 若 (2, 2) 卡死可立即撤回",
    solvedHeadline: "机关盒已打开",
    solvedDetail: "齿轮 A、B 与锁栓 L 精准啮合至 (1, 2, 1)，胡桃木机关盒顶盖弹开！",
    failedHeadline: "步数已耗尽",
    failedDetail: "4 步内未能完成耦合对齐，可立即重开同起点再试一次。",
    jammedBanner: "齿轮咬死 (A=2, B=2)！按 Z 或点击「撤回」退回上一步",
    caseVariant: "puzzle-box",
    detentSteps: 4,
    moveBudget: 4,
    parMoves: 2,
    nodes: [
      {
        id: "gear-a",
        label: "主动黄铜轮 A",
        kind: "gear",
        initialStep: 0,
        targetStep: 1,
        detentCount: 4,
        jamCondition: {
          otherNodeId: "gear-b",
          whenThisStep: 2,
          whenOtherStep: 2,
          reason: "Gear A and Gear B jammed at (2, 2)",
        },
        pos2D: [0.24, 0.5],
        pos3D: [-1.45, 0.42, 0.14],
      },
      {
        id: "gear-b",
        label: "耦合传动轮 B",
        kind: "gear",
        initialStep: 0,
        targetStep: 2,
        detentCount: 4,
        pos2D: [0.5, 0.5],
        pos3D: [0.02, 0.42, -0.06],
      },
      {
        id: "lock-l",
        label: "机关盒锁栓 L",
        kind: "lock",
        initialStep: 0,
        targetStep: 1,
        detentCount: 4,
        pos2D: [0.78, 0.5],
        pos3D: [1.48, 0.42, 0.14],
      },
    ],
    edges: [
      { from: "gear-a", to: "gear-b", stepDelta: 1 },
      { from: "gear-b", to: "lock-l", stepDelta: 1, requiresFromStep: 2 },
    ],
    defaultColors: {
      gearA: "#d4a24c",
      gearB: "#c58f3d",
      lockL: "#2a9d8f",
      caseBody: "#5a3d28",
    },
  },
  "brass-clock": {
    presetId: "brass-clock",
    defaultTitle: "黄铜座钟",
    eyebrow: "HOROLOGY / BRASS CLOCK",
    subtitle: "4 步预算 · 转动发条齿轮对齐 (2, 3, 1) 修好黄铜座钟",
    ruleSummary: "初态 (0, 1, 0) · A 联动 B · B 到第 3 齿推动报时栓 L · 若 (1, 3) 卡死可撤回",
    solvedHeadline: "黄铜座钟已修好",
    solvedDetail: "发条轮、擒纵轮与报时栓对齐至 (2, 3, 1)，座钟恢复整点报时！",
    failedHeadline: "发条步数耗尽",
    failedDetail: "4 步内未能修复擒纵对齐，可立即重开同起点再次校准。",
    jammedBanner: "擒纵咬死 (A=1, B=3)！按 Z 或点击「撤回」退回上一步",
    caseVariant: "brass-clock",
    detentSteps: 4,
    moveBudget: 4,
    parMoves: 2,
    nodes: [
      {
        id: "gear-a",
        label: "发条驱动轮 A",
        kind: "gear",
        initialStep: 0,
        targetStep: 2,
        detentCount: 4,
        jamCondition: {
          otherNodeId: "gear-b",
          whenThisStep: 1,
          whenOtherStep: 3,
          reason: "Mainspring Gear A and Escapement Gear B jammed at (1, 3)",
        },
        pos2D: [0.24, 0.5],
        pos3D: [-1.45, 0.42, 0.14],
      },
      {
        id: "gear-b",
        label: "擒纵传动轮 B",
        kind: "gear",
        initialStep: 1,
        targetStep: 3,
        detentCount: 4,
        pos2D: [0.5, 0.5],
        pos3D: [0.02, 0.42, -0.06],
      },
      {
        id: "lock-l",
        label: "座钟报时栓 L",
        kind: "lock",
        initialStep: 0,
        targetStep: 1,
        detentCount: 4,
        pos2D: [0.78, 0.5],
        pos3D: [1.48, 0.42, 0.14],
      },
    ],
    edges: [
      { from: "gear-a", to: "gear-b", stepDelta: 1 },
      { from: "gear-b", to: "lock-l", stepDelta: 1, requiresFromStep: 3 },
    ],
    defaultColors: {
      gearA: "#dfb156",
      gearB: "#c8923a",
      lockL: "#2b9389",
      caseBody: "#462b23",
    },
  },
};

export function getActiveClockworkPreset(): ClockworkPresetBoardConfig {
  return CLOCKWORK_PRESET_CONFIGS[ACTIVE_CLOCKWORK_PRESET_ID];
}
