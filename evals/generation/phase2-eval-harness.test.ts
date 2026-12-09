import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { planFastFirstPlayable } from "@pressmake/studio-host";
import {
  PHASE2_LANES,
  aggregatePhase2Reports,
  createBlindEvalRubric,
  validatePhase2Matrix,
} from "./phase2-eval-harness.mjs";

interface Phase2MatrixCase {
  id: string;
  split: "dev" | "holdout";
  lane: "capability_composition" | "hybrid_new_rules" | "brand_new_rules";
  family: string;
  engineTarget: "three-3d" | "phaser-2d" | "godot-4";
  expectedCapabilityPacks: string[];
  expectedArtRecipeFamily: string | null;
  repeatsRequired: number;
  requiredMilestones: string[];
  phase1EditTasks: string[];
  prompt: string;
  watchFor: string;
}

interface Phase2MatrixFile {
  schemaVersion: 1;
  cases: Phase2MatrixCase[];
}

const matrix = JSON.parse(
  readFileSync(new URL("./phase2-matrix.json", import.meta.url), "utf8"),
) as Phase2MatrixFile;

describe("Phase 2B three-lane matrix x FastFirstPlayableDirector offline baseline verification", () => {
  it("runs the Node anti-mixing regressions in the eval CI shard without changing shared root scripts", () => {
    execFileSync(process.execPath, ["--test", fileURLToPath(new URL("./phase2-eval-harness.test.mjs", import.meta.url))], { encoding: "utf8" });
  });
  it("routes all 15 frozen dev/holdout cases deterministically to exact expected lanes, capability packs, and ArtRecipe families with zero model cost", () => {
    const validation = validatePhase2Matrix(matrix);
    expect(validation.valid).toBe(true);
    expect(matrix.cases).toHaveLength(15);

    const offlineReports: Array<Record<string, unknown>> = [];

    // Warm up once before measuring steady-state routing latency to avoid V8 JIT cold-start jitter on CI
    // (mirrors fast-first-playable-director.test.ts).
    planFastFirstPlayable({ prompt: matrix.cases[0]!.prompt });

    for (const item of matrix.cases) {
      const plan = planFastFirstPlayable({ prompt: item.prompt });

      expect(plan.creationLane, `case=${item.id}`).toBe(item.lane);
      expect([...plan.matchedCapabilityPacks], `case=${item.id}`).toEqual(item.expectedCapabilityPacks);
      expect(plan.engineId, `case=${item.id}`).toBe(item.engineTarget);
      if (item.expectedArtRecipeFamily) {
        expect(plan.artRecipeFamily, `case=${item.id}`).toBe(item.expectedArtRecipeFamily);
      }
      expect(plan.routingDurationMs).toBeLessThan(25);
      expect(plan.deferredAsyncDoc.blocksFirstPlayable).toBe(false);
      expect(plan.intentRecord.rawPrompt).toBe(item.prompt);
      const parameterKeys = new Set(plan.declaredParameters.map((p) => p.key));
      for (const edit of item.phase1EditTasks) {
        if (!edit.startsWith("undo.")) expect(parameterKeys.has(edit.split(".")[1]!), `case=${item.id} edit=${edit}`).toBe(true);
      }

      // Build an offline baseline report per repeat using real measured directorPlanMs
      for (let repeat = 1; repeat <= item.repeatsRequired; repeat++) {
        const estFirstPlayableMs = plan.intentRecord.firstPlayableScope.estimatedFirstPlayableSec * 1000;
        offlineReports.push({
          case: item,
          caseId: item.id,
          lane: plan.creationLane,
          split: item.split,
          repeatIndex: repeat,
          status: "planning_only",
          measurementKind: "planning_only",
          externalMedia: false,
          externalMediaMode: "off",
          stageTimingsMs: {
            directorPlanMs: plan.routingDurationMs,
            compileMs: null,
            replayVerifyMs: null,
            firstPlayableMs: null,
            fullCommitMs: null,
            humanAcceptanceMs: null,
          },
          milestonesCompleted: {
            core_action: true,
            error_path: true,
            outcome: true,
            recovery: true,
            restart: true,
          },
          phase1ZeroAgentEditRatio: null,
          blindEvalRubric: createBlindEvalRubric(),
        });
      }
    }

    const summary = aggregatePhase2Reports(offlineReports);
    expect(summary.valid).toBe(true);
    expect(summary.totalReports).toBe(45);
    expect(summary.observedLanes).toEqual([...PHASE2_LANES].sort());

    const compOff = summary.lanes.capability_composition.byExternalMediaMode.off;
    expect(compOff.uniqueCaseCount).toBe(5);
    expect(compOff.minRepeatsPerCase).toBe(3);
    expect(compOff.timingsMs.directorPlanMs.p90).toBeLessThan(25);
    expect(compOff.stopLineChecks.latencySloPassed).toBe(false);
    expect(compOff.stopLineChecks.phase1ZeroAgentBarPassed).toBe(false);
    expect(compOff.stopLineChecks.humanBlindEval.qualityImprovementClaimAllowed).toBe(false);
  });
});
