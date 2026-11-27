export const FIXED_DT = 1 / 60;

export interface CoveRouteDef {
  objectId: string;
  label: string;
  kind: "safe" | "shortcut";
  bounds: { x: number; y: number; w: number; h: number };
  headwindY: number;
}

export interface CoveRingDef {
  objectId: string;
  label: string;
  x: number;
  y: number;
  radius: number;
  points: number;
  route: "intro" | "safe" | "shortcut" | "finale";
  grantsBoost?: boolean;
}

export interface CoveReefDef {
  objectId: string;
  label: string;
  x: number;
  y: number;
  radius: number;
}

export interface CoveUpgradeDef {
  id: string;
  title: string;
  desc: string;
  turnRateBonus: number;
  boostDurationBonus: number;
}

export interface CoveLevelData {
  schemaVersion: 1;
  sceneId: string;
  world: { width: number; height: number };
  spawn: { x: number; y: number; angle: number };
  beacon: { objectId: string; label: string; x: number; y: number; radius: number };
  upgradeTriggerY: number;
  routes: CoveRouteDef[];
  rings: CoveRingDef[];
  reefs: CoveReefDef[];
  upgrades: CoveUpgradeDef[];
}

export interface SunlitTuningValues {
  turnRate: number;
  turnDamping: number;
  cruiseSpeed: number;
  boostMultiplier: number;
  boostDurationMs: number;
  headwindStrength: number;
  reducedMotion: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  boost: boolean;
}

export interface SimEvent {
  event:
    | "game_start"
    | "boost"
    | "near_miss"
    | "objective_hit"
    | "upgrade_offered"
    | "upgrade_selected"
    | "hazard_hit"
    | "run_clear"
    | "run_fail"
    | "game_restart";
  tick: number;
  sceneId: string;
  objectId?: string;
  intensity?: number;
  message?: string;
}

export type RunPhase = "menu" | "playing" | "upgrade" | "cleared" | "failed" | "paused";

export interface SimState {
  phase: RunPhase;
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  combo: number;
  hull: number;
  maxHull: number;
  invulnTicks: number;
  boostCharge: number; // 0..1
  boostTicksLeft: number;
  upgradeOffered: boolean;
  activeUpgradeIds: string[];
  passedRingIds: string[];
  nearMissReefIds: string[];
  player: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    angle: number;
    angularVel: number;
    radius: number;
  };
  recentEvents: string[];
}

/** Deterministic seeded PRNG (Mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SunlitCoveSim {
  state: SimState;
  private rng: () => number;
  private tuning: SunlitTuningValues;

  constructor(
    readonly level: CoveLevelData,
    initialTuning: SunlitTuningValues,
    seed = 42,
  ) {
    this.tuning = { ...initialTuning };
    this.rng = mulberry32(seed);
    this.state = this.createInitialState(seed, "menu");
  }

  private createInitialState(seed: number, phase: RunPhase): SimState {
    return {
      phase,
      sceneId: this.level.sceneId,
      seed,
      tick: 0,
      score: 0,
      combo: 0,
      hull: 3,
      maxHull: 3,
      invulnTicks: 0,
      boostCharge: 1,
      boostTicksLeft: 0,
      upgradeOffered: false,
      activeUpgradeIds: [],
      passedRingIds: [],
      nearMissReefIds: [],
      player: {
        x: this.level.spawn.x,
        y: this.level.spawn.y,
        vx: 0,
        vy: 0,
        angle: this.level.spawn.angle,
        angularVel: 0,
        radius: 15,
      },
      recentEvents: [],
    };
  }

  getTuning(): SunlitTuningValues {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<SunlitTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    this.state.phase = "playing";
    return this.recordEvent({
      event: "game_start",
      tick: this.state.tick,
      sceneId: this.state.sceneId,
      objectId: "hero-sailboat",
      message: "扬帆起航",
    });
  }

  restart(nextSeed?: number, autoPlay = true): SimEvent[] {
    const seed = nextSeed ?? this.state.seed;
    this.rng = mulberry32(seed);
    this.state = this.createInitialState(seed, autoPlay ? "playing" : "menu");
    return this.recordEvent({
      event: "game_restart",
      tick: 0,
      sceneId: this.state.sceneId,
      objectId: "hero-sailboat",
      message: "已重新起航",
    });
  }

  selectUpgrade(upgradeId: string): SimEvent[] {
    if (this.state.phase !== "upgrade") return [];
    const found = this.level.upgrades.find((u) => u.id === upgradeId);
    if (!found) return [];
    if (!this.state.activeUpgradeIds.includes(found.id)) {
      this.state.activeUpgradeIds.push(found.id);
    }
    this.state.phase = "playing";
    this.state.boostCharge = 1;
    return this.recordEvent({
      event: "upgrade_selected",
      tick: this.state.tick,
      sceneId: this.state.sceneId,
      objectId: found.id,
      intensity: 1,
      message: `已装备：${found.title}`,
    });
  }

  /** Deterministically advances exactly one 1/60s simulation tick. */
  step(input: SimInput): SimEvent[] {
    if (this.state.phase !== "playing") return [];
    const events: SimEvent[] = [];
    this.state.tick += 1;

    const p = this.state.player;
    let turnBonus = 0;
    let boostDurBonus = 0;
    for (const id of this.state.activeUpgradeIds) {
      const up = this.level.upgrades.find((u) => u.id === id);
      if (up) {
        turnBonus += up.turnRateBonus;
        boostDurBonus += up.boostDurationBonus;
      }
    }

    // Steering with tactile drift damping
    const steerDir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const effectiveTurnRate = this.tuning.turnRate * (1 + turnBonus);
    if (steerDir !== 0) {
      p.angularVel = steerDir * effectiveTurnRate;
    } else {
      p.angularVel *= this.tuning.turnDamping;
      if (Math.abs(p.angularVel) < 0.01) p.angularVel = 0;
    }
    p.angle += p.angularVel * FIXED_DT;

    // Wake boost trigger & recharge
    if (input.boost && this.state.boostCharge >= 0.45 && this.state.boostTicksLeft === 0) {
      const durMs = this.tuning.boostDurationMs * (1 + boostDurBonus);
      this.state.boostTicksLeft = Math.max(10, Math.round((durMs / 1000) / FIXED_DT));
      this.state.boostCharge = Math.max(0, this.state.boostCharge - 0.55);
      events.push(
        ...this.recordEvent({
          event: "boost",
          tick: this.state.tick,
          sceneId: this.state.sceneId,
          objectId: "hero-sailboat",
          intensity: 1,
          message: "尾浪冲刺!",
        }),
      );
    }

    if (this.state.boostTicksLeft > 0) {
      this.state.boostTicksLeft -= 1;
    } else {
      this.state.boostCharge = Math.min(1, this.state.boostCharge + FIXED_DT * 0.24);
    }

    if (this.state.invulnTicks > 0) {
      this.state.invulnTicks -= 1;
    }

    // Velocity carry + route headwind
    const boosting = this.state.boostTicksLeft > 0;
    const targetSpeed =
      this.tuning.cruiseSpeed * (boosting ? this.tuning.boostMultiplier : 1);
    const desiredVx = Math.cos(p.angle) * targetSpeed;
    const desiredVy = Math.sin(p.angle) * targetSpeed;

    const blend = 1 - Math.pow(this.tuning.turnDamping, 0.45);
    p.vx += (desiredVx - p.vx) * blend;
    p.vy += (desiredVy - p.vy) * blend;

    let windPushY = 0;
    for (const route of this.level.routes) {
      const b = route.bounds;
      if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) {
        windPushY = route.headwindY * this.tuning.headwindStrength * (boosting ? 0.35 : 1);
      }
    }

    p.x += p.vx * FIXED_DT;
    p.y += (p.vy + windPushY) * FIXED_DT;

    // Gentle harbor bounds
    const margin = 42;
    if (p.x < margin) {
      p.x = margin;
      p.vx = Math.abs(p.vx) * 0.4;
    } else if (p.x > this.level.world.width - margin) {
      p.x = this.level.world.width - margin;
      p.vx = -Math.abs(p.vx) * 0.4;
    }
    if (p.y > this.level.world.height - margin) {
      p.y = this.level.world.height - margin;
      p.vy = -Math.abs(p.vy) * 0.4;
    } else if (p.y < margin) {
      p.y = margin;
    }

    // Ring collection
    for (const ring of this.level.rings) {
      if (this.state.passedRingIds.includes(ring.objectId)) continue;
      const dist = Math.hypot(p.x - ring.x, p.y - ring.y);
      if (dist <= ring.radius + p.radius * 0.8) {
        this.state.passedRingIds.push(ring.objectId);
        this.state.combo += 1;
        const bonus = Math.round(ring.points * (1 + (this.state.combo - 1) * 0.15));
        this.state.score += bonus;
        if (ring.grantsBoost) {
          this.state.boostCharge = 1;
        }
        events.push(
          ...this.recordEvent({
            event: "objective_hit",
            tick: this.state.tick,
            sceneId: this.state.sceneId,
            objectId: ring.objectId,
            intensity: Math.min(1.8, 0.8 + this.state.combo * 0.12),
            message: `+${bonus}${ring.route === "shortcut" ? " 捷径2×!" : ""}`,
          }),
        );
      }
    }

    // Reef collision & near-miss graze bonus
    for (const reef of this.level.reefs) {
      const dist = Math.hypot(p.x - reef.x, p.y - reef.y);
      const hitDist = reef.radius + p.radius;
      if (dist < hitDist && this.state.invulnTicks === 0) {
        this.state.hull = Math.max(0, this.state.hull - 1);
        this.state.combo = 0;
        this.state.invulnTicks = 55;
        // Bounce away from reef cleanly
        const nx = (p.x - reef.x) / Math.max(1, dist);
        const ny = (p.y - reef.y) / Math.max(1, dist);
        p.x = reef.x + nx * (hitDist + 4);
        p.y = reef.y + ny * (hitDist + 4);
        p.vx = nx * 160;
        p.vy = ny * 160;
        events.push(
          ...this.recordEvent({
            event: "hazard_hit",
            tick: this.state.tick,
            sceneId: this.state.sceneId,
            objectId: reef.objectId,
            intensity: 1.2,
            message: "擦碰暗礁! 耐久 -1",
          }),
        );
        if (this.state.hull <= 0) {
          this.state.phase = "failed";
          events.push(
            ...this.recordEvent({
              event: "run_fail",
              tick: this.state.tick,
              sceneId: this.state.sceneId,
              objectId: reef.objectId,
              message: "帆船受损搁浅",
            }),
          );
          return events;
        }
      } else if (
        dist >= hitDist &&
        dist < hitDist + 24 &&
        !this.state.nearMissReefIds.includes(reef.objectId)
      ) {
        this.state.nearMissReefIds.push(reef.objectId);
        const grazeBonus = 60 + Math.floor(this.rng() * 15);
        this.state.score += grazeBonus;
        this.state.boostCharge = Math.min(1, this.state.boostCharge + 0.25);
        events.push(
          ...this.recordEvent({
            event: "near_miss",
            tick: this.state.tick,
            sceneId: this.state.sceneId,
            objectId: reef.objectId,
            intensity: 0.9,
            message: `惊险擦礁 +${grazeBonus}`,
          }),
        );
      }
    }

    // Beat 3 upgrade choice trigger
    if (!this.state.upgradeOffered && p.y <= this.level.upgradeTriggerY) {
      this.state.upgradeOffered = true;
      this.state.phase = "upgrade";
      events.push(
        ...this.recordEvent({
          event: "upgrade_offered",
          tick: this.state.tick,
          sceneId: this.state.sceneId,
          message: "选择中段海湾改装",
        }),
      );
      return events;
    }

    // Lighthouse beacon clear check
    const beaconDist = Math.hypot(p.x - this.level.beacon.x, p.y - this.level.beacon.y);
    if (beaconDist <= this.level.beacon.radius + p.radius) {
      this.state.score += 300 + this.state.hull * 100;
      this.state.phase = "cleared";
      events.push(
        ...this.recordEvent({
          event: "run_clear",
          tick: this.state.tick,
          sceneId: this.state.sceneId,
          objectId: this.level.beacon.objectId,
          intensity: 1.5,
          message: "抵达日落灯塔!",
        }),
      );
    }

    return events;
  }

  private recordEvent(ev: SimEvent): SimEvent[] {
    this.state.recentEvents = [...this.state.recentEvents.slice(-11), ev.event];
    return [ev];
  }
}
