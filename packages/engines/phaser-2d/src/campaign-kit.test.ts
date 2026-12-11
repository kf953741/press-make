import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_KIT_SCHEMA_VERSION,
  advanceToNextStage,
  applyUpgradeSelection,
  canActivateSkill,
  chargeSkillSlots,
  createCampaignState,
  createSkillSlots,
  createUpgradeDraftState,
  getCurrentStage,
  getSkillChargeRatio,
  getUpgradeStack,
  listOwnedUpgrades,
  markStageCleared,
  migrateCampaignKitSnapshot,
  rollUpgradeChoices,
  selectCampaignStage,
  snapshotCampaignKit,
  stepSkillSlots,
  tryActivateSkill,
  type CampaignStageDefinition,
  type FieldUpgradeSpec,
  type TacticalSkillSpec,
} from "./campaign-kit.js";

const TEST_STAGES: readonly CampaignStageDefinition[] = [
  {
    id: "stage-1",
    index: 0,
    name: "Outpost",
    nameZh: "前哨",
    bossName: "Sentinel",
    bossNameZh: "哨兵",
    accentColor: "#7DD3FC",
    length: 2500,
    bossHpMultiplier: 1,
    enemyHpMultiplier: 1,
  },
  {
    id: "stage-2",
    index: 1,
    name: "Conduit",
    nameZh: "中枢",
    bossName: "Arbiter",
    bossNameZh: "裁决者",
    accentColor: "#A78BFA",
    length: 2700,
    bossHpMultiplier: 1.4,
    enemyHpMultiplier: 1.3,
  },
  {
    id: "stage-3",
    index: 2,
    name: "Citadel",
    nameZh: "王座",
    bossName: "Titan",
    bossNameZh: "巨神",
    accentColor: "#F5B95B",
    length: 2900,
    bossHpMultiplier: 1.85,
    enemyHpMultiplier: 1.6,
  },
];

const TEST_SKILLS: readonly TacticalSkillSpec[] = [
  {
    id: "volley",
    hotkey: "1",
    name: "Volley",
    nameZh: "齐射",
    cooldownTicks: 300,
    durationTicks: 120,
    chargeOnKill: 0.1,
    chargeOnBarrel: 0.15,
    startsReady: true,
    accentColor: "#F5B95B",
  },
  {
    id: "orbital",
    hotkey: "2",
    name: "Orbital",
    nameZh: "轰炸",
    cooldownTicks: 400,
    durationTicks: 30,
    chargeOnKill: 0.1,
    chargeOnBarrel: 0.2,
    startsReady: true,
    accentColor: "#38BDF8",
  },
  {
    id: "aegis",
    hotkey: "3",
    name: "Aegis",
    nameZh: "圣盾",
    cooldownTicks: 500,
    durationTicks: 180,
    chargeOnKill: 0.08,
    chargeOnBarrel: 0.1,
    startsReady: false,
    accentColor: "#34D399",
  },
];

const TEST_UPGRADES: readonly FieldUpgradeSpec[] = [
  { id: "u1", name: "Pierce", nameZh: "穿透", description: "+1 pierce", descriptionZh: "+1穿透", maxStacks: 2, accentColor: "#F5B95B", iconKey: "pierce" },
  { id: "u2", name: "Arc", nameZh: "电弧", description: "chain arc", descriptionZh: "连锁电弧", maxStacks: 2, accentColor: "#38BDF8", iconKey: "arc" },
  { id: "u3", name: "Cryo", nameZh: "霜冻", description: "slow 30%", descriptionZh: "减速30%", maxStacks: 1, accentColor: "#67E8F9", iconKey: "cryo" },
  { id: "u4", name: "Drone", nameZh: "无人机", description: "+2 drones", descriptionZh: "+2无人机", maxStacks: 3, accentColor: "#A78BFA", iconKey: "drone" },
  { id: "u5", name: "Cluster", nameZh: "散射", description: "+2 bolts", descriptionZh: "+2散射", maxStacks: 2, accentColor: "#FB923C", iconKey: "cluster" },
  { id: "u6", name: "Overclock", nameZh: "超频", description: "-28% cd", descriptionZh: "冷却-28%", maxStacks: 2, accentColor: "#34D399", iconKey: "overclock" },
];

describe("campaign-kit reusable 2D progression, tactical skills & roguelike draft state machines", () => {
  it("tracks multi-stage unlocking, selection boundaries, and full campaign completion", () => {
    const state = createCampaignState(TEST_STAGES);
    expect(state.currentStageIndex).toBe(0);
    expect(state.unlockedStageCount).toBe(1);
    expect(getCurrentStage(state, TEST_STAGES).id).toBe("stage-1");

    // Cannot select locked stage 2 before clearing stage 1
    expect(selectCampaignStage(state, 1, TEST_STAGES)).toBe(false);
    expect(state.currentStageIndex).toBe(0);

    // Clearing stage 1 unlocks stage 2
    const c1 = markStageCleared(state, TEST_STAGES);
    expect(c1).toEqual({ hasNextStage: true, unlockedNewStage: true, campaignCleared: false });
    expect(state.unlockedStageCount).toBe(2);
    expect(state.completedStageIds).toEqual(["stage-1"]);
    expect(advanceToNextStage(state, TEST_STAGES)).toBe(true);
    expect(state.currentStageIndex).toBe(1);

    // Can freely switch back to unlocked stage 1 or stage 2
    expect(selectCampaignStage(state, 0, TEST_STAGES)).toBe(true);
    expect(selectCampaignStage(state, 1, TEST_STAGES)).toBe(true);
    expect(selectCampaignStage(state, 2, TEST_STAGES)).toBe(false);

    // Clear stage 2 -> stage 3 -> campaign clear
    expect(markStageCleared(state, TEST_STAGES).hasNextStage).toBe(true);
    expect(advanceToNextStage(state, TEST_STAGES)).toBe(true);
    expect(state.currentStageIndex).toBe(2);
    const c3 = markStageCleared(state, TEST_STAGES);
    expect(c3).toEqual({ hasNextStage: false, unlockedNewStage: false, campaignCleared: true });
    expect(advanceToNextStage(state, TEST_STAGES)).toBe(false);
  });

  it("handles 3-slot tactical skill activation, cooldown ticking, kill/barrel charge, and overclock scaling", () => {
    const slots = createSkillSlots(TEST_SKILLS);
    expect(canActivateSkill(slots[0]!)).toBe(true);
    expect(canActivateSkill(slots[1]!)).toBe(true);
    expect(canActivateSkill(slots[2]!)).toBe(false); // startsReady: false -> 50% charged

    // Activate skill 1 with overclock (-28% cooldown, +20% duration)
    const act = tryActivateSkill(slots, TEST_SKILLS, "volley", { cooldownScale: 0.72, durationScale: 1.2 });
    expect(act.activated).toBe(true);
    expect(slots[0]!.activeTicksLeft).toBe(144);
    expect(slots[0]!.cooldownTotal).toBe(216);
    expect(slots[0]!.timesUsed).toBe(1);
    expect(canActivateSkill(slots[0]!)).toBe(false);
    expect(getSkillChargeRatio(slots[0]!)).toBe(1);

    // Active duration ticks down first, then cooldown starts ticking
    for (let i = 0; i < 144; i++) stepSkillSlots(slots);
    expect(slots[0]!.activeTicksLeft).toBe(0);
    expect(slots[0]!.cooldownRemaining).toBe(216);

    // Enemy kills and barrel explosions accelerate cooldown cleanly
    chargeSkillSlots(slots, TEST_SKILLS, "kill");
    expect(slots[0]!.cooldownRemaining).toBeLessThan(216);
    const afterKill = slots[0]!.cooldownRemaining;
    chargeSkillSlots(slots, TEST_SKILLS, "barrel");
    expect(slots[0]!.cooldownRemaining).toBeLessThan(afterKill);

    for (let i = 0; i < 220; i++) stepSkillSlots(slots);
    expect(canActivateSkill(slots[0]!)).toBe(true);
    expect(getSkillChargeRatio(slots[0]!)).toBe(1);
  });

  it("deterministically rolls 3 unique field upgrades, enforces maxStacks, and migrates snapshots safely", () => {
    const draftA = createUpgradeDraftState();
    const draftB = createUpgradeDraftState();

    const rollA = rollUpgradeChoices(draftA, TEST_UPGRADES, 3, 42);
    const rollB = rollUpgradeChoices(draftB, TEST_UPGRADES, 3, 42);
    expect(rollA.map((u) => u.id)).toEqual(rollB.map((u) => u.id));
    expect(new Set(rollA.map((u) => u.id)).size).toBe(3);

    // Rejects picking an upgrade not currently offered
    const unoffered = TEST_UPGRADES.find((u) => !draftA.offeredIds.includes(u.id))!;
    expect(applyUpgradeSelection(draftA, TEST_UPGRADES, unoffered.id).applied).toBe(false);

    // Applies an offered upgrade and tracks stacks
    const picked = rollA[0]!;
    const applied = applyUpgradeSelection(draftA, TEST_UPGRADES, picked.id);
    expect(applied).toMatchObject({ applied: true, stack: 1 });
    expect(getUpgradeStack(draftA, picked.id)).toBe(1);
    expect(draftA.offeredIds).toEqual([]);
    expect(listOwnedUpgrades(draftA, TEST_UPGRADES)).toHaveLength(1);

    // Maxed upgrade (u3 maxStacks: 1) is excluded from future rolls
    draftA.owned["u3"] = 1;
    const nextRoll = rollUpgradeChoices(draftA, TEST_UPGRADES, 6, 99);
    expect(nextRoll.map((u) => u.id)).not.toContain("u3");

    // Snapshot & migrate recovery
    const campaign = createCampaignState(TEST_STAGES, { startStageIndex: 1, unlockedStageCount: 2 });
    const skills = createSkillSlots(TEST_SKILLS);
    const snap = snapshotCampaignKit(campaign, skills, draftA);
    expect(snap.schemaVersion).toBe(CAMPAIGN_KIT_SCHEMA_VERSION);

    const migrated = migrateCampaignKitSnapshot(
      { campaign: { currentStageIndex: 99, unlockedStageCount: 2, completedStageIds: ["stage-1", "bogus"] }, upgrades: { owned: { u1: 2, bad: -5 } } },
      TEST_STAGES,
      TEST_SKILLS,
    );
    expect(migrated.campaign.currentStageIndex).toBe(2);
    expect(migrated.campaign.unlockedStageCount).toBe(3);
    expect(migrated.campaign.completedStageIds).toEqual(["stage-1"]);
    expect(migrated.upgrades.owned).toEqual({ u1: 2 });
    expect(migrated.skills).toHaveLength(3);
  });
});
