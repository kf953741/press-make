export interface SkywardTuningValues {
  turnRate: number;
  glideSpeed: number;
  boostMultiplier: number;
  cameraTilt: number;
  reducedMotion: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  boost: boolean;
}

export interface SimEvent {
  event: string;
  message?: string;
}

export interface SkyRing {
  id: string;
  x: number;
  y: number;
  z: number;
  radius: number;
  bonus: number;
}

export interface StormPillar {
  id: string;
  x: number;
  y: number;
  z: number;
  radius: number;
  height: number;
}

export interface SkyIsland {
  id: string;
  x: number;
  y: number;
  z: number;
  scale: number;
}

export interface SkyUpgrade {
  id: string;
  title: string;
  desc: string;
}

export interface SkywardState {
  phase: "menu" | "playing" | "upgrade" | "cleared" | "failed";
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  combo: number;
  hull: number;
  maxHull: number;
  boostCharge: number;
  boostTimerMs: number;
  invulnTimerMs: number;
  player: {
    x: number;
    y: number;
    z: number;
    vx: number;
    roll: number;
    speed: number;
  };
  passedRingIds: string[];
  activeUpgradeIds: string[];
  upgradeOffered: boolean;
  recentEvents: string[];
}

const FIXED_DT = 1 / 60;
const COURSE_LENGTH = 260;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SkywardDriftSim {
  readonly sceneId = "sky-archipelago";
  readonly rings: SkyRing[];
  readonly pillars: StormPillar[];
  readonly islands: SkyIsland[];
  readonly upgrades: SkyUpgrade[] = [
    { id: "agile-wings", title: "灵巧翼尖", desc: "横向侧倾机动提升 35%，穿越风暴阵更从容" },
    { id: "jet-stream", title: "喷射气流", desc: "冲刺持续时间与速度增幅大幅提升，瞬间拉开距离" },
  ];
  readonly beacon = { id: "cloud-sanctuary", x: 0, y: 2.5, z: -COURSE_LENGTH };

  tuning: SkywardTuningValues;
  state: SkywardState;

  constructor(initialTuning: SkywardTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    const rng = mulberry32(seed);
    this.rings = [];
    for (let i = 0; i < 8; i++) {
      const lane = (i % 2 === 0 ? -1 : 1) * (4.5 + rng() * 4.5);
      this.rings.push({
        id: `ring-${i + 1}`,
        x: Math.round(lane * 10) / 10,
        y: 2.2 + Math.sin(i * 0.9) * 0.7,
        z: -(26 + i * 28),
        radius: 3.1,
        bonus: i >= 4 ? 200 : 100,
      });
    }
    this.pillars = [];
    for (let i = 0; i < 5; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      this.pillars.push({
        id: `pillar-${i + 1}`,
        x: Math.round((side * (3.2 + rng() * 5.2)) * 10) / 10,
        y: 0,
        z: -(42 + i * 42),
        radius: 1.5,
        height: 11,
      });
    }
    this.islands = [];
    for (let i = 0; i < 10; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      this.islands.push({
        id: `island-${i + 1}`,
        x: side * (16 + rng() * 16),
        y: -7 - rng() * 5,
        z: -(18 + i * 26),
        scale: 3.2 + rng() * 3.8,
      });
    }
    this.state = this.createInitialState(seed, "menu");
  }

  private createInitialState(seed: number, phase: SkywardState["phase"]): SkywardState {
    return {
      phase,
      sceneId: this.sceneId,
      seed,
      tick: 0,
      score: 0,
      combo: 0,
      hull: 3,
      maxHull: 3,
      boostCharge: 1,
      boostTimerMs: 0,
      invulnTimerMs: 0,
      player: {
        x: 0,
        y: 2.2,
        z: 0,
        vx: 0,
        roll: 0,
        speed: this.tuning.glideSpeed,
      },
      passedRingIds: [],
      activeUpgradeIds: [],
      upgradeOffered: false,
      recentEvents: [],
    };
  }

  private pushEvent(events: SimEvent[], event: string, message?: string): void {
    events.push(message ? { event, message } : { event });
    this.state.recentEvents.push(event);
    if (this.state.recentEvents.length > 24) {
      this.state.recentEvents.splice(0, this.state.recentEvents.length - 24);
    }
  }

  applyTuningPatch(patch: Partial<SkywardTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
  }

  start(): SimEvent[] {
    const events: SimEvent[] = [];
    if (this.state.phase === "menu") {
      this.state.phase = "playing";
      this.pushEvent(events, "game_start", "起飞滑翔！");
    }
    return events;
  }

  restart(seed?: number, autoPlay = true): SimEvent[] {
    const nextSeed = seed ?? this.state.seed;
    this.state = this.createInitialState(nextSeed, autoPlay ? "playing" : "menu");
    const events: SimEvent[] = [];
    if (autoPlay) {
      this.pushEvent(events, "game_restart");
    }
    return events;
  }

  selectUpgrade(upgradeId: string): SimEvent[] {
    const events: SimEvent[] = [];
    if (this.state.phase !== "upgrade") return events;
    if (!this.upgrades.some((u) => u.id === upgradeId)) return events;
    this.state.activeUpgradeIds.push(upgradeId);
    this.state.phase = "playing";
    this.state.boostCharge = 1;
    this.pushEvent(events, "upgrade_selected", `已装配：${this.upgrades.find((u) => u.id === upgradeId)?.title ?? upgradeId}`);
    return events;
  }

  step(input: SimInput): SimEvent[] {
    const events: SimEvent[] = [];
    if (this.state.phase !== "playing") return events;

    const s = this.state;
    s.tick++;

    const dtMs = FIXED_DT * 1000;
    if (s.invulnTimerMs > 0) s.invulnTimerMs = Math.max(0, s.invulnTimerMs - dtMs);

    const hasAgile = s.activeUpgradeIds.includes("agile-wings");
    const hasJet = s.activeUpgradeIds.includes("jet-stream");

    // Trigger airflow boost
    if (input.boost && s.boostTimerMs <= 0 && s.boostCharge >= 0.35) {
      s.boostTimerMs = hasJet ? 1350 : 900;
      s.boostCharge = Math.max(0, s.boostCharge - 0.55);
      this.pushEvent(events, "boost", "气流冲刺！");
    }

    if (s.boostTimerMs > 0) {
      s.boostTimerMs = Math.max(0, s.boostTimerMs - dtMs);
    } else {
      s.boostCharge = Math.min(1, s.boostCharge + FIXED_DT * 0.22);
    }

    const steerDir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const turnGain = this.tuning.turnRate * (hasAgile ? 1.35 : 1);
    const targetVx = steerDir * turnGain;
    s.player.vx += (targetVx - s.player.vx) * 0.22;
    s.player.x = Math.max(-14, Math.min(14, s.player.x + s.player.vx * FIXED_DT));
    const targetRoll = -steerDir * 0.52;
    s.player.roll += (targetRoll - s.player.roll) * 0.18;

    const boostScale = s.boostTimerMs > 0 ? this.tuning.boostMultiplier * (hasJet ? 1.15 : 1) : 1;
    s.player.speed = this.tuning.glideSpeed * boostScale;
    s.player.z -= s.player.speed * FIXED_DT;
    s.player.y = 2.2 + Math.sin(s.tick * 0.08) * 0.18;

    // Check sky rings
    for (const ring of this.rings) {
      if (s.passedRingIds.includes(ring.id)) continue;
      const dz = Math.abs(s.player.z - ring.z);
      const dx = s.player.x - ring.x;
      if (dz < 2.2 && Math.abs(dx) <= ring.radius) {
        s.passedRingIds.push(ring.id);
        s.combo++;
        s.score += ring.bonus + s.combo * 25;
        s.boostCharge = Math.min(1, s.boostCharge + 0.35);
        this.pushEvent(events, "objective_hit", `穿过气流环 +${ring.bonus}`);
      }
    }

    // Mid-run upgrade checkpoint at z <= -132
    if (!s.upgradeOffered && s.player.z <= -132) {
      s.upgradeOffered = true;
      s.phase = "upgrade";
      this.pushEvent(events, "upgrade_offered", "抵达云端中继站");
      return events;
    }

    // Check storm pillars
    if (s.invulnTimerMs <= 0) {
      for (const pillar of this.pillars) {
        const dx = s.player.x - pillar.x;
        const dz = s.player.z - pillar.z;
        const distSq = dx * dx + dz * dz;
        if (distSq <= (pillar.radius + 0.95) ** 2) {
          s.hull = Math.max(0, s.hull - 1);
          s.combo = 0;
          s.invulnTimerMs = 1100;
          this.pushEvent(events, "hazard_hit", "擦撞风暴石柱！");
          if (s.hull <= 0) {
            s.phase = "failed";
            this.pushEvent(events, "run_fail");
            return events;
          }
          break;
        }
      }
    }

    // Check Cloud Sanctuary finish
    if (s.player.z <= this.beacon.z + 3) {
      s.score += 500 + s.hull * 150;
      s.phase = "cleared";
      this.pushEvent(events, "run_clear", "抵达云端圣殿！");
    }

    return events;
  }
}
