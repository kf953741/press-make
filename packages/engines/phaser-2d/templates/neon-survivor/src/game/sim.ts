export type GamePhase = "menu" | "playing" | "upgrade" | "cleared" | "failed";

export interface SurvivorTuningValues {
  moveSpeed: number;
  fireIntervalMs: number;
  bulletDamage: number;
  magnetRadius: number;
  enemySpawnRate: number;
  boostMultiplier: number;
  reducedMotion: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
  boost: boolean;
}

export interface SimEvent {
  tick: number;
  event: "game_start" | "game_restart" | "objective_hit" | "boost" | "upgrade_offered" | "upgrade_selected" | "hazard_hit" | "run_clear" | "run_fail";
  message?: string;
}

export interface UpgradeChoice {
  id: string;
  title: string;
  desc: string;
}

export interface EnemyUnit {
  id: string;
  kind: "swarmer" | "dasher" | "brute";
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  speed: number;
  radius: number;
  flashTicks: number;
}

export interface Bullet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  damage: number;
  ttl: number;
}

export interface XpGem {
  id: string;
  x: number;
  y: number;
  value: number;
}

export interface SurvivorState {
  phase: GamePhase;
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  kills: number;
  wave: number;
  level: number;
  xp: number;
  nextLevelXp: number;
  hull: number;
  maxHull: number;
  invulnTicks: number;
  boostCharge: number;
  boostTicksLeft: number;
  player: { x: number; y: number; vx: number; vy: number; angle: number };
  enemies: EnemyUnit[];
  bullets: Bullet[];
  gems: XpGem[];
  activeUpgradeIds: string[];
  multiShot: number;
  fireRateBonus: number;
  bulletDamageBonus: number;
  magnetRadiusBonus: number;
  recentEvents: Array<{ tick: number; event: string }>;
}

const FIXED_DT = 1 / 60;
const ARENA_HALF = 560;
export const WIN_KILLS = 36;

export const SURVIVOR_UPGRADES: readonly UpgradeChoice[] = [
  { id: "twin-plasma", title: "双联等离子", desc: "每次射击额外增加 1 道扩散光束，清群效率翻倍" },
  { id: "overclock-core", title: "超频射速", desc: "自动射击间隔缩短 25%，光束伤害 +1" },
  { id: "magnet-aegis", title: "磁力护盾", desc: "恢复 1 点护盾并扩大晶石磁吸范围 +60px" },
];

export function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class NeonSurvivorSim {
  public readonly sceneId = "neon-arena";
  public tuning: SurvivorTuningValues;
  public state: SurvivorState;
  private rng: () => number;
  private nextEntitySeq = 1;
  private fireAccumMs = 0;
  private spawnAccumTicks = 0;

  constructor(initialTuning: SurvivorTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.rng = createMulberry32(seed);
    this.state = this.makeFreshState(seed, "menu");
  }

  private makeFreshState(seed: number, phase: GamePhase): SurvivorState {
    this.rng = createMulberry32(seed);
    this.nextEntitySeq = 1;
    this.fireAccumMs = 0;
    this.spawnAccumTicks = 0;
    return {
      phase,
      sceneId: this.sceneId,
      seed,
      tick: 0,
      score: 0,
      kills: 0,
      wave: 1,
      level: 1,
      xp: 0,
      nextLevelXp: 5,
      hull: 4,
      maxHull: 4,
      invulnTicks: 0,
      boostCharge: 1,
      boostTicksLeft: 0,
      player: { x: 0, y: 0, vx: 0, vy: 0, angle: 0 },
      enemies: [],
      bullets: [],
      gems: [],
      activeUpgradeIds: [],
      multiShot: 1,
      fireRateBonus: 1,
      bulletDamageBonus: 0,
      magnetRadiusBonus: 0,
      recentEvents: [],
    };
  }

  getTuning(): SurvivorTuningValues {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<SurvivorTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    this.state.phase = "playing";
    const ev: SimEvent = { tick: this.state.tick, event: "game_start", message: "霓虹矩阵启动，迎战蜂群！" };
    this.recordEvent(ev);
    return [ev];
  }

  restart(seed?: number, autoPlay = true): SimEvent[] {
    const nextSeed = seed ?? this.state.seed;
    this.state = this.makeFreshState(nextSeed, autoPlay ? "playing" : "menu");
    const ev: SimEvent = {
      tick: 0,
      event: autoPlay ? "game_restart" : "game_start",
      ...(autoPlay ? { message: "战局已重置" } : {}),
    };
    this.recordEvent(ev);
    return [ev];
  }

  selectUpgrade(upgradeId: string): SimEvent[] {
    if (this.state.phase !== "upgrade") return [];
    const chosen = SURVIVOR_UPGRADES.find((u) => u.id === upgradeId) ?? SURVIVOR_UPGRADES[0]!;
    this.state.activeUpgradeIds.push(chosen.id);
    if (chosen.id === "twin-plasma") {
      this.state.multiShot = Math.min(5, this.state.multiShot + 1);
    } else if (chosen.id === "overclock-core") {
      this.state.fireRateBonus *= 1.25;
      this.state.bulletDamageBonus += 1;
    } else if (chosen.id === "magnet-aegis") {
      this.state.hull = Math.min(this.state.maxHull, this.state.hull + 1);
      this.state.magnetRadiusBonus += 60;
    }
    this.state.phase = "playing";
    this.state.invulnTicks = Math.max(this.state.invulnTicks, 45);
    const ev: SimEvent = { tick: this.state.tick, event: "upgrade_selected", message: `已装配：${chosen.title}` };
    this.recordEvent(ev);
    return [ev];
  }

  step(input: SimInput): SimEvent[] {
    const s = this.state;
    if (s.phase !== "playing") return [];
    s.tick += 1;
    const events: SimEvent[] = [];

    if (s.invulnTicks > 0) s.invulnTicks -= 1;

    // 1. Dash / Overdrive Boost
    if (input.boost && s.boostCharge >= 0.45 && s.boostTicksLeft === 0) {
      s.boostTicksLeft = 22;
      s.boostCharge = Math.max(0, s.boostCharge - 0.55);
      s.invulnTicks = Math.max(s.invulnTicks, 18);
      const ev: SimEvent = { tick: s.tick, event: "boost" };
      this.recordEvent(ev);
      events.push(ev);
    }
    if (s.boostTicksLeft > 0) {
      s.boostTicksLeft -= 1;
    } else {
      s.boostCharge = Math.min(1, s.boostCharge + 0.0085);
    }

    // 2. Crisp 8-way player movement
    let dx = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    let dy = (input.down ? 1 : 0) - (input.up ? 1 : 0);
    if (dx !== 0 && dy !== 0) {
      const inv = 1 / Math.SQRT2;
      dx *= inv;
      dy *= inv;
    }
    const mult = s.boostTicksLeft > 0 ? this.tuning.boostMultiplier : 1;
    const speed = this.tuning.moveSpeed * mult;
    // Dash with no directional key surges forward along facing angle so Space alone also shifts position cleanly!
    if (s.boostTicksLeft > 0 && dx === 0 && dy === 0) {
      dx = Math.cos(s.player.angle);
      dy = Math.sin(s.player.angle);
    }
    s.player.vx = dx * speed;
    s.player.vy = dy * speed;
    s.player.x = Math.max(-ARENA_HALF, Math.min(ARENA_HALF, s.player.x + s.player.vx * FIXED_DT));
    s.player.y = Math.max(-ARENA_HALF, Math.min(ARENA_HALF, s.player.y + s.player.vy * FIXED_DT));
    if (dx !== 0 || dy !== 0) {
      s.player.angle = Math.atan2(dy, dx);
    }

    // 3. Deterministic wave spawning (safe distance >= 300px so early zero-input baseline never instant-fails)
    s.wave = 1 + Math.floor(s.kills / 12);
    this.spawnAccumTicks += this.tuning.enemySpawnRate * (1 + (s.wave - 1) * 0.22);
    const spawnThreshold = Math.max(24, 58 - s.wave * 8);
    if (this.spawnAccumTicks >= spawnThreshold && s.enemies.length < 28) {
      this.spawnAccumTicks = 0;
      const angle = this.rng() * Math.PI * 2;
      const dist = 330 + this.rng() * 110;
      const roll = this.rng();
      const kind: EnemyUnit["kind"] =
        s.wave >= 2 && roll > 0.78 ? "brute" : roll > 0.5 ? "dasher" : "swarmer";
      const maxHp = kind === "brute" ? 6 : kind === "dasher" ? 3 : 2;
      s.enemies.push({
        id: `enemy-${this.nextEntitySeq++}`,
        kind,
        x: Math.max(-ARENA_HALF, Math.min(ARENA_HALF, s.player.x + Math.cos(angle) * dist)),
        y: Math.max(-ARENA_HALF, Math.min(ARENA_HALF, s.player.y + Math.sin(angle) * dist)),
        hp: maxHp,
        maxHp,
        speed: kind === "dasher" ? 105 : kind === "brute" ? 64 : 84,
        radius: kind === "brute" ? 20 : kind === "dasher" ? 13 : 14,
        flashTicks: 0,
      });
    }

    // 4. Auto-aim plasma bolts toward nearest enemy
    const effectiveInterval = Math.max(85, this.tuning.fireIntervalMs / s.fireRateBonus);
    this.fireAccumMs += FIXED_DT * 1000;
    if (this.fireAccumMs >= effectiveInterval && s.enemies.length > 0) {
      let nearest: EnemyUnit | null = null;
      let bestDistSq = Infinity;
      for (const e of s.enemies) {
        const dSq = (e.x - s.player.x) ** 2 + (e.y - s.player.y) ** 2;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          nearest = e;
        }
      }
      if (nearest && bestDistSq <= 480 * 480) {
        this.fireAccumMs = 0;
        const baseAngle = Math.atan2(nearest.y - s.player.y, nearest.x - s.player.x);
        const count = s.multiShot;
        const spread = 0.16;
        for (let i = 0; i < count; i++) {
          const offset = (i - (count - 1) / 2) * spread;
          const a = baseAngle + offset;
          s.bullets.push({
            x: s.player.x + Math.cos(a) * 16,
            y: s.player.y + Math.sin(a) * 16,
            vx: Math.cos(a) * 520,
            vy: Math.sin(a) * 520,
            damage: Math.min(12, this.tuning.bulletDamage + s.bulletDamageBonus),
            ttl: 65,
          });
        }
      }
    }

    // 5. Advance bullets & resolve hits
    for (let i = s.bullets.length - 1; i >= 0; i--) {
      const b = s.bullets[i]!;
      b.x += b.vx * FIXED_DT;
      b.y += b.vy * FIXED_DT;
      b.ttl -= 1;
      if (b.ttl <= 0) {
        s.bullets.splice(i, 1);
        continue;
      }
      let hit = false;
      for (let j = s.enemies.length - 1; j >= 0; j--) {
        const e = s.enemies[j]!;
        if (Math.hypot(b.x - e.x, b.y - e.y) <= e.radius + 7) {
          e.hp -= b.damage;
          e.flashTicks = 5;
          hit = true;
          if (e.hp <= 0) {
            s.enemies.splice(j, 1);
            s.kills += 1;
            s.score += e.kind === "brute" ? 60 : e.kind === "dasher" ? 35 : 20;
            s.gems.push({ id: `gem-${this.nextEntitySeq++}`, x: e.x, y: e.y, value: e.kind === "brute" ? 3 : 1 });
            const ev: SimEvent = { tick: s.tick, event: "objective_hit" };
            this.recordEvent(ev);
            events.push(ev);
          }
          break;
        }
      }
      if (hit) s.bullets.splice(i, 1);
    }

    // 6. Advance enemies & check player collision
    for (const e of s.enemies) {
      if (e.flashTicks > 0) e.flashTicks -= 1;
      const toX = s.player.x - e.x;
      const toY = s.player.y - e.y;
      const dist = Math.hypot(toX, toY) || 1;
      e.x += (toX / dist) * e.speed * FIXED_DT;
      e.y += (toY / dist) * e.speed * FIXED_DT;
      if (dist <= e.radius + 14 && s.invulnTicks === 0) {
        s.hull = Math.max(0, s.hull - 1);
        s.invulnTicks = 50;
        const ev: SimEvent = { tick: s.tick, event: "hazard_hit", message: "护盾受损！" };
        this.recordEvent(ev);
        events.push(ev);
        if (s.hull <= 0) {
          s.phase = "failed";
          const failEv: SimEvent = { tick: s.tick, event: "run_fail" };
          this.recordEvent(failEv);
          events.push(failEv);
          return events;
        }
      }
    }

    // 7. Magnetize & collect XP gems
    for (let i = s.gems.length - 1; i >= 0; i--) {
      const g = s.gems[i]!;
      const gx = s.player.x - g.x;
      const gy = s.player.y - g.y;
      const d = Math.hypot(gx, gy);
      if (d <= Math.min(340, this.tuning.magnetRadius + s.magnetRadiusBonus) && d > 1) {
        const pull = 310 * FIXED_DT;
        g.x += (gx / d) * pull;
        g.y += (gy / d) * pull;
      }
      if (d <= 22) {
        s.gems.splice(i, 1);
        s.xp += g.value;
        s.score += g.value * 10;
        if (s.xp >= s.nextLevelXp) {
          s.xp -= s.nextLevelXp;
          s.level += 1;
          s.nextLevelXp = Math.round(s.nextLevelXp * 1.45 + 3);
          s.phase = "upgrade";
          const upEv: SimEvent = { tick: s.tick, event: "upgrade_offered", message: `升至 Lv.${s.level}！选择强化` };
          this.recordEvent(upEv);
          events.push(upEv);
          return events;
        }
      }
    }

    // 8. Victory check
    if (s.kills >= WIN_KILLS) {
      s.phase = "cleared";
      s.score += s.hull * 150;
      const winEv: SimEvent = { tick: s.tick, event: "run_clear", message: "霓虹矩阵突围成功！" };
      this.recordEvent(winEv);
      events.push(winEv);
    }

    return events;
  }

  private recordEvent(ev: SimEvent): void {
    this.state.recentEvents.push({ tick: ev.tick, event: ev.event });
    if (this.state.recentEvents.length > 24) {
      this.state.recentEvents.shift();
    }
  }
}
