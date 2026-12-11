import { describe, expect, it } from "vitest";
import { runStage1MutationGates, runStage1ReliabilityGates } from "./stage1-gates.js";

describe("@pressmake/evals — Stage 1 Hard Gates + 3 Mutation Faults + 10-Turn Compound Loop", () => {
  it("passes the Stage 1 reliability & compound-turn gates end-to-end", async () => {
    const report = await runStage1ReliabilityGates();
    expect(report.gate1CreateV1Passed).toBe(true);
    expect(report.gate2ChildProcessRestartAndLineagePassed).toBe(true);
    expect(report.gate3BadFixRejectedAndFullTreeRestored).toBe(true);
    expect(report.gate5Compound10TurnAndAssetVisiblePassed).toBe(true);
    expect(report.allPassed).toBe(true);
    expect(report.finalRevision).toBeGreaterThanOrEqual(6);
  }, 480_000);

  it("rejects all 3 Stage 1 mutation faults in real Chromium", async () => {
    const report = await runStage1MutationGates();
    expect(report.gate4MutationBrokenRestartCaught).toBe(true);
    expect(report.gate4MutationMissingHookCaught).toBe(true);
    expect(report.gate4MutationDisconnectedControlsCaught).toBe(true);
  }, 180_000);
});
