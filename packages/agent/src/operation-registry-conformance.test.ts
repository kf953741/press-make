import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  ExternalCliSnapshotSchema,
  PiSessionSnapshotSchema,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  AcpCodingSession,
  ClaudeCodeCodingSession,
  ClaudeHostMcpBridge,
  CodexCodingSession,
  DEFAULT_OPERATION_REGISTRY,
  HostMcpBridge,
  LEGACY_MIGRATION_COMPAT_BOUNDARIES,
  LEGACY_RETIREMENT_CHECKLIST,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  PiCodingSession,
  QUARANTINED_LEGACY_TOOL_NAMES,
  buildCodexDynamicToolSpecs,
  buildUnifiedHostTools,
  createUnifiedPiHostTools,
  executeUnifiedHostTool,
  extractPortableTranscript,
  formatTranscriptHandoffPrefix,
  translateLegacySessionToolCall,
  type UnifiedHostToolCallbacks,
  type UnifiedHostToolContext,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeAllCallbacks(): UnifiedHostToolCallbacks {
  return {
    godot: {
      probeStatus: vi.fn(async () => ({ available: true, version: "4.3.0" })),
      runHeadless: vi.fn(async () => ({ ok: true, frames: 30 })),
      exportWeb: vi.fn(async () => ({ ok: true })),
    },
    playtestCandidate: vi.fn(async () => ({
      ok: true,
      promotable: true,
      passedCount: 4,
      totalCount: 4,
      failedAssertions: [],
      consoleErrors: [],
      summary: "ok",
      screenshotDataUrls: [],
    })),
    playSession: vi.fn(async (args) => ({
      ok: true,
      action: args.action,
      sessionId: args.sessionId ?? "ps-1",
      viewport: args.viewport ?? "desktop",
      screenshotDataUrls: [],
    })),
    simulateGame: vi.fn(async () => ({
      ok: true,
      seedsRun: 2,
      bootPassRate: 1,
      startPassRate: 1,
      inputDivergenceRate: 1,
      meanScore: 10,
      minScore: 10,
      maxScore: 10,
      meanTicks: 30,
      perSeed: [],
      summary: "ok",
      durationMs: 10,
    })),
    generateImage: vi.fn(async () => ({
      bytesBase64: "",
      mediaType: "image/png" as const,
      provider: "test",
      model: "img",
    })),
    generateModel3d: vi.fn(async () => ({
      outcome: "pending" as const,
      operationId: "op-3d",
      provider: "test",
      model: "m3d",
    })),
    resumeMediaOperation: vi.fn(async (kind, operationId) => ({
      kind,
      operationId,
      result: { outcome: "pending" as const, provider: "test", model: "m" },
    })),
    generateSfx: vi.fn(async () => ({
      outcome: "pending" as const,
      operationId: "op-sfx",
      provider: "test",
      model: "sfx",
    })),
    generateMusic: vi.fn(async () => ({
      outcome: "pending" as const,
      operationId: "op-music",
      provider: "test",
      model: "music",
    })),
    generateTts: vi.fn(async () => ({
      bytesBase64: "",
      mediaType: "audio/wav" as const,
      sampleRate: 24000,
      durationSec: 0.1,
      provider: "test",
      model: "tts",
      voice: "Sadaltager",
      costUsd: 0,
    })),
    onQuestionnaire: vi.fn(),
    onPlanProposed: vi.fn(),
  };
}

describe("Canonical OperationRegistry Authoritative Schemas & Multi-Transport Conformance", () => {
  it("declares authoritative frozen inputSchema and resultSchema for ALL canonical operations", () => {
    const allOps = DEFAULT_OPERATION_REGISTRY.listAll();
    expect(allOps).toHaveLength(34);

    for (const op of allOps) {
      expect(op.inputSchema.type).toBe("object");
      expect(op.inputSchema.properties).toBeTypeOf("object");
      expect(Object.isFrozen(op.inputSchema)).toBe(true);
      expect(Object.isFrozen(op.inputSchema.properties)).toBe(true);

      expect(op.resultSchema.type).toBe("object");
      expect(op.resultSchema.required).toEqual(expect.arrayContaining(["ok", "text"]));
      expect(op.resultSchema.properties.ok).toMatchObject({ type: "boolean" });
      expect(op.resultSchema.properties.text).toMatchObject({ type: "string" });
      expect(Object.isFrozen(op.resultSchema)).toBe(true);

      for (const reqKey of op.inputSchema.required ?? []) {
        expect(Object.hasOwn(op.inputSchema.properties, reqKey), `${op.operationId} missing required prop ${reqKey}`).toBe(true);
      }

      // Result validator passes valid results and rejects malformed results
      expect(DEFAULT_OPERATION_REGISTRY.validateOperationResult(op.operationId, { ok: true, text: "done" }).valid).toBe(true);
      expect(DEFAULT_OPERATION_REGISTRY.validateOperationResult(op.operationId, { ok: "yes", text: "bad" }).valid).toBe(false);
      expect(DEFAULT_OPERATION_REGISTRY.validateOperationResult(op.operationId, { ok: true }).valid).toBe(false);
    }
  });

  it("maintains strict projection parity across Unified, Codex, MCP, Pi, ACP, and Quarantined Legacy surfaces", async () => {
    const callbacks = makeAllCallbacks();
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-reg-conformance-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/config.json"),
      JSON.stringify({
        schemaVersion: 1,
        specs: [{ key: "speed", label: "Speed", type: "number", min: 1, max: 20, step: 1, defaultValue: 8, category: "feel" }],
        values: { speed: 8 },
      }),
    );
    const ops = createRestrictedWorkspaceOps(ws);

    for (const scenario of [
      { mode: "execute" as const, engineId: "three-3d" },
      { mode: "execute" as const, engineId: "godot-4" },
      { mode: "plan" as const, engineId: "three-3d" },
      { mode: "plan" as const, engineId: "godot-4" },
    ]) {
      const ctx = { ...scenario, callbacks };
      const availableOpIds = DEFAULT_OPERATION_REGISTRY.listAvailable(ctx).map((o) => o.operationId).sort();

      const unifiedSpecs = buildUnifiedHostTools(ctx);
      const codexUnifiedSpecs = buildCodexDynamicToolSpecs({ ...ctx, toolSurface: "unified" });
      const legacySpecs = buildCodexDynamicToolSpecs({ ...ctx, toolSurface: "legacy" });
      const piUnified = createUnifiedPiHostTools({
        workspaceDir: ws,
        ops,
        ...ctx,
        toolSurface: "unified",
      });

      // Exact schema parity between buildUnifiedHostTools and buildCodexDynamicToolSpecs(unified)
      expect(codexUnifiedSpecs).toEqual(unifiedSpecs);
      expect(piUnified.map((t) => t.name)).toEqual(unifiedSpecs.map((s) => s.name));

      // Project across all 5 transports and confirm identical canonical operation coverage!
      const unifiedOpIds = DEFAULT_OPERATION_REGISTRY
        .projectTransportTools("unified", unifiedSpecs, ctx)
        .flatMap((d) => d.operationIds)
        .sort();
      const codexOpIds = DEFAULT_OPERATION_REGISTRY
        .projectTransportTools("codex", codexUnifiedSpecs, ctx)
        .flatMap((d) => d.operationIds)
        .sort();
      const mcpOpIds = DEFAULT_OPERATION_REGISTRY
        .projectTransportTools("mcp", unifiedSpecs, ctx)
        .flatMap((d) => d.operationIds)
        .sort();
      const acpOpIds = DEFAULT_OPERATION_REGISTRY
        .projectTransportTools("acp", unifiedSpecs, ctx)
        .flatMap((d) => d.operationIds)
        .sort();
      const legacyOpIds = DEFAULT_OPERATION_REGISTRY
        .projectTransportTools("unified", legacySpecs, ctx)
        .flatMap((d) => d.operationIds)
        .sort();

      const legacyExpectedOpIds = availableOpIds.filter((id) =>
        Boolean(DEFAULT_OPERATION_REGISTRY.get(id)?.legacyAlias),
      );
      expect(unifiedOpIds).toEqual(availableOpIds);
      expect(codexOpIds).toEqual(availableOpIds);
      expect(mcpOpIds).toEqual(availableOpIds);
      expect(acpOpIds).toEqual(availableOpIds);
      expect(legacyOpIds).toEqual(legacyExpectedOpIds);

      // Every property from each enabled operation's inputSchema is present in the projected unified tool!
      for (const op of DEFAULT_OPERATION_REGISTRY.listAvailable(ctx)) {
        const uSpec = unifiedSpecs.find((s) => s.name === op.unifiedTool)!;
        expect(uSpec).toBeDefined();
        const uProps = uSpec.inputSchema.properties as Record<string, unknown>;
        for (const propName of Object.keys(op.inputSchema.properties)) {
          expect(Object.hasOwn(uProps, propName), `${op.operationId} prop "${propName}" missing from ${uSpec.name}`).toBe(true);
        }
      }
    }

    // Real HostMcpBridge HTTP tools/list + tools/call conformance on unified surface
    const bridge = await HostMcpBridge.start({
      workspaceDir: ws,
      ops,
      mode: "execute",
      engineId: "three-3d",
      toolSurface: "unified",
      callbacks,
      writeConfigFile: false,
    });
    try {
      const listRes = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bridge.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
      };
      const expectedUnified = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs({
        mode: "execute",
        engineId: "three-3d",
        callbacks,
      });
      expect(listBody.result.tools.map((t) => t.name)).toEqual(expectedUnified.map((t) => t.name));

      const callRes = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bridge.authToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "pressmake_context", arguments: { action: "stage_context" } },
        }),
      });
      expect(callRes.status).toBe(200);
      const callBody = (await callRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(callBody.result.isError).not.toBe(true);
      expect(callBody.result.content[0]?.text).toContain('"speed": 8');
    } finally {
      await bridge.close();
    }
  });

  it("enforces the operation schema at dispatch and rejects malformed executor output", async () => {
    const ctx = {
      workspaceDir: "/tmp/schema-test", ops: {} as UnifiedHostToolContext["ops"],
      mode: "execute" as const, engineId: "three-3d", callbacks: makeAllCallbacks(),
    };
    const execute = vi.fn(async () => ({ ok: true, text: "executed" }));
    for (const [name, args] of [
      ["pressmake_asset", { action: "generate_image", prompt: "asset", outputPath: 12 }],
      ["pressmake_generate_image", { prompt: "asset", outputPath: 12 }],
    ] as const) {
      const result = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, name, args, execute);
      expect(result).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(result.text).toContain("outputPath");
    }
    expect(execute).not.toHaveBeenCalled();
    const malformed = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_context", {},
      async () => ({ ok: true, text: "bad image", images: [{ dataUrl: "data:invalid" }] } as unknown as Awaited<ReturnType<typeof execute>>));
    expect(malformed).toMatchObject({ ok: false, errorCode: "EXECUTION_ERROR" });
    expect(malformed.text).toContain("mediaType");
  });

  it("normalizes pre-aborted cancellation, mid-flight abort, and thrown executor errors consistently across all 30 operations", async () => {
    const callbacks = makeAllCallbacks();
    const baseCtx = {
      workspaceDir: "/tmp/cancel-test",
      ops: {} as UnifiedHostToolContext["ops"],
      engineId: "godot-4",
      callbacks,
    };

    // 1. Pre-aborted signal blocks execution BEFORE invoking executor for EVERY single operation!
    const preAborted = new AbortController();
    preAborted.abort(new Error("Turn cancelled by creator"));
    const neverCalled = vi.fn(async () => ({ ok: true, text: "should not run" }));

    for (const op of DEFAULT_OPERATION_REGISTRY.listAll()) {
      const mode = op.allowedInModes[0]!;
      const engineId = op.engineConstraint === "three-3d" ? "three-3d" : "godot-4";
      const args: Record<string, unknown> =
        op.unifiedTool === "pressmake_tuning"
          ? { patch: { speed: 10 } }
          : op.operationId === "verify.play_session"
            ? { action: "play_session", sessionAction: "open" }
            : { ...(op.action ? { action: op.action } : {}) };

      const res = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        { ...baseCtx, engineId, mode, signal: preAborted.signal } as UnifiedHostToolContext,
        op.unifiedTool,
        args,
        neverCalled,
      );
      expect(res.ok).toBe(false);
      expect(res.cancelled).toBe(true);
      expect(res.errorCode).toBe("ABORTED");
      expect(res.operationId).toBe(op.operationId);
      expect(DEFAULT_OPERATION_REGISTRY.validateOperationResult(op.operationId, res).valid).toBe(true);
    }
    expect(neverCalled).not.toHaveBeenCalled();

    // 2. Mid-flight AbortError & generic thrown errors are normalized cleanly
    const midFlight = new AbortController();
    const abortingExec = vi.fn(async (ctx: UnifiedHostToolContext) => {
      midFlight.abort(new Error("Mid-flight stop"));
      ctx.signal?.throwIfAborted();
      return { ok: true, text: "unreachable" };
    });
    const abortedRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...baseCtx, mode: "execute", signal: midFlight.signal } as UnifiedHostToolContext,
      "pressmake_context",
      { action: "stage_context" },
      abortingExec,
    );
    expect(abortedRes).toMatchObject({
      ok: false,
      cancelled: true,
      errorCode: "ABORTED",
      operationId: "context.stage_context",
    });

    const throwingExec = vi.fn(async () => {
      throw new Error("Unexpected disk I/O failure");
    });
    const errRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...baseCtx, mode: "execute" } as UnifiedHostToolContext,
      "pressmake_context",
      { action: "stage_context" },
      throwingExec,
    );
    expect(errRes).toMatchObject({
      ok: false,
      errorCode: "EXECUTION_ERROR",
      operationId: "context.stage_context",
      text: "Error: Unexpected disk I/O failure",
    });
    expect(errRes.cancelled).toBeUndefined();
  });

  it("migrates & recovers saved legacy session tool calls across all 30 frozen aliases with identical runtime output", async () => {
    expect(LEGACY_MIGRATION_COMPAT_BOUNDARIES.length).toBeGreaterThanOrEqual(4);
    expect(LEGACY_RETIREMENT_CHECKLIST.length).toBeGreaterThanOrEqual(5);
    expect(LEGACY_RETIREMENT_CHECKLIST.some((c) => c.id === "registry-single-source-schemas" && c.satisfied)).toBe(true);
    expect(LEGACY_RETIREMENT_CHECKLIST.some((c) => c.id === "transport-catalog-deduped" && c.satisfied)).toBe(true);

    // Every one of the 30 frozen legacy tool names migrates deterministically and resolves to the exact same canonical operation!
    expect(QUARANTINED_LEGACY_TOOL_NAMES).toHaveLength(30);
    for (const legacyName of QUARANTINED_LEGACY_TOOL_NAMES) {
      const sampleArgs: Record<string, unknown> =
        legacyName === "pressmake_play_session"
          ? { action: "open", viewport: "desktop" }
          : legacyName === "pressmake_update_tuning_config"
            ? { patch: { speed: 12 } }
            : { path: "assets/test.png" };

      const migrated = translateLegacySessionToolCall(legacyName, sampleArgs);
      expect(migrated).not.toBeNull();
      expect(migrated!.wasMigrated).toBe(true);
      expect(migrated!.canonicalOperationId).toBe(LEGACY_TO_UNIFIED_TOOL_MAP[legacyName]!.canonicalOperationId);

      const fromLegacy = DEFAULT_OPERATION_REGISTRY.resolveAnyInvocation(legacyName, sampleArgs);
      const fromMigrated = DEFAULT_OPERATION_REGISTRY.resolveAnyInvocation(
        migrated!.unifiedToolName,
        migrated!.unifiedArgs,
      );
      expect(fromLegacy?.operationId).toBe(fromMigrated?.operationId);
      expect(fromLegacy?.normalizedArgs).toEqual(fromMigrated?.normalizedArgs);
      expect(fromLegacy?.viaQuarantinedLegacySurface).toBe(true);
      expect(fromMigrated?.viaQuarantinedLegacySurface).toBe(false);
    }

    // Unknown tool names return null from migration helper
    expect(translateLegacySessionToolCall("pressmake_nonexistent", {})).toBeNull();

    // End-to-end execution parity: saved legacy call vs migrated unified call yield identical host results
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-legacy-migrate-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/config.json"),
      JSON.stringify({
        schemaVersion: 1,
        specs: [{ key: "speed", label: "Speed", type: "number", min: 1, max: 20, step: 1, defaultValue: 8, category: "feel" }],
        values: { speed: 8 },
      }),
    );
    const ops = createRestrictedWorkspaceOps(ws);
    const ctx: UnifiedHostToolContext = {
      workspaceDir: ws,
      ops,
      mode: "execute",
      engineId: "three-3d",
    };

    const legacyTuning = await executeUnifiedHostTool(ctx, "pressmake_update_tuning_config", { patch: { speed: 11 } });
    const migratedCall = translateLegacySessionToolCall("pressmake_update_tuning_config", { patch: { speed: 14 } })!;
    const migratedTuning = await executeUnifiedHostTool(ctx, migratedCall.unifiedToolName, migratedCall.unifiedArgs);
    expect(legacyTuning.ok).toBe(true);
    expect(migratedTuning.ok).toBe(true);

    const legacyCtx = await executeUnifiedHostTool(ctx, "pressmake_get_stage_context", {});
    const migratedCtxCall = translateLegacySessionToolCall("pressmake_get_stage_context", {})!;
    const migratedCtx = await executeUnifiedHostTool(ctx, migratedCtxCall.unifiedToolName, migratedCtxCall.unifiedArgs);
    expect(legacyCtx).toEqual(migratedCtx);
    expect(migratedCtx.text).toContain('"speed": 14');
  });

  it("preserves canonical operation permissions, transcript continuity, and dispatch parity across Pi, Codex, Claude Code, and ACP restore/snapshot-transcript recovery", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-provider-restore-conformance-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/config.json"),
      JSON.stringify({
        schemaVersion: 1,
        specs: [{ key: "speed", label: "Speed", type: "number", min: 1, max: 30, step: 1, defaultValue: 10, category: "feel" }],
        values: { speed: 10 },
      }),
    );
    const ops = createRestrictedWorkspaceOps(ws);
    const callbacks = makeAllCallbacks();
    const nowIso = new Date().toISOString();

    // 1. Seed a real Pi SDK snapshot and restore across Pi -> Codex -> Claude Code -> ACP -> Pi
    const piSnap: SessionSnapshot = PiSessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "pi-sdk",
      provider: "openai",
      modelId: "gpt-4.1",
      headerJson: JSON.stringify({ type: "session", version: 3, id: "pi-sess-1", timestamp: nowIso, cwd: ws }),
      entriesJson: JSON.stringify([
        {
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: nowIso,
          message: { role: "user", content: "Raise top speed to 16 and keep mobile feel tight" },
        },
        {
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: nowIso,
          message: { role: "assistant", content: [{ type: "text", text: "Updated speed to 16 via canonical pressmake_edit." }] },
        },
      ]),
      activeLeafId: "m2",
      savedAt: nowIso,
    });

    const piSession = new PiCodingSession({ cwd: ws, provider: "openai", modelId: "gpt-4.1" });
    await piSession.restore(piSnap);
    const piExported = await piSession.exportSnapshot();
    expect(extractPortableTranscript(piExported).map((e) => e.text)).toEqual([
      "Raise top speed to 16 and keep mobile feel tight",
      "Updated speed to 16 via canonical pressmake_edit.",
    ]);

    const codexSession = new CodexCodingSession({});
    await codexSession.restore(piExported);
    const codexExported = await codexSession.exportSnapshot();
    expect(codexExported.adapterKind).toBe("codex-cli");
    expect(extractPortableTranscript(codexExported).map((e) => e.text)).toEqual(
      expect.arrayContaining([expect.stringContaining("Raise top speed to 16")]),
    );

    const claudeSession = new ClaudeCodeCodingSession({});
    await claudeSession.restore(codexExported);
    const claudeExported = await claudeSession.exportSnapshot();
    expect(claudeExported.adapterKind).toBe("claude-code");
    expect(extractPortableTranscript(claudeExported).map((e) => e.text)).toEqual(
      expect.arrayContaining([expect.stringContaining("Updated speed to 16")]),
    );

    const acpSession = new AcpCodingSession({ agentId: "antigravity", toolSurface: "unified" });
    await acpSession.restore(claudeExported);
    const acpExported = await acpSession.exportSnapshot();
    expect(acpExported.adapterKind).toBe("acp-cli");
    const handoffPrefix = formatTranscriptHandoffPrefix(extractPortableTranscript(acpExported));
    expect(handoffPrefix).toContain("Raise top speed to 16");
    expect(handoffPrefix).toContain("Updated speed to 16");

    // Round-trip back into Pi preserves portable handoff prefix
    await piSession.restore(acpExported);
    expect((piSession as unknown as { pendingCrossEngineHandoff: string | null }).pendingCrossEngineHandoff).toContain(
      "Raise top speed to 16",
    );

    // 2. Verify canonical OperationRegistry permissions & dispatch parity across all 4 provider surfaces in Plan & Execute modes
    const callMcp = async (
      bridge: HostMcpBridge,
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const cfg = bridge.toAcpHttpServerConfig();
      const authHeader = cfg.headers.find((h) => h.name === "Authorization")?.value ?? "";
      const res = await fetch(cfg.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return (await res.json()) as Record<string, unknown>;
    };

    const planCtx: UnifiedHostToolContext = { workspaceDir: ws, ops, mode: "plan", engineId: "three-3d", callbacks, toolSurface: "unified" };
    const execCtx: UnifiedHostToolContext = { workspaceDir: ws, ops, mode: "execute", engineId: "three-3d", callbacks, toolSurface: "unified" };

    // Pi surface: Plan Mode blocks pressmake_tuning (write) and allows pressmake_context (read)
    const piPlanTools = createUnifiedPiHostTools(planCtx);
    expect(piPlanTools.map((t) => t.name)).not.toContain("pressmake_tuning");
    const piPlanCtxTool = piPlanTools.find((t) => t.name === "pressmake_context")!;
    const piPlanRead = await piPlanCtxTool.execute("c1", { action: "stage_context" }, undefined, undefined, undefined as never);
    expect((piPlanRead.details as { ok?: boolean }).ok).toBe(true);

    // Codex surface: identical canonical tool specs and permission rejection in Plan Mode
    const codexPlanSpecs = buildCodexDynamicToolSpecs({ mode: "plan", engineId: "three-3d", callbacks, toolSurface: "unified" });
    expect(codexPlanSpecs.map((s) => s.name)).toEqual(piPlanTools.map((t) => t.name));
    const codexPlanBlocked = await executeUnifiedHostTool(planCtx, "pressmake_tuning", { patch: { speed: 18 } });
    expect(codexPlanBlocked.ok).toBe(false);
    expect(codexPlanBlocked.text).toMatch(/Plan Mode/i);

    // Claude Code (ClaudeHostMcpBridge) & ACP (HostMcpBridge): real HTTP MCP bridges enforce identical Plan/Execute boundaries
    const claudePlanBridge = await ClaudeHostMcpBridge.start({ workspaceDir: ws, ops, mode: "plan", engineId: "three-3d", callbacks, toolSurface: "unified", writeConfigFile: false });
    const acpExecBridge = await HostMcpBridge.start({ workspaceDir: ws, ops, mode: "execute", engineId: "three-3d", callbacks, toolSurface: "unified", writeConfigFile: false });
    try {
      const claudeList = await callMcp(claudePlanBridge, "tools/list", {});
      const claudeToolNames = ((claudeList.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(claudeToolNames).toEqual(codexPlanSpecs.map((s) => s.name));
      const claudeWriteAttempt = await callMcp(claudePlanBridge, "tools/call", {
        name: "pressmake_tuning",
        arguments: { patch: { speed: 19 } },
      });
      expect((claudeWriteAttempt.result as { isError?: boolean }).isError).toBe(true);

      const acpWrite = await callMcp(acpExecBridge, "tools/call", {
        name: "pressmake_tuning",
        arguments: { patch: { speed: 16 } },
      });
      expect((acpWrite.result as { isError?: boolean }).isError).toBe(false);
      const verifyRead = await executeUnifiedHostTool(execCtx, "pressmake_context", { action: "stage_context" });
      expect(verifyRead.ok).toBe(true);
      expect(verifyRead.text).toContain('"speed": 16');
    } finally {
      await claudePlanBridge.close();
      await acpExecBridge.close();
    }
  });

  it("strictly discards late-arriving responses and callbacks after AbortSignal cancellation without polluting subsequent operations", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-abort-conformance-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/config.json"),
      JSON.stringify({
        schemaVersion: 1,
        specs: [{ key: "speed", label: "Speed", type: "number", min: 1, max: 30, step: 1, defaultValue: 8, category: "feel" }],
        values: { speed: 8 },
      }),
    );
    const ops = createRestrictedWorkspaceOps(ws);

    // 1. Core OperationRegistry / Codex / Unified cancellation race: late resolution AND late rejection both discarded!
    type PlaytestOut = {
      ok: boolean;
      promotable: boolean;
      passedCount: number;
      totalCount: number;
      failedAssertions: string[];
      consoleErrors: string[];
      summary: string;
      screenshotDataUrls: string[];
    };
    let resolveLateSuccess!: (val: PlaytestOut) => void;
    let rejectLateFailure!: (err: Error) => void;
    let markCall1Entered!: () => void;
    let markCall2Entered!: () => void;
    const call1Entered = new Promise<void>((r) => { markCall1Entered = r; });
    const call2Entered = new Promise<void>((r) => { markCall2Entered = r; });
    let invocationCount = 0;

    const callbacks: UnifiedHostToolCallbacks = {
      playtestCandidate: vi.fn((): Promise<PlaytestOut> => {
        invocationCount += 1;
        if (invocationCount === 1) {
          return new Promise<PlaytestOut>((resolve) => {
            resolveLateSuccess = resolve;
            markCall1Entered();
          });
        }
        if (invocationCount === 2) {
          return new Promise<PlaytestOut>((_, reject) => {
            rejectLateFailure = reject;
            markCall2Entered();
          });
        }
        return Promise.resolve({
          ok: true,
          promotable: true,
          passedCount: 2,
          totalCount: 2,
          failedAssertions: [],
          consoleErrors: [],
          summary: "FRESH_CLEAN_RESULT",
          screenshotDataUrls: [],
        });
      }),
    };

    const ac1 = new AbortController();
    const beforeDispatch = new AbortController();
    const neverStarted = vi.fn(async () => ({ ok: true, text: "should not start" }));
    const queued = DEFAULT_OPERATION_REGISTRY.executeOperation(
      { workspaceDir: ws, ops, mode: "execute", engineId: "three-3d", callbacks, signal: beforeDispatch.signal },
      "pressmake_verify", { action: "playtest_candidate" }, neverStarted,
    );
    beforeDispatch.abort();
    expect(await queued).toMatchObject({ cancelled: true, errorCode: "ABORTED" });
    expect(neverStarted).not.toHaveBeenCalled();
    const call1Promise = DEFAULT_OPERATION_REGISTRY.executeOperation(
      { workspaceDir: ws, ops, mode: "execute", engineId: "three-3d", callbacks, signal: ac1.signal },
      "pressmake_verify",
      { action: "playtest_candidate" },
      async (ctx, args, inv) =>
        executeUnifiedHostTool(ctx, inv.unifiedToolName, {
          ...(inv.action ? { action: inv.action } : {}),
          ...args,
        }),
    );
    await call1Entered;
    ac1.abort(new Error("user cancelled turn 1"));
    const res1 = await call1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.cancelled).toBe(true);
    expect(res1.errorCode).toBe("ABORTED");

    // Trigger late resolution AFTER abort — must be completely ignored!
    resolveLateSuccess({
      ok: true,
      promotable: true,
      passedCount: 99,
      totalCount: 99,
      failedAssertions: [],
      consoleErrors: [],
      summary: "STALE_LATE_POLLUTION",
      screenshotDataUrls: [],
    });

    // Second aborted call whose underlying promise rejects LATE — must NOT cause unhandledRejection!
    const ac2 = new AbortController();
    const call2Promise = DEFAULT_OPERATION_REGISTRY.executeOperation(
      { workspaceDir: ws, ops, mode: "execute", engineId: "three-3d", callbacks, signal: ac2.signal },
      "pressmake_verify",
      { action: "playtest_candidate" },
      async (ctx, args, inv) =>
        executeUnifiedHostTool(ctx, inv.unifiedToolName, {
          ...(inv.action ? { action: inv.action } : {}),
          ...args,
        }),
    );
    await call2Entered;
    ac2.abort(new Error("user cancelled turn 2"));
    const res2 = await call2Promise;
    expect(res2.ok).toBe(false);
    expect(res2.cancelled).toBe(true);
    expect(res2.errorCode).toBe("ABORTED");
    rejectLateFailure(new Error("LATE_STALE_REJECTION"));
    await new Promise((r) => setTimeout(r, 20));

    // Subsequent clean call via Pi unified tool wrapper succeeds with zero contamination from cancelled turns!
    const piTools = createUnifiedPiHostTools({
      workspaceDir: ws,
      ops,
      mode: "execute",
      engineId: "three-3d",
      callbacks,
      toolSurface: "unified",
    });
    const piVerify = piTools.find((t) => t.name === "pressmake_verify")!;
    const freshPiRes = await piVerify.execute("pi-fresh", { action: "playtest_candidate" }, new AbortController().signal, undefined, undefined as never);
    expect((freshPiRes.details as { ok?: boolean }).ok).toBe(true);
    expect(freshPiRes.content[0]?.type === "text" ? freshPiRes.content[0].text : "").toContain("FRESH_CLEAN_RESULT");
    expect(freshPiRes.content[0]?.type === "text" ? freshPiRes.content[0].text : "").not.toContain("STALE_LATE_POLLUTION");

    // 2. HostMcpBridge (Claude Code & ACP): late callback after AbortSignal MUST NOT fire onToolFinished!
    let resolveMcpLate!: (val: PlaytestOut) => void;
    const onToolFinished = vi.fn();
    const bridgeAc = new AbortController();
    const mcpBridge = await HostMcpBridge.start({
      workspaceDir: ws,
      ops,
      mode: "execute",
      engineId: "three-3d",
      toolSurface: "unified",
      writeConfigFile: false,
      signal: bridgeAc.signal,
      onToolFinished,
      callbacks: {
        playtestCandidate: vi.fn(
          (): Promise<PlaytestOut> =>
            new Promise<PlaytestOut>((resolve) => {
              resolveMcpLate = resolve;
            }),
        ),
      },
    });
    try {
      const cfg = mcpBridge.toAcpHttpServerConfig();
      const authHeader = cfg.headers.find((h) => h.name === "Authorization")?.value ?? "";
      const inflightHttp = fetch(cfg.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "pressmake_verify", arguments: { action: "playtest_candidate" } },
        }),
      }).catch(() => null);

      // Wait until the slow callback is registered, then abort the bridge!
      for (let i = 0; i < 40 && !resolveMcpLate; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(resolveMcpLate).toBeTypeOf("function");
      bridgeAc.abort(new Error("session turn aborted"));
      await mcpBridge.close();
      resolveMcpLate({
        ok: true,
        promotable: true,
        passedCount: 1,
        totalCount: 1,
        failedAssertions: [],
        consoleErrors: [],
        summary: "LATE_MCP_POLLUTION",
        screenshotDataUrls: [],
      });
      await inflightHttp;
      await new Promise((r) => setTimeout(r, 20));
      expect(onToolFinished).not.toHaveBeenCalled();
    } finally {
      await mcpBridge.close().catch(() => {});
    }
  });

  it("smoothly migrates saved legacy-tool-name session histories across providers onto canonical OperationRegistry operations while enforcing strict validation on new calls", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-legacy-history-migrate-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/config.json"),
      JSON.stringify({
        schemaVersion: 1,
        specs: [{ key: "speed", label: "Speed", type: "number", min: 1, max: 30, step: 1, defaultValue: 9, category: "feel" }],
        values: { speed: 9 },
      }),
    );
    const ops = createRestrictedWorkspaceOps(ws);
    const callbacks = makeAllCallbacks();
    const nowIso = new Date().toISOString();

    // Saved legacy Pi session history referencing old tool names in toolCall/toolResult messages
    const legacyPiSnap: SessionSnapshot = PiSessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "pi-sdk",
      provider: "openai",
      modelId: "gpt-4.1",
      headerJson: JSON.stringify({ type: "session", version: 3, id: "legacy-pi-1", timestamp: nowIso, cwd: ws }),
      entriesJson: JSON.stringify([
        {
          type: "message",
          id: "l1",
          parentId: null,
          timestamp: nowIso,
          message: { role: "user", content: "Inspect stage context and bump speed to 15" },
        },
        {
          type: "message",
          id: "l2",
          parentId: "l1",
          timestamp: nowIso,
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "tc-1", name: "pressmake_get_stage_context", arguments: {} },
              { type: "toolCall", id: "tc-2", name: "pressmake_update_tuning_config", arguments: { patch: { speed: 15 } } },
              { type: "text", text: "Called pressmake_update_tuning_config to set speed=15." },
            ],
          },
        },
      ]),
      activeLeafId: "l2",
      savedAt: nowIso,
    });

    // Saved legacy external CLI snapshot (codex-cli / claude-code / acp-cli)
    const legacyCodexSnap: SessionSnapshot = ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "codex-cli",
      provider: "codex-cli",
      modelId: "gpt-5.3-codex",
      restoreCapability: "transcript-only",
      cliSessionId: null,
      payloadJson: JSON.stringify({
        transcript: [
          { role: "user", text: "Run pressmake_playtest_candidate after updating tuning", at: nowIso },
          { role: "assistant", text: "Ran pressmake_update_tuning_config and pressmake_playtest_candidate", at: nowIso },
        ],
      }),
      activeLeafId: null,
      savedAt: nowIso,
    });

    // Restore saved legacy histories cleanly across Pi, Codex, Claude Code, and ACP without throwing
    const pi = new PiCodingSession({ cwd: ws, provider: "openai", modelId: "gpt-4.1" });
    await pi.restore(legacyPiSnap);
    expect(extractPortableTranscript(await pi.exportSnapshot())).toHaveLength(2);

    const codex = new CodexCodingSession({});
    await codex.restore(legacyCodexSnap);
    expect(extractPortableTranscript(await codex.exportSnapshot())).toHaveLength(2);

    const claude = new ClaudeCodeCodingSession({});
    await claude.restore(legacyPiSnap);
    expect(extractPortableTranscript(await claude.exportSnapshot()).length).toBeGreaterThanOrEqual(2);

    const acp = new AcpCodingSession({ agentId: "antigravity", toolSurface: "unified" });
    await acp.restore(legacyCodexSnap);
    expect(extractPortableTranscript(await acp.exportSnapshot()).length).toBeGreaterThanOrEqual(2);

    // Extract saved legacy toolCall blocks from legacy Pi history and migrate onto canonical OperationRegistry operations
    const parsedEntries = JSON.parse(legacyPiSnap.entriesJson) as Array<{
      message?: { content?: Array<{ type?: string; name?: string; arguments?: Record<string, unknown> }> };
    }>;
    const savedLegacyToolCalls = parsedEntries.flatMap((e) =>
      Array.isArray(e.message?.content)
        ? e.message.content.filter((b) => b.type === "toolCall" && typeof b.name === "string")
        : [],
    );
    expect(savedLegacyToolCalls).toHaveLength(2);

    const execCtx: UnifiedHostToolContext = { workspaceDir: ws, ops, mode: "execute", engineId: "three-3d", callbacks, toolSurface: "unified" };
    for (const savedCall of savedLegacyToolCalls) {
      const migrated = translateLegacySessionToolCall(savedCall.name!, savedCall.arguments ?? {});
      expect(migrated).not.toBeNull();
      const res = await executeUnifiedHostTool(execCtx, migrated!.unifiedToolName, migrated!.unifiedArgs);
      expect(res.ok).toBe(true);
    }
    const afterMigration = await executeUnifiedHostTool(execCtx, "pressmake_context", { action: "stage_context" });
    expect(afterMigration.text).toContain('"speed": 15');

    // New canonical calls enforce strict unified schema validation & Plan Mode permission boundaries!
    const badUnifiedAction = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      execCtx,
      "pressmake_tuning",
      { patch: "not-an-object" },
      async (ctx, args, inv) => executeUnifiedHostTool(ctx, inv.unifiedToolName, args),
    );
    expect(badUnifiedAction.ok).toBe(false);
    expect(badUnifiedAction.errorCode).toBe("INVALID_ARGUMENTS");

    const planBlockedLegacy = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...execCtx, mode: "plan" },
      "pressmake_update_tuning_config",
      { patch: { speed: 20 } },
      async (ctx, args, inv) => executeUnifiedHostTool(ctx, inv.unifiedToolName, args),
    );
    expect(planBlockedLegacy.ok).toBe(false);
    expect(planBlockedLegacy.errorCode).toBe("PLAN_MODE_READ_ONLY");
  });
});
