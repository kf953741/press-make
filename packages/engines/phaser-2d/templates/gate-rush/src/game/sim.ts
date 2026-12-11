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

export type SimEventKind =
  | "game_start"
  | "game_restart"
  | "objective_hit"
  | "boost"
  | "hazard_hit"
  | "run_clear"
  | "run_fail";

export type SimEventDetailKind =
  | "shot"
  | "gate_charge"
  | "gate_flip"
  | "gate_buff"
  | "gate_debuff"
  | "gate_weapon"
  | "barrel_hit"
  | "barrel_explode"
  | "crate_hit"
  | "weapon_upgrade"
  | "enemy_hit"
  | "enemy_defeat"
  | "boss_hit"
  | "boss_shield_break"
  | "boss_defeat"
  | "boss_salvo_hit"
  | "squad_collide";

export interface SimEvent {
  tick: number;
  event: SimEventKind;
  detail?: SimEventDetailKind;
  message?: string;
  x?: number;
  y?: number;
  value?: number;
  label?: string;
  color?: string;
  chargeStep?: number;
}

export type GateOp = "+" | "*" | "-" | "/";
export type GateCategory = "math" | "weapon";

export interface MathGate {
  id: string;
  y: number;
  side: "left" | "right";
  op: GateOp;
  val: number;
  category: GateCategory;
  shootable: boolean;
  charge: number;
  chargeThreshold: number;
  chargeLevel: number;
  hitFlashTicks: number;
  bounceTicks: number;
  flippedPositive: boolean;
  triggered: boolean;
}

export type EnemyFormationKind = "troopers" | "shield_wall" | "heavy_mech" | "boss";

export interface EnemyBarricade {
  id: string;
  x: number;
  y: number;
  homeX: number;
  hp: number;
  maxHp: number;
  kind: EnemyFormationKind;
  isBoss: boolean;
  defeated: boolean;
  hitFlashTicks: number;
  shieldBroken: boolean;
  attackCooldown: number;
  enraged: boolean;
}

export interface ExplosiveBarrel {
  id: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  blastRadius: number;
  blastDamage: number;
  exploded: boolean;
  hitFlashTicks: number;
}

export interface WeaponCrate {
  id: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  targetTier: number;
  opened: boolean;
  hitFlashTicks: number;
}

export interface Bolt {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  dmg: number;
  ttl: number;
  tier: number;
  pierce: number;
  boosted: boolean;
}

export interface BossSalvo {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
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
  weaponTier: number;
  barrelsDestroyed: number;
  enemiesDefeated: number;
  gatesCharged: number;
  boostCharge: number;
  boostTicksLeft: number;
  bossEngaged: boolean;
  player: { x: number; y: number };
  finishY: number;
  gates: MathGate[];
  barricades: EnemyBarricade[];
  barrels: ExplosiveBarrel[];
  crates: WeaponCrate[];
  bolts: Bolt[];
  bossSalvos: BossSalvo[];
  recentEvents: Array<{ tick: number; event: string }>;
}

export const FIXED_DT = 1 / 60;
export const LANE_HALF_W = 148;
export const PLAYER_CLAMP_X = LANE_HALF_W - 24; // 124 — preserves cloud-mobile-play-shell contract
export const FINISH_Y = 2860;
export const MAX_WEAPON_TIER = 3;

export const WEAPON_TIER_NAMES = [
  "脉冲步枪",
  "双管速射",
  "等离子散射",
  "贯通激光炮",
] as const;

export function formatGateDisplay(gate: Pick<MathGate, "op" | "val" | "category">): string {
  if (gate.category === "weapon") {
    return gate.val >= 2 ? "火力+2" : "火力升级";
  }
  if (gate.op === "*") return `×${gate.val}`;
  if (gate.op === "/") return `÷${gate.val}`;
  if (gate.op === "-") return `-${gate.val}`;
  return `+${gate.val}`;
}

export function isGatePositive(gate: Pick<MathGate, "op" | "category">): boolean {
  return gate.category === "weapon" || gate.op === "+" || gate.op === "*";
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface BuiltTrack {
  gates: MathGate[];
  barricades: EnemyBarricade[];
  barrels: ExplosiveBarrel[];
  crates: WeaponCrate[];
}

function makeGate(
  id: string,
  y: number,
  side: "left" | "right",
  op: GateOp,
  val: number,
  opts?: { category?: GateCategory; shootable?: boolean; chargeThreshold?: number },
): MathGate {
  return {
    id,
    y,
    side,
    op,
    val,
    category: opts?.category ?? "math",
    shootable: opts?.shootable ?? true,
    charge: 0,
    chargeThreshold: opts?.chargeThreshold ?? (op === "*" ? 18 : 6),
    chargeLevel: 0,
    hitFlashTicks: 0,
    bounceTicks: 0,
    flippedPositive: false,
    triggered: false,
  };
}

function buildTrack(seed: number, bossHp: number): BuiltTrack {
  const rng = createMulberry32(seed ^ 0x517cc1b7);
  const gates: MathGate[] = [];
  const barricades: EnemyBarricade[] = [];
  const barrels: ExplosiveBarrel[] = [];
  const crates: WeaponCrate[] = [];

  // Row 0 (y = 430): Signature shoot-to-charge opening!
  // Left is a shootable -2 (auto-fire easily flips it green to +2/+4!), Right is +5.
  // Keeps zero-input deterministic baseline safely alive while demonstrating gate-shooting immediately.
  const r0GoodRight = rng() >= 0.35;
  gates.push(
    makeGate("gate-0-l", 430, "left", r0GoodRight ? "-" : "+", r0GoodRight ? 2 : 5, {
      chargeThreshold: r0GoodRight ? 4 : 6,
    }),
    makeGate("gate-0-r", 430, "right", r0GoodRight ? "+" : "-", r0GoodRight ? 5 : 3, {
      chargeThreshold: r0GoodRight ? 6 : 4,
    }),
  );

  // Skirmish 1 (y = 650): Enemy squad + adjacent explosive barrel!
  const s1Side = rng() >= 0.5 ? 1 : -1;
  barricades.push({
    id: "enemy-0",
    x: s1Side * 64,
    y: 655,
    homeX: s1Side * 64,
    hp: 20,
    maxHp: 20,
    kind: "troopers",
    isBoss: false,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: false,
    attackCooldown: 0,
    enraged: false,
  });
  barrels.push({
    id: "barrel-0",
    x: s1Side * 8,
    y: 635,
    hp: 7,
    maxHp: 7,
    blastRadius: 118,
    blastDamage: 24,
    exploded: false,
    hitFlashTicks: 0,
  });

  // Row 1 (y = 900): Classic mental math — ×2 vs shootable -4 (can flip to +6!)
  const r1MultLeft = rng() >= 0.5;
  gates.push(
    makeGate("gate-1-l", 900, "left", r1MultLeft ? "*" : "-", r1MultLeft ? 2 : 4, {
      chargeThreshold: r1MultLeft ? 24 : 5,
    }),
    makeGate("gate-1-r", 900, "right", r1MultLeft ? "-" : "*", r1MultLeft ? 4 : 2, {
      chargeThreshold: r1MultLeft ? 5 : 24,
    }),
  );

  // Weapon Drop 1 (y = 1090) + Shield Enforcers (y = 1210) + Barrel (y = 1190)
  const w1Side = -s1Side;
  crates.push({
    id: "crate-0",
    x: w1Side * 74,
    y: 1090,
    hp: 11,
    maxHp: 11,
    targetTier: 1,
    opened: false,
    hitFlashTicks: 0,
  });
  barricades.push({
    id: "enemy-1",
    x: -w1Side * 66,
    y: 1210,
    homeX: -w1Side * 66,
    hp: 36,
    maxHp: 36,
    kind: "shield_wall",
    isBoss: false,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: false,
    attackCooldown: 0,
    enraged: false,
  });
  barrels.push({
    id: "barrel-1",
    x: -w1Side * 16,
    y: 1188,
    hp: 11,
    maxHp: 11,
    blastRadius: 122,
    blastDamage: 34,
    exploded: false,
    hitFlashTicks: 0,
  });

  // Row 2 (y = 1460): +10 vs shootable ÷2 (shoot to convert ÷2 into +2/+5!)
  const r2GoodLeft = rng() >= 0.5;
  gates.push(
    makeGate("gate-2-l", 1460, "left", r2GoodLeft ? "+" : "/", r2GoodLeft ? 9 : 2, {
      chargeThreshold: r2GoodLeft ? 9 : 8,
    }),
    makeGate("gate-2-r", 1460, "right", r2GoodLeft ? "/" : "+", r2GoodLeft ? 2 : 9, {
      chargeThreshold: r2GoodLeft ? 8 : 9,
    }),
  );

  // Skirmish 3 (y = 1715): Heavy Mech + Weapon Crate 2 + Explosive Barrel
  const s3Side = rng() >= 0.5 ? 1 : -1;
  barricades.push({
    id: "enemy-2",
    x: s3Side * 62,
    y: 1715,
    homeX: s3Side * 62,
    hp: 56,
    maxHp: 56,
    kind: "heavy_mech",
    isBoss: false,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: false,
    attackCooldown: 0,
    enraged: false,
  });
  barrels.push({
    id: "barrel-2",
    x: s3Side * 12,
    y: 1692,
    hp: 14,
    maxHp: 14,
    blastRadius: 126,
    blastDamage: 48,
    exploded: false,
    hitFlashTicks: 0,
  });
  crates.push({
    id: "crate-1",
    x: -s3Side * 74,
    y: 1690,
    hp: 18,
    maxHp: 18,
    targetTier: 2,
    opened: false,
    hitFlashTicks: 0,
  });

  // Row 3 (y = 1975): Golden Weapon Upgrade Gate vs ×2 Army Multiplier!
  const r3WeaponLeft = rng() >= 0.5;
  gates.push(
    makeGate("gate-3-l", 1975, "left", r3WeaponLeft ? "+" : "*", r3WeaponLeft ? 1 : 2, {
      category: r3WeaponLeft ? "weapon" : "math",
      shootable: !r3WeaponLeft,
      chargeThreshold: 36,
    }),
    makeGate("gate-3-r", 1975, "right", r3WeaponLeft ? "*" : "+", r3WeaponLeft ? 2 : 1, {
      category: r3WeaponLeft ? "math" : "weapon",
      shootable: r3WeaponLeft,
      chargeThreshold: 36,
    }),
  );

  // Skirmish 4 (y = 2225): Twin Enemy Formation + Twin Chain Barrels!
  barricades.push({
    id: "enemy-3",
    x: -66,
    y: 2230,
    homeX: -66,
    hp: 68,
    maxHp: 68,
    kind: "shield_wall",
    isBoss: false,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: false,
    attackCooldown: 0,
    enraged: false,
  });
  barricades.push({
    id: "enemy-4",
    x: 68,
    y: 2235,
    homeX: 68,
    hp: 62,
    maxHp: 62,
    kind: "heavy_mech",
    isBoss: false,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: false,
    attackCooldown: 0,
    enraged: false,
  });
  barrels.push({
    id: "barrel-3",
    x: -14,
    y: 2195,
    hp: 18,
    maxHp: 18,
    blastRadius: 132,
    blastDamage: 56,
    exploded: false,
    hitFlashTicks: 0,
  });
  barrels.push({
    id: "barrel-4",
    x: 20,
    y: 2205,
    hp: 18,
    maxHp: 18,
    blastRadius: 132,
    blastDamage: 56,
    exploded: false,
    hitFlashTicks: 0,
  });

  // Row 4 (y = 2470): Final Clutch Pre-Boss Surge Gate (+14 vs shootable -6)
  const r4GoodLeft = rng() >= 0.5;
  gates.push(
    makeGate("gate-4-l", 2470, "left", r4GoodLeft ? "+" : "-", r4GoodLeft ? 14 : 6, {
      chargeThreshold: r4GoodLeft ? 14 : 7,
    }),
    makeGate("gate-4-r", 2470, "right", r4GoodLeft ? "-" : "+", r4GoodLeft ? 6 : 14, {
      chargeThreshold: r4GoodLeft ? 7 : 14,
    }),
  );

  // Final Boss: Giant Cyber-Titan Fortress Mech at y = FINISH_Y - 100
  const scaledBossHp = Math.max(40, Math.round(bossHp));
  barricades.push({
    id: "boss-gate",
    x: 0,
    y: FINISH_Y - 100,
    homeX: 0,
    hp: scaledBossHp,
    maxHp: scaledBossHp,
    kind: "boss",
    isBoss: true,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: false,
    attackCooldown: 72,
    enraged: false,
  });

  return { gates, barricades, barrels, crates };
}

export class GateRushSim {
  public readonly sceneId = "gate-highway";
  public tuning: GateRushTuningValues;
  public state: GateRushState;
  private fireAccum = 0;
  private nextProjectileId = 1;
  private bossSalvoToggle = 0;
  private bossDmgThisTick = 0;

  constructor(initialTuning: GateRushTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.state = this.makeFreshState(seed, "menu");
  }

  private makeFreshState(seed: number, phase: GamePhase): GateRushState {
    this.fireAccum = 0;
    this.nextProjectileId = 1;
    this.bossSalvoToggle = 0;
    this.bossDmgThisTick = 0;
    const startSquad = Math.max(1, Math.round(this.tuning.startSquad));
    const { gates, barricades, barrels, crates } = buildTrack(
      seed,
      Math.max(20, Math.round(this.tuning.bossHp)),
    );
    return {
      phase,
      sceneId: this.sceneId,
      seed,
      tick: 0,
      score: 0,
      squad: startSquad,
      maxSquadSeen: startSquad,
      weaponTier: 0,
      barrelsDestroyed: 0,
      enemiesDefeated: 0,
      gatesCharged: 0,
      boostCharge: 1,
      boostTicksLeft: 0,
      bossEngaged: false,
      player: { x: 0, y: 0 },
      finishY: FINISH_Y,
      gates,
      barricades,
      barrels,
      crates,
      bolts: [],
      bossSalvos: [],
      recentEvents: [],
    };
  }

  getTuning(): GateRushTuningValues {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<GateRushTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
    const boss = this.state.barricades.find((b) => b.isBoss && !b.defeated);
    if (boss && typeof patch.bossHp === "number") {
      const ratio = boss.maxHp > 0 ? boss.hp / boss.maxHp : 1;
      boss.maxHp = Math.max(20, Math.round(patch.bossHp));
      boss.hp = Math.max(1, Math.round(boss.maxHp * ratio));
    }
    if (this.state.phase === "menu" && typeof patch.startSquad === "number") {
      const sq = Math.max(1, Math.round(patch.startSquad));
      this.state.squad = sq;
      this.state.maxSquadSeen = sq;
    }
  }

  applyObjectPatch(
    objectId: string,
    patch: Record<string, string | number | boolean | null>,
  ): Record<string, string | number | boolean | null> | null {
    if (objectId === "hero-squad") {
      if (typeof patch.squad === "number" && Number.isFinite(patch.squad)) {
        this.state.squad = Math.max(1, Math.min(200, Math.round(patch.squad)));
        this.state.maxSquadSeen = Math.max(this.state.maxSquadSeen, this.state.squad);
      }
      if (typeof patch.weaponTier === "number" && Number.isFinite(patch.weaponTier)) {
        this.state.weaponTier = Math.max(0, Math.min(MAX_WEAPON_TIER, Math.round(patch.weaponTier)));
      }
      return {
        squad: this.state.squad,
        weaponTier: this.state.weaponTier,
        boostCharge: this.state.boostCharge,
      };
    }

    const gate = this.state.gates.find((g) => g.id === objectId);
    if (gate) {
      if (typeof patch.value === "number" && Number.isFinite(patch.value)) {
        gate.val = Math.max(1, Math.min(99, Math.round(patch.value)));
      }
      if (patch.operation === "+" || patch.operation === "*" || patch.operation === "-" || patch.operation === "/") {
        gate.op = patch.operation;
      }
      return { side: gate.side, operation: gate.op, value: gate.val, shootable: gate.shootable };
    }

    const bar = this.state.barricades.find((b) => b.id === objectId);
    if (bar) {
      if (typeof patch.hp === "number" && Number.isFinite(patch.hp)) {
        bar.hp = Math.max(1, Math.round(patch.hp));
        bar.maxHp = Math.max(bar.maxHp, bar.hp);
      }
      return { hp: bar.hp, maxHp: bar.maxHp, boss: bar.isBoss, kind: bar.kind };
    }

    const barrel = this.state.barrels.find((b) => b.id === objectId);
    if (barrel) {
      if (typeof patch.hp === "number" && Number.isFinite(patch.hp)) {
        barrel.hp = Math.max(1, Math.round(patch.hp));
        barrel.maxHp = Math.max(barrel.maxHp, barrel.hp);
      }
      return { hp: barrel.hp, maxHp: barrel.maxHp, blastDamage: barrel.blastDamage };
    }

    return null;
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    const startSquad = Math.max(1, Math.round(this.tuning.startSquad));
    this.state.squad = startSquad;
    this.state.maxSquadSeen = startSquad;
    this.state.phase = "playing";
    const ev: SimEvent = { tick: 0, event: "game_start", message: "算术军团全线出击！" };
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
    this.bossDmgThisTick = 0;
    const events: SimEvent[] = [];

    // Decay transient visual flash timers deterministically
    for (const g of s.gates) {
      if (g.hitFlashTicks > 0) g.hitFlashTicks -= 1;
      if (g.bounceTicks > 0) g.bounceTicks -= 1;
    }
    for (const bar of s.barricades) {
      if (bar.hitFlashTicks > 0) bar.hitFlashTicks -= 1;
    }
    for (const barrel of s.barrels) {
      if (barrel.hitFlashTicks > 0) barrel.hitFlashTicks -= 1;
    }
    for (const crate of s.crates) {
      if (crate.hitFlashTicks > 0) crate.hitFlashTicks -= 1;
    }

    // 1. Overdrive Volley Boost
    if (input.boost && s.boostCharge >= 0.45 && s.boostTicksLeft === 0) {
      s.boostTicksLeft = 42;
      s.boostCharge = Math.max(0, s.boostCharge - 0.55);
      const ev: SimEvent = {
        tick: s.tick,
        event: "boost",
        message: "全军超载齐射！",
        x: s.player.x,
        y: s.player.y,
        label: "OVERDRIVE!",
        color: "#FFE066",
      };
      this.recordEvent(ev);
      events.push(ev);
    }
    if (s.boostTicksLeft > 0) s.boostTicksLeft -= 1;
    else s.boostCharge = Math.min(1, s.boostCharge + 0.008);

    // 2. Lateral steering (crisp zero-drift on release) + forward march
    const dir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    if (dir !== 0) {
      s.player.x += dir * this.tuning.strafeSpeed * FIXED_DT;
    } else if (typeof input.dragTargetX === "number" && Number.isFinite(input.dragTargetX)) {
      const diff = input.dragTargetX - s.player.x;
      const maxStep = this.tuning.strafeSpeed * 1.45 * FIXED_DT;
      s.player.x += Math.max(-maxStep, Math.min(maxStep, diff));
    }
    s.player.x = Math.max(-PLAYER_CLAMP_X, Math.min(PLAYER_CLAMP_X, s.player.x));

    // Boss showdown pacing: slow advance while engaging giant Boss so gunfight feels epic
    const boss = s.barricades.find((b) => b.isBoss && !b.defeated);
    const bossDist = boss ? boss.y - s.player.y : 9999;
    s.bossEngaged = Boolean(boss && bossDist <= 340 && bossDist > 0);
    const speedMult =
      (s.boostTicksLeft > 0 ? 1.28 : 1) *
      (s.bossEngaged ? (bossDist < 190 ? 0.24 : 0.48) : 1);
    s.player.y += this.tuning.forwardSpeed * speedMult * FIXED_DT;

    // 3. Squad auto-fire volley (scales with squad size, weaponTier, and Overdrive)
    const tierFireBonus = 1 + s.weaponTier * 0.22;
    this.fireAccum += this.tuning.fireRate * tierFireBonus * (s.boostTicksLeft > 0 ? 2.0 : 1);
    if (this.fireAccum >= 9.5) {
      this.fireAccum -= 9.5;
      const boosted = s.boostTicksLeft > 0;
      const baseStreams = Math.min(5, Math.max(1, Math.ceil(s.squad / 7)));
      const streams = Math.min(6, baseStreams + (s.weaponTier >= 1 ? 1 : 0));
      const totalDpsPerShot = Math.max(1, Math.round(s.squad * (0.48 + s.weaponTier * 0.14) * (boosted ? 1.35 : 1)));
      const dmgPerBolt = Math.max(1, Math.round(totalDpsPerShot / streams));
      const spreadScale = s.weaponTier >= 2 ? 15 : 11;
      const vxSpread = s.weaponTier >= 2 ? 42 : 0;
      const pierce = s.weaponTier >= 3 ? 2 : 0;

      for (let i = 0; i < streams; i++) {
        const centered = streams === 1 ? 0 : i - (streams - 1) / 2;
        const ox = centered * spreadScale;
        const vx = streams === 1 ? 0 : (centered / Math.max(1, (streams - 1) / 2)) * vxSpread;
        s.bolts.push({
          id: this.nextProjectileId++,
          x: s.player.x + ox,
          y: s.player.y + 22,
          vx,
          vy: boosted ? 780 : 690,
          dmg: dmgPerBolt,
          ttl: 35,
          tier: s.weaponTier,
          pierce,
          boosted,
        });
      }
      events.push({
        tick: s.tick,
        event: "objective_hit",
        detail: "shot",
        x: s.player.x,
        y: s.player.y + 20,
        value: s.weaponTier,
      });
    }

    // 4. Active enemy advancement & Boss plasma salvo attacks
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      if (bar.isBoss) {
        if (s.bossEngaged) {
          bar.attackCooldown -= 1;
          const fireInterval = bar.enraged ? 46 : 66;
          if (bar.attackCooldown <= 0) {
            bar.attackCooldown = fireInterval;
            this.bossSalvoToggle += 1;
            const cannonSide = this.bossSalvoToggle % 2 === 0 ? -78 : 78;
            const aimDx = s.player.x - cannonSide;
            const aimDy = Math.max(90, bar.y - s.player.y);
            const salvoSpeed = bar.enraged ? 265 : 220;
            const norm = Math.hypot(aimDx, aimDy) || 1;
            s.bossSalvos.push({
              id: this.nextProjectileId++,
              x: cannonSide,
              y: bar.y - 26,
              vx: (aimDx / norm) * salvoSpeed * 0.72,
              vy: -(aimDy / norm) * salvoSpeed,
              radius: 15,
              ttl: 110,
            });
            if (bar.enraged) {
              s.bossSalvos.push({
                id: this.nextProjectileId++,
                x: -cannonSide,
                y: bar.y - 26,
                vx: ((s.player.x + cannonSide * 0.35) / norm) * salvoSpeed * 0.45,
                vy: -salvoSpeed * 0.92,
                radius: 14,
                ttl: 110,
              });
            }
          }
        }
      } else {
        const distAhead = bar.y - s.player.y;
        if (distAhead > 32 && distAhead < 380) {
          // Enemy formation steps forward & subtly braces toward squad lane
          bar.y -= 28 * FIXED_DT;
          const pull = Math.max(-1, Math.min(1, (s.player.x - bar.x) / 90));
          bar.x = Math.max(bar.homeX - 24, Math.min(bar.homeX + 24, bar.x + pull * 16 * FIXED_DT));
        }
      }
    }

    // 5. Advance player bolts vs gates (shoot-to-charge!), barrels, weapon crates, and enemy formations
    for (let i = s.bolts.length - 1; i >= 0; i--) {
      const b = s.bolts[i]!;
      b.x += b.vx * FIXED_DT;
      b.y += b.vy * FIXED_DT;
      b.ttl -= 1;
      if (b.ttl <= 0 || Math.abs(b.x) > LANE_HALF_W + 24) {
        s.bolts.splice(i, 1);
        continue;
      }

      let consumed = false;

      // 5a. Explosive Barrels
      for (const barrel of s.barrels) {
        if (barrel.exploded) continue;
        if (Math.abs(b.x - barrel.x) <= 28 && Math.abs(b.y - barrel.y) <= 26) {
          barrel.hp -= b.dmg;
          barrel.hitFlashTicks = 5;
          consumed = true;
          if (barrel.hp <= 0) {
            this.detonateBarrel(barrel, events);
          } else {
            events.push({
              tick: s.tick,
              event: "objective_hit",
              detail: "barrel_hit",
              x: barrel.x,
              y: barrel.y,
            });
          }
          break;
        }
      }
      if (consumed) {
        s.bolts.splice(i, 1);
        continue;
      }

      // 5b. Weapon Crates
      for (const crate of s.crates) {
        if (crate.opened) continue;
        if (Math.abs(b.x - crate.x) <= 34 && Math.abs(b.y - crate.y) <= 26) {
          crate.hp -= b.dmg;
          crate.hitFlashTicks = 5;
          consumed = true;
          if (crate.hp <= 0) {
            this.openWeaponCrate(crate, events);
          } else {
            events.push({
              tick: s.tick,
              event: "objective_hit",
              detail: "crate_hit",
              x: crate.x,
              y: crate.y,
            });
          }
          break;
        }
      }
      if (consumed) {
        s.bolts.splice(i, 1);
        continue;
      }

      // 5c. Shootable Arithmetic Gates (core satisfying charge/flip loop!)
      for (const gate of s.gates) {
        if (gate.triggered || !gate.shootable) continue;
        if (gate.y <= s.player.y + 16) continue;
        const gateMinX = gate.side === "left" ? -LANE_HALF_W : 4;
        const gateMaxX = gate.side === "left" ? -4 : LANE_HALF_W;
        // Center bolts at x ≈ 0 align cleanly with left gate (matching walk-through x <= 0)
        const hitsGateX =
          (b.x >= gateMinX && b.x <= gateMaxX) ||
          (gate.side === "left" && b.x > -4 && b.x <= 4);
        if (hitsGateX && Math.abs(b.y - gate.y) <= 22) {
          consumed = true;
          this.chargeGate(gate, b.dmg, b.x, events);
          break;
        }
      }
      if (consumed) {
        s.bolts.splice(i, 1);
        continue;
      }

      // 5d. Enemy Formations & Boss Titan
      for (const bar of s.barricades) {
        if (bar.defeated) continue;
        const halfW = bar.isBoss ? 124 : bar.kind === "heavy_mech" ? 54 : 50;
        const halfH = bar.isBoss ? 36 : 28;
        if (Math.abs(b.x - bar.x) <= halfW && Math.abs(b.y - bar.y) <= halfH) {
          this.damageBarricade(bar, b.dmg, b.x, b.y, events);
          if (!bar.isBoss && b.pierce > 0) {
            b.pierce -= 1;
            b.y += 28;
          } else {
            consumed = true;
          }
          break;
        }
      }
      if (consumed) s.bolts.splice(i, 1);
    }

    // 6. Advance Boss plasma salvos vs player squad
    for (let i = s.bossSalvos.length - 1; i >= 0; i--) {
      const salvo = s.bossSalvos[i]!;
      salvo.x += salvo.vx * FIXED_DT;
      salvo.y += salvo.vy * FIXED_DT;
      salvo.ttl -= 1;
      if (salvo.ttl <= 0 || salvo.y < s.player.y - 120) {
        s.bossSalvos.splice(i, 1);
        continue;
      }
      if (Math.abs(salvo.x - s.player.x) <= 34 && Math.abs(salvo.y - s.player.y) <= 24) {
        s.bossSalvos.splice(i, 1);
        const loss = Math.min(s.squad, Math.max(1, Math.min(3, Math.ceil(s.squad * 0.08))));
        s.squad = Math.max(0, s.squad - loss);
        const ev: SimEvent = {
          tick: s.tick,
          event: "hazard_hit",
          detail: "boss_salvo_hit",
          message: `机甲炮击损失 ${loss} 人！`,
          x: s.player.x,
          y: s.player.y,
          value: loss,
          label: `-${loss}`,
          color: "#FF6374",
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

    // 7. Arithmetic gates pass-through check
    for (const gate of s.gates) {
      if (gate.triggered) continue;
      if (Math.abs(s.player.y - gate.y) <= 18) {
        const onSide = gate.side === "left" ? s.player.x <= 0 : s.player.x > 0;
        if (!onSide) continue;
        for (const pair of s.gates) {
          if (pair.y === gate.y) pair.triggered = true;
        }
        const gateX = gate.side === "left" ? -74 : 74;
        if (gate.category === "weapon") {
          const prevTier = s.weaponTier;
          s.weaponTier = Math.min(MAX_WEAPON_TIER, s.weaponTier + Math.max(1, gate.val));
          s.squad = Math.min(200, s.squad + 4);
          s.maxSquadSeen = Math.max(s.maxSquadSeen, s.squad);
          s.score += 180;
          const tierName = WEAPON_TIER_NAMES[s.weaponTier] ?? "超载武器";
          const ev: SimEvent = {
            tick: s.tick,
            event: "objective_hit",
            detail: "gate_weapon",
            message: prevTier < s.weaponTier ? `火力升级：${tierName} (+4人)` : `满级火力超载！+4人`,
            x: gateX,
            y: gate.y,
            value: s.weaponTier,
            label: `${tierName}!`,
            color: "#FFE066",
          };
          this.recordEvent(ev);
          events.push(ev);
          continue;
        }

        const beforeSquad = s.squad;
        if (gate.op === "+") s.squad = Math.min(200, s.squad + gate.val);
        else if (gate.op === "*") s.squad = Math.min(200, s.squad * gate.val);
        else if (gate.op === "/") s.squad = Math.max(1, Math.floor(s.squad / Math.max(2, gate.val)));
        else s.squad = Math.max(0, s.squad - gate.val);

        s.maxSquadSeen = Math.max(s.maxSquadSeen, s.squad);
        const positive = isGatePositive(gate);
        const delta = s.squad - beforeSquad;
        s.score += positive ? (gate.op === "*" ? 150 : 90) : 0;
        const display = formatGateDisplay(gate);
        const ev: SimEvent = {
          tick: s.tick,
          event: positive ? "objective_hit" : "hazard_hit",
          detail: positive ? "gate_buff" : "gate_debuff",
          message: `算术门 ${display} → 军团 ${s.squad}`,
          x: gateX,
          y: gate.y,
          value: delta,
          label: gate.op === "*" ? `${display} 军团爆发!` : delta >= 0 ? `+${delta} 增援!` : `${delta}`,
          color: positive ? (gate.op === "*" ? "#38BDF8" : "#2ED573") : "#FF6374",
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

    // 8. Un-detonated Barrel collision
    for (const barrel of s.barrels) {
      if (barrel.exploded) continue;
      if (Math.abs(s.player.y - barrel.y) <= 22 && Math.abs(s.player.x - barrel.x) <= 32) {
        barrel.exploded = true;
        const loss = Math.min(s.squad, Math.max(2, Math.ceil(barrel.hp / 3)));
        s.squad = Math.max(0, s.squad - loss);
        const ev: SimEvent = {
          tick: s.tick,
          event: "hazard_hit",
          detail: "squad_collide",
          message: `引爆近身油桶损失 ${loss} 人！`,
          x: barrel.x,
          y: barrel.y,
          value: loss,
          label: `-${loss}`,
          color: "#FF6374",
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

    // 9. Weapon Crate walk-through pickup (also rewards shooting or touching)
    for (const crate of s.crates) {
      if (crate.opened) continue;
      if (Math.abs(s.player.y - crate.y) <= 22 && Math.abs(s.player.x - crate.x) <= 36) {
        this.openWeaponCrate(crate, events);
      }
    }

    // 10. Enemy Formation / Boss collision
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const halfW = bar.isBoss ? 128 : 56;
      if (Math.abs(s.player.y - bar.y) <= 24 && Math.abs(s.player.x - bar.x) <= halfW) {
        const loss = Math.min(s.squad, Math.max(2, Math.ceil(bar.hp / 4)));
        s.squad = Math.max(0, s.squad - loss);
        bar.defeated = true;
        const ev: SimEvent = {
          tick: s.tick,
          event: "hazard_hit",
          detail: "squad_collide",
          message: `近身冲撞损失 ${loss} 人！`,
          x: bar.x,
          y: bar.y,
          value: loss,
          label: `-${loss}`,
          color: "#FF6374",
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

    // 11. Victory line (or Boss defeated + crossed arena)
    const activeBoss = s.barricades.find((b) => b.isBoss);
    if (s.player.y >= s.finishY || (activeBoss?.defeated && s.player.y >= activeBoss.y - 30)) {
      s.phase = "cleared";
      s.bossSalvos = [];
      s.score += s.squad * 25 + s.weaponTier * 100;
      const winEv: SimEvent = {
        tick: s.tick,
        event: "run_clear",
        message: `机甲要塞攻破！军团凯旋（剩余 ${s.squad} 人）`,
        x: s.player.x,
        y: s.player.y,
        label: "VICTORY!!",
        color: "#FFE066",
      };
      this.recordEvent(winEv);
      events.push(winEv);
    }

    return events;
  }

  private chargeGate(gate: MathGate, dmg: number, hitX: number, events: SimEvent[]): void {
    const s = this.state;
    gate.hitFlashTicks = 4;
    gate.bounceTicks = 7;
    gate.charge += Math.max(1, dmg);

    if (gate.charge < gate.chargeThreshold) {
      events.push({
        tick: s.tick,
        event: "objective_hit",
        detail: "gate_charge",
        x: hitX,
        y: gate.y,
        chargeStep: gate.chargeLevel,
      });
      return;
    }

    gate.charge -= gate.chargeThreshold;
    gate.chargeLevel += 1;
    s.gatesCharged += 1;
    s.score += 15;
    let flipped = false;

    if (gate.op === "-") {
      if (gate.val > 1) {
        gate.val -= 1;
      } else {
        gate.op = "+";
        gate.val = 1;
        gate.flippedPositive = true;
        flipped = true;
      }
    } else if (gate.op === "/") {
      gate.op = "+";
      gate.val = 2;
      gate.flippedPositive = true;
      flipped = true;
    } else if (gate.op === "+") {
      gate.val = Math.min(40, gate.val + 1);
      gate.chargeThreshold = Math.min(28, gate.chargeThreshold + 1);
    } else if (gate.op === "*") {
      if (gate.val < 3) {
        gate.val += 1;
        gate.chargeThreshold = Math.round(gate.chargeThreshold * 1.8);
        flipped = true;
      } else {
        s.score += 20;
      }
    }

    const gx = gate.side === "left" ? -74 : 74;
    const display = formatGateDisplay(gate);
    events.push({
      tick: s.tick,
      event: "objective_hit",
      detail: flipped ? "gate_flip" : "gate_charge",
      x: gx,
      y: gate.y,
      value: gate.val,
      chargeStep: gate.chargeLevel,
      ...(flipped ? { label: `反转 ${display}!`, color: "#2ED573" } : {}),
    });
  }

  private detonateBarrel(barrel: ExplosiveBarrel, events: SimEvent[]): void {
    if (barrel.exploded) return;
    const s = this.state;
    barrel.exploded = true;
    barrel.hp = 0;
    s.barrelsDestroyed += 1;
    s.score += 140;

    const ev: SimEvent = {
      tick: s.tick,
      event: "objective_hit",
      detail: "barrel_explode",
      message: "爆破油桶连锁清屏！",
      x: barrel.x,
      y: barrel.y,
      value: barrel.blastRadius,
      label: "BOOM!!",
      color: "#FF9F43",
    };
    this.recordEvent(ev);
    events.push(ev);

    // AoE splash damage to nearby enemies
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const dist = Math.hypot(bar.x - barrel.x, bar.y - barrel.y);
      if (dist <= barrel.blastRadius) {
        this.damageBarricade(bar, barrel.blastDamage, bar.x, bar.y, events);
      }
    }

    // Chain-detonate neighboring barrels within blast radius
    for (const other of s.barrels) {
      if (other.exploded) continue;
      const dist = Math.hypot(other.x - barrel.x, other.y - barrel.y);
      if (dist <= barrel.blastRadius * 0.9) {
        this.detonateBarrel(other, events);
      }
    }
  }

  private openWeaponCrate(crate: WeaponCrate, events: SimEvent[]): void {
    if (crate.opened) return;
    const s = this.state;
    crate.opened = true;
    crate.hp = 0;
    s.weaponTier = Math.min(MAX_WEAPON_TIER, Math.max(s.weaponTier + 1, crate.targetTier));
    s.score += 160;
    const tierName = WEAPON_TIER_NAMES[s.weaponTier] ?? "超载武器";
    const ev: SimEvent = {
      tick: s.tick,
      event: "objective_hit",
      detail: "weapon_upgrade",
      message: `装备升级：${tierName}！`,
      x: crate.x,
      y: crate.y,
      value: s.weaponTier,
      label: `${tierName}!`,
      color: "#FFE066",
    };
    this.recordEvent(ev);
    events.push(ev);
  }

  private damageBarricade(
    bar: EnemyBarricade,
    dmg: number,
    hitX: number,
    hitY: number,
    events: SimEvent[],
  ): void {
    const s = this.state;
    const prevHp = bar.hp;
    let effectiveDmg = dmg;
    if (bar.isBoss) {
      // Only engage Boss once it looms inside arena combat range, with reactive Titan armor cap per tick
      if (bar.y - s.player.y > 410) {
        bar.hitFlashTicks = 3;
        return;
      }
      const maxPerTick = bar.shieldBroken ? 3 : 2;
      const remainingCap = Math.max(0, maxPerTick - this.bossDmgThisTick);
      const rawBossDmg = Math.max(1, Math.round(Math.pow(dmg, 0.55) * (bar.shieldBroken ? 0.95 : 0.65)));
      effectiveDmg = Math.min(remainingCap, rawBossDmg);
      this.bossDmgThisTick += effectiveDmg;
      if (effectiveDmg <= 0) {
        bar.hitFlashTicks = 4;
        return;
      }
    }
    bar.hp = Math.max(0, bar.hp - effectiveDmg);
    bar.hitFlashTicks = 5;

    // Boss Phase 2 Shield Shatter at 50% HP
    if (bar.isBoss && !bar.shieldBroken && prevHp > bar.maxHp * 0.5 && bar.hp <= bar.maxHp * 0.5 && bar.hp > 0) {
      bar.shieldBroken = true;
      bar.enraged = true;
      s.score += 200;
      const shieldEv: SimEvent = {
        tick: s.tick,
        event: "objective_hit",
        detail: "boss_shield_break",
        message: "击碎 Boss 能量护盾！全军集火！",
        x: bar.x,
        y: bar.y,
        label: "SHIELD BREAK!",
        color: "#38BDF8",
      };
      this.recordEvent(shieldEv);
      events.push(shieldEv);
    }

    if (bar.hp <= 0) {
      bar.defeated = true;
      s.enemiesDefeated += 1;
      s.score += bar.isBoss ? 600 : 130;
      const ev: SimEvent = {
        tick: s.tick,
        event: "objective_hit",
        detail: bar.isBoss ? "boss_defeat" : "enemy_defeat",
        message: bar.isBoss ? "巨型机甲 Boss 轰然瓦解！" : "击溃敌方装甲防线！",
        x: bar.x,
        y: bar.y,
        value: bar.maxHp,
        label: bar.isBoss ? "BOSS 击破!!" : `+${bar.maxHp * 3}`,
        color: bar.isBoss ? "#FFE066" : "#38BDF8",
      };
      this.recordEvent(ev);
      events.push(ev);
    } else {
      events.push({
        tick: s.tick,
        event: "objective_hit",
        detail: bar.isBoss ? "boss_hit" : "enemy_hit",
        x: hitX,
        y: hitY,
        value: dmg,
      });
    }
  }

  private recordEvent(ev: SimEvent): void {
    this.state.recentEvents.push({ tick: ev.tick, event: ev.event });
    if (this.state.recentEvents.length > 24) this.state.recentEvents.shift();
  }
}
