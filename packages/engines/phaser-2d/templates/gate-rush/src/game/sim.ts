export type GamePhase = "menu" | "playing" | "cleared" | "failed";

export interface GateRushTuningValues {
  forwardSpeed: number;
  strafeSpeed: number;
  startSquad: number;
  fireRate: number;
  bossHp: number;
  reducedMotion: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  boost: boolean;
  dragTargetX?: number | null;
}

export interface SimEvent {
  tick: number;
  event: "game_start" | "game_restart" | "objective_hit" | "boost" | "hazard_hit" | "run_clear" | "run_fail";
  message?: string;
}

export interface MathGate {
  id: string;
  y: number;
  side: "left" | "right";
  op: "+" | "*" | "-";
  val: number;
  triggered: boolean;
}

export interface EnemyBarricade {
  id: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  isBoss: boolean;
  defeated: boolean;
}

export interface Bolt {
  x: number;
  y: number;
  vy: number;
  dmg: number;
  ttl: number;
}

export interface GateRushState {
  phase: GamePhase;
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  squad: number;
  maxSquadSeen: number;
  boostCharge: number;
  boostTicksLeft: number;
  player: { x: number; y: number };
  finishY: number;
  gates: MathGate[];
  barricades: EnemyBarricade[];
  bolts: Bolt[];
  recentEvents: Array<{ tick: number; event: string }>;
}

const FIXED_DT = 1 / 60;
const LANE_HALF_W = 148;
const FINISH_Y = 2300;

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildTrack(seed: number, bossHp: number): { gates: MathGate[]; barricades: EnemyBarricade[] } {
  const rng = createMulberry32(seed ^ 0x517cc1b7);
  const gates: MathGate[] = [];
  const barricades: EnemyBarricade[] = [];
  const rows = [460, 820, 1180, 1540, 1880];
  rows.forEach((y, idx) => {
    const goodOnLeft = rng() >= 0.5;
    const goodOp: "+" | "*" = idx % 2 === 1 ? "*" : "+";
    const goodVal = goodOp === "*" ? 2 : 6 + idx * 2;
    const altOp: "+" | "-" = idx % 3 === 2 ? "-" : "+";
    const altVal = altOp === "-" ? 4 + idx : 3 + idx;
    gates.push({
      id: `gate-${idx}-l`,
      y,
      side: "left",
      op: goodOnLeft ? goodOp : altOp,
      val: goodOnLeft ? goodVal : altVal,
      triggered: false,
    });
    gates.push({
      id: `gate-${idx}-r`,
      y,
      side: "right",
      op: goodOnLeft ? altOp : goodOp,
      val: goodOnLeft ? altVal : goodVal,
      triggered: false,
    });
    const bx = (rng() >= 0.5 ? 1 : -1) * 68;
    const hp = 12 + idx * 10;
    barricades.push({ id: `enemy-${idx}`, x: bx, y: y + 185, hp, maxHp: hp, isBoss: false, defeated: false });
  });
  barricades.push({ id: "boss-gate", x: 0, y: FINISH_Y - 80, hp: bossHp, maxHp: bossHp, isBoss: true, defeated: false });
  return { gates, barricades };
}

export class GateRushSim {
  public readonly sceneId = "gate-highway";
  public tuning: GateRushTuningValues;
  public state: GateRushState;
  private fireAccum = 0;

  constructor(initialTuning: GateRushTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.state = this.makeFreshState(seed, "menu");
  }

  private makeFreshState(seed: number, phase: GamePhase): GateRushState {
    this.fireAccum = 0;
    const startSquad = Math.max(1, Math.round(this.tuning.startSquad));
    const { gates, barricades } = buildTrack(seed, Math.max(20, Math.round(this.tuning.bossHp)));
    return {
      phase,
      sceneId: this.sceneId,
      seed,
      tick: 0,
      score: 0,
      squad: startSquad,
      maxSquadSeen: startSquad,
      boostCharge: 1,
      boostTicksLeft: 0,
      player: { x: 0, y: 0 },
      finishY: FINISH_Y,
      gates,
      barricades,
      bolts: [],
      recentEvents: [],
    };
  }

  getTuning(): GateRushTuningValues { return { ...this.tuning }; }

  applyTuningPatch(patch: Partial<GateRushTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
    const boss = this.state.barricades.find((b) => b.isBoss && !b.defeated);
    if (boss && typeof patch.bossHp === "number") {
      const ratio = boss.maxHp > 0 ? boss.hp / boss.maxHp : 1;
      boss.maxHp = Math.max(20, Math.round(patch.bossHp));
      boss.hp = Math.max(1, Math.round(boss.maxHp * ratio));
    }
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    const startSquad = Math.max(1, Math.round(this.tuning.startSquad));
    this.state.squad = startSquad;
    this.state.maxSquadSeen = startSquad;
    this.state.phase = "playing";
    const ev: SimEvent = { tick: 0, event: "game_start", message: "算术门冲锋开始！" };
    this.recordEvent(ev);
    return [ev];
  }

  restart(seed?: number, autoPlay = true): SimEvent[] {
    const nextSeed = seed ?? this.state.seed;
    this.state = this.makeFreshState(nextSeed, autoPlay ? "playing" : "menu");
    const ev: SimEvent = {
      tick: 0,
      event: autoPlay ? "game_restart" : "game_start",
      ...(autoPlay ? { message: "军团重新集结" } : {}),
    };
    this.recordEvent(ev);
    return [ev];
  }

  step(input: SimInput): SimEvent[] {
    const s = this.state;
    if (s.phase !== "playing") return [];
    s.tick += 1;
    const events: SimEvent[] = [];

    // 1. Volley boost
    if (input.boost && s.boostCharge >= 0.45 && s.boostTicksLeft === 0) {
      s.boostTicksLeft = 36;
      s.boostCharge = Math.max(0, s.boostCharge - 0.55);
      const ev: SimEvent = { tick: s.tick, event: "boost", message: "全军超载齐射！" };
      this.recordEvent(ev);
      events.push(ev);
    }
    if (s.boostTicksLeft > 0) s.boostTicksLeft -= 1;
    else s.boostCharge = Math.min(1, s.boostCharge + 0.008);

    // 2. Lateral steering + forward march
    const dir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    if (dir !== 0) {
      s.player.x += dir * this.tuning.strafeSpeed * FIXED_DT;
    } else if (typeof input.dragTargetX === "number" && Number.isFinite(input.dragTargetX)) {
      const diff = input.dragTargetX - s.player.x;
      s.player.x += Math.max(-this.tuning.strafeSpeed * FIXED_DT, Math.min(this.tuning.strafeSpeed * FIXED_DT, diff));
    }
    s.player.x = Math.max(-LANE_HALF_W + 24, Math.min(LANE_HALF_W - 24, s.player.x));
    const speedMult = s.boostTicksLeft > 0 ? 1.32 : 1;
    s.player.y += this.tuning.forwardSpeed * speedMult * FIXED_DT;

    // 3. Squad auto-fire volley
    this.fireAccum += this.tuning.fireRate * (s.boostTicksLeft > 0 ? 2.1 : 1);
    if (this.fireAccum >= 10) {
      this.fireAccum = 0;
      const streams = Math.min(5, Math.max(1, Math.ceil(s.squad / 6)));
      const dmgPerBolt = Math.max(1, Math.round(s.squad / streams));
      for (let i = 0; i < streams; i++) {
        const ox = (i - (streams - 1) / 2) * 14;
        s.bolts.push({ x: s.player.x + ox, y: s.player.y + 18, vy: 620, dmg: dmgPerBolt, ttl: 42 });
      }
    }

    // 4. Advance bolts vs barricades
    for (let i = s.bolts.length - 1; i >= 0; i--) {
      const b = s.bolts[i]!;
      b.y += b.vy * FIXED_DT;
      b.ttl -= 1;
      if (b.ttl <= 0) { s.bolts.splice(i, 1); continue; }
      let hit = false;
      for (const bar of s.barricades) {
        if (bar.defeated) continue;
        const halfW = bar.isBoss ? 120 : 54;
        if (Math.abs(b.x - bar.x) <= halfW && Math.abs(b.y - bar.y) <= 28) {
          bar.hp -= b.dmg;
          hit = true;
          if (bar.hp <= 0) {
            bar.defeated = true;
            s.score += bar.isBoss ? 500 : 120;
            const ev: SimEvent = {
              tick: s.tick,
              event: "objective_hit",
              message: bar.isBoss ? "击碎终点要塞！" : "击溃敌方路障！",
            };
            this.recordEvent(ev);
            events.push(ev);
          }
          break;
        }
      }
      if (hit) s.bolts.splice(i, 1);
    }

    // 5. Arithmetic gates check
    for (const gate of s.gates) {
      if (gate.triggered) continue;
      if (Math.abs(s.player.y - gate.y) <= 18) {
        const onSide = gate.side === "left" ? s.player.x <= 0 : s.player.x > 0;
        if (!onSide) continue;
        // Mark both paired gates on this row triggered
        for (const pair of s.gates) {
          if (pair.y === gate.y) pair.triggered = true;
        }
        if (gate.op === "+") s.squad = Math.min(200, s.squad + gate.val);
        else if (gate.op === "*") s.squad = Math.min(200, s.squad * gate.val);
        else s.squad = Math.max(0, s.squad - gate.val);
        s.maxSquadSeen = Math.max(s.maxSquadSeen, s.squad);
        s.score += gate.op === "-" ? 0 : 80;
        const ev: SimEvent = {
          tick: s.tick,
          event: gate.op === "-" ? "hazard_hit" : "objective_hit",
          message: `算术门 ${gate.op}${gate.val} → 军团 ${s.squad}`,
        };
        this.recordEvent(ev);
        events.push(ev);
        if (s.squad <= 0) {
          s.phase = "failed";
          const failEv: SimEvent = { tick: s.tick, event: "run_fail" };
          this.recordEvent(failEv);
          events.push(failEv);
          return events;
        }
      }
    }

    // 6. Barricade collision
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const halfW = bar.isBoss ? 128 : 56;
      if (Math.abs(s.player.y - bar.y) <= 24 && Math.abs(s.player.x - bar.x) <= halfW) {
        const loss = Math.min(s.squad, Math.max(2, Math.ceil(bar.hp / 3)));
        s.squad = Math.max(0, s.squad - loss);
        bar.defeated = true;
        const ev: SimEvent = { tick: s.tick, event: "hazard_hit", message: `冲撞损失 ${loss} 人！` };
        this.recordEvent(ev);
        events.push(ev);
        if (s.squad <= 0) {
          s.phase = "failed";
          const failEv: SimEvent = { tick: s.tick, event: "run_fail" };
          this.recordEvent(failEv);
          events.push(failEv);
          return events;
        }
      }
    }

    // 7. Victory line
    if (s.player.y >= s.finishY) {
      s.phase = "cleared";
      s.score += s.squad * 25;
      const winEv: SimEvent = { tick: s.tick, event: "run_clear", message: `军团凯旋（剩余 ${s.squad} 人）！` };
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
