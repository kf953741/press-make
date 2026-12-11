/**
 * Reusable 2D Campaign, Tactical Skill Slots & Roguelike Field-Upgrade Kit
 * (`@pressmake/engine-phaser-2d/campaign-kit`).
 *
 * Pure deterministic, serializable TypeScript state machines designed for
 * multi-stage 2D action / runner / roguelike templates in PressMake:
 * - Multi-stage campaign progression & stage unlocking (`init`/`advance`/`select`/`snapshot`/`restore`/`migrate`)
 * - N-slot active tactical skill controller with tick cooldowns, kill/barrel acceleration, and overclock scaling
 * - Seed-deterministic 3-choice field upgrade draft pool with stack limits
 */

export const CAMPAIGN_KIT_SCHEMA_VERSION = 1 as const;

export interface CampaignStageDefinition {
  readonly id: string;
  readonly index: number;
  readonly name: string;
  readonly nameZh: string;
  readonly subtitle?: string;
  readonly subtitleZh?: string;
  readonly bossName: string;
  readonly bossNameZh: string;
  readonly accentColor: string;
  readonly length: number;
  readonly bossHpMultiplier: number;
  readonly enemyHpMultiplier: number;
}

export interface CampaignProgressState {
  schemaVersion: typeof CAMPAIGN_KIT_SCHEMA_VERSION;
  currentStageIndex: number;
  unlockedStageCount: number;
  completedStageIds: string[];
  totalStages: number;
  stageCleared: boolean;
  campaignCleared: boolean;
}

export interface TacticalSkillSpec {
  readonly id: string;
  readonly hotkey: string;
  readonly name: string;
  readonly nameZh: string;
  readonly cooldownTicks: number;
  readonly durationTicks: number;
  readonly chargeOnKill: number;
  readonly chargeOnBarrel: number;
  readonly startsReady?: boolean;
  readonly accentColor: string;
}

export interface TacticalSkillSlotState {
  id: string;
  cooldownRemaining: number;
  cooldownTotal: number;
  activeTicksLeft: number;
  durationTotal: number;
  timesUsed: number;
}

export interface FieldUpgradeSpec {
  readonly id: string;
  readonly name: string;
  readonly nameZh: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly maxStacks: number;
  readonly accentColor: string;
  readonly iconKey: string;
}

export interface UpgradeDraftState {
  schemaVersion: typeof CAMPAIGN_KIT_SCHEMA_VERSION;
  owned: Record<string, number>;
  offeredIds: string[];
  draftCount: number;
}

export interface CampaignKitSnapshot {
  schemaVersion: typeof CAMPAIGN_KIT_SCHEMA_VERSION;
  campaign: CampaignProgressState;
  skills: TacticalSkillSlotState[];
  upgrades: UpgradeDraftState;
}

/** Deterministic Mulberry32 PRNG suitable for repeatable stage & draft rolls. */
export function createCampaignRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/* -------------------------------------------------------------------------- */
/*  Multi-Stage Campaign State Machine                                        */
/* -------------------------------------------------------------------------- */

export function createCampaignState(
  stages: readonly CampaignStageDefinition[],
  opts?: { startStageIndex?: number; unlockedStageCount?: number },
): CampaignProgressState {
  const total = Math.max(1, stages.length);
  const startStageIndex = clampInt(opts?.startStageIndex ?? 0, 0, total - 1);
  const unlockedStageCount = clampInt(
    Math.max(opts?.unlockedStageCount ?? 1, startStageIndex + 1),
    1,
    total,
  );
  return {
    schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
    currentStageIndex: startStageIndex,
    unlockedStageCount,
    completedStageIds: [],
    totalStages: total,
    stageCleared: false,
    campaignCleared: false,
  };
}

export function getCurrentStage(
  state: Readonly<CampaignProgressState>,
  stages: readonly CampaignStageDefinition[],
): CampaignStageDefinition {
  const idx = clampInt(state.currentStageIndex, 0, Math.max(0, stages.length - 1));
  return stages[idx]!;
}

export function markStageCleared(
  state: CampaignProgressState,
  stages: readonly CampaignStageDefinition[],
): { hasNextStage: boolean; unlockedNewStage: boolean; campaignCleared: boolean } {
  const stage = getCurrentStage(state, stages);
  if (!state.completedStageIds.includes(stage.id)) {
    state.completedStageIds.push(stage.id);
  }
  state.stageCleared = true;
  const total = Math.max(1, stages.length);
  const prevUnlocked = state.unlockedStageCount;
  const nextUnlocked = Math.min(total, Math.max(state.unlockedStageCount, state.currentStageIndex + 2));
  state.unlockedStageCount = nextUnlocked;
  const hasNextStage = state.currentStageIndex + 1 < total;
  state.campaignCleared = !hasNextStage;
  return {
    hasNextStage,
    unlockedNewStage: nextUnlocked > prevUnlocked,
    campaignCleared: state.campaignCleared,
  };
}

export function advanceToNextStage(
  state: CampaignProgressState,
  stages: readonly CampaignStageDefinition[],
): boolean {
  const total = Math.max(1, stages.length);
  if (state.currentStageIndex + 1 >= total) {
    state.campaignCleared = true;
    return false;
  }
  state.currentStageIndex += 1;
  state.unlockedStageCount = Math.min(total, Math.max(state.unlockedStageCount, state.currentStageIndex + 1));
  state.stageCleared = false;
  state.campaignCleared = false;
  return true;
}

export function selectCampaignStage(
  state: CampaignProgressState,
  stageIndex: number,
  stages: readonly CampaignStageDefinition[],
): boolean {
  const total = Math.max(1, stages.length);
  const clamped = clampInt(stageIndex, 0, total - 1);
  if (clamped >= state.unlockedStageCount) return false;
  state.currentStageIndex = clamped;
  state.stageCleared = false;
  state.campaignCleared = false;
  return true;
}

/* -------------------------------------------------------------------------- */
/*  Active Tactical Skill Slots (Cooldown + Kill-Charge + Overclock)          */
/* -------------------------------------------------------------------------- */

export function createSkillSlots(specs: readonly TacticalSkillSpec[]): TacticalSkillSlotState[] {
  return specs.map((spec) => {
    const cooldownTotal = Math.max(1, Math.round(spec.cooldownTicks));
    const durationTotal = Math.max(0, Math.round(spec.durationTicks));
    const startsReady = spec.startsReady !== false;
    return {
      id: spec.id,
      cooldownRemaining: startsReady ? 0 : Math.round(cooldownTotal * 0.5),
      cooldownTotal,
      activeTicksLeft: 0,
      durationTotal,
      timesUsed: 0,
    };
  });
}

export function canActivateSkill(slot: Readonly<TacticalSkillSlotState>): boolean {
  return slot.cooldownRemaining <= 0 && slot.activeTicksLeft <= 0;
}

export function getSkillChargeRatio(slot: Readonly<TacticalSkillSlotState>): number {
  if (slot.activeTicksLeft > 0) return 1;
  if (slot.cooldownTotal <= 0) return 1;
  const ratio = 1 - slot.cooldownRemaining / slot.cooldownTotal;
  return Math.max(0, Math.min(1, ratio));
}

export function tryActivateSkill(
  slots: TacticalSkillSlotState[],
  specs: readonly TacticalSkillSpec[],
  skillId: string,
  opts?: { cooldownScale?: number; durationScale?: number },
): { activated: boolean; slot: TacticalSkillSlotState | null } {
  const idx = slots.findIndex((s) => s.id === skillId);
  if (idx < 0) return { activated: false, slot: null };
  const slot = slots[idx]!;
  const spec = specs.find((sp) => sp.id === skillId);
  if (!spec || !canActivateSkill(slot)) return { activated: false, slot };

  const cdScale = Math.max(0.25, Math.min(2, opts?.cooldownScale ?? 1));
  const durScale = Math.max(0.5, Math.min(2, opts?.durationScale ?? 1));
  const effectiveCooldown = Math.max(15, Math.round(spec.cooldownTicks * cdScale));
  const effectiveDuration = Math.max(0, Math.round(spec.durationTicks * durScale));

  slot.cooldownTotal = effectiveCooldown;
  slot.cooldownRemaining = effectiveCooldown;
  slot.durationTotal = effectiveDuration;
  slot.activeTicksLeft = effectiveDuration;
  slot.timesUsed += 1;
  return { activated: true, slot };
}

export function stepSkillSlots(
  slots: TacticalSkillSlotState[],
  opts?: { cooldownTickRate?: number },
): void {
  const rate = Math.max(0.1, Math.min(4, opts?.cooldownTickRate ?? 1));
  for (const slot of slots) {
    if (slot.activeTicksLeft > 0) {
      slot.activeTicksLeft = Math.max(0, slot.activeTicksLeft - 1);
    } else if (slot.cooldownRemaining > 0) {
      slot.cooldownRemaining = Math.max(0, slot.cooldownRemaining - rate);
    }
  }
}

export function chargeSkillSlots(
  slots: TacticalSkillSlotState[],
  specs: readonly TacticalSkillSpec[],
  source: "kill" | "barrel" | "custom",
  customFraction = 0,
): void {
  for (const slot of slots) {
    if (slot.activeTicksLeft > 0 || slot.cooldownRemaining <= 0) continue;
    const spec = specs.find((sp) => sp.id === slot.id);
    if (!spec) continue;
    const frac =
      source === "kill"
        ? spec.chargeOnKill
        : source === "barrel"
          ? spec.chargeOnBarrel
          : customFraction;
    if (frac <= 0) continue;
    const reduceTicks = Math.max(1, slot.cooldownTotal * frac);
    slot.cooldownRemaining = Math.max(0, slot.cooldownRemaining - reduceTicks);
  }
}

/* -------------------------------------------------------------------------- */
/*  Roguelike 3-Choice Field Upgrade Drafting State Machine                   */
/* -------------------------------------------------------------------------- */

export function createUpgradeDraftState(): UpgradeDraftState {
  return {
    schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
    owned: {},
    offeredIds: [],
    draftCount: 0,
  };
}

export function getUpgradeStack(state: Readonly<UpgradeDraftState>, upgradeId: string): number {
  return Math.max(0, Math.floor(state.owned[upgradeId] ?? 0));
}

export function rollUpgradeChoices(
  state: UpgradeDraftState,
  pool: readonly FieldUpgradeSpec[],
  count: number,
  seed: number,
): FieldUpgradeSpec[] {
  const eligible = pool.filter((item) => getUpgradeStack(state, item.id) < Math.max(1, item.maxStacks));
  const rng = createCampaignRng((seed ^ ((state.draftCount + 1) * 0x9e3779b1)) >>> 0);
  const shuffled = [...eligible];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }
  const chosen = shuffled.slice(0, Math.max(0, Math.min(count, shuffled.length)));
  state.offeredIds = chosen.map((item) => item.id);
  return chosen;
}

export function applyUpgradeSelection(
  state: UpgradeDraftState,
  pool: readonly FieldUpgradeSpec[],
  upgradeId: string,
): { applied: boolean; stack: number; spec: FieldUpgradeSpec | null } {
  const spec = pool.find((item) => item.id === upgradeId) ?? null;
  if (!spec) return { applied: false, stack: 0, spec: null };
  if (state.offeredIds.length > 0 && !state.offeredIds.includes(upgradeId)) {
    return { applied: false, stack: getUpgradeStack(state, upgradeId), spec };
  }
  const current = getUpgradeStack(state, upgradeId);
  if (current >= Math.max(1, spec.maxStacks)) {
    return { applied: false, stack: current, spec };
  }
  const next = current + 1;
  state.owned[upgradeId] = next;
  state.offeredIds = [];
  state.draftCount += 1;
  return { applied: true, stack: next, spec };
}

export function listOwnedUpgrades(
  state: Readonly<UpgradeDraftState>,
  pool: readonly FieldUpgradeSpec[],
): Array<{ spec: FieldUpgradeSpec; stacks: number }> {
  const result: Array<{ spec: FieldUpgradeSpec; stacks: number }> = [];
  for (const spec of pool) {
    const stacks = getUpgradeStack(state, spec.id);
    if (stacks > 0) result.push({ spec, stacks });
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/*  Snapshot / Restore / Migrate                                              */
/* -------------------------------------------------------------------------- */

export function snapshotCampaignKit(
  campaign: Readonly<CampaignProgressState>,
  skills: readonly TacticalSkillSlotState[],
  upgrades: Readonly<UpgradeDraftState>,
): CampaignKitSnapshot {
  return {
    schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
    campaign: {
      schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
      currentStageIndex: campaign.currentStageIndex,
      unlockedStageCount: campaign.unlockedStageCount,
      completedStageIds: [...campaign.completedStageIds],
      totalStages: campaign.totalStages,
      stageCleared: campaign.stageCleared,
      campaignCleared: campaign.campaignCleared,
    },
    skills: skills.map((slot) => ({ ...slot })),
    upgrades: {
      schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
      owned: { ...upgrades.owned },
      offeredIds: [...upgrades.offeredIds],
      draftCount: upgrades.draftCount,
    },
  };
}

export function migrateCampaignKitSnapshot(
  raw: unknown,
  stages: readonly CampaignStageDefinition[],
  skillSpecs: readonly TacticalSkillSpec[],
): CampaignKitSnapshot {
  const fallbackCampaign = createCampaignState(stages);
  const fallbackSkills = createSkillSlots(skillSpecs);
  const fallbackUpgrades = createUpgradeDraftState();

  if (!raw || typeof raw !== "object") {
    return snapshotCampaignKit(fallbackCampaign, fallbackSkills, fallbackUpgrades);
  }
  const record = raw as Partial<CampaignKitSnapshot>;
  const total = Math.max(1, stages.length);
  const rawCampaign = record.campaign;
  const currentStageIndex = clampInt(rawCampaign?.currentStageIndex ?? 0, 0, total - 1);
  const unlockedStageCount = clampInt(
    Math.max(rawCampaign?.unlockedStageCount ?? 1, currentStageIndex + 1),
    1,
    total,
  );
  const validStageIds = new Set(stages.map((st) => st.id));
  const completedStageIds = Array.isArray(rawCampaign?.completedStageIds)
    ? rawCampaign.completedStageIds.filter((id): id is string => typeof id === "string" && validStageIds.has(id))
    : [];

  const campaign: CampaignProgressState = {
    schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
    currentStageIndex,
    unlockedStageCount,
    completedStageIds,
    totalStages: total,
    stageCleared: Boolean(rawCampaign?.stageCleared),
    campaignCleared: Boolean(rawCampaign?.campaignCleared),
  };

  const rawSkills = Array.isArray(record.skills) ? record.skills : [];
  const skills: TacticalSkillSlotState[] = skillSpecs.map((spec) => {
    const found = rawSkills.find((s) => s && typeof s.id === "string" && s.id === spec.id);
    const cdTotal = Math.max(1, Math.round(found?.cooldownTotal ?? spec.cooldownTicks));
    const durTotal = Math.max(0, Math.round(found?.durationTotal ?? spec.durationTicks));
    return {
      id: spec.id,
      cooldownTotal: cdTotal,
      cooldownRemaining: Math.max(0, Math.min(cdTotal, Number(found?.cooldownRemaining ?? 0) || 0)),
      durationTotal: durTotal,
      activeTicksLeft: clampInt(Number(found?.activeTicksLeft ?? 0), 0, durTotal),
      timesUsed: Math.max(0, Math.floor(Number(found?.timesUsed ?? 0) || 0)),
    };
  });

  const rawUpgrades = record.upgrades;
  const owned: Record<string, number> = {};
  if (rawUpgrades?.owned && typeof rawUpgrades.owned === "object") {
    for (const [key, val] of Object.entries(rawUpgrades.owned)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        owned[key] = Math.floor(val);
      }
    }
  }
  const offeredIds = Array.isArray(rawUpgrades?.offeredIds)
    ? rawUpgrades.offeredIds.filter((id): id is string => typeof id === "string")
    : [];

  const upgrades: UpgradeDraftState = {
    schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
    owned,
    offeredIds,
    draftCount: Math.max(0, Math.floor(Number(rawUpgrades?.draftCount ?? 0) || 0)),
  };

  return {
    schemaVersion: CAMPAIGN_KIT_SCHEMA_VERSION,
    campaign,
    skills,
    upgrades,
  };
}
