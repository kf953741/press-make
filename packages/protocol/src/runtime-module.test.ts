import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BehaviorModuleContractSchema,
  DeclaredParameterSpecSchema,
  FeelDiagnosticsSnapshotSchema,
  InputActionMapSchema,
  InputActionTraceSchema,
  ModuleMigrationRestartRequiredSchema,
  ReplayBookmarkSchema,
  RuntimeGameDocumentSchema,
  classifyModuleVerificationPolicy,
  isMigrationRestartRequired,
  resolveSessionVerificationPolicy,
} from "./runtime-module.js";

describe("ADR-003 RuntimeModule / BehaviorModule protocol contracts", () => {
  it("validates controlled BehaviorModuleContract with declared parameters, editableProps, and capabilities", () => {
    const contract = BehaviorModuleContractSchema.parse({
      id: "motion-core",
      version: "1.2.0",
      stateSchemaVersion: 2,
      capabilityMode: "controlled",
      declaredCapabilities: ["simulation.fixed_step", "input.buffered_actions", "feel.diagnostics"],
      declaredEditableProps: [
        {
          key: "color",
          label: "主色",
          group: "material",
          type: "color",
          applyPolicy: "live",
        },
      ],
      declaredParameters: [
        {
          key: "turnAuthority",
          label: "转向灵敏度",
          ownerComponent: "motion-core",
          type: "number",
          unit: "x",
          min: 0.5,
          max: 2.0,
          step: 0.05,
          defaultValue: 1.0,
          applyPolicy: "live",
          dependencyDomains: ["simulation", "camera"],
          impactScope: "declared_param",
        },
        {
          key: "gridRows",
          label: "棋盘行数",
          ownerComponent: "motion-core",
          type: "number",
          unit: "rows",
          min: 3,
          max: 8,
          step: 1,
          defaultValue: 4,
          applyPolicy: "next_restart",
          dependencyDomains: ["simulation", "scene"],
          impactScope: "declared_param",
        },
      ],
    });

    const policy = classifyModuleVerificationPolicy(contract);
    expect(policy.capabilityMode).toBe("controlled");
    expect(policy.allowHotSwap).toBe(true);
    expect(policy.allowIncrementalValidation).toBe(true);
    expect(policy.allowDeterministicReplay).toBe(true);
    expect(policy.requiresFullValidation).toBe(false);
    expect(policy.restartPolicy).toBe("tick_boundary_migrate");
    expect(policy.verificationCoverage).toBe("controlled_deterministic");
  });

  it("forces opaque_unknown escape hatch into conservative restart and full validation, never masquerading as controlled", () => {
    const controlled = BehaviorModuleContractSchema.parse({
      id: "safe-camera",
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["camera.follow"],
    });
    const opaque = BehaviorModuleContractSchema.parse({
      id: "legacy-freeform-script",
      version: "0.1.0",
      stateSchemaVersion: 1,
      capabilityMode: "opaque_unknown",
      declaredCapabilities: ["custom.arbitrary_dom_and_three"],
      unsupportedCapabilities: ["hot_swap", "deterministic_replay"],
      conservativeReason: "Direct imperative script mutating scene globals outside fixed step.",
    });

    const single = classifyModuleVerificationPolicy(opaque);
    expect(single.capabilityMode).toBe("opaque_unknown");
    expect(single.allowHotSwap).toBe(false);
    expect(single.allowIncrementalValidation).toBe(false);
    expect(single.allowDeterministicReplay).toBe(false);
    expect(single.requiresFullValidation).toBe(true);
    expect(single.restartPolicy).toBe("conservative_restart");
    expect(single.verificationCoverage).toBe("conservative_opaque_unknown");
    expect(single.opaqueModuleIds).toEqual(["legacy-freeform-script"]);

    // Aggregate session policy MUST fail closed whenever ANY module is opaque_unknown.
    const aggregate = resolveSessionVerificationPolicy([controlled, opaque]);
    expect(aggregate.capabilityMode).toBe("opaque_unknown");
    expect(aggregate.allowHotSwap).toBe(false);
    expect(aggregate.requiresFullValidation).toBe(true);
    expect(aggregate.opaqueModuleIds).toEqual(["legacy-freeform-script"]);
  });

  it("rejects duplicate parameter keys, prototype-polluting keys, and out-of-range defaults", () => {
    expect(() =>
      DeclaredParameterSpecSchema.parse({
        key: "__proto__",
        label: "Bad",
        ownerComponent: "bad",
        type: "number",
        defaultValue: 1,
        dependencyDomains: ["simulation"],
      }),
    ).toThrow(/Forbidden parameter key/);

    expect(() =>
      DeclaredParameterSpecSchema.parse({
        key: "damping",
        label: "阻尼",
        ownerComponent: "camera",
        type: "number",
        min: 0.1,
        max: 1.0,
        defaultValue: 2.5,
        dependencyDomains: ["camera"],
      }),
    ).toThrow(/outside/);

    expect(() =>
      BehaviorModuleContractSchema.parse({
        id: "dup-module",
        version: "1.0.0",
        stateSchemaVersion: 1,
        capabilityMode: "controlled",
        declaredParameters: [
          {
            key: "speed",
            label: "A",
            ownerComponent: "a",
            type: "number",
            defaultValue: 1,
            dependencyDomains: ["simulation"],
          },
          {
            key: "speed",
            label: "B",
            ownerComponent: "b",
            type: "number",
            defaultValue: 2,
            dependencyDomains: ["simulation"],
          },
        ],
      }),
    ).toThrow(/Duplicate declared parameter key/);
  });

  it("validates InputActionMap, InputActionTrace, ReplayBookmark, migration restart_required, and RuntimeGameDocument", () => {
    const actionMap = InputActionMapSchema.parse({
      schemaVersion: 1,
      actions: [
        {
          actionId: "primary_action",
          label: "主动作",
          kind: "trigger",
          bufferTicks: 6,
          bindings: {
            keyboard: ["Space", "Enter"],
            touch: ["action-primary"],
            gamepad: ["ButtonSouth"],
          },
        },
        {
          actionId: "steer_axis",
          label: "方向轴",
          kind: "axis",
          bindings: {
            keyboard: ["ArrowLeft", "ArrowRight"],
            touch: ["steer-left", "steer-right"],
            gamepad: ["AxisLeftX"],
          },
        },
      ],
    });
    expect(actionMap.actions).toHaveLength(2);

    expect(() =>
      InputActionMapSchema.parse({
        schemaVersion: 1,
        actions: [
          { actionId: "dup", label: "A", bindings: {} },
          { actionId: "dup", label: "B", bindings: {} },
        ],
      }),
    ).toThrow(/Duplicate semantic input actionId/);

    const trace = InputActionTraceSchema.parse({
      schemaVersion: 1,
      seed: 42,
      fixedDt: 1 / 60,
      totalTicks: 30,
      events: [
        { tick: 4, actionId: "primary_action", value: 1, pressed: true, sourceDevice: "keyboard" },
        { tick: 10, actionId: "steer_axis", value: -0.75, sourceDevice: "touch" },
      ],
    });
    expect(trace.events[0]?.actionId).toBe("primary_action");

    const bookmark = ReplayBookmarkSchema.parse({
      schemaVersion: 1,
      bookmarkId: "bm-core-1",
      label: "Core action entry",
      milestone: "core_action",
      seed: 42,
      rngState: 123456,
      tick: 120,
      elapsedSec: 2.0,
      documentRevision: 3,
      artRecipeId: "tactile-clockwork-diorama",
      paramValues: { damping: 0.6 },
      moduleSnapshots: {
        "puzzle-core": {
          moduleId: "puzzle-core",
          schemaVersion: 1,
          tick: 120,
          data: { solved: false, stepCount: 3 },
        },
      },
    });
    expect(bookmark.milestone).toBe("core_action");

    const restartRequired = ModuleMigrationRestartRequiredSchema.parse({
      kind: "restart_required",
      reason: "Incompatible graph topology change from v1 to v3",
    });
    expect(isMigrationRestartRequired(restartRequired)).toBe(true);
    expect(isMigrationRestartRequired({ solved: true })).toBe(false);

    const doc = RuntimeGameDocumentSchema.parse({
      schemaVersion: 1,
      projectId: "pm-phase2-test",
      seed: 77,
      artRecipeId: "sunlit-craft-ceramic",
      inputActions: actionMap,
      bookmarks: [bookmark],
    });
    expect(doc.fixedDt).toBeCloseTo(1 / 60, 6);

    const diag = FeelDiagnosticsSnapshotSchema.parse({
      tick: 120,
      elapsedSec: 2.0,
      capabilityMode: "controlled",
      verificationCoverage: "controlled_deterministic",
      inputToEventLatencyTicks: { samples: 4, mean: 1.5, max: 3 },
      mispressCount: 1,
      bufferedInputHits: 2,
      eventCounts: { action_confirmed: 4 },
      moduleMetrics: { "puzzle-core": { solved: false, recoveryCount: 1 } },
    });
    expect(diag.bufferedInputHits).toBe(2);
  });

  it("remains 100% browser-safe (zero node:* imports) and free of genre-specific leakage", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "runtime-module.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/\b(kart|coastal|ringsPassed|hull|boostCharge|oceanSkiff|fleet)\b/i);
  });
});
