import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AssetsManifestSchema } from "@pressmake/protocol";
import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_STAGES,
  FIELD_UPGRADE_POOL,
  GateRushSim,
  MAX_WEAPON_TIER,
  type GateRushTuningValues,
  type SimInput,
} from "../templates/gate-rush/src/game/sim.js";

const IDLE: SimInput = { left: false, right: false, boost: false };

async function loadTuning(): Promise<GateRushTuningValues> {
  const cfg = JSON.parse(
    await readFile(new URL("../templates/gate-rush/src/config.json", import.meta.url), "utf8"),
  ) as { values: GateRushTuningValues };
  return cfg.values;
}

describe("Gatefront Legion (gate-rush) 3-Stage Campaign Deterministic Simulation", () => {
  it("engages opening vanguard & shootable prism gates within 2-3 seconds and replays identically from snapshot", async () => {
    const tuning = await loadTuning();
    const simA = new GateRushSim(tuning, 42);
    const simB = new GateRushSim(tuning, 42);
    simA.start();
    simB.start();

    let sawShot = false;
    let sawGateChargeOrHit = false;
    for (let tick = 0; tick < 150; tick++) {
      const evA = simA.step(IDLE);
      simB.step(IDLE);
      if (evA.some((e) => e.detail === "shot")) sawShot = true;
      if (evA.some((e) => e.detail === "gate_charge" || e.detail === "enemy_hit" || e.detail === "barrel_hit")) {
        sawGateChargeOrHit = true;
      }
    }

    expect(sawShot).toBe(true);
    expect(sawGateChargeOrHit).toBe(true);
    expect(simA.state.phase).toBe("playing");
    expect(simA.state).toEqual(simB.state);

    // Verify snapshot / restore determinism
    const snap = simA.snapshot();
    for (let tick = 0; tick < 90; tick++) simA.step({ left: false, right: true, boost: false });
    const afterDiverge = structuredClone(simA.state);
    simA.restore(snap);
    for (let tick = 0; tick < 90; tick++) simA.step({ left: false, right: true, boost: false });
    expect(simA.state).toEqual(afterDiverge);
  });

  it("supports shoot-to-charge gate flipping, Stage 2 locked/moving gates, Cryo barrels, and 4-tier weapon evolution", async () => {
    const tuning = await loadTuning();
    const sim = new GateRushSim(tuning, 42);
    sim.setUnlockedStageCount(3);
    expect(sim.selectStage(1)).toBe(true);
    sim.start();

    // Moving gate shifts horizontally over ticks
    const movingGate = sim.state.gates.find((g) => g.moveAmp > 0)!;
    expect(movingGate).toBeDefined();
    const initialX = movingGate.x;
    for (let i = 0; i < 20; i++) sim.step(IDLE);
    expect(movingGate.x).not.toBe(initialX);

    // Locked gate shatters when shot and flips into positive multiplier/bonus
    const lockedGate = sim.state.gates.find((g) => g.locked)!;
    expect(lockedGate).toBeDefined();
    sim.state.player.x = lockedGate.x;
    sim.state.player.y = lockedGate.y - 120;
    sim.state.squad = 24;
    let unlocked = false;
    for (let i = 0; i < 45 && lockedGate.locked; i++) {
      sim.state.player.x = lockedGate.x;
      const evs = sim.step(IDLE);
      if (evs.some((e) => e.detail === "gate_unlock")) unlocked = true;
    }
    expect(unlocked).toBe(true);
    expect(lockedGate.locked).toBe(false);
    expect(lockedGate.op === "*" || lockedGate.op === "+").toBe(true);

    // Cryo barrel explodes and chills nearby enemy formation
    const cryoBarrel = sim.state.barrels.find((b) => b.kind === "cryo" && !b.exploded)!;
    expect(cryoBarrel).toBeDefined();
    const nearbyEnemy = sim.state.barricades.find(
      (b) => !b.isBoss && !b.defeated && Math.hypot(b.x - cryoBarrel.x, b.y - cryoBarrel.y) <= cryoBarrel.blastRadius,
    );
    sim.state.player.x = cryoBarrel.x;
    sim.state.player.y = cryoBarrel.y - 90;
    let cryoBoom = false;
    for (let i = 0; i < 40 && !cryoBarrel.exploded; i++) {
      const evs = sim.step(IDLE);
      if (evs.some((e) => e.detail === "cryo_explode")) cryoBoom = true;
    }
    expect(cryoBoom).toBe(true);
    if (nearbyEnemy && !nearbyEnemy.defeated) {
      expect(nearbyEnemy.cryoSlowTicks).toBeGreaterThan(0);
    }

    // Weapon evolution progresses through all 4 visual tiers (0..3)
    const weaponGate = sim.state.gates.find((g) => g.category === "weapon" && !g.triggered)!;
    sim.state.weaponTier = 0;
    sim.state.player.x = weaponGate.x;
    sim.state.player.y = weaponGate.y - 10;
    sim.step(IDLE);
    expect(sim.state.weaponTier).toBe(1);
    sim.state.weaponTier = MAX_WEAPON_TIER;
    for (let i = 0; i < 8; i++) sim.step(IDLE);
    expect(sim.state.bolts.some((b) => b.tier === MAX_WEAPON_TIER && b.pierce >= 2)).toBe(true);
  });

  it("executes all 3 tactical skills: Volley Overdrive, Orbital Strike (interrupts Boss lasers!), and Aegis Surge (blocks fatal hits)", async () => {
    const tuning = await loadTuning();
    const sim = new GateRushSim(tuning, 42);
    sim.start();

    // Move directly into Stage 1 Brass Sentinel Boss engagement
    const boss = sim.state.barricades.find((b) => b.isBoss)!;
    sim.state.player.y = boss.y - 240;
    boss.beamCooldown = 1;
    const warnEvs = sim.step(IDLE);
    expect(warnEvs.some((e) => e.detail === "boss_laser_warn")).toBe(true);
    expect(sim.state.bossBeams.length).toBeGreaterThan(0);

    // [2] Orbital Strike interrupts Boss charging laser beam and damages Boss!
    const hpBefore = boss.hp;
    const orbEvs = sim.activateSkill("orbital");
    expect(orbEvs.some((e) => e.detail === "skill_orbital")).toBe(true);
    expect(orbEvs.some((e) => e.detail === "boss_interrupt")).toBe(true);
    expect(sim.state.bossBeams).toHaveLength(0);
    expect(sim.state.orbitalStrikes.length).toBeGreaterThan(0);
    expect(boss.hp).toBeLessThan(hpBefore);

    // [3] Aegis Surge grants reinforcements + completely blocks Boss salvo damage
    const squadBeforeAegis = sim.state.squad;
    const aegisEvs = sim.activateSkill("aegis");
    expect(aegisEvs.some((e) => e.detail === "skill_aegis")).toBe(true);
    expect(sim.state.squad).toBeGreaterThan(squadBeforeAegis);
    expect(sim.state.aegisTicksLeft).toBeGreaterThan(0);

    const squadWithAegis = sim.state.squad;
    sim.state.bossSalvos.push({ id: 9999, x: sim.state.player.x, y: sim.state.player.y + 4, vx: 0, vy: -10, radius: 15, ttl: 10 });
    const blockEvs = sim.step(IDLE);
    expect(blockEvs.some((e) => e.detail === "aegis_block")).toBe(true);
    expect(sim.state.squad).toBe(squadWithAegis);

    // [1] Volley Overdrive activates boosted piercing storm
    const volEvs = sim.activateSkill("volley");
    expect(volEvs.some((e) => e.detail === "skill_volley")).toBe(true);
    expect(sim.state.boostTicksLeft).toBeGreaterThan(200);
    for (let i = 0; i < 8; i++) sim.step(IDLE);
    expect(sim.state.bolts.some((b) => b.boosted && b.pierce >= 1)).toBe(true);
  });

  it("progresses through all 3 campaign stages with post-boss 3-card Field Upgrades, 3-phase Obsidian Titan, and retryStage perk preservation", async () => {
    const tuning = await loadTuning();
    const sim = new GateRushSim(tuning, 42);
    sim.start();
    expect(sim.state.campaign.currentStageIndex).toBe(0);

    // Clear Stage 1 Boss -> enters "upgrade" phase with 3 choices
    const boss1 = sim.state.barricades.find((b) => b.isBoss)!;
    boss1.hp = 1;
    boss1.defeated = true;
    sim.state.player.y = boss1.y - 20;
    const clear1 = sim.step(IDLE);
    expect(clear1.some((e) => e.detail === "stage_clear")).toBe(true);
    expect(sim.state.phase).toBe("upgrade");
    expect(sim.state.campaign.unlockedStageCount).toBe(2);

    const choices1 = sim.getOfferedUpgrades();
    expect(choices1).toHaveLength(3);
    const chosen1 = choices1[0]!;
    const pickEvs1 = sim.selectUpgrade(chosen1.id);
    expect(pickEvs1.some((e) => e.detail === "upgrade_pick")).toBe(true);
    expect(sim.state.phase).toBe("playing");
    expect(sim.state.campaign.currentStageIndex).toBe(1);
    expect(sim.getUpgradeStacks(chosen1.id)).toBe(1);

    // Verify retryStage preserves drafted upgrades on Stage 2 defeat!
    sim.state.phase = "failed";
    sim.retryStage();
    expect(sim.state.phase).toBe("playing");
    expect(sim.state.campaign.currentStageIndex).toBe(1);
    expect(sim.getUpgradeStacks(chosen1.id)).toBe(1);

    // Verify Stage 2 Boss (Twin-Core Arbiter) shield break triggers vulnerable window
    const boss2 = sim.state.barricades.find((b) => b.isBoss)!;
    expect(boss2.bossArchetype).toBe("twin_arbiter");
    expect(boss2.shieldHp).toBeGreaterThan(0);
    sim.state.player.y = boss2.y - 240;
    boss2.shieldHp = 1;
    const shieldBreakEvs = sim.activateSkill("orbital");
    expect(shieldBreakEvs.some((e) => e.detail === "boss_shield_break")).toBe(true);
    expect(boss2.vulnerableTicksLeft).toBeGreaterThan(0);

    // Clear Stage 2 Boss -> 2nd Field Upgrade -> advance to Stage 3
    boss2.hp = 0;
    boss2.defeated = true;
    sim.state.player.y = boss2.y - 10;
    sim.step(IDLE);
    expect(sim.state.phase).toBe("upgrade");
    expect(sim.state.campaign.unlockedStageCount).toBe(CAMPAIGN_STAGES.length);
    const choices2 = sim.getOfferedUpgrades();
    expect(choices2).toHaveLength(3);
    sim.selectUpgrade(choices2[0]!.id);
    expect(sim.state.campaign.currentStageIndex).toBe(2);

    // Verify Stage 3 Boss (Obsidian Titan) 3-Phase transitions (P1 -> P2 at 66% -> P3 at 33% -> cleared!)
    const boss3 = sim.state.barricades.find((b) => b.isBoss)!;
    expect(boss3.bossArchetype).toBe("obsidian_titan");
    expect(boss3.bossMaxPhases).toBe(3);
    boss3.shieldHp = 0;
    sim.state.player.y = boss3.y - 240;

    // Trigger Phase 2 (< 66% HP)
    boss3.hp = Math.ceil(boss3.maxHp * 0.67);
    const p2Evs = sim.activateSkill("orbital");
    expect(p2Evs.some((e) => e.detail === "boss_phase_shift")).toBe(true);
    expect(boss3.bossPhase).toBe(2);

    // Trigger Phase 3 (< 33% HP)
    boss3.hp = Math.ceil(boss3.maxHp * 0.34);
    sim.state.skills.find((sl) => sl.id === "orbital")!.cooldownRemaining = 0;
    sim.state.skills.find((sl) => sl.id === "orbital")!.activeTicksLeft = 0;
    const p3Evs = sim.activateSkill("orbital");
    expect(p3Evs.some((e) => e.detail === "boss_phase_shift")).toBe(true);
    expect(boss3.bossPhase).toBe(3);
    expect(boss3.enraged).toBe(true);

    // Defeat Obsidian Titan -> full Campaign Clear!
    boss3.hp = 0;
    boss3.defeated = true;
    sim.state.player.y = boss3.y - 10;
    const winEvs = sim.step(IDLE);
    expect(winEvs.some((e) => e.event === "run_clear")).toBe(true);
    expect(sim.state.phase).toBe("cleared");

    // Clean full restart returns to Stage 1 with zero upgrades
    sim.restart(42, true);
    expect(sim.state.campaign.currentStageIndex).toBe(0);
    expect(Object.keys(sim.state.upgrades.owned)).toHaveLength(0);
  });

  it("registers all 10 Option B tarot relic UI assets with verified SHA-256 digests and zero legacy SaaS card chrome", async () => {
    const manifestRaw = JSON.parse(
      await readFile(new URL("../templates/gate-rush/src/assets.manifest.json", import.meta.url), "utf8"),
    );
    const manifest = AssetsManifestSchema.parse(manifestRaw);
    const requiredTarotSlots = [
      "card-frame-emerald",
      "card-frame-cyan",
      "card-frame-gold",
      "upgrade-crest",
      "relic-overclock",
      "relic-drones",
      "relic-cryo",
      "relic-arc",
      "relic-piercing",
      "relic-cluster",
    ];
    for (const slotId of requiredTarotSlots) {
      const slot = manifest.slots.find((entry) => entry.slotId === slotId);
      expect(slot, `missing manifest slot ${slotId}`).toBeDefined();
      const bytes = await readFile(new URL(`../templates/gate-rush/${slot!.adoptedPath}`, import.meta.url));
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      expect(sha256).toBe(slot!.adoptedHash);
    }

    const mainTs = await readFile(new URL("../templates/gate-rush/src/main.ts", import.meta.url), "utf8");
    const styleCss = await readFile(new URL("../templates/gate-rush/src/style.css", import.meta.url), "utf8");
    expect(mainTs).not.toContain("upgradeSvgPath");
    expect(mainTs).toContain("RELIC_CARD_CATALOG");
    expect(styleCss).not.toContain(".gr-upgrade-card");
    expect(styleCss).toContain(".gr-relic-card");
    for (const spec of FIELD_UPGRADE_POOL) {
      expect(mainTs).toContain(`"${spec.id}"`);
    }
  });
});
