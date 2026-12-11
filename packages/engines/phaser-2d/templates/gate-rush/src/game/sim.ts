import {
  advanceToNextStage,
  applyUpgradeSelection,
  chargeSkillSlots,
  createCampaignRng,
  createCampaignState,
  createSkillSlots,
  createUpgradeDraftState,
  getCurrentStage,
  getSkillChargeRatio,
  getUpgradeStack,
  markStageCleared,
  migrateCampaignKitSnapshot,
  rollUpgradeChoices,
  selectCampaignStage,
  snapshotCampaignKit,
  stepSkillSlots,
  tryActivateSkill,
  type CampaignKitSnapshot,
  type CampaignProgressState,
  type CampaignStageDefinition,
  type FieldUpgradeSpec,
  type TacticalSkillSlotState,
  type TacticalSkillSpec,
  type UpgradeDraftState,
} from "@pressmake/engine-phaser-2d/campaign-kit";

export type GamePhase = "menu" | "playing" | "upgrade" | "cleared" | "failed";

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
  skill1?: boolean;
  skill2?: boolean;
  skill3?: boolean;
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
  | "gate_unlock"
  | "gate_buff"
  | "gate_debuff"
  | "gate_weapon"
  | "barrel_hit"
  | "barrel_explode"
  | "cryo_explode"
  | "crate_hit"
  | "weapon_upgrade"
  | "enemy_hit"
  | "enemy_defeat"
  | "arc_chain"
  | "boss_hit"
  | "boss_shield_break"
  | "boss_phase_shift"
  | "boss_laser_warn"
  | "boss_laser_fire"
  | "boss_interrupt"
  | "boss_summon"
  | "boss_defeat"
  | "boss_salvo_hit"
  | "squad_collide"
  | "skill_volley"
  | "skill_orbital"
  | "skill_aegis"
  | "aegis_block"
  | "stage_clear"
  | "upgrade_pick";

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
  x: number;
  baseX: number;
  moveAmp: number;
  moveSpeed: number;
  movePhase: number;
  op: GateOp;
  val: number;
  category: GateCategory;
  shootable: boolean;
  locked: boolean;
  lockHp: number;
  maxLockHp: number;
  unlockOp: GateOp;
  unlockVal: number;
  charge: number;
  chargeThreshold: number;
  chargeLevel: number;
  hitFlashTicks: number;
  bounceTicks: number;
  flippedPositive: boolean;
  triggered: boolean;
}

export type EnemyFormationKind = "troopers" | "shield_wall" | "heavy_mech" | "boss";
export type BossArchetype = "brass_sentinel" | "twin_arbiter" | "obsidian_titan";

export interface EnemyBarricade {
  id: string;
  x: number;
  y: number;
  homeX: number;
  hp: number;
  maxHp: number;
  kind: EnemyFormationKind;
  isBoss: boolean;
  bossArchetype?: BossArchetype;
  bossPhase: number;
  bossMaxPhases: number;
  shieldHp: number;
  maxShieldHp: number;
  shieldRegenCooldown: number;
  vulnerableTicksLeft: number;
  beamCooldown: number;
  summonCooldown: number;
  cryoSlowTicks: number;
  defeated: boolean;
  hitFlashTicks: number;
  shieldBroken: boolean;
  attackCooldown: number;
  enraged: boolean;
}

export type BarrelKind = "explosive" | "cryo";

export interface ExplosiveBarrel {
  id: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  kind: BarrelKind;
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
  fromDrone?: boolean;
  cryo?: boolean;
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

export interface BossHazardBeam {
  id: number;
  bossId: string;
  laneX: number;
  halfWidth: number;
  warningTicks: number;
  maxWarningTicks: number;
  fireTicks: number;
  maxFireTicks: number;
  hitCooldown: number;
  interrupted: boolean;
}

export interface OrbitalStrikeFx {
  id: number;
  x: number;
  y: number;
  radius: number;
  ticksLeft: number;
  maxTicks: number;
}

export interface ArcChainFx {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  ticksLeft: number;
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
  skillsUsed: number;
  boostCharge: number;
  boostTicksLeft: number;
  aegisTicksLeft: number;
  bossEngaged: boolean;
  campaign: CampaignProgressState;
  skills: TacticalSkillSlotState[];
  upgrades: UpgradeDraftState;
  player: { x: number; y: number };
  finishY: number;
  gates: MathGate[];
  barricades: EnemyBarricade[];
  barrels: ExplosiveBarrel[];
  crates: WeaponCrate[];
  bolts: Bolt[];
  bossSalvos: BossSalvo[];
  bossBeams: BossHazardBeam[];
  orbitalStrikes: OrbitalStrikeFx[];
  arcChains: ArcChainFx[];
  recentEvents: Array<{ tick: number; event: string }>;
}

export interface GateRushSimSnapshot {
  schemaVersion: 1;
  tuning: GateRushTuningValues;
  state: GateRushState;
  kit: CampaignKitSnapshot;
  internal: {
    fireAccum: number;
    droneFireAccum: number;
    nextProjectileId: number;
    bossSalvoToggle: number;
    bossBeamToggle: number;
    stageEntrySquad: number;
    stageEntryWeaponTier: number;
  };
}

export const FIXED_DT = 1 / 60;
export const LANE_HALF_W = 148;
export const PLAYER_CLAMP_X = LANE_HALF_W - 24; // 124 — preserves cloud-mobile-play-shell contract
export const FINISH_Y = 2660;
export const MAX_WEAPON_TIER = 3;

export const WEAPON_TIER_NAMES = [
  "等离子脉冲",
  "双联速射",
  "三向散射",
  "穿甲重光束",
] as const;

export const WEAPON_TIER_NAMES_EN = [
  "Plasma Pulse",
  "Twin Pulse",
  "Tri-Spread",
  "Rail Beam",
] as const;

export const CAMPAIGN_STAGES: readonly CampaignStageDefinition[] = [
  {
    id: "cloudsea-outpost",
    index: 0,
    name: "Cloudsea Outpost",
    nameZh: "云海前哨",
    subtitle: "Vanguard Waves · Brass Sentinel",
    subtitleZh: "前锋波次 · 黄铜哨兵",
    bossName: "Brass Sentinel",
    bossNameZh: "黄铜哨兵",
    accentColor: "#7DD3FC",
    length: 2560,
    bossHpMultiplier: 1.0,
    enemyHpMultiplier: 1.0,
  },
  {
    id: "rift-conduit",
    index: 1,
    name: "Rift Conduit",
    nameZh: "裂隙中枢",
    subtitle: "Moving & Locked Gates · Twin-Core Arbiter",
    subtitleZh: "移动锁门 · 双核裁决者",
    bossName: "Twin-Core Arbiter",
    bossNameZh: "双核裁决者",
    accentColor: "#A78BFA",
    length: 2740,
    bossHpMultiplier: 1.4,
    enemyHpMultiplier: 1.32,
  },
  {
    id: "obsidian-citadel",
    index: 2,
    name: "Obsidian Citadel",
    nameZh: "黑曜王座",
    subtitle: "3-Phase Final Showdown · Obsidian Titan",
    subtitleZh: "三阶段决战 · 黑曜巨神",
    bossName: "Obsidian Titan",
    bossNameZh: "黑曜巨神",
    accentColor: "#F5B95B",
    length: 2940,
    bossHpMultiplier: 1.85,
    enemyHpMultiplier: 1.62,
  },
] as const;

export const TACTICAL_SKILL_SPECS: readonly TacticalSkillSpec[] = [
  {
    id: "volley",
    hotkey: "1",
    name: "Volley Overdrive",
    nameZh: "齐射超载",
    cooldownTicks: 540, // 9.0s
    durationTicks: 270, // 4.5s
    chargeOnKill: 0.08,
    chargeOnBarrel: 0.1,
    startsReady: true,
    accentColor: "#F5B95B",
  },
  {
    id: "orbital",
    hotkey: "2",
    name: "Orbital Strike",
    nameZh: "苍穹轰炸",
    cooldownTicks: 660, // 11.0s
    durationTicks: 48, // 0.8s skybeam spectacle
    chargeOnKill: 0.09,
    chargeOnBarrel: 0.12,
    startsReady: true,
    accentColor: "#38BDF8",
  },
  {
    id: "aegis",
    hotkey: "3",
    name: "Aegis Surge",
    nameZh: "圣盾冲锋",
    cooldownTicks: 720, // 12.0s
    durationTicks: 240, // 4.0s
    chargeOnKill: 0.07,
    chargeOnBarrel: 0.08,
    startsReady: true,
    accentColor: "#34D399",
  },
] as const;

export const FIELD_UPGRADE_POOL: readonly FieldUpgradeSpec[] = [
  {
    id: "piercing-bolts",
    name: "Piercing Bolts",
    nameZh: "穿透光束",
    description: "Every plasma bolt pierces +1 extra target",
    descriptionZh: "全军弹道额外穿透 +1 名目标",
    maxStacks: 3,
    accentColor: "#F5B95B",
    iconKey: "pierce",
  },
  {
    id: "arc-lightning",
    name: "Arc Lightning",
    nameZh: "连锁电弧",
    description: "Hits arc chain lightning to nearby foes",
    descriptionZh: "命中触发跳电弧，连锁重创周围敌军",
    maxStacks: 3,
    accentColor: "#38BDF8",
    iconKey: "arc",
  },
  {
    id: "cryo-rounds",
    name: "Cryo Rounds",
    nameZh: "霜冻弹头",
    description: "Slows enemy & Boss advance by 30%",
    descriptionZh: "霜冻迟滞敌军推进与 Boss 前压 30%",
    maxStacks: 2,
    accentColor: "#67E8F9",
    iconKey: "cryo",
  },
  {
    id: "escort-drones",
    name: "Escort Drones",
    nameZh: "护卫无人机",
    description: "Deploys +2 orbiting auto-fire drones",
    descriptionZh: "召唤 +2 架环绕战团自动开火的无人机",
    maxStacks: 3,
    accentColor: "#A78BFA",
    iconKey: "drone",
  },
  {
    id: "cluster-salvo",
    name: "Cluster Salvo",
    nameZh: "爆裂弹幕",
    description: "Adds +2 angled flank bolts every volley",
    descriptionZh: "每轮齐射额外发射 +2 枚侧翼散射弹",
    maxStacks: 3,
    accentColor: "#FB923C",
    iconKey: "cluster",
  },
  {
    id: "tactical-overclock",
    name: "Tactical Overclock",
    nameZh: "战术超频",
    description: "-28% skill cooldowns & +30% skill power",
    descriptionZh: "3 项战术技能冷却缩减 28%，威力 +30%",
    maxStacks: 2,
    accentColor: "#34D399",
    iconKey: "overclock",
  },
] as const;

export function formatGateDisplay(
  gate: Pick<MathGate, "op" | "val" | "category" | "locked" | "lockHp">,
): string {
  if (gate.locked && gate.lockHp > 0) {
    return `🔒 ${gate.lockHp}`;
  }
  if (gate.category === "weapon") {
    return gate.val >= 2 ? "进化+2" : "武器进化";
  }
  if (gate.op === "*") return `×${gate.val}`;
  if (gate.op === "/") return `÷${gate.val}`;
  if (gate.op === "-") return `-${gate.val}`;
  return `+${gate.val}`;
}

export function isGatePositive(gate: Pick<MathGate, "op" | "category" | "locked">): boolean {
  if (gate.locked) return false;
  return gate.category === "weapon" || gate.op === "+" || gate.op === "*";
}

interface BuiltTrack {
  finishY: number;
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
  opts?: {
    category?: GateCategory;
    shootable?: boolean;
    chargeThreshold?: number;
    locked?: boolean;
    lockHp?: number;
    unlockOp?: GateOp;
    unlockVal?: number;
    moveAmp?: number;
    moveSpeed?: number;
    movePhase?: number;
  },
): MathGate {
  const baseX = side === "left" ? -74 : 74;
  return {
    id,
    y,
    side,
    x: baseX,
    baseX,
    moveAmp: opts?.moveAmp ?? 0,
    moveSpeed: opts?.moveSpeed ?? 0,
    movePhase: opts?.movePhase ?? 0,
    op,
    val,
    category: opts?.category ?? "math",
    shootable: opts?.shootable ?? true,
    locked: opts?.locked ?? false,
    lockHp: opts?.lockHp ?? 0,
    maxLockHp: opts?.lockHp ?? 0,
    unlockOp: opts?.unlockOp ?? "+",
    unlockVal: opts?.unlockVal ?? 8,
    charge: 0,
    chargeThreshold: opts?.chargeThreshold ?? (op === "*" ? 18 : 6),
    chargeLevel: 0,
    hitFlashTicks: 0,
    bounceTicks: 0,
    flippedPositive: false,
    triggered: false,
  };
}

function makeEnemy(
  id: string,
  x: number,
  y: number,
  hp: number,
  kind: EnemyFormationKind,
  opts?: {
    isBoss?: boolean;
    bossArchetype?: BossArchetype;
    bossMaxPhases?: number;
    shieldHp?: number;
  },
): EnemyBarricade {
  const roundedHp = Math.max(8, Math.round(hp));
  const shieldHp = Math.max(0, Math.round(opts?.shieldHp ?? 0));
  return {
    id,
    x,
    y,
    homeX: x,
    hp: roundedHp,
    maxHp: roundedHp,
    kind,
    isBoss: opts?.isBoss ?? false,
    ...(opts?.bossArchetype ? { bossArchetype: opts.bossArchetype } : {}),
    bossPhase: 1,
    bossMaxPhases: opts?.bossMaxPhases ?? 1,
    shieldHp,
    maxShieldHp: shieldHp,
    shieldRegenCooldown: 0,
    vulnerableTicksLeft: 0,
    beamCooldown: opts?.isBoss ? 86 : 0,
    summonCooldown: opts?.isBoss ? 140 : 0,
    cryoSlowTicks: 0,
    defeated: false,
    hitFlashTicks: 0,
    shieldBroken: shieldHp <= 0 && !opts?.isBoss,
    attackCooldown: opts?.isBoss ? 68 : 0,
    enraged: false,
  };
}

function makeBarrel(
  id: string,
  x: number,
  y: number,
  hp: number,
  blastDamage: number,
  kind: BarrelKind = "explosive",
  blastRadius = 122,
): ExplosiveBarrel {
  const rHp = Math.max(4, Math.round(hp));
  return {
    id,
    x,
    y,
    hp: rHp,
    maxHp: rHp,
    kind,
    blastRadius,
    blastDamage: Math.round(blastDamage),
    exploded: false,
    hitFlashTicks: 0,
  };
}

function buildStageTrack(stageIndex: number, seed: number, baseBossHp: number): BuiltTrack {
  const stage = CAMPAIGN_STAGES[Math.max(0, Math.min(CAMPAIGN_STAGES.length - 1, stageIndex))]!;
  const rng = createCampaignRng((seed ^ ((stageIndex + 1) * 0x517cc1b7)) >>> 0);
  const hpScale = stage.enemyHpMultiplier;
  const finishY = stage.length;
  const gates: MathGate[] = [];
  const barricades: EnemyBarricade[] = [];
  const barrels: ExplosiveBarrel[] = [];
  const crates: WeaponCrate[] = [];

  // Immediate action opening (within 2-3s of play for both thrill & automated playtest probes!):
  // Opening vanguard troopers + explosive fuel barrel + first shoot-to-charge prism gate row
  const v0Side = rng() >= 0.5 ? 1 : -1;
  barricades.push(makeEnemy(`s${stageIndex}-vanguard-0`, v0Side * 54, 270, 14 * hpScale, "troopers"));
  barrels.push(makeBarrel(`s${stageIndex}-barrel-open`, v0Side * 8, 250, 6 * hpScale, 24 * hpScale, "explosive", 118));

  const r0GoodRight = rng() >= 0.35;
  gates.push(
    makeGate(`s${stageIndex}-gate-0-l`, 430, "left", r0GoodRight ? "-" : "+", r0GoodRight ? 2 : 5, {
      chargeThreshold: r0GoodRight ? 4 : 6,
    }),
    makeGate(`s${stageIndex}-gate-0-r`, 430, "right", r0GoodRight ? "+" : "-", r0GoodRight ? 5 : 3, {
      chargeThreshold: r0GoodRight ? 6 : 4,
    }),
  );

  if (stageIndex === 0) {
    // ================= STAGE 1: 云海前哨 (Cloudsea Outpost) =================
    const s1Side = -v0Side;
    barricades.push(makeEnemy("s0-enemy-1", s1Side * 62, 650, 22, "troopers"));
    barrels.push(makeBarrel("s0-barrel-1", s1Side * 10, 628, 7, 28, "explosive", 122));

    // Row 1: Classic ×2 vs Shoot-to-charge -4 (flips to +4/+8!)
    const r1MultLeft = rng() >= 0.5;
    gates.push(
      makeGate("s0-gate-1-l", 890, "left", r1MultLeft ? "*" : "-", r1MultLeft ? 2 : 4, {
        chargeThreshold: r1MultLeft ? 22 : 5,
      }),
      makeGate("s0-gate-1-r", 890, "right", r1MultLeft ? "-" : "*", r1MultLeft ? 4 : 2, {
        chargeThreshold: r1MultLeft ? 5 : 22,
      }),
    );

    // Mid-stage Weapon Crate + Shield Elite Squad + Chain Explosive Barrels
    crates.push({ id: "s0-crate-0", x: -s1Side * 72, y: 1090, hp: 11, maxHp: 11, targetTier: 1, opened: false, hitFlashTicks: 0 });
    barricades.push(makeEnemy("s0-enemy-2", s1Side * 64, 1210, 38, "shield_wall"));
    barrels.push(makeBarrel("s0-barrel-2", s1Side * 14, 1188, 10, 36, "explosive", 126));

    // Row 2: Golden Weapon Evolution Gate vs +9 Reinforcements
    const r2WeaponLeft = rng() >= 0.5;
    gates.push(
      makeGate("s0-gate-2-l", 1470, "left", "+", r2WeaponLeft ? 1 : 9, {
        category: r2WeaponLeft ? "weapon" : "math",
        shootable: !r2WeaponLeft,
        chargeThreshold: 8,
      }),
      makeGate("s0-gate-2-r", 1470, "right", "+", r2WeaponLeft ? 9 : 1, {
        category: r2WeaponLeft ? "math" : "weapon",
        shootable: r2WeaponLeft,
        chargeThreshold: 8,
      }),
    );

    // Mid-late Heavy Shield Elite + Twin Barrels
    barricades.push(
      makeEnemy("s0-enemy-3", -56, 1730, 50, "heavy_mech"),
      makeEnemy("s0-enemy-4", 66, 1745, 34, "shield_wall"),
    );
    barrels.push(
      makeBarrel("s0-barrel-3", -6, 1705, 12, 46, "explosive", 132),
      makeBarrel("s0-barrel-4", 26, 1715, 12, 46, "explosive", 132),
    );

    // Pre-Boss Surge Gate Row
    gates.push(
      makeGate("s0-gate-3-l", 2060, "left", "+", 10, { chargeThreshold: 10 }),
      makeGate("s0-gate-3-r", 2060, "right", "-", 5, { chargeThreshold: 5 }),
    );

    // Stage 1 Boss: 黄铜哨兵 (Brass Sentinel)
    const bossHp = Math.max(45, Math.round(baseBossHp * stage.bossHpMultiplier));
    barricades.push(
      makeEnemy("boss-gate", 0, finishY - 120, bossHp, "boss", {
        isBoss: true,
        bossArchetype: "brass_sentinel",
        bossMaxPhases: 2,
        shieldHp: 0,
      }),
    );
  } else if (stageIndex === 1) {
    // ================= STAGE 2: 裂隙中枢 (Rift Conduit) =================
    // Cryo barrel + Shield Enemy Formation
    barricades.push(
      makeEnemy("s1-enemy-1", -62, 660, 40 * hpScale, "shield_wall"),
      makeEnemy("s1-enemy-2", 64, 675, 32 * hpScale, "troopers"),
    );
    barrels.push(
      makeBarrel("s1-barrel-cryo-0", 0, 640, 10, 30, "cryo", 138),
    );

    // Row 1: Moving Prism Gates (negative locked gate flips into ×2!)
    gates.push(
      makeGate("s1-gate-1-l", 920, "left", "-", 6, {
        locked: true,
        lockHp: 14,
        unlockOp: "*",
        unlockVal: 2,
        moveAmp: 22,
        moveSpeed: 0.038,
        movePhase: 0,
      }),
      makeGate("s1-gate-1-r", 920, "right", "+", 8, {
        chargeThreshold: 10,
        moveAmp: 22,
        moveSpeed: 0.038,
        movePhase: Math.PI,
      }),
    );

    // Dual-lane pressure + Cryo & Explosive Barrel Combo + Weapon Crate
    crates.push({ id: "s1-crate-0", x: 74, y: 1140, hp: 16, maxHp: 16, targetTier: 2, opened: false, hitFlashTicks: 0 });
    barricades.push(
      makeEnemy("s1-enemy-3", -66, 1265, 56 * hpScale, "heavy_mech"),
      makeEnemy("s1-enemy-4", 66, 1285, 48 * hpScale, "shield_wall"),
    );
    barrels.push(
      makeBarrel("s1-barrel-exp-1", -18, 1235, 13, 52, "explosive", 130),
      makeBarrel("s1-barrel-cryo-1", 20, 1245, 12, 34, "cryo", 142),
    );

    // Row 2: Weapon Evolution vs Locked High-Multiplier Gate
    gates.push(
      makeGate("s1-gate-2-l", 1560, "left", "+", 1, {
        category: "weapon",
        shootable: false,
      }),
      makeGate("s1-gate-2-r", 1560, "right", "/", 2, {
        locked: true,
        lockHp: 18,
        unlockOp: "+",
        unlockVal: 14,
      }),
    );

    // Late Rift Assault Wave
    barricades.push(
      makeEnemy("s1-enemy-5", -64, 1860, 62 * hpScale, "shield_wall"),
      makeEnemy("s1-enemy-6", 62, 1875, 68 * hpScale, "heavy_mech"),
    );
    barrels.push(
      makeBarrel("s1-barrel-cryo-2", -12, 1825, 14, 40, "cryo", 144),
      makeBarrel("s1-barrel-exp-2", 22, 1835, 15, 58, "explosive", 134),
    );

    // Moving Pre-Boss Gate Row
    gates.push(
      makeGate("s1-gate-3-l", 2180, "left", "+", 12, { chargeThreshold: 12, moveAmp: 18, moveSpeed: 0.045, movePhase: 0.5 }),
      makeGate("s1-gate-3-r", 2180, "right", "*", 2, { chargeThreshold: 26, moveAmp: 18, moveSpeed: 0.045, movePhase: Math.PI + 0.5 }),
    );

    // Stage 2 Boss: 双核裁决者 (Twin-Core Arbiter) with periodic energy shield!
    const bossHp = Math.max(65, Math.round(baseBossHp * stage.bossHpMultiplier));
    barricades.push(
      makeEnemy("boss-gate", 0, finishY - 120, bossHp, "boss", {
        isBoss: true,
        bossArchetype: "twin_arbiter",
        bossMaxPhases: 2,
        shieldHp: Math.round(bossHp * 0.28),
      }),
    );
  } else {
    // ================= STAGE 3: 黑曜王座 (Obsidian Citadel) =================
    // High-density mixed legion + consecutive binary tactical gates + special barrel traps
    barricades.push(
      makeEnemy("s2-enemy-1", -62, 640, 52 * hpScale, "shield_wall"),
      makeEnemy("s2-enemy-2", 62, 650, 56 * hpScale, "heavy_mech"),
    );
    barrels.push(
      makeBarrel("s2-barrel-cryo-0", -16, 610, 14, 38, "cryo", 140),
      makeBarrel("s2-barrel-exp-0", 18, 615, 14, 62, "explosive", 136),
    );

    // Consecutive Tactical Choice Gate Row 1 (Weapon Evolution vs Locked ×2)
    gates.push(
      makeGate("s2-gate-1-l", 900, "left", "+", 1, { category: "weapon", shootable: false }),
      makeGate("s2-gate-1-r", 900, "right", "-", 8, {
        locked: true,
        lockHp: 18,
        unlockOp: "*",
        unlockVal: 2,
      }),
    );

    // Consecutive Tactical Choice Gate Row 2 (Moving +12 vs Moving Shootable -5)
    gates.push(
      makeGate("s2-gate-2-l", 1180, "left", "+", 12, { chargeThreshold: 12, moveAmp: 24, moveSpeed: 0.046, movePhase: 0 }),
      makeGate("s2-gate-2-r", 1180, "right", "-", 5, { chargeThreshold: 6, moveAmp: 24, moveSpeed: 0.046, movePhase: Math.PI }),
    );

    // Citadel Heavy Garrison + Cryo/Explosive Trap Chain
    crates.push({ id: "s2-crate-0", x: -72, y: 1410, hp: 20, maxHp: 20, targetTier: 3, opened: false, hitFlashTicks: 0 });
    barricades.push(
      makeEnemy("s2-enemy-3", -60, 1540, 74 * hpScale, "heavy_mech"),
      makeEnemy("s2-enemy-4", 64, 1555, 68 * hpScale, "shield_wall"),
      makeEnemy("s2-enemy-5", 0, 1690, 62 * hpScale, "troopers"),
    );
    barrels.push(
      makeBarrel("s2-barrel-exp-1", -10, 1505, 16, 68, "explosive", 138),
      makeBarrel("s2-barrel-cryo-1", 28, 1515, 15, 44, "cryo", 145),
    );

    // Consecutive Pre-Boss Tactical Gates
    gates.push(
      makeGate("s2-gate-3-l", 1960, "left", "/", 2, {
        locked: true,
        lockHp: 22,
        unlockOp: "*",
        unlockVal: 2,
      }),
      makeGate("s2-gate-3-r", 1960, "right", "+", 1, { category: "weapon", shootable: false }),
    );

    barricades.push(
      makeEnemy("s2-enemy-6", -66, 2200, 76 * hpScale, "shield_wall"),
      makeEnemy("s2-enemy-7", 66, 2210, 82 * hpScale, "heavy_mech"),
    );
    barrels.push(
      makeBarrel("s2-barrel-exp-2", 0, 2170, 16, 74, "explosive", 142),
    );

    gates.push(
      makeGate("s2-gate-4-l", 2420, "left", "+", 16, { chargeThreshold: 14 }),
      makeGate("s2-gate-4-r", 2420, "right", "-", 7, { chargeThreshold: 7 }),
    );

    // Stage 3 Final Boss: 黑曜巨神 (Obsidian Titan) — Full 3-Phase Health Bar Showdown!
    const bossHp = Math.max(90, Math.round(baseBossHp * stage.bossHpMultiplier));
    barricades.push(
      makeEnemy("boss-gate", 0, finishY - 120, bossHp, "boss", {
        isBoss: true,
        bossArchetype: "obsidian_titan",
        bossMaxPhases: 3,
        shieldHp: Math.round(bossHp * 0.22),
      }),
    );
  }

  return { finishY, gates, barricades, barrels, crates };
}

export class GateRushSim {
  public readonly sceneId = "gate-highway";
  public tuning: GateRushTuningValues;
  public state: GateRushState;
  private fireAccum = 0;
  private droneFireAccum = 0;
  private nextProjectileId = 1;
  private bossSalvoToggle = 0;
  private bossBeamToggle = 0;
  private bossDmgThisTick = 0;
  private stageEntrySquad = 6;
  private stageEntryWeaponTier = 0;

  constructor(initialTuning: GateRushTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.state = this.makeFreshCampaignState(seed, "menu", 0, 1);
  }

  private makeFreshCampaignState(
    seed: number,
    phase: GamePhase,
    stageIndex = 0,
    unlockedStageCount = 1,
    preserveUpgrades?: UpgradeDraftState,
    carryScore = 0,
    carrySquad?: number,
    carryWeaponTier = 0,
  ): GateRushState {
    this.fireAccum = 0;
    this.droneFireAccum = 0;
    this.nextProjectileId = 1;
    this.bossSalvoToggle = 0;
    this.bossBeamToggle = 0;
    this.bossDmgThisTick = 0;

    const startSquad = Math.max(1, Math.round(carrySquad ?? this.tuning.startSquad));
    this.stageEntrySquad = startSquad;
    this.stageEntryWeaponTier = Math.max(0, Math.min(MAX_WEAPON_TIER, carryWeaponTier));

    const campaign = createCampaignState(CAMPAIGN_STAGES, {
      startStageIndex: stageIndex,
      unlockedStageCount: Math.max(unlockedStageCount, stageIndex + 1),
    });
    const skills = createSkillSlots(TACTICAL_SKILL_SPECS);
    const upgrades = preserveUpgrades
      ? {
          schemaVersion: preserveUpgrades.schemaVersion,
          owned: { ...preserveUpgrades.owned },
          offeredIds: [...preserveUpgrades.offeredIds],
          draftCount: preserveUpgrades.draftCount,
        }
      : createUpgradeDraftState();

    const { finishY, gates, barricades, barrels, crates } = buildStageTrack(
      campaign.currentStageIndex,
      seed,
      Math.max(20, Math.round(this.tuning.bossHp)),
    );

    return {
      phase,
      sceneId: this.sceneId,
      seed,
      tick: 0,
      score: carryScore,
      squad: startSquad,
      maxSquadSeen: startSquad,
      weaponTier: this.stageEntryWeaponTier,
      barrelsDestroyed: 0,
      enemiesDefeated: 0,
      gatesCharged: 0,
      skillsUsed: 0,
      boostCharge: 1,
      boostTicksLeft: 0,
      aegisTicksLeft: 0,
      bossEngaged: false,
      campaign,
      skills,
      upgrades,
      player: { x: 0, y: 0 },
      finishY,
      gates,
      barricades,
      barrels,
      crates,
      bolts: [],
      bossSalvos: [],
      bossBeams: [],
      orbitalStrikes: [],
      arcChains: [],
      recentEvents: [],
    };
  }

  getCurrentStageDef(): CampaignStageDefinition {
    return getCurrentStage(this.state.campaign, CAMPAIGN_STAGES);
  }

  getOfferedUpgrades(): FieldUpgradeSpec[] {
    return this.state.upgrades.offeredIds
      .map((id) => FIELD_UPGRADE_POOL.find((spec) => spec.id === id))
      .filter((spec): spec is FieldUpgradeSpec => Boolean(spec));
  }

  getUpgradeStacks(upgradeId: string): number {
    return getUpgradeStack(this.state.upgrades, upgradeId);
  }

  getTuning(): GateRushTuningValues {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<GateRushTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
    const boss = this.state.barricades.find((b) => b.isBoss && !b.defeated);
    const stage = this.getCurrentStageDef();
    if (boss && typeof patch.bossHp === "number") {
      const ratio = boss.maxHp > 0 ? boss.hp / boss.maxHp : 1;
      boss.maxHp = Math.max(20, Math.round(patch.bossHp * stage.bossHpMultiplier));
      boss.hp = Math.max(1, Math.round(boss.maxHp * ratio));
    }
    if (this.state.phase === "menu" && typeof patch.startSquad === "number") {
      const sq = Math.max(1, Math.round(patch.startSquad));
      this.state.squad = sq;
      this.state.maxSquadSeen = sq;
      this.stageEntrySquad = sq;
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

  /** Selects an unlocked campaign stage while on the title menu. */
  selectStage(stageIndex: number): boolean {
    if (this.state.phase !== "menu") return false;
    const unlocked = this.state.campaign.unlockedStageCount;
    const completed = [...this.state.campaign.completedStageIds];
    if (stageIndex < 0 || stageIndex >= unlocked) return false;
    this.state = this.makeFreshCampaignState(this.state.seed, "menu", stageIndex, unlocked);
    this.state.campaign.completedStageIds = completed;
    return true;
  }

  setUnlockedStageCount(count: number): void {
    const clamped = Math.max(1, Math.min(CAMPAIGN_STAGES.length, Math.floor(count)));
    this.state.campaign.unlockedStageCount = Math.max(this.state.campaign.unlockedStageCount, clamped);
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    const startSquad = Math.max(1, Math.round(this.tuning.startSquad));
    this.state.squad = startSquad;
    this.state.maxSquadSeen = startSquad;
    this.stageEntrySquad = startSquad;
    this.state.phase = "playing";
    const stage = this.getCurrentStageDef();
    const ev: SimEvent = {
      tick: 0,
      event: "game_start",
      message: `星门战团出击 · ${stage.nameZh}！`,
    };
    this.recordEvent(ev);
    return [ev];
  }

  /** Retries the current stage while keeping all drafted Field Upgrades and unlocked stage progress. */
  retryStage(): SimEvent[] {
    const stageIdx = this.state.campaign.currentStageIndex;
    const unlocked = this.state.campaign.unlockedStageCount;
    const completed = [...this.state.campaign.completedStageIds];
    const keptUpgrades = this.state.upgrades;
    const entrySquad = Math.max(Math.round(this.tuning.startSquad), this.stageEntrySquad);
    const entryWeapon = this.stageEntryWeaponTier;
    const carryScore = this.state.score;

    this.state = this.makeFreshCampaignState(
      this.state.seed,
      "playing",
      stageIdx,
      unlocked,
      keptUpgrades,
      carryScore,
      entrySquad,
      entryWeapon,
    );
    this.state.campaign.completedStageIds = completed;
    const stage = this.getCurrentStageDef();
    const ev: SimEvent = {
      tick: 0,
      event: "game_restart",
      message: `重战 ${stage.nameZh}（保留已选战地构筑）`,
    };
    this.recordEvent(ev);
    return [ev];
  }

  /** Cleanly restarts the full campaign back to Stage 1 with zero upgrades (preserves playtest & bridge contract). */
  restart(seed?: number, autoPlay = true): SimEvent[] {
    const nextSeed = seed ?? this.state.seed;
    const unlocked = this.state.campaign.unlockedStageCount;
    this.state = this.makeFreshCampaignState(nextSeed, autoPlay ? "playing" : "menu", 0, unlocked);
    const ev: SimEvent = {
      tick: 0,
      event: autoPlay ? "game_restart" : "game_start",
      ...(autoPlay ? { message: "星门战团重新集结" } : {}),
    };
    this.recordEvent(ev);
    return [ev];
  }

  /** Picks one of the 3 post-boss Field Upgrades and immediately advances into the next stage. */
  selectUpgrade(upgradeId: string): SimEvent[] {
    if (this.state.phase !== "upgrade") return [];
    const res = applyUpgradeSelection(this.state.upgrades, FIELD_UPGRADE_POOL, upgradeId);
    if (!res.applied || !res.spec) return [];

    const events: SimEvent[] = [];
    const pickEv: SimEvent = {
      tick: this.state.tick,
      event: "objective_hit",
      detail: "upgrade_pick",
      message: `战地强化：${res.spec.nameZh} (LV.${res.stack})`,
      label: res.spec.nameZh,
      color: res.spec.accentColor,
    };
    this.recordEvent(pickEv);
    events.push(pickEv);

    const prevScore = this.state.score;
    const prevSquad = Math.max(Math.round(this.tuning.startSquad) + 4, this.state.squad);
    const prevMaxSquad = this.state.maxSquadSeen;
    const prevWeapon = this.state.weaponTier;
    const prevBarrels = this.state.barrelsDestroyed;
    const prevEnemies = this.state.enemiesDefeated;
    const prevGates = this.state.gatesCharged;
    const prevSkills = this.state.skillsUsed;
    const prevTick = this.state.tick;

    const advanced = advanceToNextStage(this.state.campaign, CAMPAIGN_STAGES);
    if (!advanced) {
      this.state.phase = "cleared";
      return events;
    }

    const nextStageIdx = this.state.campaign.currentStageIndex;
    const unlocked = this.state.campaign.unlockedStageCount;
    const completed = [...this.state.campaign.completedStageIds];
    const keptUpgrades = this.state.upgrades;

    this.state = this.makeFreshCampaignState(
      this.state.seed,
      "playing",
      nextStageIdx,
      unlocked,
      keptUpgrades,
      prevScore,
      prevSquad,
      prevWeapon,
    );
    this.state.campaign.completedStageIds = completed;
    this.state.tick = prevTick;
    this.state.maxSquadSeen = Math.max(prevMaxSquad, this.state.squad);
    this.state.barrelsDestroyed = prevBarrels;
    this.state.enemiesDefeated = prevEnemies;
    this.state.gatesCharged = prevGates;
    this.state.skillsUsed = prevSkills;

    const nextStage = this.getCurrentStageDef();
    const enterEv: SimEvent = {
      tick: this.state.tick,
      event: "game_start",
      message: `进军 STAGE ${nextStageIdx + 1}/${CAMPAIGN_STAGES.length} · ${nextStage.nameZh}！`,
      label: nextStage.nameZh,
      color: nextStage.accentColor,
    };
    this.recordEvent(enterEv);
    events.push(enterEv);
    return events;
  }

  /** Directly activates a tactical skill by ID ("volley" | "orbital" | "aegis"). */
  activateSkill(skillId: "volley" | "orbital" | "aegis"): SimEvent[] {
    if (this.state.phase !== "playing") return [];
    const events: SimEvent[] = [];
    this.triggerSkillIfReady(skillId, events);
    return events;
  }

  snapshot(): GateRushSimSnapshot {
    return {
      schemaVersion: 1,
      tuning: { ...this.tuning },
      state: structuredClone(this.state),
      kit: snapshotCampaignKit(this.state.campaign, this.state.skills, this.state.upgrades),
      internal: {
        fireAccum: this.fireAccum,
        droneFireAccum: this.droneFireAccum,
        nextProjectileId: this.nextProjectileId,
        bossSalvoToggle: this.bossSalvoToggle,
        bossBeamToggle: this.bossBeamToggle,
        stageEntrySquad: this.stageEntrySquad,
        stageEntryWeaponTier: this.stageEntryWeaponTier,
      },
    };
  }

  restore(snap: GateRushSimSnapshot): void {
    this.tuning = { ...snap.tuning };
    this.state = structuredClone(snap.state);
    this.fireAccum = snap.internal.fireAccum;
    this.droneFireAccum = snap.internal.droneFireAccum;
    this.nextProjectileId = snap.internal.nextProjectileId;
    this.bossSalvoToggle = snap.internal.bossSalvoToggle;
    this.bossBeamToggle = snap.internal.bossBeamToggle;
    this.stageEntrySquad = snap.internal.stageEntrySquad;
    this.stageEntryWeaponTier = snap.internal.stageEntryWeaponTier;
  }

  migrate(raw: unknown): GateRushSimSnapshot {
    const kit = migrateCampaignKitSnapshot(
      raw && typeof raw === "object" && "kit" in raw ? (raw as { kit: unknown }).kit : raw,
      CAMPAIGN_STAGES,
      TACTICAL_SKILL_SPECS,
    );
    const fresh = this.makeFreshCampaignState(
      this.state.seed,
      "menu",
      kit.campaign.currentStageIndex,
      kit.campaign.unlockedStageCount,
      kit.upgrades,
    );
    fresh.campaign = kit.campaign;
    fresh.skills = kit.skills;
    fresh.upgrades = kit.upgrades;
    return {
      schemaVersion: 1,
      tuning: { ...this.tuning },
      state: fresh,
      kit,
      internal: {
        fireAccum: 0,
        droneFireAccum: 0,
        nextProjectileId: 1,
        bossSalvoToggle: 0,
        bossBeamToggle: 0,
        stageEntrySquad: fresh.squad,
        stageEntryWeaponTier: fresh.weaponTier,
      },
    };
  }

  private getOverclockFactor(): { cooldownScale: number; powerScale: number } {
    const stacks = getUpgradeStack(this.state.upgrades, "tactical-overclock");
    if (stacks <= 0) return { cooldownScale: 1, powerScale: 1 };
    const cooldownScale = Math.pow(0.72, stacks); // -28% cooldown per stack
    const powerScale = 1 + 0.3 * stacks; // +30% power per stack
    return { cooldownScale, powerScale };
  }

  private triggerSkillIfReady(skillId: "volley" | "orbital" | "aegis", events: SimEvent[]): boolean {
    const s = this.state;
    const { cooldownScale, powerScale } = this.getOverclockFactor();
    const res = tryActivateSkill(s.skills, TACTICAL_SKILL_SPECS, skillId, {
      cooldownScale,
      durationScale: skillId === "orbital" ? 1 : 1 + (powerScale - 1) * 0.4,
    });
    if (!res.activated) return false;
    s.skillsUsed += 1;

    if (skillId === "volley") {
      s.boostTicksLeft = res.slot?.activeTicksLeft ?? 270;
      const ev: SimEvent = {
        tick: s.tick,
        event: "boost",
        detail: "skill_volley",
        message: "齐射超载！全军穿透等离子暴雨！",
        x: s.player.x,
        y: s.player.y,
        label: "VOLLEY OVERDRIVE!",
        color: "#F5B95B",
      };
      this.recordEvent(ev);
      events.push(ev);
      return true;
    }

    if (skillId === "orbital") {
      const targetY = s.player.y + 240;
      const strikeRadius = 210;
      const strikeDmg = Math.round(48 * powerScale);
      s.orbitalStrikes.push({
        id: this.nextProjectileId++,
        x: 0,
        y: targetY,
        radius: strikeRadius,
        ticksLeft: 48,
        maxTicks: 48,
      });

      const ev: SimEvent = {
        tick: s.tick,
        event: "boost",
        detail: "skill_orbital",
        message: "苍穹轰炸降临！清扫天桥敌潮！",
        x: 0,
        y: targetY,
        label: "ORBITAL STRIKE!",
        color: "#38BDF8",
      };
      this.recordEvent(ev);
      events.push(ev);

      // Interrupt any charging/firing Boss laser beams immediately!
      let interrupted = false;
      for (const beam of s.bossBeams) {
        if (!beam.interrupted) {
          beam.interrupted = true;
          interrupted = true;
        }
      }
      s.bossBeams = [];
      if (interrupted) {
        s.score += 180;
        const intEv: SimEvent = {
          tick: s.tick,
          event: "objective_hit",
          detail: "boss_interrupt",
          message: "苍穹光柱打断 Boss 激光蓄力！",
          x: 0,
          y: targetY,
          label: "INTERRUPT!",
          color: "#7DD3FC",
        };
        this.recordEvent(intEv);
        events.push(intEv);
      }

      // Detonate all barrels in front of the phalanx
      for (const barrel of s.barrels) {
        if (!barrel.exploded && barrel.y >= s.player.y - 40 && barrel.y <= s.player.y + 560) {
          this.detonateBarrel(barrel, events);
        }
      }

      // Heavy AoE strike to all enemies & Boss ahead
      for (const bar of s.barricades) {
        if (bar.defeated) continue;
        if (bar.y >= s.player.y - 30 && bar.y <= s.player.y + 580) {
          this.damageBarricade(bar, bar.isBoss ? Math.round(strikeDmg * 0.5) : strikeDmg, bar.x, bar.y, events, true);
        }
      }
      return true;
    }

    // Skill 3: Aegis Surge (4s full energy shield + emergency airdrop reinforcements + speed surge)
    s.aegisTicksLeft = res.slot?.activeTicksLeft ?? 240;
    const reinforce = Math.round(4 * powerScale);
    s.squad = Math.min(200, s.squad + reinforce);
    s.maxSquadSeen = Math.max(s.maxSquadSeen, s.squad);
    // Clear any hostile salvos immediately around the phalanx
    s.bossSalvos = s.bossSalvos.filter((sv) => Math.abs(sv.y - s.player.y) > 70);
    const ev: SimEvent = {
      tick: s.tick,
      event: "boost",
      detail: "skill_aegis",
      message: `圣盾冲锋！全军无敌护盾 + 空降增援 +${reinforce}！`,
      x: s.player.x,
      y: s.player.y,
      value: reinforce,
      label: `AEGIS +${reinforce}!`,
      color: "#34D399",
    };
    this.recordEvent(ev);
    events.push(ev);
    return true;
  }

  step(input: SimInput): SimEvent[] {
    const s = this.state;
    if (s.phase !== "playing") return [];
    s.tick += 1;
    this.bossDmgThisTick = 0;
    const events: SimEvent[] = [];

    // 0. Decay transient visual & status timers deterministically
    for (const g of s.gates) {
      if (g.hitFlashTicks > 0) g.hitFlashTicks -= 1;
      if (g.bounceTicks > 0) g.bounceTicks -= 1;
      if (!g.triggered && g.moveAmp > 0) {
        g.x = Math.max(
          -LANE_HALF_W + 24,
          Math.min(LANE_HALF_W - 24, g.baseX + Math.sin(s.tick * g.moveSpeed + g.movePhase) * g.moveAmp),
        );
      }
    }
    for (const bar of s.barricades) {
      if (bar.hitFlashTicks > 0) bar.hitFlashTicks -= 1;
      if (bar.cryoSlowTicks > 0) bar.cryoSlowTicks -= 1;
      if (bar.vulnerableTicksLeft > 0) bar.vulnerableTicksLeft -= 1;
    }
    for (const barrel of s.barrels) {
      if (barrel.hitFlashTicks > 0) barrel.hitFlashTicks -= 1;
    }
    for (const crate of s.crates) {
      if (crate.hitFlashTicks > 0) crate.hitFlashTicks -= 1;
    }
    for (let i = s.orbitalStrikes.length - 1; i >= 0; i--) {
      const fx = s.orbitalStrikes[i]!;
      fx.ticksLeft -= 1;
      if (fx.ticksLeft <= 0) s.orbitalStrikes.splice(i, 1);
    }
    for (let i = s.arcChains.length - 1; i >= 0; i--) {
      const arc = s.arcChains[i]!;
      arc.ticksLeft -= 1;
      if (arc.ticksLeft <= 0) s.arcChains.splice(i, 1);
    }

    // 1. Tactical Skill Slots (1: Volley Overdrive, 2: Orbital Strike, 3: Aegis Surge)
    if (input.boost || input.skill1) this.triggerSkillIfReady("volley", events);
    if (input.skill2) this.triggerSkillIfReady("orbital", events);
    if (input.skill3) this.triggerSkillIfReady("aegis", events);

    stepSkillSlots(s.skills);
    const volleySlot = s.skills.find((slot) => slot.id === "volley")!;
    const aegisSlot = s.skills.find((slot) => slot.id === "aegis")!;
    s.boostTicksLeft = volleySlot.activeTicksLeft;
    s.boostCharge = getSkillChargeRatio(volleySlot);
    s.aegisTicksLeft = aegisSlot.activeTicksLeft;

    // 2. Lateral steering (crisp zero-drift on release) + forward march
    const aegisSpeedMult = s.aegisTicksLeft > 0 ? 1.24 : 1;
    const dir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    if (dir !== 0) {
      s.player.x += dir * this.tuning.strafeSpeed * aegisSpeedMult * FIXED_DT;
    } else if (typeof input.dragTargetX === "number" && Number.isFinite(input.dragTargetX)) {
      const diff = input.dragTargetX - s.player.x;
      const maxStep = this.tuning.strafeSpeed * 1.45 * aegisSpeedMult * FIXED_DT;
      s.player.x += Math.max(-maxStep, Math.min(maxStep, diff));
    }
    s.player.x = Math.max(-PLAYER_CLAMP_X, Math.min(PLAYER_CLAMP_X, s.player.x));

    // Boss showdown pacing: slow advance while engaging Boss so dodging lasers & shooting feels epic
    const boss = s.barricades.find((b) => b.isBoss && !b.defeated);
    const bossDist = boss ? boss.y - s.player.y : 9999;
    s.bossEngaged = Boolean(boss && bossDist <= 380 && bossDist > 0);
    const cryoStacks = getUpgradeStack(s.upgrades, "cryo-rounds");
    const speedMult =
      (s.boostTicksLeft > 0 ? 1.15 : 1) *
      (s.aegisTicksLeft > 0 ? 1.14 : 1) *
      (s.bossEngaged ? (bossDist < 220 ? 0.14 : 0.42) : 1);
    s.player.y += this.tuning.forwardSpeed * speedMult * FIXED_DT;

    // 3. Squad auto-fire volley (4-Tier weapon evolution + Field Upgrades + Volley Overdrive)
    const { powerScale } = this.getOverclockFactor();
    const pierceStacks = getUpgradeStack(s.upgrades, "piercing-bolts");
    const clusterStacks = getUpgradeStack(s.upgrades, "cluster-salvo");
    const boosted = s.boostTicksLeft > 0;
    const tierFireBonus = 1 + s.weaponTier * 0.24;
    this.fireAccum += this.tuning.fireRate * tierFireBonus * (boosted ? 2.05 : 1);
    if (this.fireAccum >= 9.5) {
      this.fireAccum -= 9.5;
      const baseStreams =
        s.weaponTier === 0
          ? Math.min(3, Math.max(1, Math.ceil(s.squad / 12)))
          : s.weaponTier === 1
            ? Math.min(4, Math.max(2, Math.ceil(s.squad / 9) + 1))
            : s.weaponTier === 2
              ? Math.min(5, Math.max(3, Math.ceil(s.squad / 8) + 1))
              : Math.min(5, Math.max(2, Math.ceil(s.squad / 8) + 1));
      const totalDpsPerShot = Math.max(
        1,
        Math.round(
          s.squad *
            (0.5 + s.weaponTier * 0.16) *
            (boosted ? 1.4 * powerScale : 1),
        ),
      );
      const dmgPerBolt = Math.max(1, Math.round(totalDpsPerShot / baseStreams));
      const spreadScale = s.weaponTier === 2 ? 17 : s.weaponTier === 1 ? 13 : 11;
      const vxSpread = s.weaponTier === 2 ? 58 : s.weaponTier === 1 ? 14 : 0;
      const basePierce = (s.weaponTier >= 3 ? 2 : 0) + (boosted ? 1 : 0) + pierceStacks;

      for (let i = 0; i < baseStreams; i++) {
        const centered = baseStreams === 1 ? 0 : i - (baseStreams - 1) / 2;
        const ox = centered * spreadScale;
        const vx = baseStreams === 1 ? 0 : (centered / Math.max(1, (baseStreams - 1) / 2)) * vxSpread;
        s.bolts.push({
          id: this.nextProjectileId++,
          x: s.player.x + ox,
          y: s.player.y + 22,
          vx,
          vy: boosted ? 800 : s.weaponTier >= 3 ? 760 : 695,
          dmg: dmgPerBolt,
          ttl: 36,
          tier: s.weaponTier,
          pierce: basePierce,
          boosted,
          cryo: cryoStacks > 0,
        });
      }

      // Cluster Salvo upgrade: +2 angled flank bolts per stack
      for (let c = 0; c < clusterStacks; c++) {
        const angleVx = 76 + c * 32;
        const flankDmg = Math.max(1, Math.round(dmgPerBolt * 0.72));
        for (const side of [-1, 1] as const) {
          s.bolts.push({
            id: this.nextProjectileId++,
            x: s.player.x + side * (16 + c * 6),
            y: s.player.y + 18,
            vx: side * angleVx,
            vy: 660,
            dmg: flankDmg,
            ttl: 34,
            tier: s.weaponTier,
            pierce: pierceStacks,
            boosted,
            cryo: cryoStacks > 0,
          });
        }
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

    // 3b. Escort Drones upgrade: orbiting hover drones auto-fire at targets ahead!
    const droneStacks = getUpgradeStack(s.upgrades, "escort-drones");
    if (droneStacks > 0) {
      this.droneFireAccum += 1 + droneStacks * 0.25;
      if (this.droneFireAccum >= 22) {
        this.droneFireAccum -= 22;
        const droneCount = droneStacks * 2;
        const droneDmg = Math.max(2, Math.round(2 + s.squad * 0.14 + s.weaponTier * 1.5));
        for (let d = 0; d < droneCount; d++) {
          const angle = s.tick * 0.065 + (d * Math.PI * 2) / droneCount;
          const dx = Math.cos(angle) * 46;
          const dy = Math.sin(angle) * 18 + 12;
          s.bolts.push({
            id: this.nextProjectileId++,
            x: Math.max(-LANE_HALF_W + 8, Math.min(LANE_HALF_W - 8, s.player.x + dx)),
            y: s.player.y + dy,
            vx: 0,
            vy: 740,
            dmg: droneDmg,
            ttl: 35,
            tier: 1,
            pierce: pierceStacks,
            boosted: false,
            fromDrone: true,
            cryo: cryoStacks > 0,
          });
        }
      }
    }

    // 4. Active enemy advancement & Multi-Archetype Boss Patterns
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const slowed = bar.cryoSlowTicks > 0 || cryoStacks > 0;
      const enemySpeedFactor = bar.cryoSlowTicks > 0 ? 0.55 : cryoStacks > 0 ? Math.max(0.55, 1 - 0.3 * cryoStacks) : 1;

      if (bar.isBoss) {
        if (s.bossEngaged) {
          this.stepBossBehavior(bar, enemySpeedFactor, events);
        }
      } else {
        const distAhead = bar.y - s.player.y;
        if (distAhead > 32 && distAhead < 400) {
          bar.y -= 28 * enemySpeedFactor * FIXED_DT;
          const pull = Math.max(-1, Math.min(1, (s.player.x - bar.x) / 90));
          bar.x = Math.max(
            bar.homeX - 28,
            Math.min(bar.homeX + 28, bar.x + pull * 16 * (slowed ? 0.7 : 1) * FIXED_DT),
          );
        }
      }
    }

    // 4b. Step Boss Red-Zone Warning Lasers & Firing Beams
    for (let i = s.bossBeams.length - 1; i >= 0; i--) {
      const beam = s.bossBeams[i]!;
      if (beam.interrupted) {
        s.bossBeams.splice(i, 1);
        continue;
      }
      if (beam.warningTicks > 0) {
        beam.warningTicks -= 1;
        if (beam.warningTicks === 0) {
          events.push({
            tick: s.tick,
            event: "hazard_hit",
            detail: "boss_laser_fire",
            x: beam.laneX,
            y: s.player.y,
            label: "LASER!",
            color: "#FB7185",
          });
        }
        continue;
      }
      beam.fireTicks -= 1;
      if (beam.hitCooldown > 0) beam.hitCooldown -= 1;
      if (Math.abs(s.player.x - beam.laneX) <= beam.halfWidth + 16 && beam.hitCooldown <= 0) {
        beam.hitCooldown = 14;
        if (this.applySquadDamage(Math.max(1, Math.min(4, Math.ceil(s.squad * 0.12))), "Boss 激光横扫", events)) {
          return events;
        }
      }
      if (beam.fireTicks <= 0) {
        s.bossBeams.splice(i, 1);
      }
    }

    // 5. Advance player bolts vs barrels, weapon crates, shootable/locked gates, and enemies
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

      // 5a. Tactical Barrels (Explosive + Cryo)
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

      // 5c. Shoot-to-Charge & Locked Prism Gates
      for (const gate of s.gates) {
        if (gate.triggered || (!gate.shootable && !gate.locked)) continue;
        if (gate.y <= s.player.y + 16) continue;
        const gateHalfW = 66;
        const hitsGateX =
          Math.abs(b.x - gate.x) <= gateHalfW ||
          (gate.side === "left" && gate.moveAmp === 0 && b.x > -6 && b.x <= 6);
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

      // 5d. Enemy Formations & Bosses
      for (const bar of s.barricades) {
        if (bar.defeated) continue;
        const halfW = bar.isBoss ? 124 : bar.kind === "heavy_mech" ? 54 : 50;
        const halfH = bar.isBoss ? 36 : 28;
        if (Math.abs(b.x - bar.x) <= halfW && Math.abs(b.y - bar.y) <= halfH) {
          if (b.cryo) bar.cryoSlowTicks = Math.max(bar.cryoSlowTicks, 90);
          this.damageBarricade(bar, b.dmg, b.x, b.y, events);
          this.tryTriggerArcLightning(bar, b.dmg, events);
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
        if (this.applySquadDamage(loss, "Boss 炮击", events, "boss_salvo_hit")) {
          return events;
        }
      }
    }

    // 7. Prism gates pass-through check
    for (const gate of s.gates) {
      if (gate.triggered) continue;
      if (Math.abs(s.player.y - gate.y) <= 18) {
        const onGate =
          gate.moveAmp > 0
            ? Math.abs(s.player.x - gate.x) <= 68
            : gate.side === "left"
              ? s.player.x <= 0
              : s.player.x > 0;
        if (!onGate) continue;
        for (const pair of s.gates) {
          if (pair.y === gate.y) pair.triggered = true;
        }
        const gateX = gate.x;

        if (gate.locked) {
          // Crashing into a still-locked red gate penalizes squad (blocked by Aegis!)
          if (this.applySquadDamage(Math.min(s.squad, Math.max(2, Math.ceil(gate.lockHp / 4))), "撞击锁闭星门", events)) {
            return events;
          }
          continue;
        }

        if (gate.category === "weapon") {
          const prevTier = s.weaponTier;
          s.weaponTier = Math.min(MAX_WEAPON_TIER, s.weaponTier + Math.max(1, gate.val));
          s.squad = Math.min(200, s.squad + 4);
          s.maxSquadSeen = Math.max(s.maxSquadSeen, s.squad);
          s.score += 180;
          const tierName = WEAPON_TIER_NAMES[s.weaponTier] ?? "穿甲重光束";
          const ev: SimEvent = {
            tick: s.tick,
            event: "objective_hit",
            detail: "gate_weapon",
            message: prevTier < s.weaponTier ? `武器进化：${tierName} (+4人)` : `满级武器超载！+4人`,
            x: gateX,
            y: gate.y,
            value: s.weaponTier,
            label: `${tierName}!`,
            color: "#F5B95B",
          };
          this.recordEvent(ev);
          events.push(ev);
          continue;
        }

        const beforeSquad = s.squad;
        const positive = isGatePositive(gate);
        if (!positive && s.aegisTicksLeft > 0) {
          const blockEv: SimEvent = {
            tick: s.tick,
            event: "objective_hit",
            detail: "aegis_block",
            message: "圣盾护盾免疫减员星门！",
            x: gateX,
            y: gate.y,
            label: "AEGIS BLOCK!",
            color: "#34D399",
          };
          this.recordEvent(blockEv);
          events.push(blockEv);
          continue;
        }

        if (gate.op === "+") s.squad = Math.min(200, s.squad + gate.val);
        else if (gate.op === "*") s.squad = Math.min(200, s.squad * gate.val);
        else if (gate.op === "/") s.squad = Math.max(1, Math.floor(s.squad / Math.max(2, gate.val)));
        else s.squad = Math.max(0, s.squad - gate.val);

        s.maxSquadSeen = Math.max(s.maxSquadSeen, s.squad);
        const delta = s.squad - beforeSquad;
        s.score += positive ? (gate.op === "*" ? 160 : 95) : 0;
        const display = formatGateDisplay(gate);
        const ev: SimEvent = {
          tick: s.tick,
          event: positive ? "objective_hit" : "hazard_hit",
          detail: positive ? "gate_buff" : "gate_debuff",
          message: `星门 ${display} → 战团 ${s.squad}`,
          x: gateX,
          y: gate.y,
          value: delta,
          label: gate.op === "*" ? `${display} 战团爆发!` : delta >= 0 ? `+${delta} 增援!` : `${delta}`,
          color: positive ? (gate.op === "*" ? "#38BDF8" : "#34D399") : "#FB7185",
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
        if (this.applySquadDamage(loss, "近身引爆油桶", events)) {
          return events;
        }
      }
    }

    // 9. Weapon Crate walk-through pickup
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
        bar.defeated = true;
        if (this.applySquadDamage(loss, "近身冲撞", events)) {
          return events;
        }
      }
    }

    // 11. Stage Clear -> Roguelike 3-Choice Upgrade Modal (Stages 1 & 2) OR Grand Victory (Stage 3)
    const activeBoss = s.barricades.find((b) => b.isBoss);
    if (s.player.y >= s.finishY || (activeBoss?.defeated && s.player.y >= activeBoss.y - 44)) {
      s.bossSalvos = [];
      s.bossBeams = [];
      s.score += s.squad * 25 + s.weaponTier * 100 + (s.campaign.currentStageIndex + 1) * 200;
      const { hasNextStage } = markStageCleared(s.campaign, CAMPAIGN_STAGES);
      const stage = this.getCurrentStageDef();

      if (hasNextStage) {
        rollUpgradeChoices(
          s.upgrades,
          FIELD_UPGRADE_POOL,
          3,
          s.seed + (s.campaign.currentStageIndex + 1) * 131 + s.tick,
        );
        s.phase = "upgrade";
        const clearEv: SimEvent = {
          tick: s.tick,
          event: "objective_hit",
          detail: "stage_clear",
          message: `${stage.nameZh}攻克！选择一项战地强化！`,
          x: s.player.x,
          y: s.player.y,
          label: "STAGE CLEAR!",
          color: "#F5B95B",
        };
        this.recordEvent(clearEv);
        events.push(clearEv);
      } else {
        s.phase = "cleared";
        const winEv: SimEvent = {
          tick: s.tick,
          event: "run_clear",
          message: `黑曜王座攻破！星门战团凯旋（剩余 ${s.squad} 人）`,
          x: s.player.x,
          y: s.player.y,
          label: "CAMPAIGN CLEAR!!",
          color: "#F5B95B",
        };
        this.recordEvent(winEv);
        events.push(winEv);
      }
    }

    return events;
  }

  private applySquadDamage(
    loss: number,
    sourceLabel: string,
    events: SimEvent[],
    detail: SimEventDetailKind = "squad_collide",
  ): boolean {
    const s = this.state;
    if (s.aegisTicksLeft > 0) {
      const blockEv: SimEvent = {
        tick: s.tick,
        event: "objective_hit",
        detail: "aegis_block",
        message: `圣盾护盾格挡了${sourceLabel}！`,
        x: s.player.x,
        y: s.player.y,
        label: "BLOCKED!",
        color: "#34D399",
      };
      this.recordEvent(blockEv);
      events.push(blockEv);
      return false;
    }

    const actualLoss = Math.min(s.squad, Math.max(1, loss));
    s.squad = Math.max(0, s.squad - actualLoss);
    const ev: SimEvent = {
      tick: s.tick,
      event: "hazard_hit",
      detail,
      message: `${sourceLabel}损失 ${actualLoss} 人！`,
      x: s.player.x,
      y: s.player.y,
      value: actualLoss,
      label: `-${actualLoss}`,
      color: "#FB7185",
    };
    this.recordEvent(ev);
    events.push(ev);

    if (s.squad <= 0) {
      s.phase = "failed";
      const failEv: SimEvent = { tick: s.tick, event: "run_fail" };
      this.recordEvent(failEv);
      events.push(failEv);
      return true;
    }
    return false;
  }

  private stepBossBehavior(bar: EnemyBarricade, speedFactor: number, events: SimEvent[]): void {
    const s = this.state;
    const archetype = bar.bossArchetype ?? "brass_sentinel";

    // Periodic shield regeneration for Stage 2 Twin-Core Arbiter
    if (archetype === "twin_arbiter" && bar.shieldHp <= 0 && bar.vulnerableTicksLeft <= 0) {
      bar.shieldRegenCooldown -= speedFactor;
      if (bar.shieldRegenCooldown <= 0) {
        bar.shieldHp = Math.max(12, Math.round(bar.maxShieldHp * 0.7));
        bar.shieldBroken = false;
        bar.shieldRegenCooldown = 360;
      }
    }

    // 1. Plasma Salvo cadence
    bar.attackCooldown -= speedFactor;
    const salvoInterval =
      archetype === "obsidian_titan"
        ? bar.bossPhase >= 3
          ? 38
          : 56
        : bar.enraged
          ? 48
          : 66;
    if (bar.attackCooldown <= 0) {
      bar.attackCooldown = salvoInterval;
      this.bossSalvoToggle += 1;
      const cannonSide = this.bossSalvoToggle % 2 === 0 ? -78 : 78;
      const aimDx = s.player.x - cannonSide;
      const aimDy = Math.max(90, bar.y - s.player.y);
      const salvoSpeed = (bar.enraged ? 255 : 215) * (0.75 + 0.25 * speedFactor);
      const norm = Math.hypot(aimDx, aimDy) || 1;
      s.bossSalvos.push({
        id: this.nextProjectileId++,
        x: cannonSide,
        y: bar.y - 26,
        vx: (aimDx / norm) * salvoSpeed * 0.68,
        vy: -(aimDy / norm) * salvoSpeed,
        radius: 15,
        ttl: 110,
      });
      if (bar.enraged || bar.bossPhase >= 3) {
        s.bossSalvos.push({
          id: this.nextProjectileId++,
          x: -cannonSide,
          y: bar.y - 26,
          vx: ((s.player.x + cannonSide * 0.35) / norm) * salvoSpeed * 0.45,
          vy: -salvoSpeed * 0.9,
          radius: 14,
          ttl: 110,
        });
      }
    }

    // 2. Telegraphed Red-Zone Warning Laser Beams (all 3 Bosses, distinct patterns!)
    const canBeam =
      archetype === "brass_sentinel" ||
      archetype === "twin_arbiter" ||
      (archetype === "obsidian_titan" && bar.bossPhase >= 2);
    if (canBeam) {
      bar.beamCooldown -= speedFactor;
      if (bar.beamCooldown <= 0 && s.bossBeams.length === 0) {
        this.bossBeamToggle += 1;
        if (archetype === "brass_sentinel") {
          bar.beamCooldown = 175;
          const laneX = Math.max(-88, Math.min(88, Math.round(s.player.x / 20) * 20));
          s.bossBeams.push({
            id: this.nextProjectileId++,
            bossId: bar.id,
            laneX,
            halfWidth: 40,
            warningTicks: 54,
            maxWarningTicks: 54,
            fireTicks: 24,
            maxFireTicks: 24,
            hitCooldown: 0,
            interrupted: false,
          });
        } else if (archetype === "twin_arbiter") {
          // Alternating dual-lane shockwave beams leaving one clear safe corridor!
          bar.beamCooldown = 160;
          const pattern = this.bossBeamToggle % 2 === 0;
          const lanes = pattern ? [-86, 86] : [-24, 72];
          for (const laneX of lanes) {
            s.bossBeams.push({
              id: this.nextProjectileId++,
              bossId: bar.id,
              laneX,
              halfWidth: 34,
              warningTicks: 58,
              maxWarningTicks: 58,
              fireTicks: 24,
              maxFireTicks: 24,
              hitCooldown: 0,
              interrupted: false,
            });
          }
        } else {
          // Obsidian Titan Phase 2 (rift laser) & Phase 3 (dual crossing overheat beams!)
          bar.beamCooldown = bar.bossPhase >= 3 ? 135 : 158;
          const lanes =
            bar.bossPhase >= 3
              ? this.bossBeamToggle % 2 === 0
                ? [-82, 82]
                : [-10, 88]
              : [Math.max(-86, Math.min(86, s.player.x))];
          for (const laneX of lanes) {
            s.bossBeams.push({
              id: this.nextProjectileId++,
              bossId: bar.id,
              laneX,
              halfWidth: bar.bossPhase >= 3 ? 34 : 42,
              warningTicks: 52,
              maxWarningTicks: 52,
              fireTicks: 26,
              maxFireTicks: 26,
              hitCooldown: 0,
              interrupted: false,
            });
          }
        }

        events.push({
          tick: s.tick,
          event: "hazard_hit",
          detail: "boss_laser_warn",
          message: "警告：Boss 激光蓄力！左右规避或释放 [2] 苍穹轰炸打断！",
          x: bar.x,
          y: bar.y,
          label: "WARNING!",
          color: "#FB7185",
        });
      }
    }

    // 3. Boss Reinforcements Summon (Stage 1 Brass Sentinel + Stage 3 Obsidian Titan Phase 1)
    const canSummon =
      archetype === "brass_sentinel" ||
      (archetype === "obsidian_titan" && bar.bossPhase === 1);
    if (canSummon) {
      bar.summonCooldown -= speedFactor;
      const activeMinions = s.barricades.filter((b) => !b.isBoss && !b.defeated && b.y > s.player.y - 20).length;
      if (bar.summonCooldown <= 0 && activeMinions < 2) {
        bar.summonCooldown = archetype === "obsidian_titan" ? 210 : 240;
        const side = this.bossSalvoToggle % 2 === 0 ? -68 : 68;
        const minionHp = archetype === "obsidian_titan" ? 26 : 16;
        s.barricades.push(
          makeEnemy(
            `boss-summon-${this.nextProjectileId++}`,
            side,
            Math.max(s.player.y + 150, bar.y - 68),
            minionHp,
            archetype === "obsidian_titan" ? "shield_wall" : "troopers",
          ),
        );
        events.push({
          tick: s.tick,
          event: "objective_hit",
          detail: "boss_summon",
          x: side,
          y: bar.y - 60,
          label: "REINFORCEMENTS!",
          color: "#FB923C",
        });
      }
    }
  }

  private tryTriggerArcLightning(sourceBar: EnemyBarricade, boltDmg: number, events: SimEvent[]): void {
    const s = this.state;
    const arcStacks = getUpgradeStack(s.upgrades, "arc-lightning");
    if (arcStacks <= 0) return;
    const maxJumps = arcStacks;
    const arcDmg = Math.max(2, Math.round(boltDmg * 0.45 + arcStacks * 4));
    let jumps = 0;

    for (const other of s.barricades) {
      if (other.defeated || other.id === sourceBar.id) continue;
      const dist = Math.hypot(other.x - sourceBar.x, other.y - sourceBar.y);
      if (dist <= 210) {
        s.arcChains.push({
          fromX: sourceBar.x,
          fromY: sourceBar.y,
          toX: other.x,
          toY: other.y,
          ticksLeft: 8,
        });
        this.damageBarricade(other, arcDmg, other.x, other.y, events);
        events.push({
          tick: s.tick,
          event: "objective_hit",
          detail: "arc_chain",
          x: other.x,
          y: other.y,
        });
        jumps += 1;
        if (jumps >= maxJumps) break;
      }
    }
  }

  private chargeGate(gate: MathGate, dmg: number, hitX: number, events: SimEvent[]): void {
    const s = this.state;
    gate.hitFlashTicks = 4;
    gate.bounceTicks = 7;

    // Locked Gate shatter mechanic (Stage 2 & 3): shoot off the lock to flip into high-value positive gate!
    if (gate.locked && gate.lockHp > 0) {
      gate.lockHp = Math.max(0, gate.lockHp - Math.max(1, dmg));
      gate.charge = gate.maxLockHp - gate.lockHp;
      gate.chargeThreshold = Math.max(1, gate.maxLockHp);
      if (gate.lockHp <= 0) {
        gate.locked = false;
        gate.op = gate.unlockOp;
        gate.val = gate.unlockVal;
        gate.charge = 0;
        gate.chargeThreshold = gate.op === "*" ? 24 : 8;
        gate.flippedPositive = true;
        gate.chargeLevel += 1;
        s.gatesCharged += 1;
        s.score += 60;
        const display = formatGateDisplay(gate);
        const ev: SimEvent = {
          tick: s.tick,
          event: "objective_hit",
          detail: "gate_unlock",
          message: `星门破锁！翻转为 ${display}！`,
          x: gate.x,
          y: gate.y,
          value: gate.val,
          label: `破锁 ${display}!`,
          color: "#34D399",
        };
        this.recordEvent(ev);
        events.push(ev);
      } else {
        events.push({
          tick: s.tick,
          event: "objective_hit",
          detail: "gate_charge",
          x: hitX,
          y: gate.y,
          chargeStep: gate.chargeLevel,
        });
      }
      return;
    }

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
    s.score += 18;
    let flipped = false;

    if (gate.op === "-") {
      if (gate.val > 1) {
        gate.val -= 1;
      } else {
        gate.op = "+";
        gate.val = 2;
        gate.flippedPositive = true;
        flipped = true;
      }
    } else if (gate.op === "/") {
      gate.op = "+";
      gate.val = 3;
      gate.flippedPositive = true;
      flipped = true;
    } else if (gate.op === "+") {
      gate.val = Math.min(48, gate.val + 1);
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

    const display = formatGateDisplay(gate);
    events.push({
      tick: s.tick,
      event: "objective_hit",
      detail: flipped ? "gate_flip" : "gate_charge",
      x: gate.x,
      y: gate.y,
      value: gate.val,
      chargeStep: gate.chargeLevel,
      ...(flipped ? { label: `充能 ${display}!`, color: "#34D399" } : {}),
    });
  }

  private detonateBarrel(barrel: ExplosiveBarrel, events: SimEvent[]): void {
    if (barrel.exploded) return;
    const s = this.state;
    barrel.exploded = true;
    barrel.hp = 0;
    s.barrelsDestroyed += 1;
    s.score += 140;
    chargeSkillSlots(s.skills, TACTICAL_SKILL_SPECS, "barrel");

    const isCryo = barrel.kind === "cryo";
    const ev: SimEvent = {
      tick: s.tick,
      event: "objective_hit",
      detail: isCryo ? "cryo_explode" : "barrel_explode",
      message: isCryo ? "冰冻油桶爆裂！敌阵群体冻结减速！" : "爆燃油桶连锁引爆！",
      x: barrel.x,
      y: barrel.y,
      value: barrel.blastRadius,
      label: isCryo ? "CRYO FREEZE!" : "BOOM!!",
      color: isCryo ? "#67E8F9" : "#F59E0B",
    };
    this.recordEvent(ev);
    events.push(ev);

    // AoE splash damage (+ Cryo freeze slow) to nearby enemies
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const dist = Math.hypot(bar.x - barrel.x, bar.y - barrel.y);
      if (dist <= barrel.blastRadius) {
        if (isCryo) bar.cryoSlowTicks = Math.max(bar.cryoSlowTicks, 240);
        this.damageBarricade(bar, barrel.blastDamage, bar.x, bar.y, events);
      }
    }

    // Chain-detonate neighboring barrels within blast radius
    for (const other of s.barrels) {
      if (other.exploded) continue;
      const dist = Math.hypot(other.x - barrel.x, other.y - barrel.y);
      if (dist <= barrel.blastRadius * 0.92) {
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
    const tierName = WEAPON_TIER_NAMES[s.weaponTier] ?? "穿甲重光束";
    const ev: SimEvent = {
      tick: s.tick,
      event: "objective_hit",
      detail: "weapon_upgrade",
      message: `武器进化：${tierName}！`,
      x: crate.x,
      y: crate.y,
      value: s.weaponTier,
      label: `${tierName}!`,
      color: "#F5B95B",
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
    bypassBossTickCap = false,
  ): void {
    const s = this.state;
    const prevHp = bar.hp;
    let effectiveDmg = dmg;

    if (bar.isBoss) {
      if (!bypassBossTickCap && bar.y - s.player.y > 430) {
        bar.hitFlashTicks = 3;
        return;
      }

      // Shield absorption for Twin-Core Arbiter & Obsidian Titan Phase 1
      if (bar.shieldHp > 0) {
        const shieldHit = bypassBossTickCap
          ? Math.max(4, Math.round(dmg * 0.7))
          : Math.max(1, Math.min(4, Math.round(Math.pow(dmg, 0.6))));
        bar.shieldHp = Math.max(0, bar.shieldHp - shieldHit);
        bar.hitFlashTicks = 5;
        if (bar.shieldHp <= 0) {
          bar.shieldBroken = true;
          bar.vulnerableTicksLeft = 240; // 4s vulnerable burst window!
          bar.shieldRegenCooldown = 420;
          s.score += 220;
          const shieldEv: SimEvent = {
            tick: s.tick,
            event: "objective_hit",
            detail: "boss_shield_break",
            message: "护盾击破！Boss 进入易伤爆发阶段！",
            x: bar.x,
            y: bar.y,
            label: "SHIELD BREAK!",
            color: "#38BDF8",
          };
          this.recordEvent(shieldEv);
          events.push(shieldEv);
        } else {
          events.push({
            tick: s.tick,
            event: "objective_hit",
            detail: "boss_hit",
            x: hitX,
            y: hitY,
            value: shieldHit,
          });
        }
        return;
      }

      const vulnerableMult = bar.vulnerableTicksLeft > 0 ? 1.65 : bar.bossPhase >= 3 ? 1.25 : 1.0;
      if (bypassBossTickCap) {
        effectiveDmg = Math.max(4, Math.round(dmg * vulnerableMult));
      } else {
        const maxPerTick = bar.vulnerableTicksLeft > 0 ? 5 : bar.shieldBroken ? 3 : 2;
        const remainingCap = Math.max(0, maxPerTick - this.bossDmgThisTick);
        const rawBossDmg = Math.max(1, Math.round(Math.pow(dmg, 0.56) * vulnerableMult * (bar.shieldBroken ? 0.98 : 0.7)));
        effectiveDmg = Math.min(remainingCap, rawBossDmg);
        this.bossDmgThisTick += effectiveDmg;
        if (effectiveDmg <= 0) {
          bar.hitFlashTicks = 4;
          return;
        }
      }
    }

    bar.hp = Math.max(0, bar.hp - effectiveDmg);
    bar.hitFlashTicks = 5;

    // Boss Multi-Phase Transitions!
    if (bar.isBoss && bar.hp > 0) {
      if (bar.bossArchetype === "obsidian_titan") {
        // 3-Phase Health Bar Drama: Phase 2 at 66% HP, Phase 3 Overheat Core at 33% HP!
        if (bar.bossPhase === 1 && prevHp > bar.maxHp * 0.66 && bar.hp <= bar.maxHp * 0.66) {
          bar.bossPhase = 2;
          bar.shieldBroken = true;
          bar.beamCooldown = 28;
          s.score += 240;
          const p2Ev: SimEvent = {
            tick: s.tick,
            event: "objective_hit",
            detail: "boss_phase_shift",
            message: "黑曜巨神二阶段！天桥裂隙激光启动！",
            x: bar.x,
            y: bar.y,
            label: "PHASE 2 · RIFT LASER!",
            color: "#38BDF8",
          };
          this.recordEvent(p2Ev);
          events.push(p2Ev);
        } else if (bar.bossPhase <= 2 && prevHp > bar.maxHp * 0.33 && bar.hp <= bar.maxHp * 0.33) {
          bar.bossPhase = 3;
          bar.enraged = true;
          bar.beamCooldown = 24;
          s.score += 320;
          const p3Ev: SimEvent = {
            tick: s.tick,
            event: "objective_hit",
            detail: "boss_phase_shift",
            message: "黑曜巨神三阶段！过热核心暴露狂暴决战！",
            x: bar.x,
            y: bar.y,
            label: "PHASE 3 · CORE EXPOSED!",
            color: "#FB7185",
          };
          this.recordEvent(p3Ev);
          events.push(p3Ev);
        }
      } else if (!bar.enraged && prevHp > bar.maxHp * 0.5 && bar.hp <= bar.maxHp * 0.5) {
        bar.bossPhase = 2;
        bar.shieldBroken = true;
        bar.enraged = true;
        s.score += 200;
        const shieldEv: SimEvent = {
          tick: s.tick,
          event: "objective_hit",
          detail: "boss_shield_break",
          message: "击碎 Boss 装甲护盾！全军集火！",
          x: bar.x,
          y: bar.y,
          label: "PHASE 2 · OVERLOAD!",
          color: "#38BDF8",
        };
        this.recordEvent(shieldEv);
        events.push(shieldEv);
      }
    }

    if (bar.hp <= 0) {
      bar.defeated = true;
      s.enemiesDefeated += 1;
      s.score += bar.isBoss ? 650 : 130;
      chargeSkillSlots(s.skills, TACTICAL_SKILL_SPECS, "kill");
      if (bar.isBoss) {
        s.bossBeams = [];
        s.bossSalvos = [];
      }
      const stage = this.getCurrentStageDef();
      const ev: SimEvent = {
        tick: s.tick,
        event: "objective_hit",
        detail: bar.isBoss ? "boss_defeat" : "enemy_defeat",
        message: bar.isBoss ? `${stage.bossNameZh}轰然解体！` : "击溃敌方防线！",
        x: bar.x,
        y: bar.y,
        value: bar.maxHp,
        label: bar.isBoss ? `${stage.bossNameZh} 击破!!` : `+${bar.maxHp * 3}`,
        color: bar.isBoss ? "#F5B95B" : "#38BDF8",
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
        value: effectiveDmg,
      });
    }
  }

  private recordEvent(ev: SimEvent): void {
    this.state.recentEvents.push({ tick: ev.tick, event: ev.event });
    if (this.state.recentEvents.length > 24) this.state.recentEvents.shift();
  }
}
