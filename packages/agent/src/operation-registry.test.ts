import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  AUDIO_PRESETS,
  GLB_RUNTIME_PROFILES,
  INFLATE_3D_PRESETS,
  MediaOperationKindSchema,
  buildGenerate3dModelToolCallPayload,
  buildInflateImageTo3dToolCallPayload,
  formatAudioOrMediaEnumHint,
} from "@pressmake/protocol";
import {
  DEFAULT_OPERATION_REGISTRY,
  HostMcpBridge,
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
  validateHostMcpToolArguments,
  type UnifiedHostToolContext,
} from "./index.js";

describe("OperationRegistry & Legacy Compat Quarantine (ADR-006)", () => {
  it("registers all canonical operations once with permission, impactScope, idempotency, and longRunning metadata", () => {
    const all = DEFAULT_OPERATION_REGISTRY.listAll();
    expect(all).toHaveLength(35);
    expect(QUARANTINED_LEGACY_TOOL_NAMES).toHaveLength(30);
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.search_pbr_materials")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "search_pbr_materials",
      permission: "read_only",
      engineConstraint: "all",
      readOnly: true,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.search_pbr_materials")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.fetch_pbr_material")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "fetch_pbr_material",
      permission: "workspace_write",
      engineConstraint: "all",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.fetch_pbr_material")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.inflate_image_to_3d")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "inflate_image_to_3d",
      permission: "workspace_write",
      engineConstraint: "all",
      readOnly: false,
      idempotent: true,
      longRunning: false,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.inflate_image_to_3d")?.legacyAlias).toBeUndefined();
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

  describe("Lane E: field-scoped minimal schema examples on validation failures (zero relaxation, zero user-data echo)", () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      while (tempDirs.length > 0) {
        await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
      }
    });

    it("rejects stylePreset on generate_3d_model across unified and legacy surfaces, preserves topology, and emits schema-valid examples without echoing user values", () => {
      const availability = {
        mode: "execute" as const,
        engineId: "three-3d",
        callbacks: {
          generateModel3d: async () => ({}),
          resumeMediaOperation: async () => ({}),
          generateSfx: async () => ({}),
          generateMusic: async () => ({}),
          generateTts: async () => ({}),
        },
      };
      const unifiedSpecs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(availability);
      const legacySpecs = DEFAULT_OPERATION_REGISTRY.buildLegacyToolSpecs(availability);
      const unifiedAssetSpec = unifiedSpecs.find((s) => s.name === "pressmake_asset")!;
      const legacyGen3dSpec = legacySpecs.find((s) => s.name === "pressmake_generate_3d_model")!;
      const unifiedAudioSpec = unifiedSpecs.find((s) => s.name === "pressmake_audio")!;
      const legacyAudioSpec = legacySpecs.find((s) => s.name === "pressmake_generate_audio")!;

      const secretPrompt = "TOP_SECRET_USER_PROMPT_VALUE_98765";
      const secretStyle = "TOP_SECRET_STYLE_VALUE_43210";

      // 1. Unified generate_3d_model with stylePreset -> rejected, explains stylePreset belongs to process_3d_actor, includes unified minimal valid call
      const unifiedErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "generate_3d_model",
        prompt: secretPrompt,
        outputPath: "art-source/car.glb",
        waitSeconds: 0,
        stylePreset: secretStyle,
      });
      expect(unifiedErr).not.toBeNull();
      expect(unifiedErr).toContain("/stylePreset");
      expect(unifiedErr).toContain("process_3d_actor");
      expect(unifiedErr).toContain("articulated-vehicle");
      expect(unifiedErr).toContain('"action":"generate_3d_model"');
      expect(unifiedErr).toContain('"waitSeconds":0');
      expect(unifiedErr).not.toContain(secretPrompt);
      expect(unifiedErr).not.toContain(secretStyle);

      // The minimal valid unified payload itself passes strict validation
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          unifiedAssetSpec,
          "execute",
          buildGenerate3dModelToolCallPayload("unified"),
        ),
      ).toBeNull();
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          unifiedAssetSpec,
          "execute",
          buildGenerate3dModelToolCallPayload("unified", { articulatedVehicle: true }),
        ),
      ).toBeNull();

      // 2. Legacy pressmake_generate_3d_model with stylePreset -> rejected with legacy topology (no outer action key)
      const legacyErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(legacyGen3dSpec, "execute", {
        prompt: secretPrompt,
        outputPath: "art-source/car.glb",
        waitSeconds: 0,
        stylePreset: secretStyle,
      });
      expect(legacyErr).not.toBeNull();
      expect(legacyErr).toContain("/stylePreset");
      expect(legacyErr).toContain("process_3d_actor");
      expect(legacyErr).not.toContain('"action":"generate_3d_model"');
      expect(legacyErr).toContain('"outputPath":"art-source/player-car.glb"');
      expect(legacyErr).not.toContain(secretPrompt);
      expect(legacyErr).not.toContain(secretStyle);

      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          legacyGen3dSpec,
          "execute",
          buildGenerate3dModelToolCallPayload("legacy"),
        ),
      ).toBeNull();

      // 3. Invalid assetProfile enum -> reports allowed GLB_RUNTIME_PROFILES without echoing user value
      const badProfileErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "generate_3d_model",
        prompt: secretPrompt,
        outputPath: "art-source/car.glb",
        assetProfile: "SECRET_BAD_PROFILE",
      });
      expect(badProfileErr).not.toBeNull();
      expect(badProfileErr).toContain("/assetProfile");
      for (const profile of GLB_RUNTIME_PROFILES) {
        expect(badProfileErr).toContain(profile);
      }
      expect(badProfileErr).not.toContain("SECRET_BAD_PROFILE");
      expect(badProfileErr).not.toContain(secretPrompt);

      // 4. Audio preset & unknown key rejections on pressmake_audio (unknown fields must NOT be swallowed)
      const badAudioPresetErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAudioSpec, "execute", {
        action: "procedural",
        preset: "SECRET_FAKE_PRESET",
        outputPath: "assets/audio/boost.wav",
      });
      expect(badAudioPresetErr).not.toBeNull();
      expect(badAudioPresetErr).toContain("Unknown audio preset");
      expect(badAudioPresetErr).toContain("/preset");
      for (const preset of AUDIO_PRESETS) {
        expect(badAudioPresetErr).toContain(preset);
      }
      expect(badAudioPresetErr).not.toContain("SECRET_FAKE_PRESET");

      const unknownAudioKeyErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAudioSpec, "execute", {
        action: "sfx",
        prompt: secretPrompt,
        outputPath: "assets/audio/boost.mp3",
        kind: "sfx",
      });
      expect(unknownAudioKeyErr).not.toBeNull();
      expect(unknownAudioKeyErr).toContain("Unsupported parameter(s)");
      expect(unknownAudioKeyErr).toContain("/kind");
      expect(unknownAudioKeyErr).toContain('kind:"audio"');
      expect(unknownAudioKeyErr).not.toContain(secretPrompt);

      // Legacy audio missing required outputPath includes legacy example without action
      const legacyAudioMissing = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(legacyAudioSpec, "execute", {
        preset: "powerup",
      });
      expect(legacyAudioMissing).not.toBeNull();
      expect(legacyAudioMissing).toContain("/outputPath");
      expect(legacyAudioMissing).not.toContain('"action":"procedural"');

      // 5. resume_media invalid kind lists real MediaOperationKindSchema options without echoing user value
      const badResumeKind = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "resume_media",
        operationId: "op_secret_123",
        kind: "SECRET_BAD_KIND",
        outputPath: "art-source/car.glb",
      });
      expect(badResumeKind).not.toBeNull();
      expect(badResumeKind).toContain("/kind");
      for (const kind of MediaOperationKindSchema.options) {
        expect(badResumeKind).toContain(kind);
      }
      expect(badResumeKind).not.toContain("SECRET_BAD_KIND");
      expect(badResumeKind).not.toContain("op_secret_123");

      const keySecret = "SECRET_HIDDEN_IN_A_PARAM_KEY";
      const invalidNumber = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        ...buildGenerate3dModelToolCallPayload("unified"),
        waitSeconds: secretPrompt,
      });
      expect(invalidNumber).toContain("/waitSeconds");
      expect(invalidNumber).toContain("number");
      expect(invalidNumber).not.toContain(secretPrompt);

      const invalidKey = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        ...buildGenerate3dModelToolCallPayload("unified"), [keySecret]: secretPrompt,
      });
      expect(invalidKey).toContain("Unsupported parameter(s)");
      expect(invalidKey).not.toContain(keySecret);
      expect(invalidKey).not.toContain(secretPrompt);

      for (const [operation, alias] of [
        ["audio.procedural", "pressmake_generate_audio"],
        ["audio.sfx", "pressmake_generate_sfx"],
        ["audio.music", "pressmake_generate_music"],
        ["audio.tts", "pressmake_generate_tts"],
        ["asset.resume_media", "pressmake_resume_media_operation"],
        ["asset.library_search", "pressmake_library_search"],
      ] as const) {
        for (const surface of ["unified", "legacy"] as const) {
          const hint = formatAudioOrMediaEnumHint({ operation, surface });
          const args = JSON.parse(hint.slice(hint.indexOf("{")));
          const spec = surface === "legacy" ? legacySpecs.find((entry) => entry.name === alias)!
            : operation.startsWith("audio.") ? unifiedAudioSpec : unifiedAssetSpec;
          expect(DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(spec, "execute", args), hint).toBeNull();
        }
      }

      // 6. inflate_image_to_3d strict validation & schema-locked minimal valid call examples
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          unifiedAssetSpec,
          "execute",
          buildInflateImageTo3dToolCallPayload("unified"),
        ),
      ).toBeNull();

      const badInflatePreset = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "inflate_image_to_3d",
        inputPath: "assets/props/SECRET_IMG.png",
        outputPath: "assets/models/sign.glb",
        preset: "SECRET_BAD_INFLATE_PRESET",
      });
      expect(badInflatePreset).not.toBeNull();
      expect(badInflatePreset).toContain("/preset");
      expect(badInflatePreset).toContain('"action":"inflate_image_to_3d"');
      for (const preset of INFLATE_3D_PRESETS) {
        expect(badInflatePreset).toContain(preset);
      }
      expect(badInflatePreset).not.toContain("SECRET_BAD_INFLATE_PRESET");
      expect(badInflatePreset).not.toContain("SECRET_IMG");

      const badInflateDims = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "inflate_image_to_3d",
        inputPath: "assets/props/sign.png",
        outputPath: "assets/models/sign.glb",
        widthMeters: 1.5,
        heightMeters: 1.0,
      });
      expect(badInflateDims).not.toBeNull();
      expect(badInflateDims).toContain("/widthMeters");
      expect(badInflateDims).toContain('"action":"inflate_image_to_3d"');

      const badInflatePath = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "inflate_image_to_3d",
        inputPath: "assets/props/sign.png",
        outputPath: "src/SECRET_OUTSIDE.glb",
      });
      expect(badInflatePath).not.toBeNull();
      expect(badInflatePath).toContain("/outputPath");
      expect(badInflatePath).toContain("assets/models/");
      expect(badInflatePath).not.toContain("SECRET_OUTSIDE");

      // 7. validateHostMcpToolArguments delegates through the exact same strict transport boundary
      expect(
        validateHostMcpToolArguments(unifiedAssetSpec, {
          action: "generate_3d_model",
          prompt: secretPrompt,
          outputPath: "art-source/car.glb",
          stylePreset: secretStyle,
        }, "execute"),
      ).toBe(unifiedErr);
    });

    it("returns field-scoped minimal schema examples over real HostMcpBridge HTTP tools/call on both unified and legacy surfaces", async () => {
      const ws = await mkdtemp(path.join(os.tmpdir(), "pm-mcp-schema-hints-"));
      tempDirs.push(ws);
      const ops = createRestrictedWorkspaceOps(ws);
      const callbacks = {
        generateModel3d: vi.fn(async () => ({
          outcome: "pending" as const,
          operationId: "op-3d",
          provider: "test",
          model: "m3d",
        })),
        generateSfx: vi.fn(async () => ({
          outcome: "pending" as const,
          operationId: "op-sfx",
          provider: "test",
          model: "sfx",
        })),
      };

      const unifiedBridge = await HostMcpBridge.start({
        workspaceDir: ws,
        ops,
        mode: "execute",
        engineId: "three-3d",
        toolSurface: "unified",
        callbacks,
        writeConfigFile: false,
      });
      const legacyBridge = await HostMcpBridge.start({
        workspaceDir: ws,
        ops,
        mode: "execute",
        engineId: "three-3d",
        toolSurface: "legacy",
        callbacks,
        writeConfigFile: false,
      });

      const callMcp = async (bridge: HostMcpBridge, name: string, args: Record<string, unknown>) => {
        const res = await fetch(bridge.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bridge.authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      };

      try {
        const secretPrompt = "SENSITIVE_MCP_PROMPT_XYZ";
        const uRes = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "generate_3d_model",
          prompt: secretPrompt,
          outputPath: "art-source/car.glb",
          stylePreset: "pbr",
        });
        expect(uRes.result.isError).toBe(true);
        const uText = uRes.result.content[0]?.text ?? "";
        expect(uText).toContain("/stylePreset");
        expect(uText).toContain("process_3d_actor");
        expect(uText).toContain('"action":"generate_3d_model"');
        expect(uText).not.toContain(secretPrompt);
        expect(uText).not.toContain(unifiedBridge.authToken);

        const lRes = await callMcp(legacyBridge, "pressmake_generate_3d_model", {
          prompt: secretPrompt,
          outputPath: "art-source/car.glb",
          stylePreset: "pbr",
        });
        expect(lRes.result.isError).toBe(true);
        const lText = lRes.result.content[0]?.text ?? "";
        expect(lText).toContain("/stylePreset");
        expect(lText).toContain("process_3d_actor");
        expect(lText).not.toContain('"action":"generate_3d_model"');
        expect(lText).not.toContain(secretPrompt);

        // Neither invalid call ever reached the external media callback
        expect(callbacks.generateModel3d).not.toHaveBeenCalled();

        // Unsupported action does NOT echo raw user action data
        const badAction = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "SECRET_UNSUPPORTED_ACTION",
        });
        expect(badAction.result.isError).toBe(true);
        expect(badAction.result.content[0]?.text).toContain("not permitted");
        expect(badAction.result.content[0]?.text).not.toContain("SECRET_UNSUPPORTED_ACTION");

        // ambientCG PBR actions return schema-locked minimal examples on invalid params over MCP
        const badPbrSearch = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "search_pbr_materials",
          type: "invalid_kind",
          limit: 99,
        });
        expect(badPbrSearch.result.isError).toBe(true);
        const badPbrSearchText = badPbrSearch.result.content[0]?.text ?? "";
        expect(badPbrSearchText).toContain('"action":"search_pbr_materials"');
        expect(badPbrSearchText).toContain("material|hdri|decal|terrain");
        expect(badPbrSearchText).not.toContain("invalid_kind");

        const badPbrFetch = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "fetch_pbr_material",
          assetId: "Asphalt033",
          resolution: "8K",
        });
        expect(badPbrFetch.result.isError).toBe(true);
        const badPbrFetchText = badPbrFetch.result.content[0]?.text ?? "";
        expect(badPbrFetchText).toContain('"action":"fetch_pbr_material"');
        expect(badPbrFetchText).toContain("1K|2K");
        expect(badPbrFetchText).not.toContain("8K");

        const missingPbrAssetId = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "fetch_pbr_material",
          resolution: "1K",
        });
        expect(missingPbrAssetId.result.isError).toBe(true);
        expect(missingPbrAssetId.result.content[0]?.text ?? "").toContain('"assetId":"Asphalt033"');
      } finally {
        await unifiedBridge.close();
        await legacyBridge.close();
      }
    });

    it("merges shared unified tool properties without swallowing constraints or descriptions and accepts limit on library_search", () => {
      const unifiedSpecs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs({
        mode: "execute",
        engineId: "three-3d",
        callbacks: {
          generateImage: async () => ({}),
          generateSfx: async () => ({}),
          generateMusic: async () => ({}),
          generateTts: async () => ({}),
          generateModel3d: async () => ({}),
          resumeMediaOperation: async () => ({}),
        },
      });

      const audioSpec = unifiedSpecs.find((s) => s.name === "pressmake_audio")!;
      const audioProps = audioSpec.inputSchema.properties as Record<string, Record<string, unknown>>;
      // durationSec merges procedural + sfx (0.5–30s) + music (3–180s) without falsely imposing hard bounds on procedural
      expect(audioProps.durationSec?.type).toBe("number");
      expect(audioProps.durationSec?.minimum).toBeUndefined();
      expect(audioProps.durationSec?.maximum).toBeUndefined();
      expect(String(audioProps.durationSec?.description ?? "")).toContain("0.5–30");
      expect(String(audioProps.durationSec?.description ?? "")).toContain("3–180");

      // outputPath preserves .wav (procedural), .mp3/.wav (sfx/music/tts), and auto-alignment info
      const audioOutputDesc = String(audioProps.outputPath?.description ?? "");
      expect(audioOutputDesc).toContain("procedural");
      expect(audioOutputDesc).toContain(".wav");
      expect(audioOutputDesc).toContain(".mp3");
      expect(audioOutputDesc).toContain("auto-aligns");

      // Per-action validation still enforces sfx 0.5..30s strictly
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(audioSpec, "execute", {
          action: "sfx",
          prompt: "short click",
          outputPath: "assets/audio/click.mp3",
          durationSec: 0.45,
        }),
      ).toContain("/durationSec");

      const assetSpec = unifiedSpecs.find((s) => s.name === "pressmake_asset")!;
      const assetProps = assetSpec.inputSchema.properties as Record<string, Record<string, unknown>>;

      // limit envelope widens across library_search (1..50) and search_pbr_materials (1..20)
      expect(assetProps.limit?.type).toBe("integer");
      expect(assetProps.limit?.minimum).toBe(1);
      expect(assetProps.limit?.maximum).toBe(50);
      expect(String(assetProps.limit?.description ?? "")).toContain("library_search");
      expect(String(assetProps.limit?.description ?? "")).toContain("search_pbr_materials");

      // library_search accepts limit 1..50 and rejects out-of-range
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetSpec, "execute", {
          action: "library_search",
          query: "car",
          limit: 10,
        }),
      ).toBeNull();
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetSpec, "execute", {
          action: "library_search",
          limit: 51,
        }),
      ).toContain("/limit");

      // maxTriangles widens across inflate_image_to_3d (min 12) and process_3d_actor (max 300000)
      expect(assetProps.maxTriangles?.minimum).toBeLessThanOrEqual(100);
      expect(assetProps.maxTriangles?.maximum).toBe(300000);
      expect(String(assetProps.maxTriangles?.description ?? "")).toContain("inflate_image_to_3d");
      expect(String(assetProps.maxTriangles?.description ?? "")).toContain("process_3d_actor");

      // kind unions enums and preserves both library_search and resume_media descriptions
      expect(assetProps.kind?.enum).toEqual(expect.arrayContaining(["all", "image", "audio", "model3d", "speech", "sfx", "music"]));
      expect(String(assetProps.kind?.description ?? "")).toContain("library_search");
      expect(String(assetProps.kind?.description ?? "")).toContain("resume_media");
    });
  });
});
