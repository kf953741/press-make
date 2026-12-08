import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OPERATION_REGISTRY,
  LEGACY_SURFACE_RETIREMENT_POLICY,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  OperationRegistry,
  QUARANTINED_LEGACY_TOOL_NAMES,
  assertNoNewLegacyDualWrite,
  buildUnifiedHostTools,
  createDefaultOperationRegistry,
  inspectToolSurfaceResolution,
  isQuarantinedLegacyToolName,
  resolveQuarantinedLegacyAlias,
  type UnifiedHostToolContext,
} from "./index.js";

describe("OperationRegistry & Legacy Compat Quarantine (ADR-006)", () => {
  it("registers all canonical operations once with permission, impactScope, idempotency, and longRunning metadata", () => {
    const all = DEFAULT_OPERATION_REGISTRY.listAll();
    expect(all).toHaveLength(32);
    expect(QUARANTINED_LEGACY_TOOL_NAMES).toHaveLength(30);
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.generate_ui_skin")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "generate_ui_skin",
      permission: "external_media",
      engineConstraint: "all",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.generate_ui_skin")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.create_vfx_recipe")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "create_vfx_recipe",
      permission: "workspace_write",
      engineConstraint: "three-3d",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.create_vfx_recipe")?.legacyAlias).toBeUndefined();

    // Every frozen legacy tool maps 1-to-1 to a registered canonical operation!
    for (const legacyName of QUARANTINED_LEGACY_TOOL_NAMES) {
      expect(isQuarantinedLegacyToolName(legacyName)).toBe(true);
      const q = resolveQuarantinedLegacyAlias(legacyName);
      expect(q).not.toBeNull();
      expect(q!.deprecated).toBe(true);
      const op = DEFAULT_OPERATION_REGISTRY.get(q!.canonicalOperationId);
      expect(op).toBeDefined();
      expect(op!.unifiedTool).toBe(q!.tool);
      expect(op!.action).toBe(q!.action);
    }

    // Spot check impactScope & permission boundaries
    expect(DEFAULT_OPERATION_REGISTRY.get("tuning.update")).toMatchObject({
      permission: "workspace_write",
      impactScope: "declared_param",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("context.stage_context")).toMatchObject({
      permission: "read_only",
      impactScope: "read_only",
      readOnly: true,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("verify.playtest_candidate")).toMatchObject({
      permission: "verification",
      impactScope: "verification",
      longRunning: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("godot.run_headless")).toMatchObject({
      permission: "engine_plugin",
      engineConstraint: "godot-4",
      longRunning: true,
    });
  });

  it("quarantines PRESSMAKE_TOOL_SURFACE=legacy and strictly forbids new business operations from dual-writing legacy aliases", () => {
    expect(LEGACY_SURFACE_RETIREMENT_POLICY.status).toBe("quarantined_deprecated");
    expect(LEGACY_SURFACE_RETIREMENT_POLICY.forbidNewBusinessDualWrite).toBe(true);
    expect(Object.isFrozen(LEGACY_TO_UNIFIED_TOOL_MAP)).toBe(true);

    // Attempting to mutate the frozen legacy map throws in strict mode
    expect(() => {
      (LEGACY_TO_UNIFIED_TOOL_MAP as Record<string, unknown>).pressmake_new_legacy = { tool: "pressmake_context" };
    }).toThrow();

    // assertNoNewLegacyDualWrite & OperationRegistry.register() reject new legacy tool aliases!
    expect(() => assertNoNewLegacyDualWrite("context.new_feature", "pressmake_new_feature_legacy")).toThrow(
      /ADR-006 violation/,
    );
    expect(() => assertNoNewLegacyDualWrite("context.new_feature", "pressmake_get_stage_context")).toThrow(
      /ADR-006 violation/,
    );

    const registry = createDefaultOperationRegistry();
    expect(() =>
      registry.register({
        operationId: "context.brand_new_op",
        unifiedTool: "pressmake_context",
        action: "brand_new_op",
        legacyAlias: "pressmake_brand_new_legacy",
        permission: "read_only",
        readOnly: true,
        allowedInModes: ["execute", "plan"],
        engineConstraint: "all",
        impactScope: "read_only",
        idempotent: true,
        longRunning: false,
        description: "Illegal dual-write attempt",
      }),
    ).toThrow(/ADR-006 violation/);

    // Registering a new canonical operation WITHOUT legacy dual-write succeeds cleanly!
    const customExec = vi.fn(async () => ({ ok: true, text: '{"status":"canonical-ok"}' }));
    registry.register({
      operationId: "context.brand_new_op",
      unifiedTool: "pressmake_context",
      action: "brand_new_op",
      permission: "read_only",
      readOnly: true,
      allowedInModes: ["execute", "plan"],
      engineConstraint: "all",
      impactScope: "read_only",
      idempotent: true,
      longRunning: false,
      description: "Canonical-only operation without legacy alias",
      executor: customExec,
    });
    expect(registry.get("context.brand_new_op")).toBeDefined();

    // Surface resolution audit flags legacy deprecation honestly
    const legacyAudit = inspectToolSurfaceResolution(undefined, { env: { PRESSMAKE_TOOL_SURFACE: "legacy" } });
    expect(legacyAudit.surface).toBe("legacy");
    expect(legacyAudit.isQuarantinedLegacy).toBe(true);
    expect(legacyAudit.deprecationNotice).toContain("quarantined");

    const unifiedAudit = inspectToolSurfaceResolution(undefined, { env: {} });
    expect(unifiedAudit.surface).toBe("unified");
    expect(unifiedAudit.isQuarantinedLegacy).toBe(false);
    expect(unifiedAudit.deprecationNotice).toBeUndefined();
  });

  it("enforces unified permission boundaries, engine constraints, and transport projections identically across Codex, MCP, Pi, and ACP", async () => {
    const availability = {
      mode: "execute" as const,
      engineId: "three-3d",
      callbacks: {
        playtestCandidate: async () => ({}),
        generateImage: async () => ({}),
      },
    };
    const specs = buildUnifiedHostTools(availability);

    const codexProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("codex", specs, availability);
    const mcpProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("mcp", specs, availability);
    const piProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("pi", specs, availability);
    const acpProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("acp", specs, availability);

    // Identical tool names, readOnly flags, longRunning flags, and canonical operationIds across all transports!
    const normalize = (list: typeof codexProjected) =>
      list.map(({ name, readOnly, longRunning, operationIds }) => ({ name, readOnly, longRunning, operationIds }));
    expect(normalize(codexProjected)).toEqual(normalize(mcpProjected));
    expect(normalize(codexProjected)).toEqual(normalize(piProjected));
    expect(normalize(codexProjected)).toEqual(normalize(acpProjected));

    // Shared transport call validation enforces Plan Mode read-only boundary identically
    const planSpecs = buildUnifiedHostTools({ mode: "plan", engineId: "three-3d", callbacks: {} });
    const assetPlanSpec = planSpecs.find((s) => s.name === "pressmake_asset")!;
    expect(
      DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetPlanSpec, "plan", { action: "library_search" }),
    ).toBeNull();
    expect(
      DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetPlanSpec, "plan", { action: "library_use" }),
    ).toContain("not permitted");

    // Direct executeOperation enforces text mode, plan mode, and godot engine constraints uniformly
    const dummyCtx = {
      workspaceDir: "/tmp/ws",
      ops: {} as UnifiedHostToolContext["ops"],
      mode: "plan" as const,
      engineId: "three-3d",
    } as UnifiedHostToolContext;
    const defaultExec = vi.fn(async () => ({ ok: true, text: "ran" }));

    const blockedPlan = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      dummyCtx,
      "pressmake_tuning",
      { patch: { speed: 10 } },
      defaultExec,
    );
    expect(blockedPlan.ok).toBe(false);
    expect(blockedPlan.permission).toBe("denied");
    expect(blockedPlan.operationId).toBe("tuning.update");
    expect(blockedPlan.impactScope).toBe("declared_param");
    expect(defaultExec).not.toHaveBeenCalled();

    const blockedGodot = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...dummyCtx, mode: "execute" },
      "pressmake_godot",
      { action: "status" },
      defaultExec,
    );
    expect(blockedGodot.ok).toBe(false);
    expect(blockedGodot.text).toContain("only available on godot-4 projects");

    // Both unified and quarantined legacy names execute identically through OperationRegistry
    const unifiedRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...dummyCtx, mode: "execute" },
      "pressmake_context",
      { action: "stage_context" },
      defaultExec,
    );
    expect(unifiedRes.ok).toBe(true);
    expect(unifiedRes.operationId).toBe("context.stage_context");
    expect(unifiedRes.viaQuarantinedLegacySurface).toBe(false);

    const legacyRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...dummyCtx, mode: "execute" },
      "pressmake_get_stage_context",
      {},
      defaultExec,
    );
    expect(legacyRes.ok).toBe(true);
    expect(legacyRes.operationId).toBe("context.stage_context");
    expect(legacyRes.viaQuarantinedLegacySurface).toBe(true);
    expect(defaultExec).toHaveBeenCalledTimes(2);
  });

  it("derives long-running tool classification directly from canonical operations", () => {
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_verify")).toBe(true);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_asset")).toBe(true);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_generate_3d_model")).toBe(true);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_context")).toBe(false);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_tuning")).toBe(false);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_plan")).toBe(false);
  });

  it("rejects duplicate canonical operationIds", () => {
    const reg = new OperationRegistry();
    const spec = {
      operationId: "custom.op",
      unifiedTool: "pressmake_context" as const,
      action: "custom_op",
      permission: "read_only" as const,
      readOnly: true,
      allowedInModes: ["execute", "plan"] as const,
      engineConstraint: "all" as const,
      impactScope: "read_only" as const,
      idempotent: true,
      longRunning: false,
      description: "Custom op",
    };
    reg.register(spec);
    expect(() => reg.register(spec)).toThrow(/Duplicate canonical operationId/);
    expect(() => DEFAULT_OPERATION_REGISTRY.register(spec)).toThrow(/sealed/);
    expect(() => reg.register({ ...spec, operationId: "context.stage_context" })).toThrow(/frozen compatibility binding/);
  });

  it("blocks unavailable callbacks and plan operations in execute mode before dispatch", async () => {
    const ctx = { mode: "execute" as const, engineId: "three-3d", workspaceDir: "/tmp/registry", ops: {} as UnifiedHostToolContext["ops"] };
    const exec = vi.fn(async () => ({ ok: true, text: "executed" }));
    const unavailable = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_generate_image", {}, exec);
    expect(unavailable).toMatchObject({ ok: false, permission: "denied", operationId: "asset.generate_image" });
    const plan = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_plan", { action: "ask_questionnaire" }, exec);
    expect(plan).toMatchObject({ ok: false, permission: "denied", operationId: "plan.ask_questionnaire" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("Round 3 Lane C: exposes desktop/mobile/mobile-landscape in playtest_candidate schema and instructs omitting viewports for final check", () => {
    const spec = DEFAULT_OPERATION_REGISTRY.get("verify.playtest_candidate");
    expect(spec?.unifiedActionDoc).toContain("omit `viewports`");
    const viewportsProp = (spec?.inputSchema?.properties as Record<string, { items?: { enum?: string[] } }> | undefined)?.viewports;
    expect(viewportsProp?.items?.enum).toEqual(["desktop", "mobile", "mobile-landscape"]);
  });
});
