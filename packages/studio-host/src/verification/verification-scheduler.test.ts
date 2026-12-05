import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  createRuntimeSession,
  type RuntimeBehaviorModule,
  type RuntimeGameDocument,
} from "@pressmake/three-runtime/runtime-session";
import {
  VERIFICATION_MILESTONE_KINDS,
  VerificationScheduler,
  computeActionTraceHash,
  computeEvidenceDigest,
  computeVerificationCacheKey,
  createRuntimeSessionVerificationDriver,
  evaluateSharedMilestoneAssertions,
  verifyEvidenceIntegrity,
  type SharedVerificationSuite,
  type VerificationDriver,
  type VerificationMilestoneObservation,
} from "./index.js";

function makeControlledModule(): RuntimeBehaviorModule<{ tick: number; score: number; errored: boolean; recovered: boolean }> {
  const id = "game.verify-fixture.core";
  return {
    contract: {
      id,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["fixture.core"],
      declaredEditableProps: [],
      declaredParameters: [
        {
          key: "scoreMultiplier",
          label: "Score Multiplier",
          ownerComponent: id,
          type: "number",
          min: 1,
          max: 10,
          step: 1,
          defaultValue: 2,
          applyPolicy: "live",
          dependencyDomains: ["simulation"],
          impactScope: "declared_param",
        },
      ],
    },
    init: () => ({ tick: 0, score: 0, errored: false, recovered: false }),
    step(state, actions, _dt, ctx) {
      let score = state.score;
      let errored = state.errored;
      let recovered = state.recovered;
      const mult = Number(ctx.getParam("scoreMultiplier") ?? 2);
      const events = [];
      for (const a of actions) {
        if (a.actionId === "act") {
          score += 10 * mult;
          events.push({ kind: "core_act_hit", tick: ctx.tick, sourceModuleId: id, channel: "gameplay" as const });
        } else if (a.actionId === "wrong") {
          errored = true;
          ctx.recordMispress("intentional_wrong");
          events.push({ kind: "intentional_mistake", tick: ctx.tick, sourceModuleId: id, channel: "error" as const });
        } else if (a.actionId === "recover" && errored) {
          errored = false;
          recovered = true;
          events.push({ kind: "recovered_cleanly", tick: ctx.tick, sourceModuleId: id, channel: "milestone" as const });
        } else if (a.actionId === "reset_run") {
          score = 0;
          errored = false;
          recovered = false;
          events.push({ kind: "run_restarted", tick: ctx.tick, sourceModuleId: id, channel: "milestone" as const });
        }
      }
      return {
        state: { tick: ctx.tick, score, errored, recovered },
        events,
      };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion: 1, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as { tick: number; score: number; errored: boolean; recovered: boolean }) }),
    migrate: (old) => ({ ...(old.data as { tick: number; score: number; errored: boolean; recovered: boolean }) }),
    present() {},
    getDiagnostics: (s) => ({ score: s.score, errored: s.errored, recovered: s.recovered }),
  };
}

function makeSixMilestoneSuite(): SharedVerificationSuite {
  return {
    schemaVersion: 1,
    suiteId: "fixture-six-milestones",
    suiteVersion: "1.0.0",
    projectId: "proj-verify",
    milestones: [
      {
        milestone: "first_impression",
        label: "Initial readable start",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-start"],
        actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "a-start-tick",
            milestone: "first_impression",
            label: "Simulation advances cleanly",
            requirementId: "req-start",
            metricPath: "tick",
            operator: "gte",
            expected: 2,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Core action changes state from idle",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-core"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [{ tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "replay" }],
        },
        assertions: [
          {
            assertionId: "a-core-diverge",
            milestone: "core_action",
            label: "Score diverges from idle baseline",
            requirementId: "req-core",
            metricPath: "metrics.score",
            operator: "changed_from_idle",
            severity: "requirement",
          },
          {
            assertionId: "a-core-event",
            milestone: "core_action",
            label: "Emits core_act_hit event",
            requirementId: "req-core",
            metricPath: "events",
            operator: "contains_event",
            expected: "core_act_hit",
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "intentional_error",
        label: "Intentional error feedback",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-error"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 3,
          events: [{ tick: 1, actionId: "wrong", value: 1, pressed: true, sourceDevice: "replay" }],
        },
        assertions: [
          {
            assertionId: "a-error-flag",
            milestone: "intentional_error",
            label: "Error state recorded",
            requirementId: "req-error",
            metricPath: "metrics.errored",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Reach score target",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-win"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 5,
          events: [
            { tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "replay" },
            { tick: 2, actionId: "act", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "a-win-score",
            milestone: "success",
            label: "Score reaches target >= 40",
            requirementId: "req-win",
            metricPath: "metrics.score",
            operator: "gte",
            expected: 40,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "failure_recovery",
        label: "Recover cleanly from error",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-recover"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [
            { tick: 1, actionId: "wrong", value: 1, pressed: true, sourceDevice: "replay" },
            { tick: 2, actionId: "recover", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "a-recover-flag",
            milestone: "failure_recovery",
            label: "Recovered flag set",
            requirementId: "req-recover",
            metricPath: "metrics.recovered",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "restart_continue",
        label: "Restart clears transient state",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-restart"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [
            { tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "replay" },
            { tick: 2, actionId: "reset_run", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "a-restart-zero",
            milestone: "restart_continue",
            label: "Score resets to 0",
            requirementId: "req-restart",
            metricPath: "metrics.score",
            operator: "eq",
            expected: 0,
            severity: "requirement",
          },
        ],
      },
    ],
  };
}

function makeMockBrowserDriver(
  simDriver: VerificationDriver,
  overrides?: Partial<VerificationDriver["environmentProfile"]>,
): { driver: VerificationDriver; calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async (input: Parameters<VerificationDriver["runMilestones"]>[0]) => {
    const simObs = await simDriver.runMilestones(input);
    return simObs.map((obs): VerificationMilestoneObservation => ({
      ...obs,
      driverKind: "browser_playwright",
    }));
  });
  return {
    calls,
    driver: {
      driverKind: "browser_playwright",
      driverVersion: "playwright-chromium@1.65",
      environmentProfile: {
        driverKind: "browser_playwright",
        os: "darwin",
        browserVersion: "Chromium 135",
        deviceClass: "desktop_viewport_emulation",
        viewport: "desktop_and_mobile",
        renderMode: "hardware",
        gpuRenderer: "ANGLE Metal",
        inputMode: "keyboard_mouse_and_touch",
        isRealTargetDevice: false,
        ...overrides,
      },
      runMilestones: calls,
    },
  };
}

describe("VerificationScheduler & Shared Milestone Contract", () => {
  it("routes controlled declarative edits to instant+simulation fast path and forces full integration for behavior_code or opaque_unknown", () => {
    const scheduler = new VerificationScheduler();
    const controlledContract = makeControlledModule().contract;
    const opaqueContract = {
      ...controlledContract,
      id: "game.escape-hatch",
      capabilityMode: "opaque_unknown" as const,
      conservativeReason: "Uses custom DOM/wall-clock escape hatch",
    };

    const fastPlan = scheduler.planTasks({
      impactScopes: ["declared_param", "object_prop"],
      moduleContracts: [controlledContract],
    });
    expect(fastPlan.routingMode).toBe("fast_controlled_replay");
    expect(fastPlan.simulationReplayTrusted).toBe(true);
    expect(fastPlan.requiresFullBrowserIntegration).toBe(false);
    expect(fastPlan.browserIntegrationDeferred).toBe(true);
    expect(fastPlan.tasks.map((t) => t.taskKind)).toEqual([
      "instant_schema_and_range",
      "simulation_bookmark_replay",
    ]);

    const codePlan = scheduler.planTasks({
      impactScopes: ["behavior_code"],
      moduleContracts: [controlledContract],
    });
    expect(codePlan.routingMode).toBe("full_integration");
    expect(codePlan.requiresFullBrowserIntegration).toBe(true);
    expect(codePlan.tasks.map((t) => t.taskKind)).toEqual([
      "instant_schema_and_range",
      "simulation_bookmark_replay",
      "full_browser_integration",
    ]);

    // Even a "declared_param" edit cannot skip full integration when ANY module is opaque_unknown!
    const opaquePlan = scheduler.planTasks({
      impactScopes: ["declared_param"],
      moduleContracts: [controlledContract, opaqueContract],
    });
    expect(opaquePlan.routingMode).toBe("conservative_full_integration");
    expect(opaquePlan.simulationReplayTrusted).toBe(false);
    expect(opaquePlan.requiresFullBrowserIntegration).toBe(true);
    expect(opaquePlan.tasks.map((t) => t.taskKind)).toEqual([
      "instant_schema_and_range",
      "full_browser_integration",
    ]);
  });

  it("shares identical 6-milestone assertion evaluation across RuntimeSession simulation and Playwright browser drivers", async () => {
    const mod = makeControlledModule();
    const doc: RuntimeGameDocument = { schemaVersion: 1, projectId: "proj-verify", seed: 42 };
    const session = createRuntimeSession({ projectSessionEpoch: 1 });
    session.load(doc, [mod]);

    const simDriver = createRuntimeSessionVerificationDriver({ session });
    const { driver: browserDriver, calls: browserCalls } = makeMockBrowserDriver(simDriver);
    const suite = makeSixMilestoneSuite();
    const scheduler = new VerificationScheduler();

    const contentIdentity = {
      documentHash: sha256Hex("doc-v1"),
      codeHash: sha256Hex("code-v1"),
      runtimePackVersion: "three-runtime@2.0.0",
      assetSetHash: sha256Hex("assets-v1"),
    };

    const result = await scheduler.executePlan({
      suite,
      contentIdentity,
      seed: 42,
      planInput: {
        impactScopes: ["behavior_code"],
        moduleContracts: [mod.contract],
      },
      simulationDriver: simDriver,
      browserDriver,
      instantChecker: () => ({ ok: true, hardDefects: [] }),
    });

    expect(result.passed).toBe(true);
    expect(browserCalls).toHaveBeenCalledTimes(1);
    expect(result.simulationEvidence?.milestoneResults.map((m) => m.milestone)).toEqual([...VERIFICATION_MILESTONE_KINDS]);
    expect(result.browserEvidence?.milestoneResults.map((m) => m.milestone)).toEqual([...VERIFICATION_MILESTONE_KINDS]);
    expect(result.simulationEvidence?.assertionResults.map((a) => [a.assertionId, a.passed])).toEqual(
      result.browserEvidence?.assertionResults.map((a) => [a.assertionId, a.passed]),
    );
    expect(verifyEvidenceIntegrity(result.simulationEvidence).valid).toBe(true);
    expect(verifyEvidenceIntegrity(result.browserEvidence).valid).toBe(true);
    // Live session state was not mutated by verification replay!
    expect(session.snapshot().tick).toBe(0);
  });

  it("invalidates content-addressed verification cache on ANY change across all 8 dimensions and rejects tampered records", async () => {
    const baseInput = {
      projectId: "proj-verify",
      documentHash: sha256Hex("doc-1"),
      codeHash: sha256Hex("code-1"),
      runtimePackVersion: "three@2.0.0",
      assetSetHash: sha256Hex("assets-1"),
      testVersion: "suite@1.0+sim@3.0",
      seed: 42,
      actionTraceHash: computeActionTraceHash({ schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 5, events: [] }),
      environmentProfile: {
        driverKind: "browser_playwright" as const,
        os: "darwin",
        browserVersion: "Chromium 135",
        deviceClass: "desktop_viewport_emulation" as const,
        viewport: "desktop" as const,
        renderMode: "hardware" as const,
        gpuRenderer: "ANGLE Metal",
        inputMode: "keyboard_mouse" as const,
        isRealTargetDevice: false,
      },
      taskScope: "full_integration" as const,
      milestones: ["first_impression", "core_action"] as const,
    };

    const baselineKey = computeVerificationCacheKey(baseInput).cacheKey;
    const variations = [
      { ...baseInput, documentHash: sha256Hex("doc-2") },
      { ...baseInput, codeHash: sha256Hex("code-2") },
      { ...baseInput, runtimePackVersion: "three@2.0.1" },
      { ...baseInput, assetSetHash: sha256Hex("assets-2") },
      { ...baseInput, testVersion: "suite@1.1+sim@3.0" },
      { ...baseInput, seed: 43 },
      {
        ...baseInput,
        actionTraceHash: computeActionTraceHash({
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 5,
          events: [{ tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "replay" }],
        }),
      },
      // Single viewport cannot collide with dual viewport!
      { ...baseInput, environmentProfile: { ...baseInput.environmentProfile, viewport: "desktop_and_mobile" as const } },
      // Desktop viewport emulation cannot collide with real target device!
      { ...baseInput, environmentProfile: { ...baseInput.environmentProfile, isRealTargetDevice: true, deviceClass: "ios_safari_min" as const } },
    ];
    for (const variant of variations) {
      expect(computeVerificationCacheKey(variant).cacheKey).not.toBe(baselineKey);
    }

    // Verify exact hit on identical inputs + miss on 1-dimension change + rejection of forged record
    const mod = makeControlledModule();
    const session = createRuntimeSession({ projectSessionEpoch: 1 });
    session.load({ schemaVersion: 1, projectId: "proj-verify", seed: 42 }, [mod]);
    const simDriver = createRuntimeSessionVerificationDriver({ session });
    const prepare = simDriver.prepareRun!.bind(simDriver);
    const simSpy = vi.fn();
    simDriver.prepareRun = (milestones) => {
      const run = prepare(milestones);
      return { ...run, async runMilestones(input) { simSpy(); return run.runMilestones(input); } };
    };
    const scheduler = new VerificationScheduler();
    const suite = makeSixMilestoneSuite();
    const contentIdentity = {
      documentHash: sha256Hex("doc-a"),
      codeHash: sha256Hex("code-a"),
      runtimePackVersion: "three@2.0.0",
      assetSetHash: sha256Hex("assets-a"),
    };

    const first = await scheduler.executePlan({
      suite,
      contentIdentity,
      seed: 42,
      planInput: { impactScopes: ["declared_param"], moduleContracts: [mod.contract] },
      simulationDriver: simDriver,
    });
    expect(first.cacheMisses).toBe(1);
    expect(first.cacheHits).toBe(0);
    expect(first.simulationEvidence?.reusedFromCache).toBe(false);

    const second = await scheduler.executePlan({
      suite,
      contentIdentity,
      seed: 42,
      planInput: { impactScopes: ["declared_param"], moduleContracts: [mod.contract] },
      simulationDriver: simDriver,
    });
    expect(second.cacheHits).toBe(1);
    expect(second.cacheMisses).toBe(0);
    expect(second.simulationEvidence?.reusedFromCache).toBe(true);
    expect(second.simulationEvidence?.reusedSourceEvidenceId).toBe(first.simulationEvidence?.evidenceId);
    expect(simSpy).toHaveBeenCalledTimes(1);

    // Changing documentHash invalidates cache
    const third = await scheduler.executePlan({
      suite,
      contentIdentity: { ...contentIdentity, documentHash: sha256Hex("doc-b") },
      seed: 42,
      planInput: { impactScopes: ["declared_param"], moduleContracts: [mod.contract] },
      simulationDriver: simDriver,
    });
    expect(third.cacheMisses).toBe(1);
    expect(simSpy).toHaveBeenCalledTimes(2);

    // Tampered evidence record fails integrity verification & is rejected by scheduler
    const forged = { ...structuredClone(first.simulationEvidence!), passed: false };
    expect(verifyEvidenceIntegrity(forged).valid).toBe(false);
    expect(scheduler.putVerifiedEvidence(forged)).toBe(false);
    expect(scheduler.getCacheStats().rejectedTampered).toBe(1);
  });

  it("blocks prototype pollution paths in shared assertion evaluator", () => {
    const result = evaluateSharedMilestoneAssertions(
      {
        milestone: "first_impression",
        label: "safe lookup",
        applicable: true,
        entityIds: [],
        requirementIds: [],
        actionTrace: { schemaVersion: 1, seed: 1, fixedDt: 1 / 60, totalTicks: 1, events: [] },
        assertions: [
          {
            assertionId: "safe-metric",
            milestone: "first_impression",
            label: "reads own metric only",
            metricPath: "metrics.toString",
            operator: "falsy",
            severity: "requirement",
          },
        ],
      },
      {
        driverKind: "simulation",
        milestone: "first_impression",
        tick: 1,
        elapsedSec: 0.016,
        metrics: { score: 5 },
        events: [],
      },
    );
    expect(result.status).toBe("failed");
    expect(result.assertionResults[0]?.actual).toBeUndefined();
  });

  it("binds real runs to assertion bytes and bookmark state, deduplicates concurrent work, and rejects rehashed evidence", async () => {
    const mod = makeControlledModule();
    const session = createRuntimeSession();
    session.load({ schemaVersion: 1, projectId: "proj-verify", seed: 42 }, [mod]);
    const scheduler = new VerificationScheduler();
    const input = {
      suite: makeSixMilestoneSuite(),
      contentIdentity: { documentHash: sha256Hex("doc"), codeHash: sha256Hex("code"), runtimePackVersion: "runtime", assetSetHash: sha256Hex("assets") },
      seed: 42,
      planInput: { impactScopes: ["declared_param"] as const, moduleContracts: [mod.contract] },
      simulationDriver: createRuntimeSessionVerificationDriver({ session }),
    };
    const [first, concurrent] = await Promise.all([scheduler.executePlan(input), scheduler.executePlan(input)]);
    expect(first.passed).toBe(true);
    expect(first.cacheMisses + concurrent.cacheMisses).toBe(1);
    expect(first.simulationEvidence?.evidenceId).toBe(concurrent.simulationEvidence?.evidenceId);

    const changedAssertions = structuredClone(input.suite);
    changedAssertions.milestones[0]!.assertions[0]!.expected = 999;
    const changed = await scheduler.executePlan({ ...input, suite: changedAssertions });
    expect(changed.cacheMisses).toBe(1);
    expect(changed.passed).toBe(false);
    expect(changed.simulationEvidence?.keyInput.testVersion).not.toBe(first.simulationEvidence?.keyInput.testVersion);

    session.input.startRecording(42, 1 / 60);
    session.step([{ tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "replay" }]);
    const beforeReplay = session.snapshot();
    const advanced = await scheduler.executePlan(input);
    expect(advanced.cacheMisses).toBe(1);
    expect(advanced.simulationEvidence?.keyInput.actionTraceHash).not.toBe(first.simulationEvidence?.keyInput.actionTraceHash);
    expect(session.snapshot()).toEqual(beforeReplay);
    expect(session.getBookmark("bm-custom-t1")).toBeUndefined();
    const recent = session.effects.recent();
    expect(recent.length).toBeGreaterThan(0);
    session.step();
    session.restore(beforeReplay);
    expect(session.effects.recent()).toEqual(recent);
    expect(session.input.stopRecording(session.getTick()).events).toEqual(beforeReplay.inputRecording?.events);

    const forged = structuredClone(first.simulationEvidence!);
    forged.createdAt = "2026-12-06T08:00:00.000Z";
    forged.evidenceDigest = computeEvidenceDigest(forged);
    expect(verifyEvidenceIntegrity(forged)).toMatchObject({ valid: false, reason: expect.stringContaining("trusted verifier") });
    expect(scheduler.putVerifiedEvidence(forged)).toBe(false);
  });

  it("requires browser integration for opaque and code edits and refuses missing or contradictory coverage", async () => {
    const mod = makeControlledModule();
    const session = createRuntimeSession();
    session.load({ schemaVersion: 1, projectId: "proj-verify", seed: 42 }, [mod]);
    const simulationDriver = createRuntimeSessionVerificationDriver({ session });
    const scheduler = new VerificationScheduler();
    const input = {
      suite: makeSixMilestoneSuite(),
      contentIdentity: { documentHash: sha256Hex("doc"), codeHash: sha256Hex("code"), runtimePackVersion: "runtime", assetSetHash: sha256Hex("assets") },
      seed: 42,
      planInput: { impactScopes: ["behavior_code"] as const, moduleContracts: [mod.contract] },
      simulationDriver,
    };
    const missing = await scheduler.executePlan(input);
    expect(missing.passed).toBe(false);
    expect(missing.missingCoverage).toContain("missing_browser_integration_driver");
    const opaque = await scheduler.executePlan({ ...input, planInput: {
      impactScopes: ["declared_param"], moduleContracts: [{ ...mod.contract, capabilityMode: "opaque_unknown" }],
    } });
    expect(opaque.passed).toBe(false);
    expect(opaque.simulationEvidence).toBeNull();
    await expect(scheduler.executePlan({ ...input, browserDriver: simulationDriver })).rejects.toThrow(/requires a Playwright or Electron/);
    const browserDriver = makeMockBrowserDriver(simulationDriver).driver;
    const incomplete = await scheduler.executePlan({ ...input, browserDriver, suite: { ...input.suite, milestones: input.suite.milestones.slice(0, 1) } });
    expect(incomplete.passed).toBe(false);
    expect(incomplete.missingCoverage).toContain("missing_milestone:restart_continue");
    const invalidPreflight = await scheduler.executePlan({ ...input, browserDriver, instantChecker: () => ({ ok: true, hardDefects: ["corrupt"] }) });
    expect(invalidPreflight.passed).toBe(false);
    expect(invalidPreflight.allEvidence).toEqual([]);
  });
});
