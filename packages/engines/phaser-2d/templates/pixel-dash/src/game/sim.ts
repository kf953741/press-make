export type GamePhase = "menu" | "playing" | "upgrade" | "cleared" | "failed";

export interface DashTuningValues {
  runSpeed: number;
  jumpVelocity: number;
  gravity: number;
  coyoteMs: number;
  doubleJump: boolean;
  reducedMotion: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  jump: boolean;
  dash: boolean;
  up?: boolean;
  down?: boolean;
}

export type SimCue =
  | "jump"
  | "double_jump"
  | "wall_jump"
  | "wall_slide"
  | "dash"
  | "spring"
  | "crystal"
  | "crumble"
  | "checkpoint"
  | "footstep"
  | "land"
  | "coin"
  | "laser_hit"
  | "portal_clear";

export interface SimEvent {
  tick: number;
  event:
    | "game_start"
    | "game_restart"
    | "objective_hit"
    | "boost"
    | "upgrade_offered"
    | "upgrade_selected"
    | "hazard_hit"
    | "run_clear"
    | "run_fail";
  cue?: SimCue;
  x?: number;
  y?: number;
  message?: string;
}

export type PlatformKind = "rooftop" | "bridge" | "crumble" | "wall";
export type AccentTheme = "cyan" | "magenta" | "amber" | "mint" | "coral" | "gold";

export interface RooftopProp {
  kind: "water-tower" | "ac-unit" | "steam-vent" | "billboard" | "antenna" | "railing";
  offsetX: number;
  width?: number;
  accent?: AccentTheme;
  signText?: string;
}

export interface PlatformRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: PlatformKind;
  accent: AccentTheme;
  /** Crumble state: "solid" -> "shaking" (36 ticks) -> "broken" (180 ticks) -> "solid" */
  crumbleState: "solid" | "shaking" | "broken";
  crumbleTimer: number;
  props: RooftopProp[];
}

export interface LanternItem {
  id: string;
  x: number;
  y: number;
  collected: boolean;
  bonus?: boolean;
}

export interface JumpPadItem {
  id: string;
  x: number;
  y: number;
  w: number;
  power: number;
  compressTicks: number;
}

export type JumpPadVisualState = "idle" | "compressed" | "extended";

/** 4 ticks (~67ms) compression anticipation followed by 12 ticks (200ms) extended vertical launch. */
export const SPRING_COMPRESS_TICKS = 4;
export const SPRING_EXTEND_TICKS = 12;
export const SPRING_TOTAL_ANIM_TICKS = SPRING_COMPRESS_TICKS + SPRING_EXTEND_TICKS;

export function getJumpPadVisualState(pad: Pick<JumpPadItem, "compressTicks">): JumpPadVisualState {
  if (pad.compressTicks > SPRING_EXTEND_TICKS) return "compressed";
  if (pad.compressTicks > 0) return "extended";
  return "idle";
}

export interface DashCrystalItem {
  id: string;
  x: number;
  y: number;
  active: boolean;
  respawnTicks: number;
}

export interface PulseLaserItem {
  id: string;
  x: number;
  y1: number;
  y2: number;
  cycleTicks: number;
  phaseOffset: number;
  safeTicks: number;
  warnTicks: number;
  /** Computed each tick for rendering & hit checks */
  mode: "safe" | "warn" | "active";
  modeProgress: number;
}

export interface HazardCoilItem {
  id: string;
  x: number;
  y: number;
  w: number;
}

export interface CheckpointItem {
  id: string;
  x: number;
  y: number;
  activated: boolean;
}

export interface DashUpgrade {
  id: string;
  title: string;
  desc: string;
}

export const DASH_UPGRADES: readonly DashUpgrade[] = [
  { id: "wind-stride", title: "疾风步法", desc: "跳跃高度 +14%，空中转向与蹬墙加速全面强化" },
  { id: "lantern-aura", title: "星币磁吸", desc: "自动吸附周围 96px 的数据星币，并立刻恢复 1 点护盾" },
];

export type SpeedrunGrade = "S" | "A" | "B";

export interface DashState {
  phase: GamePhase;
  sceneId: string;
  seed: number;
  tick: number;
  runTicks: number;
  speedrunMs: number;
  deaths: number;
  grade: SpeedrunGrade | null;
  score: number;
  combo: number;
  hull: number;
  maxHull: number;
  lanternsCollected: number;
  totalLanterns: number;
  upgradeOffered: boolean;
  activeUpgradeIds: string[];
  auraRadius: number;
  dashCooldownTicks: number;
  respawnTicksLeft: number;
  respawnTargetX: number;
  respawnTargetY: number;
  checkpointX: number;
  checkpointY: number;
  player: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    facing: 1 | -1;
    grounded: boolean;
    coyoteLeftMs: number;
    jumpBufferMs: number;
    airJumpsLeft: number;
    prevJumpHeld: boolean;
    prevDashHeld: boolean;
    dashTicksLeft: number;
    dashDirX: number;
    dashDirY: number;
    wallSlideDir: -1 | 0 | 1;
    wallCoyoteDir: -1 | 0 | 1;
    wallCoyoteMs: number;
    wallJumpLockTicks: number;
    invulnTicks: number;
    flipTicksLeft: number;
    springBoostActive: boolean;
    landSquashTicks: number;
    footstepAccum: number;
    justTeleported: boolean;
  };
  platforms: PlatformRect[];
  lanterns: LanternItem[];
  jumpPads: JumpPadItem[];
  crystals: DashCrystalItem[];
  lasers: PulseLaserItem[];
  hazardCoils: HazardCoilItem[];
  checkpoints: CheckpointItem[];
  goal: { x: number; y: number };
  recentEvents: Array<{ tick: number; event: string }>;
}

export const FIXED_DT = 1 / 60;
export const PLAYER_HALF_W = 13;
export const PLAYER_HALF_H = 18;
export const DASH_TICKS = 9;
export const DASH_COOLDOWN_TICKS = 36;
const DASH_SPEED_MULTIPLIER = 2.85;
const CRUMBLE_SHAKE_TICKS = 36; // 0.60s warning before shattering
const CRUMBLE_RESPAWN_TICKS = 180; // 3.0s restore
const CRYSTAL_RESPAWN_TICKS = 150; // 2.5s auto respawn
const RESPAWN_PAUSE_TICKS = 15; // 250ms lightning respawn

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makePlatform(
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: AccentTheme,
  kind: PlatformKind = "rooftop",
  props: RooftopProp[] = [],
): PlatformRect {
  return {
    id,
    x,
    y,
    w,
    h,
    kind,
    accent,
    crumbleState: "solid",
    crumbleTimer: 0,
    props,
  };
}

function computeLaserState(laser: PulseLaserItem, tick: number): void {
  const pos = (tick + laser.phaseOffset) % laser.cycleTicks;
  if (pos < laser.safeTicks) {
    laser.mode = "safe";
    laser.modeProgress = pos / Math.max(1, laser.safeTicks);
  } else if (pos < laser.safeTicks + laser.warnTicks) {
    laser.mode = "warn";
    laser.modeProgress = (pos - laser.safeTicks) / Math.max(1, laser.warnTicks);
  } else {
    laser.mode = "active";
    const activeLen = Math.max(1, laser.cycleTicks - laser.safeTicks - laser.warnTicks);
    laser.modeProgress = (pos - laser.safeTicks - laser.warnTicks) / activeLen;
  }
}

interface CourseBlueprint {
  platforms: PlatformRect[];
  lanterns: LanternItem[];
  jumpPads: JumpPadItem[];
  crystals: DashCrystalItem[];
  lasers: PulseLaserItem[];
  hazardCoils: HazardCoilItem[];
  checkpoints: CheckpointItem[];
  goal: { x: number; y: number };
}

function buildCourse(seed: number): CourseBlueprint {
  const rng = createMulberry32(seed ^ 0x9e3779b9);
  const signPool = ["NEO-9", "DASH", "CYBER", "PULSE", "SKY07", "FOX//"];
  const pickSign = () => signPool[Math.floor(rng() * signPool.length)]!;

  const platforms: PlatformRect[] = [
    // Section 1 — Neon Takeoff
    makePlatform("roof-start", -120, 360, 620, 340, "cyan", "rooftop", [
      { kind: "water-tower", offsetX: 54 },
      { kind: "railing", offsetX: 165, width: 140 },
      { kind: "ac-unit", offsetX: 318 },
      { kind: "steam-vent", offsetX: 432 },
      { kind: "antenna", offsetX: 120 },
    ]),
    makePlatform("roof-1", 610, 332, 280, 368, "magenta", "rooftop", [
      { kind: "billboard", offsetX: 72, accent: "magenta", signText: pickSign() },
      { kind: "ac-unit", offsetX: 148 },
    ]),
    // High optional bonus sky bridge reachable from Spring #1
    makePlatform("roof-1-high", 915, 174, 150, 22, "amber", "bridge", [
      { kind: "antenna", offsetX: 128 },
    ]),

    // Section 2 — Springboard Skyline & Crumbling Neon Glass
    makePlatform("roof-2", 1010, 274, 250, 426, "cyan", "rooftop", [
      { kind: "railing", offsetX: 34, width: 96 },
      { kind: "steam-vent", offsetX: 165 },
      { kind: "billboard", offsetX: 204, accent: "cyan", signText: pickSign() },
    ]),
    makePlatform("glass-1", 1332, 274, 108, 18, "cyan", "crumble"),
    makePlatform("glass-2", 1508, 252, 108, 18, "cyan", "crumble"),
    makePlatform("roof-3", 1680, 266, 290, 434, "mint", "rooftop", [
      { kind: "water-tower", offsetX: 224 },
      { kind: "ac-unit", offsetX: 128 },
    ]),

    // Section 3 — Crystal Dash Chasm (High Crystal Line + Lower Safety Eaves)
    makePlatform("roof-3b", 2075, 382, 185, 318, "coral", "rooftop", [
      { kind: "ac-unit", offsetX: 46 },
    ]),
    makePlatform("roof-3c", 2370, 368, 175, 332, "magenta", "rooftop", [
      { kind: "steam-vent", offsetX: 60 },
      { kind: "railing", offsetX: 98, width: 58 },
    ]),
    makePlatform("roof-4", 2640, 280, 320, 420, "cyan", "rooftop", [
      { kind: "billboard", offsetX: 112, accent: "amber", signText: pickSign() },
      { kind: "ac-unit", offsetX: 258 },
    ]),

    // Section 4 — Wall-Jump Tower & Pulse Lasers
    makePlatform("roof-5-base", 3045, 340, 285, 360, "amber", "rooftop", [
      { kind: "steam-vent", offsetX: 44 },
    ]),
    // Wall-jump left chimney pillar (62px head clearance below at y=278..340)
    makePlatform("roof-wall-l", 3238, 114, 48, 164, "cyan", "wall", [
      { kind: "antenna", offsetX: 24 },
    ]),
    // Wall-jump right spire tower (104px chimney width: 3286 -> 3390)
    makePlatform("roof-wall-r", 3390, 168, 224, 532, "magenta", "rooftop", [
      { kind: "billboard", offsetX: 54, accent: "magenta", signText: pickSign() },
      { kind: "railing", offsetX: 138, width: 64 },
    ]),
    makePlatform("glass-3", 3684, 214, 110, 18, "cyan", "crumble"),

    // Section 5 — Final Hyper-Dash & Neon Portal
    makePlatform("roof-6", 3860, 278, 245, 422, "cyan", "rooftop", [
      { kind: "ac-unit", offsetX: 112 },
      { kind: "steam-vent", offsetX: 158 },
    ]),
    makePlatform("roof-goal", 4390, 268, 390, 432, "gold", "rooftop", [
      { kind: "railing", offsetX: 28, width: 96 },
      { kind: "billboard", offsetX: 328, accent: "gold", signText: "EXIT" },
    ]),
  ];

  // 18 crisp star coins / data chips (main flow + high-risk high-reward bonus lines)
  const lanterns: LanternItem[] = [
    // Opening welcome arc
    { id: "lan-0", x: 240, y: 316, collected: false },
    { id: "lan-1", x: 382, y: 294, collected: false },
    { id: "lan-2", x: 554, y: 274, collected: false },
    // Springboard skyline
    { id: "lan-3", x: 722, y: 290, collected: false },
    { id: "lan-4", x: 990, y: 132, collected: false, bonus: true },
    { id: "lan-5", x: 1130, y: 230, collected: false },
    // Crumbling glass sprint
    { id: "lan-6", x: 1386, y: 230, collected: false },
    { id: "lan-7", x: 1562, y: 208, collected: false },
    { id: "lan-8", x: 1848, y: 222, collected: false },
    // Crystal chasm (2 high bonus + 1 lower route)
    { id: "lan-9", x: 2258, y: 184, collected: false, bonus: true },
    { id: "lan-10", x: 2512, y: 178, collected: false, bonus: true },
    { id: "lan-11", x: 2456, y: 322, collected: false },
    // Laser jump bonus
    { id: "lan-12", x: 2838, y: 152, collected: false, bonus: true },
    // Wall-jump chimney & summit
    { id: "lan-13", x: 3338, y: 204, collected: false, bonus: true },
    { id: "lan-14", x: 3488, y: 124, collected: false, bonus: true },
    { id: "lan-15", x: 3738, y: 170, collected: false },
    // Final crystal approach
    { id: "lan-16", x: 4235, y: 150, collected: false },
    { id: "lan-17", x: 4352, y: 212, collected: false },
  ];

  const jumpPads: JumpPadItem[] = [
    { id: "spring-1", x: 842, y: 332, w: 38, power: 760, compressTicks: 0 },
    { id: "spring-2", x: 2212, y: 382, w: 38, power: 750, compressTicks: 0 },
    { id: "spring-3", x: 3288, y: 340, w: 38, power: 720, compressTicks: 0 },
    { id: "spring-4", x: 4056, y: 278, w: 38, power: 745, compressTicks: 0 },
  ];

  const crystals: DashCrystalItem[] = [
    { id: "crys-1", x: 2135, y: 222, active: true, respawnTicks: 0 },
    { id: "crys-2", x: 2385, y: 204, active: true, respawnTicks: 0 },
    { id: "crys-3", x: 4235, y: 198, active: true, respawnTicks: 0 },
  ];

  const lasers: PulseLaserItem[] = [
    {
      id: "laser-1",
      x: 2838,
      y1: 188,
      y2: 280,
      cycleTicks: 156,
      phaseOffset: 10,
      safeTicks: 76,
      warnTicks: 42,
      mode: "safe",
      modeProgress: 0,
    },
    {
      id: "laser-2",
      x: 3538,
      y1: 88,
      y2: 168,
      cycleTicks: 156,
      phaseOffset: 82,
      safeTicks: 78,
      warnTicks: 42,
      mode: "safe",
      modeProgress: 0,
    },
  ];
  for (const l of lasers) computeLaserState(l, 0);

  const hazardCoils: HazardCoilItem[] = [
    { id: "coil-1", x: 3148, y: 340, w: 54 },
  ];

  const checkpoints: CheckpointItem[] = [
    { id: "cp-1", x: 1742, y: 266, activated: false },
    { id: "cp-2", x: 2708, y: 280, activated: false },
    { id: "cp-3", x: 3918, y: 278, activated: false },
  ];

  return {
    platforms,
    lanterns,
    jumpPads,
    crystals,
    lasers,
    hazardCoils,
    checkpoints,
    goal: { x: 4592, y: 212 },
  };
}

export function computeSpeedrunGrade(
  speedrunMs: number,
  lanternsCollected: number,
  deaths: number,
): SpeedrunGrade {
  if (deaths === 0 && (speedrunMs <= 34_000 || lanternsCollected >= 14)) return "S";
  if (deaths <= 1 && (speedrunMs <= 48_000 || lanternsCollected >= 10)) return "A";
  return "B";
}

export class PixelDashSim {
  public readonly sceneId = "rooftop-run";
  public tuning: DashTuningValues;
  public state: DashState;

  constructor(initialTuning: DashTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.state = this.makeFreshState(seed, "menu");
  }

  private makeFreshState(seed: number, phase: GamePhase): DashState {
    const course = buildCourse(seed);
    return {
      phase,
      sceneId: this.sceneId,
      seed,
      tick: 0,
      runTicks: 0,
      speedrunMs: 0,
      deaths: 0,
      grade: null,
      score: 0,
      combo: 0,
      hull: 3,
      maxHull: 3,
      lanternsCollected: 0,
      totalLanterns: course.lanterns.length,
      upgradeOffered: false,
      activeUpgradeIds: [],
      auraRadius: 32,
      dashCooldownTicks: 0,
      respawnTicksLeft: 0,
      respawnTargetX: 90,
      respawnTargetY: 360 - PLAYER_HALF_H,
      checkpointX: 90,
      checkpointY: 360 - PLAYER_HALF_H,
      player: {
        x: 90,
        y: 360 - PLAYER_HALF_H,
        vx: 0,
        vy: 0,
        facing: 1,
        grounded: true,
        coyoteLeftMs: this.tuning.coyoteMs,
        jumpBufferMs: 0,
        airJumpsLeft: this.tuning.doubleJump ? 1 : 0,
        prevJumpHeld: false,
        prevDashHeld: false,
        dashTicksLeft: 0,
        dashDirX: 1,
        dashDirY: 0,
        wallSlideDir: 0,
        wallCoyoteDir: 0,
        wallCoyoteMs: 0,
        wallJumpLockTicks: 0,
        invulnTicks: 0,
        flipTicksLeft: 0,
        springBoostActive: false,
        landSquashTicks: 0,
        footstepAccum: 0,
        justTeleported: false,
      },
      platforms: course.platforms,
      lanterns: course.lanterns,
      jumpPads: course.jumpPads,
      crystals: course.crystals,
      lasers: course.lasers,
      hazardCoils: course.hazardCoils,
      checkpoints: course.checkpoints,
      goal: course.goal,
      recentEvents: [],
    };
  }

  getTuning(): DashTuningValues {
    return { ...this.tuning };
  }

  get boostCharge(): number {
    return 1 - this.state.dashCooldownTicks / DASH_COOLDOWN_TICKS;
  }

  applyTuningPatch(patch: Partial<DashTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    this.state.phase = "playing";
    const ev: SimEvent = { tick: 0, event: "game_start", message: "霓虹屋顶速通启动！" };
    this.recordEvent(ev);
    return [ev];
  }

  restart(seed?: number, autoPlay = true): SimEvent[] {
    const nextSeed = seed ?? this.state.seed;
    this.state = this.makeFreshState(nextSeed, autoPlay ? "playing" : "menu");
    const ev: SimEvent = {
      tick: 0,
      event: autoPlay ? "game_restart" : "game_start",
      ...(autoPlay ? { message: "已秒回霓虹起点" } : {}),
    };
    this.recordEvent(ev);
    return [ev];
  }

  selectUpgrade(upgradeId: string): SimEvent[] {
    if (this.state.phase !== "upgrade") return [];
    const chosen = DASH_UPGRADES.find((u) => u.id === upgradeId) ?? DASH_UPGRADES[0]!;
    this.state.activeUpgradeIds.push(chosen.id);
    if (chosen.id === "lantern-aura") {
      this.state.auraRadius = 96;
      this.state.hull = Math.min(this.state.maxHull, this.state.hull + 1);
    }
    this.state.phase = "playing";
    const ev: SimEvent = {
      tick: this.state.tick,
      event: "upgrade_selected",
      x: this.state.player.x,
      y: this.state.player.y,
      message: `装载模块：${chosen.title}`,
    };
    this.recordEvent(ev);
    return [ev];
  }

  private triggerDamage(events: SimEvent[], reasonMsg: string, cue: SimCue = "laser_hit"): boolean {
    const s = this.state;
    const p = s.player;
    s.hull = Math.max(0, s.hull - 1);
    s.deaths += 1;
    s.combo = 0;

    const ev: SimEvent = {
      tick: s.tick,
      event: "hazard_hit",
      cue,
      x: p.x,
      y: p.y,
      message: reasonMsg,
    };
    this.recordEvent(ev);
    events.push(ev);

    if (s.hull <= 0) {
      s.phase = "failed";
      const failEv: SimEvent = { tick: s.tick, event: "run_fail", x: p.x, y: p.y };
      this.recordEvent(failEv);
      events.push(failEv);
      return true;
    }

    // Lightning 250ms respawn at latest safe checkpoint (or nearest safe rooftop behind)
    let safeX = s.checkpointX;
    let safeY = s.checkpointY;
    for (const plat of s.platforms) {
      if (plat.kind === "rooftop" && plat.x <= p.x && plat.x + 56 > safeX) {
        // Keep checkpoint if already past it, otherwise fallback to solid roof
        if (plat.x + 56 > s.checkpointX && s.checkpointX === 90 && p.x > 650) {
          safeX = plat.x + Math.min(72, plat.w * 0.35);
          safeY = plat.y - PLAYER_HALF_H;
        }
      }
    }

    s.respawnTicksLeft = RESPAWN_PAUSE_TICKS;
    s.respawnTargetX = safeX;
    s.respawnTargetY = safeY;
    p.vx = 0;
    p.vy = 0;
    p.dashTicksLeft = 0;
    p.springBoostActive = false;
    p.wallSlideDir = 0;
    return false;
  }

  step(input: SimInput): SimEvent[] {
    const s = this.state;
    if (s.phase !== "playing") return [];
    s.tick += 1;
    s.runTicks += 1;
    s.speedrunMs = Math.round((s.runTicks / 60) * 1000);
    const events: SimEvent[] = [];
    const p = s.player;
    p.justTeleported = false;

    // Update timed stage props (springs, crystals, crumbling glass, pulse lasers)
    for (const pad of s.jumpPads) {
      if (pad.compressTicks > 0) pad.compressTicks -= 1;
    }
    for (const crys of s.crystals) {
      if (!crys.active) {
        crys.respawnTicks -= 1;
        if (crys.respawnTicks <= 0) {
          crys.active = true;
          crys.respawnTicks = 0;
        }
      }
    }
    for (const plat of s.platforms) {
      if (plat.kind !== "crumble") continue;
      if (plat.crumbleState === "shaking") {
        plat.crumbleTimer -= 1;
        if (plat.crumbleTimer <= 0) {
          plat.crumbleState = "broken";
          plat.crumbleTimer = CRUMBLE_RESPAWN_TICKS;
          events.push({
            tick: s.tick,
            event: "boost",
            cue: "crumble",
            x: plat.x + plat.w * 0.5,
            y: plat.y + plat.h * 0.5,
          });
        }
      } else if (plat.crumbleState === "broken") {
        plat.crumbleTimer -= 1;
        if (plat.crumbleTimer <= 0) {
          plat.crumbleState = "solid";
          plat.crumbleTimer = 0;
        }
      }
    }
    for (const laser of s.lasers) {
      computeLaserState(laser, s.tick);
    }

    // Fast 250ms shatter-and-reform checkpoint respawn
    if (s.respawnTicksLeft > 0) {
      s.respawnTicksLeft -= 1;
      p.prevJumpHeld = input.jump;
      p.prevDashHeld = input.dash;
      if (s.respawnTicksLeft === 0) {
        p.x = s.respawnTargetX;
        p.y = s.respawnTargetY;
        p.vx = 0;
        p.vy = 0;
        p.grounded = true;
        p.coyoteLeftMs = this.tuning.coyoteMs;
        p.airJumpsLeft = this.tuning.doubleJump ? 1 : 0;
        p.dashTicksLeft = 0;
        p.springBoostActive = false;
        s.dashCooldownTicks = 0;
        p.invulnTicks = 45;
        p.wallSlideDir = 0;
        p.wallCoyoteMs = 0;
        p.wallJumpLockTicks = 0;
        p.justTeleported = true;
        // Restore any broken crumbling glass so checkpoint retries never wait
        for (const plat of s.platforms) {
          if (plat.kind === "crumble") {
            plat.crumbleState = "solid";
            plat.crumbleTimer = 0;
          }
        }
        // Restore nearby crystals immediately on respawn
        for (const crys of s.crystals) {
          crys.active = true;
          crys.respawnTicks = 0;
        }
      }
      return events;
    }

    if (p.invulnTicks > 0) p.invulnTicks -= 1;
    if (p.flipTicksLeft > 0) p.flipTicksLeft -= 1;
    if (p.landSquashTicks > 0) p.landSquashTicks -= 1;
    if (p.wallJumpLockTicks > 0) p.wallJumpLockTicks -= 1;

    const moveDir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const vertDir = (input.down ? 1 : 0) - (input.up ? 1 : 0);
    const windStride = s.activeUpgradeIds.includes("wind-stride");

    // 1. 8-Direction Air / Ground Dash
    const dashPressed = input.dash && !p.prevDashHeld;
    p.prevDashHeld = input.dash;
    s.dashCooldownTicks = Math.max(0, s.dashCooldownTicks - 1);
    if (p.dashTicksLeft === 0 && moveDir !== 0 && p.wallJumpLockTicks === 0) {
      p.facing = moveDir > 0 ? 1 : -1;
    }

    if (dashPressed && s.dashCooldownTicks === 0) {
      // Determine 8-way dash direction: if no vertical/horizontal held, dash straight forward!
      let dx = moveDir;
      let dy = vertDir;
      if (dx === 0 && dy === 0) {
        dx = p.facing;
      } else if (dx === 0 && dy !== 0 && p.grounded && dy > 0) {
        // Don't dash straight into the floor while grounded
        dx = p.facing;
        dy = 0;
      }
      const len = Math.hypot(dx, dy) || 1;
      p.dashDirX = dx / len;
      p.dashDirY = dy / len;
      if (dx !== 0) p.facing = dx > 0 ? 1 : -1;
      p.dashTicksLeft = DASH_TICKS;
      s.dashCooldownTicks = DASH_COOLDOWN_TICKS;
      p.wallSlideDir = 0;
      p.wallJumpLockTicks = 0;
      p.flipTicksLeft = 0;
      p.springBoostActive = false;
      const ev: SimEvent = { tick: s.tick, event: "boost", cue: "dash", x: p.x, y: p.y };
      this.recordEvent(ev);
      events.push(ev);
    }

    const dashing = p.dashTicksLeft > 0;
    if (dashing) {
      p.dashTicksLeft -= 1;
      const dashSpeed = this.tuning.runSpeed * DASH_SPEED_MULTIPLIER;
      p.vx = p.dashDirX * dashSpeed;
      p.vy = p.dashDirY * dashSpeed;
      if (p.dashTicksLeft === 0) {
        // Carry crisp momentum out of dash instead of dead-stopping
        p.vx = Math.max(-this.tuning.runSpeed * 1.15, Math.min(this.tuning.runSpeed * 1.15, p.vx * 0.45));
        p.vy = Math.max(-this.tuning.jumpVelocity * 0.55, Math.min(260, p.vy * 0.45));
      }
    } else if (p.wallJumpLockTicks > 0) {
      // Brief momentum preserve right after kicking off a wall
      p.vx += (moveDir * this.tuning.runSpeed - p.vx) * 0.09;
    } else {
      const accel = p.grounded ? 0.38 : windStride ? 0.33 : 0.25;
      p.vx += (moveDir * this.tuning.runSpeed - p.vx) * accel;
      if (Math.abs(p.vx) < 2 && moveDir === 0) p.vx = 0;
    }

    // 2. Coyote Time, Wall Coyote & Jump Buffer (120ms)
    const jumpPressed = input.jump && !p.prevJumpHeld;
    p.prevJumpHeld = input.jump;
    if (jumpPressed) {
      p.jumpBufferMs = 120;
    } else if (p.jumpBufferMs > 0) {
      p.jumpBufferMs = Math.max(0, p.jumpBufferMs - FIXED_DT * 1000);
    }

    if (p.grounded) {
      p.coyoteLeftMs = this.tuning.coyoteMs;
      p.airJumpsLeft = this.tuning.doubleJump ? 1 : 0;
      p.wallCoyoteMs = 0;
      p.wallCoyoteDir = 0;
    } else {
      p.coyoteLeftMs = Math.max(0, p.coyoteLeftMs - FIXED_DT * 1000);
      if (p.wallSlideDir !== 0) {
        p.wallCoyoteDir = p.wallSlideDir;
        p.wallCoyoteMs = 110;
      } else if (p.wallCoyoteMs > 0) {
        p.wallCoyoteMs = Math.max(0, p.wallCoyoteMs - FIXED_DT * 1000);
        if (p.wallCoyoteMs === 0) p.wallCoyoteDir = 0;
      }
    }

    if (!dashing && p.jumpBufferMs > 0) {
      const jumpVelocity = windStride
        ? Math.min(760, Math.round(this.tuning.jumpVelocity * 1.14))
        : this.tuning.jumpVelocity;
      if (p.coyoteLeftMs > 0) {
        p.vy = -jumpVelocity;
        p.grounded = false;
        p.springBoostActive = false;
        p.coyoteLeftMs = 0;
        p.jumpBufferMs = 0;
        const ev: SimEvent = { tick: s.tick, event: "boost", cue: "jump", x: p.x, y: p.y + PLAYER_HALF_H };
        this.recordEvent(ev);
        events.push(ev);
      } else if (p.wallCoyoteMs > 0 && p.wallCoyoteDir !== 0) {
        // Crisp Celeste-style Wall Jump!
        const kickDir = -p.wallCoyoteDir as 1 | -1;
        p.vx = kickDir * this.tuning.runSpeed * (windStride ? 1.24 : 1.16);
        p.vy = -jumpVelocity * 0.96;
        p.facing = kickDir;
        p.springBoostActive = false;
        p.wallSlideDir = 0;
        p.wallCoyoteMs = 0;
        p.wallCoyoteDir = 0;
        p.wallJumpLockTicks = 8;
        p.jumpBufferMs = 0;
        const ev: SimEvent = {
          tick: s.tick,
          event: "boost",
          cue: "wall_jump",
          x: p.x - kickDir * PLAYER_HALF_W,
          y: p.y,
        };
        this.recordEvent(ev);
        events.push(ev);
      } else if (p.airJumpsLeft > 0 && this.tuning.doubleJump) {
        p.vy = -jumpVelocity * 0.92;
        p.airJumpsLeft -= 1;
        p.jumpBufferMs = 0;
        p.springBoostActive = false;
        p.flipTicksLeft = 0;
        const ev: SimEvent = { tick: s.tick, event: "boost", cue: "double_jump", x: p.x, y: p.y + 8 };
        this.recordEvent(ev);
        events.push(ev);
      }
    }

    // Variable jump height cut when releasing jump early (never cut mechanical spring launches!)
    if (!dashing && !p.springBoostActive && !input.jump && p.vy < -170) {
      p.vy *= 0.82;
    }

    // 3. Gravity with Apex Hang & Wall-Slide Terminal Velocity
    if (!dashing) {
      const inApex = !p.grounded && input.jump && Math.abs(p.vy) < 88;
      const gravMult = inApex ? 0.56 : p.vy > 0 ? 1.1 : 1.0;
      p.vy = Math.min(920, p.vy + this.tuning.gravity * gravMult * FIXED_DT);
      if (p.vy >= 0) {
        p.springBoostActive = false;
      }
      if (p.wallSlideDir !== 0 && p.vy > 135) {
        p.vy = 135;
      }
    }

    // 4. Horizontal movement & solid wall collision (side faces of rooftops & wall towers)
    const prevX = p.x;
    const prevY = p.y;
    const prevBottom = prevY + PLAYER_HALF_H;
    const prevTop = prevY - PLAYER_HALF_H;

    p.x = Math.max(-80, p.x + p.vx * FIXED_DT);
    let touchedWallDir: -1 | 0 | 1 = 0;

    for (const plat of s.platforms) {
      if (plat.kind === "crumble" && plat.crumbleState === "broken") continue;
      if (plat.kind === "bridge" || plat.kind === "crumble") continue; // thin one-way ledges
      // Only check side wall if vertically overlapping below the top bevel (12px ledge step forgiveness)
      if (prevBottom <= plat.y + 12 || prevTop >= plat.y + plat.h - 4) continue;

      if (p.vx > 0 && prevX + PLAYER_HALF_W <= plat.x + 6 && p.x + PLAYER_HALF_W > plat.x) {
        p.x = plat.x - PLAYER_HALF_W;
        p.vx = 0;
        touchedWallDir = 1;
      } else if (
        p.vx < 0 &&
        prevX - PLAYER_HALF_W >= plat.x + plat.w - 6 &&
        p.x - PLAYER_HALF_W < plat.x + plat.w
      ) {
        p.x = plat.x + plat.w + PLAYER_HALF_W;
        p.vx = 0;
        touchedWallDir = -1;
      }
    }

    // 5. Vertical movement & top landing / wall underside check
    p.y += p.vy * FIXED_DT;
    let landed = false;
    let landedPlat: PlatformRect | null = null;
    const nextBottom = p.y + PLAYER_HALF_H;
    const nextTop = p.y - PLAYER_HALF_H;

    if (p.vy >= 0) {
      for (const plat of s.platforms) {
        if (plat.kind === "crumble" && plat.crumbleState === "broken") continue;
        if (
          p.x + PLAYER_HALF_W > plat.x + 1 &&
          p.x - PLAYER_HALF_W < plat.x + plat.w - 1 &&
          prevBottom <= plat.y + 12 &&
          nextBottom >= plat.y
        ) {
          p.y = plat.y - PLAYER_HALF_H;
          p.vy = 0;
          landed = true;
          landedPlat = plat;
          break;
        }
      }
    } else {
      // Head bonk only against solid "wall" blocks (not thin bridges)
      for (const plat of s.platforms) {
        if (plat.kind !== "wall") continue;
        if (
          p.x + PLAYER_HALF_W > plat.x + 2 &&
          p.x - PLAYER_HALF_W < plat.x + plat.w - 2 &&
          prevTop >= plat.y + plat.h - 10 &&
          nextTop <= plat.y + plat.h
        ) {
          p.y = plat.y + plat.h + PLAYER_HALF_H;
          p.vy = 0;
          break;
        }
      }
    }

    const wasGrounded = p.grounded;
    p.grounded = landed;
    if (landed) {
      p.springBoostActive = false;
    }
    if (!wasGrounded && landed) {
      p.landSquashTicks = 6;
      p.flipTicksLeft = 0;
      events.push({ tick: s.tick, event: "boost", cue: "land", x: p.x, y: p.y + PLAYER_HALF_H });
    }

    // Trigger crumbling glass shake when stepped on!
    if (landedPlat && landedPlat.kind === "crumble" && landedPlat.crumbleState === "solid") {
      landedPlat.crumbleState = "shaking";
      landedPlat.crumbleTimer = CRUMBLE_SHAKE_TICKS;
    }

    // Footstep cadence while running on rooftops
    if (p.grounded && Math.abs(p.vx) > 70 && !dashing) {
      p.footstepAccum += Math.abs(p.vx) * FIXED_DT;
      if (p.footstepAccum >= 54) {
        p.footstepAccum = 0;
        events.push({ tick: s.tick, event: "boost", cue: "footstep", x: p.x, y: p.y + PLAYER_HALF_H });
      }
    } else {
      p.footstepAccum = 0;
    }

    // Detect Wall Slide against adjacent rooftop/wall face while airborne and descending
    p.wallSlideDir = 0;
    if (!p.grounded && !dashing && p.vy > 0) {
      const probeDir: -1 | 0 | 1 = touchedWallDir !== 0 ? touchedWallDir : (moveDir as -1 | 0 | 1);
      if (probeDir !== 0) {
        for (const plat of s.platforms) {
          if (plat.kind === "bridge" || plat.kind === "crumble") continue;
          const vertOverlap = p.y + PLAYER_HALF_H > plat.y + 10 && p.y - PLAYER_HALF_H < plat.y + plat.h - 6;
          if (!vertOverlap) continue;
          if (probeDir === 1 && Math.abs(p.x + PLAYER_HALF_W - plat.x) <= 4) {
            p.wallSlideDir = 1;
            p.facing = 1;
            break;
          }
          if (probeDir === -1 && Math.abs(p.x - PLAYER_HALF_W - (plat.x + plat.w)) <= 4) {
            p.wallSlideDir = -1;
            p.facing = -1;
            break;
          }
        }
      }
      if (p.wallSlideDir !== 0 && s.tick % 12 === 0) {
        events.push({
          tick: s.tick,
          event: "boost",
          cue: "wall_slide",
          x: p.x + p.wallSlideDir * PLAYER_HALF_W,
          y: p.y,
        });
      }
    }

    // 6. Neon Jump Pads — immediate clean vertical launch (upright Jump pose, never flipped upside-down!)
    for (const pad of s.jumpPads) {
      if (
        p.x + PLAYER_HALF_W > pad.x - pad.w * 0.5 &&
        p.x - PLAYER_HALF_W < pad.x + pad.w * 0.5 &&
        p.y + PLAYER_HALF_H >= pad.y - 24 &&
        p.y + PLAYER_HALF_H <= pad.y + 14 &&
        p.vy >= -40
      ) {
        pad.compressTicks = SPRING_TOTAL_ANIM_TICKS;
        p.y = Math.min(p.y, pad.y - PLAYER_HALF_H - 6);
        p.vy = -pad.power;
        p.grounded = false;
        p.springBoostActive = true;
        p.coyoteLeftMs = 0;
        p.dashTicksLeft = 0;
        p.wallSlideDir = 0;
        p.wallJumpLockTicks = 0;
        p.airJumpsLeft = this.tuning.doubleJump ? 1 : 0;
        p.flipTicksLeft = 0;
        const ev: SimEvent = { tick: s.tick, event: "boost", cue: "spring", x: pad.x, y: pad.y - 6 };
        this.recordEvent(ev);
        events.push(ev);
        break;
      }
    }

    // 7. Dash Recharge Crystals (instant dash refresh + bonus air jump!)
    for (const crys of s.crystals) {
      if (!crys.active) continue;
      if (Math.hypot(p.x - crys.x, p.y - crys.y) <= 28) {
        crys.active = false;
        crys.respawnTicks = CRYSTAL_RESPAWN_TICKS;
        s.dashCooldownTicks = 0;
        p.airJumpsLeft = this.tuning.doubleJump ? 1 : 0;
        s.score += 75;
        const ev: SimEvent = {
          tick: s.tick,
          event: "boost",
          cue: "crystal",
          x: crys.x,
          y: crys.y,
          message: "冲刺充能刷新！",
        };
        this.recordEvent(ev);
        events.push(ev);
      }
    }

    // 8. Checkpoints
    for (const cp of s.checkpoints) {
      if (cp.activated) continue;
      if (Math.abs(p.x - cp.x) <= 34 && Math.abs(p.y + PLAYER_HALF_H - cp.y) <= 64) {
        cp.activated = true;
        s.checkpointX = cp.x;
        s.checkpointY = cp.y - PLAYER_HALF_H;
        const ev: SimEvent = {
          tick: s.tick,
          event: "boost",
          cue: "checkpoint",
          x: cp.x,
          y: cp.y - 24,
          message: "已激活霓虹检查点",
        };
        this.recordEvent(ev);
        events.push(ev);
      }
    }

    // 9. Hazards: Active Pulse Lasers & Spark Coils
    if (p.invulnTicks === 0) {
      let hitHazard = false;
      for (const laser of s.lasers) {
        if (laser.mode !== "active") continue;
        if (
          Math.abs(p.x - laser.x) <= PLAYER_HALF_W + 4 &&
          p.y + PLAYER_HALF_H > laser.y1 + 4 &&
          p.y - PLAYER_HALF_H < laser.y2 - 4
        ) {
          hitHazard = true;
          break;
        }
      }
      if (!hitHazard) {
        for (const coil of s.hazardCoils) {
          if (
            p.x + PLAYER_HALF_W > coil.x + 4 &&
            p.x - PLAYER_HALF_W < coil.x + coil.w - 4 &&
            p.y + PLAYER_HALF_H > coil.y - 12 &&
            p.y - PLAYER_HALF_H < coil.y + 6
          ) {
            hitHazard = true;
            break;
          }
        }
      }
      if (hitHazard) {
        const failed = this.triggerDamage(events, "触碰脉冲陷阱！秒速重构…", "laser_hit");
        if (failed) return events;
        return events;
      }
    }

    // 10. Fall Pit Recovery / Fail
    if (p.y > 610) {
      const failed = this.triggerDamage(events, "坠入霓虹深渊！秒速重构…", "laser_hit");
      if (failed) return events;
      return events;
    }

    // 11. Collect Star Coins / Data Chips
    for (const lan of s.lanterns) {
      if (lan.collected) continue;
      if (Math.hypot(p.x - lan.x, p.y - lan.y) <= s.auraRadius) {
        lan.collected = true;
        s.lanternsCollected += 1;
        s.combo += 1;
        s.score += (lan.bonus ? 100 : 50) + s.combo * 15;
        const ev: SimEvent = {
          tick: s.tick,
          event: "objective_hit",
          cue: "coin",
          x: lan.x,
          y: lan.y,
        };
        this.recordEvent(ev);
        events.push(ev);
        if (!s.upgradeOffered && s.lanternsCollected >= 5) {
          s.upgradeOffered = true;
          s.phase = "upgrade";
          const upEv: SimEvent = {
            tick: s.tick,
            event: "upgrade_offered",
            message: "抵达中继站 · 选择霓虹芯片强化",
          };
          this.recordEvent(upEv);
          events.push(upEv);
          return events;
        }
      }
    }

    // 12. Goal Neon Cyber Portal Check
    if (Math.hypot(p.x - s.goal.x, p.y - s.goal.y) <= 58) {
      s.phase = "cleared";
      s.grade = computeSpeedrunGrade(s.speedrunMs, s.lanternsCollected, s.deaths);
      const gradeBonus = s.grade === "S" ? 600 : s.grade === "A" ? 300 : 100;
      s.score += s.hull * 200 + gradeBonus;
      const winEv: SimEvent = {
        tick: s.tick,
        event: "run_clear",
        cue: "portal_clear",
        x: s.goal.x,
        y: s.goal.y,
        message: `冲破霓虹传送门 · ${s.grade} 级速通！`,
      };
      this.recordEvent(winEv);
      events.push(winEv);
    }

    return events;
  }

  private recordEvent(ev: SimEvent): void {
    this.state.recentEvents.push({ tick: ev.tick, event: ev.event });
    if (this.state.recentEvents.length > 24) this.state.recentEvents.shift();
  }
}
