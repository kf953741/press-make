export type RiderId =
  | "corvus-x"
  | "oni-zero"
  | "eclipse-00"
  | "kitsune-zero"
  | "beat-frog"
  | "pressmake";

export type Phase = "menu" | "playing" | "paused" | "cleared";

export interface AlpineTuning {
  carveSpeed: number;
  turnGrip: number;
  jetpackThrust: number;
  vfxIntensity: number;
  reducedMotion: boolean;
}

export interface AlpineInput {
  left: boolean;
  right: boolean;
  boost: boolean;
  jump: boolean;
  brake: boolean;
}

export interface RiderManifestEntry {
  id: RiderId;
  key: string;
  name: string;
  cnName: string;
  rideIcon: string;
  rideName: string;
  packName: string;
  accent: string;
  secondary: string;
  ink: string;
  thumb: string;
}

export interface RiderManifest {
  defaultRider: RiderId;
  riders: RiderManifestEntry[];
}

export interface SkiRing {
  id: string;
  x: number;
  y: number;
  z: number;
  radius: number;
  bonus: number;
  passed: boolean;
}

export interface JumpRamp {
  id: string;
  x: number;
  y: number;
  z: number;
  width: number;
  length: number;
  height: number;
  boostImpulse: number;
}

export interface AlpineProp {
  id: string;
  kind: "pine" | "rock" | "banner" | "beacon";
  x: number;
  y: number;
  z: number;
  scale: number;
  rotY: number;
}

export interface PlayerPose {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  carveAngle: number;
  pitch: number;
  speed: number;
  grounded: boolean;
  boosting: boolean;
  airTime: number;
  spinAngle: number;
  landingImpact: number;
  slopeNormalX: number;
  slopeNormalY: number;
  slopeNormalZ: number;
}

export interface AlpineState {
  phase: Phase;
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  combo: number;
  comboTimer: number;
  hull: number;
  maxHull: number;
  boostCharge: number;
  ringsPassed: number;
  passedRingIds: string[];
  totalRings: number;
  distance: number;
  courseLength: number;
  topSpeed: number;
  riderId: RiderId;
  player: PlayerPose;
  recentEvents: string[];
}

export interface SimEvent {
  event: string;
  intensity?: number;
  objectId?: string;
}

export interface ObjectRef {
  sceneId: string;
  objectId: string;
  kind: string;
  label: string;
  screenBounds?: { x: number; y: number; w: number; h: number };
}

export const RIDER_IDS: readonly RiderId[] = [
  "corvus-x",
  "oni-zero",
  "eclipse-00",
  "kitsune-zero",
  "beat-frog",
  "pressmake",
] as const;

export const DEFAULT_RIDERS: readonly RiderManifestEntry[] = [
  {
    id: "corvus-x",
    key: "1",
    name: "CORVUS-X",
    cnName: "黑曜鸦影",
    rideIcon: "⚔️",
    rideName: "黑曜绯红巨剑",
    packName: "机械鸦翼推进器",
    accent: "#FF2244",
    secondary: "#E6B64E",
    ink: "#160712",
    thumb: "./assets/fb/riders/corvus-x/thumb.jpg",
  },
  {
    id: "oni-zero",
    key: "2",
    name: "ONI-ZERO",
    cnName: "鬼面浪人",
    rideIcon: "⚡",
    rideName: "双叉浮空滑板",
    packName: "赛博雷神鼓环",
    accent: "#00E5FF",
    secondary: "#1D44CC",
    ink: "#09112E",
    thumb: "./assets/fb/riders/oni-zero/thumb.jpg",
  },
  {
    id: "eclipse-00",
    key: "3",
    name: "ECLIPSE-00",
    cnName: "星蚀圣骑",
    rideIcon: "🌙",
    rideName: "液态金弯月舟",
    packName: "同心日蚀光环",
    accent: "#FFB430",
    secondary: "#F2F4F8",
    ink: "#180E04",
    thumb: "./assets/fb/riders/eclipse-00/thumb.jpg",
  },
  {
    id: "kitsune-zero",
    key: "4",
    name: "Kitsune Zero",
    cnName: "霓虹赤狐",
    rideIcon: "⛩️",
    rideName: "神社御札浮板",
    packName: "鸟居灯笼喷口",
    accent: "#FF2EE6",
    secondary: "#D92B3A",
    ink: "#26061F",
    thumb: "./assets/fb/riders/kitsune-zero/thumb.jpg",
  },
  {
    id: "beat-frog",
    key: "5",
    name: "Beat-Frog",
    cnName: "潮酷音浪蛙",
    rideIcon: "📼",
    rideName: "复古霓虹磁带",
    packName: "双低音炮音箱",
    accent: "#6CE052",
    secondary: "#FF9B26",
    ink: "#130829",
    thumb: "./assets/fb/riders/beat-frog/thumb.jpg",
  },
  {
    id: "pressmake",
    key: "6",
    name: "PressMake",
    cnName: "街机黄滑手",
    rideIcon: "🏂",
    rideName: "街机黄竞速板",
    packName: "双罐竞速推进",
    accent: "#FFD43B",
    secondary: "#FF5333",
    ink: "#1A1E2E",
    thumb: "./assets/fb/riders/pressmake/thumb.jpg",
  },
] as const;
