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
}

export interface SimEvent {
  tick: number;
  event: "game_start" | "game_restart" | "objective_hit" | "boost" | "upgrade_offered" | "upgrade_selected" | "hazard_hit" | "run_clear" | "run_fail";
  message?: string;
}

export interface PlatformRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LanternItem {
  id: string;
  x: number;
  y: number;
  collected: boolean;
}

export interface DashUpgrade {
  id: string;
  title: string;
  desc: string;
}

export const DASH_UPGRADES: readonly DashUpgrade[] = [
  { id: "wind-stride", title: "疾风步法", desc: "起跳高度 +14%，空中转向更灵敏" },
  { id: "lantern-aura", title: "灯火磁吸", desc: "自动吸附周围 90px 的发光纸灯笼并恢复 1 点体力" },
];

export interface DashState {
  phase: GamePhase;
  sceneId: string;
  seed: number;
  tick: number;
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
  };
  platforms: PlatformRect[];
  lanterns: LanternItem[];
  goal: { x: number; y: number };
  recentEvents: Array<{ tick: number; event: string }>;
}

const FIXED_DT = 1 / 60;
const PLAYER_HALF_W = 14;
const PLAYER_HALF_H = 18;
const DASH_TICKS = 8;
const DASH_COOLDOWN_TICKS = 36;
const DASH_SPEED_MULTIPLIER = 2.7;

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildCourse(seed: number): { platforms: PlatformRect[]; lanterns: LanternItem[]; goal: { x: number; y: number } } {
  const rng = createMulberry32(seed ^ 0x9e3779b9);
  const platforms: PlatformRect[] = [
    { id: "roof-start", x: -120, y: 360, w: 620, h: 240 },
  ];
  const lanterns: LanternItem[] = [
    { id: "lan-0", x: 240, y: 310, collected: false },
    { id: "lan-1", x: 380, y: 292, collected: false },
  ];
  let curX = 500;
  let curY = 360;
  for (let i = 1; i <= 10; i++) {
    const gap = 82 + Math.floor(rng() * 52);
    const width = 200 + Math.floor(rng() * 110);
    const deltaY = Math.round((rng() - 0.5) * 90);
    curX += gap;
    curY = Math.max(240, Math.min(410, curY + deltaY));
    platforms.push({ id: `roof-${i}`, x: curX, y: curY, w: width, h: 260 });
    lanterns.push({
      id: `lan-${i + 1}`,
      x: curX + Math.round(width * 0.5),
      y: curY - 54 - Math.round(rng() * 28),
      collected: false,
    });
    curX += width;
  }
  const goalPlatX = curX + 90;
  const goalPlatY = 330;
  platforms.push({ id: "roof-goal", x: goalPlatX, y: goalPlatY, w: 360, h: 280 });
  return {
    platforms,
    lanterns,
    goal: { x: goalPlatX + 210, y: goalPlatY - 58 },
  };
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
      score: 0,
      combo: 0,
      hull: 3,
      maxHull: 3,
      lanternsCollected: 0,
      totalLanterns: course.lanterns.length,
      upgradeOffered: false,
      activeUpgradeIds: [],
      auraRadius: 30,
      dashCooldownTicks: 0,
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
      },
      platforms: course.platforms,
      lanterns: course.lanterns,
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
    const ev: SimEvent = { tick: 0, event: "game_start", message: "飞檐夜跑开始！" };
    this.recordEvent(ev);
    return [ev];
  }

  restart(seed?: number, autoPlay = true): SimEvent[] {
    const nextSeed = seed ?? this.state.seed;
    this.state = this.makeFreshState(nextSeed, autoPlay ? "playing" : "menu");
    const ev: SimEvent = {
      tick: 0,
      event: autoPlay ? "game_restart" : "game_start",
      ...(autoPlay ? { message: "已回到起点飞檐" } : {}),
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
    const ev: SimEvent = { tick: this.state.tick, event: "upgrade_selected", message: `习得轻功：${chosen.title}` };
    this.recordEvent(ev);
    return [ev];
  }

  step(input: SimInput): SimEvent[] {
    const s = this.state;
    if (s.phase !== "playing") return [];
    s.tick += 1;
    const events: SimEvent[] = [];
    const p = s.player;

    const moveDir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const windStride = s.activeUpgradeIds.includes("wind-stride");
    const dashPressed = input.dash && !p.prevDashHeld;
    p.prevDashHeld = input.dash;
    s.dashCooldownTicks = Math.max(0, s.dashCooldownTicks - 1);
    if (p.dashTicksLeft === 0 && moveDir !== 0) p.facing = moveDir > 0 ? 1 : -1;
    if (dashPressed && s.dashCooldownTicks === 0) {
      p.dashTicksLeft = DASH_TICKS;
      s.dashCooldownTicks = DASH_COOLDOWN_TICKS;
      const ev: SimEvent = { tick: s.tick, event: "boost" };
      this.recordEvent(ev);
      events.push(ev);
    }
    const dashing = p.dashTicksLeft > 0;
    if (dashing) {
      p.dashTicksLeft -= 1;
      p.vx = p.facing * this.tuning.runSpeed * DASH_SPEED_MULTIPLIER;
    } else {
      const accel = p.grounded ? 0.34 : windStride ? 0.30 : 0.22;
      p.vx += (moveDir * this.tuning.runSpeed - p.vx) * accel;
      if (Math.abs(p.vx) < 2 && moveDir === 0) p.vx = 0;
    }

    // 2. Coyote time & jump buffer (110ms)
    const jumpPressed = input.jump && !p.prevJumpHeld;
    p.prevJumpHeld = input.jump;
    if (jumpPressed) {
      p.jumpBufferMs = 115;
    } else if (p.jumpBufferMs > 0) {
      p.jumpBufferMs = Math.max(0, p.jumpBufferMs - FIXED_DT * 1000);
    }

    if (p.grounded) {
      p.coyoteLeftMs = this.tuning.coyoteMs;
      p.airJumpsLeft = this.tuning.doubleJump ? 1 : 0;
    } else {
      p.coyoteLeftMs = Math.max(0, p.coyoteLeftMs - FIXED_DT * 1000);
    }

    if (!dashing && p.jumpBufferMs > 0) {
      const jumpVelocity = windStride
        ? Math.min(760, Math.round(this.tuning.jumpVelocity * 1.14))
        : this.tuning.jumpVelocity;
      if (p.coyoteLeftMs > 0) {
        p.vy = -jumpVelocity;
        p.grounded = false;
        p.coyoteLeftMs = 0;
        p.jumpBufferMs = 0;
        const ev: SimEvent = { tick: s.tick, event: "boost" };
        this.recordEvent(ev);
        events.push(ev);
      } else if (p.airJumpsLeft > 0 && this.tuning.doubleJump) {
        p.vy = -jumpVelocity * 0.9;
        p.airJumpsLeft -= 1;
        p.jumpBufferMs = 0;
        const ev: SimEvent = { tick: s.tick, event: "boost" };
        this.recordEvent(ev);
        events.push(ev);
      }
    }

    // Variable jump height cut when releasing jump early
    if (!input.jump && p.vy < -180) {
      p.vy *= 0.86;
    }

    // 3. Gravity & platform top landing
    const prevBottom = p.y + PLAYER_HALF_H;
    p.vy = dashing ? 0 : Math.min(920, p.vy + this.tuning.gravity * FIXED_DT);
    p.x = Math.max(-80, p.x + p.vx * FIXED_DT);
    p.y += p.vy * FIXED_DT;

    let landed = false;
    const nextBottom = p.y + PLAYER_HALF_H;
    if (p.vy >= 0) {
      for (const plat of s.platforms) {
        if (
          p.x + PLAYER_HALF_W > plat.x &&
          p.x - PLAYER_HALF_W < plat.x + plat.w &&
          prevBottom <= plat.y + 10 &&
          nextBottom >= plat.y
        ) {
          p.y = plat.y - PLAYER_HALF_H;
          p.vy = 0;
          landed = true;
          break;
        }
      }
    }
    p.grounded = landed;

    // 4. Fall pit recovery / fail
    if (p.y > 600) {
      s.hull = Math.max(0, s.hull - 1);
      s.combo = 0;
      const ev: SimEvent = { tick: s.tick, event: "hazard_hit", message: "失足坠落！" };
      this.recordEvent(ev);
      events.push(ev);
      if (s.hull <= 0) {
        s.phase = "failed";
        const failEv: SimEvent = { tick: s.tick, event: "run_fail" };
        this.recordEvent(failEv);
        events.push(failEv);
        return events;
      }
      // Respawn safely on nearest previous rooftop
      let safePlat = s.platforms[0]!;
      for (const plat of s.platforms) {
        if (plat.x <= p.x) safePlat = plat;
      }
      p.x = safePlat.x + Math.min(80, safePlat.w * 0.4);
      p.y = safePlat.y - PLAYER_HALF_H;
      p.vx = 0;
      p.vy = 0;
      p.grounded = true;
      p.dashTicksLeft = 0;
    }

    // 5. Collect glowing lanterns
    for (const lan of s.lanterns) {
      if (lan.collected) continue;
      if (Math.hypot(p.x - lan.x, p.y - lan.y) <= s.auraRadius) {
        lan.collected = true;
        s.lanternsCollected += 1;
        s.combo += 1;
        s.score += 50 + s.combo * 15;
        const ev: SimEvent = { tick: s.tick, event: "objective_hit" };
        this.recordEvent(ev);
        events.push(ev);
        if (!s.upgradeOffered && s.lanternsCollected >= 5) {
          s.upgradeOffered = true;
          s.phase = "upgrade";
          const upEv: SimEvent = { tick: s.tick, event: "upgrade_offered", message: "抵达中段飞檐驿站！" };
          this.recordEvent(upEv);
          events.push(upEv);
          return events;
        }
      }
    }

    // 6. Goal Bell Tower check
    if (Math.hypot(p.x - s.goal.x, p.y - s.goal.y) <= 56) {
      s.phase = "cleared";
      s.score += s.hull * 200;
      const winEv: SimEvent = { tick: s.tick, event: "run_clear", message: "成功敲响月光钟楼！" };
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
