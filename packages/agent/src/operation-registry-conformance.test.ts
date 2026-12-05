import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  DEFAULT_OPERATION_REGISTRY,
  HostMcpBridge,
  LEGACY_MIGRATION_COMPAT_BOUNDARIES,
  LEGACY_RETIREMENT_CHECKLIST,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  QUARANTINED_LEGACY_TOOL_NAMES,
  buildCodexDynamicToolSpecs,
  buildUnifiedHostTools,
  createUnifiedPiHostTools,
  executeUnifiedHostTool,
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
  it("declares authoritative frozen inputSchema and resultSchema for ALL 30 canonical operations", () => {
    const allOps = DEFAULT_OPERATION_REGISTRY.listAll();
    expect(allOps).toHaveLength(30);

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

      expect(unifiedOpIds).toEqual(availableOpIds);
      expect(codexOpIds).toEqual(availableOpIds);
      expect(mcpOpIds).toEqual(availableOpIds);
      expect(acpOpIds).toEqual(availableOpIds);
      expect(legacyOpIds).toEqual(availableOpIds);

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
      const args: Record<string, unknown> =
        op.unifiedTool === "pressmake_tuning"
          ? { patch: { speed: 10 } }
          : op.operationId === "verify.play_session"
            ? { action: "play_session", sessionAction: "open" }
            : { ...(op.action ? { action: op.action } : {}) };

      const res = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        { ...baseCtx, mode, signal: preAborted.signal } as UnifiedHostToolContext,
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
});
