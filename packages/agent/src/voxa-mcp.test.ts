import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiSettingsSchema, MAX_VOXA_PROMPT_CHARS } from "@pressmake/protocol";
import {
  encodePngRgba,
  generateProceduralGlbBuffer,
  inspectGlbBufferAsync,
  MediaJobJournal,
} from "@pressmake/core";
import {
  BUILTIN_PROVIDER_DEFINITIONS,
  DEFAULT_VOXA_EXPORT_POLYCOUNT,
  DEFAULT_VOXA_MCP_URL,
  Model3dProviderError,
  VOXA_3D_PHASE_MESSAGES,
  formatVoxa3dConcurrencyQueueHint,
  generateModel3dWithJournal,
  isVoxaConcurrencyLimitError,
  normalizeVoxa3dModelId,
  pollVoxaMcpModel3dJob,
  resolveMediaCapabilitiesStatus,
  resolveVoxa3dFriendlyStatus,
  resolveVoxaMode,
  resumeModel3dWithJournal,
  snapVoxaExportPolycount,
  submitVoxaMcpModel3dJob,
  testVoxaMcpConnection,
} from "./index.js";
import {
  CANONICAL_ARTICULATED_VEHICLE_CLAUSE,
  composeVoxaArticulatedVehiclePrompt,
  MAX_VOXA_VEHICLE_PROMPT_CHARS,
  prepareVoxaVehicleRequest,
  VOXA_VEHICLE_ARTICULATION_PROMPT_VERSION,
} from "./voxa-mcp.js";

function makeTinyGlb(payloadBytes = 32): Buffer {
  const header = Buffer.alloc(12);
  header[0] = 0x67;
  header[1] = 0x6c;
  header[2] = 0x54;
  header[3] = 0x46;
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + payloadBytes, 8);
  return Buffer.concat([header, Buffer.alloc(payloadBytes, 0x20)]);
}

function makeTinyPngBase64(): string {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array(2 * 2 * 4).fill(210),
  }).toString("base64");
}

function mcpJsonResponse(id: unknown, result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mcpToolResult(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

const openJournals: MediaJobJournal[] = [];
afterEach(() => {
  for (const journal of openJournals.splice(0)) journal.close();
});

class InMemoryMediaJobJournal extends MediaJobJournal {
  constructor() {
    super(":memory:");
    openJournals.push(this);
  }
}

describe("Voxa 3D MCP adapter (voxa-mcp.ts)", () => {
  it("resolves Voxa modes, falls back deprecated lowpoly_textured to textured/mesh, and defaults polycount to 50000", () => {
    expect(DEFAULT_VOXA_EXPORT_POLYCOUNT).toBe(50_000);
    expect(resolveVoxaMode("textured", true)).toBe("textured");
    expect(resolveVoxaMode("textured", false)).toBe("mesh");
    expect(resolveVoxaMode("lowpoly_textured", true)).toBe("textured");
    expect(resolveVoxaMode("lowpoly_textured", false)).toBe("mesh");
    expect(resolveVoxaMode("lowpoly", true)).toBe("lowpoly");
    expect(resolveVoxaMode("unknown-mode", true)).toBe("textured");

    expect(snapVoxaExportPolycount(3000)).toBe(5000);
    expect(snapVoxaExportPolycount(8000)).toBe(10000);
    expect(snapVoxaExportPolycount(15000)).toBe(20000);
    expect(snapVoxaExportPolycount(500000)).toBe(200000);
  });

  it("P1-6: removes lowpoly_textured from provider-registry catalog and gracefully falls back legacy config to textured", () => {
    const builtinVoxa = BUILTIN_PROVIDER_DEFINITIONS.find((d) => d.id === "voxa3d");
    expect(builtinVoxa?.model3dModels).toEqual(["textured", "mesh", "lowpoly"]);
    expect(builtinVoxa?.model3dModels).not.toContain("lowpoly_textured");
    expect(normalizeVoxa3dModelId("lowpoly_textured")).toBe("textured");
    expect(normalizeVoxa3dModelId("__proto__")).toBe("__proto__");
    expect(normalizeVoxa3dModelId("constructor")).toBe("constructor");

    const caps = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        providers: {
          voxa3d: {
            enabled: true,
            model3dModels: ["lowpoly_textured", "textured", "mesh"],
          },
        },
        mediaDefaults: {
          model3d: { providerId: "voxa3d", modelId: "lowpoly_textured" },
        },
      }),
      configuredProviders: ["voxa3d"],
    });

    const voxaEntry = caps.providers.find((p) => p.id === "voxa3d");
    expect(voxaEntry?.model3dModels).not.toContain("lowpoly_textured");
    expect(caps.availableModels.model3d.map((m) => m.modelId)).not.toContain("lowpoly_textured");
    expect(caps.resolvedDefaults.model3d).toMatchObject({
      providerId: "voxa3d",
      modelId: "textured",
      protocol: "voxa-3d-mcp",
    });
  });

  it("tests Streamable HTTP MCP connection via tools/list + get_balance, supports SSE fallback and loopback keyless endpoints", async () => {
    const seenHeaders: Array<{ accept: string | null; auth: string | null; method: string }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: Record<string, unknown> };
      seenHeaders.push({ accept: headers.get("accept"), auth: headers.get("authorization"), method: body.method });

      if (body.method === "tools/list") {
        // Exercise text/event-stream SSE response parsing
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "text_to_3d" }, { name: "image_to_3d" }, { name: "get_task" }, { name: "get_balance" }],
          },
        })}\n\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n`;
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (body.method === "tools/call" && body.params?.name === "get_balance") {
        return mcpJsonResponse(body.id, mcpToolResult({ balance_exact: "420", currency: "USD" }));
      }
      throw new Error(`Unexpected RPC method: ${body.method}`);
    });

    const probe = await testVoxaMcpConnection({
      protocol: "voxa-3d-mcp",
      apiKey: "vx_live_test_secret_123456",
      fetchImpl,
    });
    expect(probe.ok).toBe(true);
    expect(probe.endpointUrl).toBe(DEFAULT_VOXA_MCP_URL);
    expect(probe.toolCount).toBe(4);
    expect(probe.balanceSummary).toBe("余额 420 积分");
    expect(seenHeaders[0]).toEqual({
      accept: "application/json, text/event-stream",
      auth: "Bearer vx_live_test_secret_123456",
      method: "tools/list",
    });

    // Loopback endpoint allows keyless local testing
    const localFetch: typeof fetch = vi.fn(async (input, init) => {
      expect(String(input)).toBe("http://127.0.0.1:8088/mcp");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      return mcpJsonResponse(body.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }] });
    });
    const localProbe = await testVoxaMcpConnection({
      protocol: "voxa-3d-mcp",
      baseUrl: "http://127.0.0.1:8088/mcp",
      fetchImpl: localFetch,
    });
    expect(localProbe.ok).toBe(true);
    expect(localProbe.toolCount).toBe(2);
  });

  it("refuses authenticated redirects and does not mistake another RPC response for its own", async () => {
    const redirect = vi.fn<typeof fetch>(async (_url, opts) => {
      expect(opts?.redirect).toBe("manual");
      return Response.redirect("https://example.test/other-endpoint", 307);
    });
    const config = { protocol: "voxa-3d-mcp" as const, apiKey: "test-credential" };
    await expect(pollVoxaMcpModel3dJob({ ...config, fetchImpl: redirect }, "remote-task")).rejects.toThrow(/redirect/);
    expect(redirect).toHaveBeenCalledOnce();
    const wrongId: typeof fetch = async (_url, opts) => {
      const rpc = JSON.parse(String(opts?.body)) as { id: number };
      return mcpJsonResponse(rpc.id + 1, mcpToolResult({ id: "unrelated", status: "PENDING" }));
    };
    await expect(pollVoxaMcpModel3dJob({ ...config, fetchImpl: wrongId }, "remote-task")).rejects.toMatchObject({
      message: expect.stringMatching(/mismatched JSON-RPC response ID/),
      confirmedNotExecuted: false,
      retryable: true,
    });
    const emptyJsonObj: typeof fetch = async () =>
      new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    await expect(pollVoxaMcpModel3dJob({ ...config, fetchImpl: emptyJsonObj }, "remote-task")).rejects.toMatchObject({
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: true,
    });
  });

  it("submits text_to_3d with idempotency_key, handles transient missing GLB URL, and runs free create_export + get_export", async () => {
    const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let getTaskCount = 0;
    let getExportCount = 0;

    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      expect(body.method).toBe("tools/call");
      rpcCalls.push({ name: body.params.name, args: body.params.arguments });

      if (body.params.name === "text_to_3d") {
        return mcpJsonResponse(body.id, mcpToolResult({ id: "TI2cbb508474e91fb0bdbc55abdeae9733", status: "PENDING" }));
      }
      if (body.params.name === "get_task") {
        expect(body.params.arguments).not.toHaveProperty("include_beta");
        getTaskCount += 1;
        if (getTaskCount === 1) {
          return mcpJsonResponse(body.id, mcpToolResult({ id: "TI2cbb508474e91fb0bdbc55abdeae9733", status: "IN_PROGRESS", progress: 42 }));
        }
        if (getTaskCount === 2) {
          // Transient SUCCEEDED before signed URL is populated
          return mcpJsonResponse(body.id, mcpToolResult({ id: "TI2cbb508474e91fb0bdbc55abdeae9733", mode: "textured", status: "SUCCEEDED", progress: 100 }));
        }
        return mcpJsonResponse(
          body.id,
          mcpToolResult({
            id: "TI2cbb508474e91fb0bdbc55abdeae9733",
            mode: "textured",
            status: "SUCCEEDED",
            progress: 100,
            model_urls: { glb: "https://cdn.voxa3d.ai/raw-24mb.glb?sig=raw" },
          }),
        );
      }
      if (body.params.name === "create_export") {
        if (getTaskCount === 2) {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({ http_status: 429, error: { code: "export_busy", message: "try again" } }, true),
          );
        }
        return mcpJsonResponse(body.id, mcpToolResult({ id: "exp_9001", status: "queued" }));
      }
      if (body.params.name === "get_export") {
        getExportCount += 1;
        if (getExportCount === 1) {
          return mcpJsonResponse(body.id, mcpToolResult({ id: "exp_9001", status: "converting" }));
        }
        return mcpJsonResponse(
          body.id,
          mcpToolResult({ id: "exp_9001", status: "ready", model_url: "https://cdn.voxa3d.ai/decimated-10k.glb?sig=exp" }),
        );
      }
      throw new Error(`Unexpected tool: ${body.params.name}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, apiKey: "vx_live_key_abc123", fetchImpl };
    const submitted = await submitVoxaMcpModel3dJob(cfg, {
      idempotencyKey: "op-voxa-chest-01",
      providerAccountId: "voxa3d",
      prompt: "stylized wooden pirate treasure chest",
      mode: "text-to-3d",
      targetPolycount: 8000,
      texture: true,
      pbr: true,
      rig: false,
    });
    expect(submitted).toEqual({
      providerJobId: "TI2cbb508474e91fb0bdbc55abdeae9733",
      provider: "voxa3d",
      model: "textured",
    });
    expect(rpcCalls[0]).toEqual({
      name: "text_to_3d",
      args: {
        prompt: "stylized wooden pirate treasure chest",
        mode: "textured",
        idempotency_key: "op-voxa-chest-01",
      },
    });

    const p1 = await pollVoxaMcpModel3dJob(cfg, submitted.providerJobId, {
      targetPolycount: 8000,
      waitSeconds: 10,
      sleepImpl: async () => {},
    });
    expect(p1).toMatchObject({ status: "running", progressPct: 42 });

    // Transient SUCCEEDED with no model_urls.glb and failed create_export stays running (re-pollable)
    const p2 = await pollVoxaMcpModel3dJob(cfg, submitted.providerJobId, {
      targetPolycount: 8000,
      sleepImpl: async () => {},
    });
    expect(p2).toMatchObject({ status: "running", progressPct: 99 });

    // Final poll skips cloud create_export by default and returns watertight model_urls.glb directly
    const p3 = await pollVoxaMcpModel3dJob(cfg, submitted.providerJobId, {
      targetPolycount: 8000,
      sleepImpl: async () => {},
    });
    expect(p3).toMatchObject({
      status: "completed",
      downloadUrl: "https://cdn.voxa3d.ai/raw-24mb.glb?sig=raw",
      mediaType: "model/gltf-binary",
    });
    expect(rpcCalls.some((c) => c.name === "create_export")).toBe(false);

    // Explicit legacy opt-in (useCloudExport: true) still runs create_export -> get_export
    const pLegacy = await pollVoxaMcpModel3dJob(cfg, submitted.providerJobId, {
      targetPolycount: 8000,
      useCloudExport: true,
      sleepImpl: async () => {},
    });
    expect(pLegacy).toMatchObject({
      status: "completed",
      downloadUrl: "https://cdn.voxa3d.ai/decimated-10k.glb?sig=exp",
      mediaType: "model/gltf-binary",
    });

    const exportCreateCall = rpcCalls.find((c) => c.name === "create_export");
    expect(exportCreateCall?.args).toEqual({
      task_id: "TI2cbb508474e91fb0bdbc55abdeae9733",
      format: "glb",
      target_polycount: 10000,
      texture_size: 1024,
    });
  });

  it("uploads reference image via upload_image then calls image_to_3d, supports lowpoly face_count, and falls back legacy lowpoly_textured to textured", async () => {
    const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let taskMode = "lowpoly";
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        id: number;
        params: { name: string; arguments: Record<string, unknown> };
      };
      rpcCalls.push({ name: body.params.name, args: body.params.arguments });
      if (body.params.name === "upload_image") {
        return mcpJsonResponse(body.id, mcpToolResult({ id: "img_ref_007" }));
      }
      if (body.params.name === "image_to_3d") {
        return mcpJsonResponse(body.id, mcpToolResult({ id: "task_img_009", status: "PENDING" }));
      }
      if (body.params.name === "get_task") {
        return mcpJsonResponse(
          body.id,
          mcpToolResult({
            id: "task_img_009",
            mode: taskMode,
            status: "SUCCEEDED",
            progress: 100,
            model_urls: { glb: "https://cdn.voxa3d.ai/lowpoly.glb" },
          }),
        );
      }
      throw new Error(`Unexpected tool: ${body.params.name}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, apiKey: "vx_live_img_key_1234", fetchImpl };
    const submitted = await submitVoxaMcpModel3dJob(cfg, {
      idempotencyKey: "op-voxa-shield-02",
      providerAccountId: "voxa3d",
      modelId: "lowpoly",
      prompt: "wooden kite shield",
      mode: "image-to-3d",
      referenceImage: {
        mediaType: "image/png",
        bytesBase64: makeTinyPngBase64(),
        role: "concept-mockup",
      },
      targetPolycount: 6000,
      texture: true,
      pbr: true,
      rig: false,
    });
    expect(submitted).toEqual({ providerJobId: "task_img_009", provider: "voxa3d", model: "lowpoly" });
    expect(rpcCalls[0]?.name).toBe("upload_image");
    expect(rpcCalls[0]?.args.file_name).toBe("reference.png");
    expect(rpcCalls[1]).toEqual({
      name: "image_to_3d",
      args: {
        image_id: "img_ref_007",
        mode: "lowpoly",
        idempotency_key: "op-voxa-shield-02",
        face_count: 6000,
      },
    });

    // lowpoly skips create_export and returns model_urls.glb directly
    const polled = await pollVoxaMcpModel3dJob(cfg, "task_img_009", { model: "lowpoly", targetPolycount: 6000 });
    expect(polled).toMatchObject({ status: "completed", downloadUrl: "https://cdn.voxa3d.ai/lowpoly.glb" });
    taskMode = "lowpoly_textured";
    await expect(pollVoxaMcpModel3dJob(cfg, "task_img_009", { model: "lowpoly_textured" }))
      .resolves.toMatchObject({ status: "completed", downloadUrl: "https://cdn.voxa3d.ai/lowpoly.glb" });
    expect(rpcCalls.some((c) => c.name === "create_export")).toBe(false);

    // Legacy lowpoly_textured request falls back cleanly to textured (without sending lowpoly_textured!)
    const legacySubmitted = await submitVoxaMcpModel3dJob(cfg, {
      idempotencyKey: "op-voxa-legacy-fallback",
      providerAccountId: "voxa3d",
      modelId: "lowpoly_textured",
      prompt: "hero shield",
      mode: "image-to-3d",
      referenceImage: {
        mediaType: "image/png",
        bytesBase64: makeTinyPngBase64(),
        role: "concept-mockup",
      },
      texture: true,
      pbr: true,
      rig: false,
    });
    expect(legacySubmitted.model).toBe("textured");
    expect(rpcCalls[rpcCalls.length - 1]).toEqual({
      name: "image_to_3d",
      args: {
        image_id: "img_ref_007",
        mode: "textured",
        idempotency_key: "op-voxa-legacy-fallback",
      },
    });
  });

  it("P1-6: maps Voxa queued, generating phases and 429 concurrency queueing into friendly status hints and optimizes watertight raw GLB locally", async () => {
    const progressEvents: Array<{ status: string; warning?: string; progressPct?: number }> = [];
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    let submitCalls = 0;
    let getTaskCalls = 0;
    let createExportCalls = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/raw.glb")) {
        return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; params: { name: string } };
      if (rpc.params.name === "text_to_3d") {
        submitCalls += 1;
        if (submitCalls === 1) {
          return mcpJsonResponse(
            rpc.id,
            mcpToolResult(
              { http_status: 429, error: { code: "no_more_concurrent_tasks", message: "Account active-task limit reached" } },
              true,
            ),
          );
        }
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "task_stage_01", status: "PENDING" }));
      }
      if (rpc.params.name === "get_task") {
        getTaskCalls += 1;
        if (getTaskCalls === 1) {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "task_stage_01", status: "PENDING" }));
        }
        if (getTaskCalls === 2) {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "task_stage_01", status: "IN_PROGRESS", progress: 55 }));
        }
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({
            id: "task_stage_01",
            mode: "textured",
            status: "SUCCEEDED",
            progress: 100,
            model_urls: { glb: "https://cdn.voxa3d.ai/raw.glb" },
          }),
        );
      }
      if (rpc.params.name === "create_export") {
        createExportCalls += 1;
        throw new Error("create_export should be skipped by default");
      }
      throw new Error(`Unexpected tool: ${rpc.params.name}`);
    });

    const persistedBytes = new Map<string, Uint8Array>();
    const res = await generateModel3dWithJournal({
      projectId: "proj-voxa-stages",
      journal,
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_live_stage_key", fetchImpl },
      request: {
        idempotencyKey: "op-stage-01",
        providerAccountId: "voxa3d",
        prompt: "astral swordsman hero",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
      },
      exportMaxPolls: 1,
      sleepImpl: async () => {},
      onProgress: ({ poll }) => {
        progressEvents.push({
          status: poll.status,
          ...(poll.warning !== undefined ? { warning: poll.warning } : {}),
          ...(poll.progressPct !== undefined ? { progressPct: poll.progressPct } : {}),
        });
      },
      persistArtifact: async ({ bytes }) => {
        persistedBytes.set("assets/models/hero.glb", bytes);
        return { localPath: "assets/models/hero.glb" };
      },
      readPersistedArtifact: async () => persistedBytes.get("assets/models/hero.glb")!,
    });

    expect(res.outcome.outcome).toBe("completed");
    expect(createExportCalls).toBe(0);
    // Hero prompt automatically classified to 100,000 polycount budget!
    expect(res.job.model3dResume?.assetTier).toBe("hero");
    expect(res.job.model3dResume?.targetPolycount).toBe(100_000);
    if (res.outcome.outcome === "completed") {
      const inspected = await inspectGlbBufferAsync(res.outcome.bytes, {
        strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
      });
      expect(inspected.geometryVerified).toBe(true);
      expect(inspected.extensionsUsed).toContain("KHR_draco_mesh_compression");
    }
    // 1) 429 concurrency queue emitted friendly progress before retry
    expect(progressEvents[0]).toMatchObject({
      status: "pending",
      warning: formatVoxa3dConcurrencyQueueHint(),
    });
    // 2) Remote PENDING -> queued
    expect(progressEvents[1]).toMatchObject({ status: "pending", warning: VOXA_3D_PHASE_MESSAGES.queued });
    // 3) Remote IN_PROGRESS -> generating
    expect(progressEvents[2]).toMatchObject({ status: "running", progressPct: 55, warning: VOXA_3D_PHASE_MESSAGES.generating });

    // Friendly status helper checks
    expect(resolveVoxa3dFriendlyStatus({ waitingForCapacity: true })).toMatchObject({
      phase: "queued",
      label: "排队等待空位",
    });
    expect(resolveVoxa3dFriendlyStatus({ status: "pending", warning: VOXA_3D_PHASE_MESSAGES.queued }).hint)
      .toBe(VOXA_3D_PHASE_MESSAGES.queued);
    expect(resolveVoxa3dFriendlyStatus({ status: "running", hasExportStarted: true, progressPct: 60 })).toMatchObject({
      phase: "exporting",
      label: "正在导出模型",
      hint: expect.stringContaining("正在导出模型 (60%)"),
    });
    expect(resolveVoxa3dFriendlyStatus({ status: "running", progressPct: 45 })).toMatchObject({
      phase: "generating",
      label: "正在建模与贴图",
    });
    expect(isVoxaConcurrencyLimitError("Voxa3D MCP text_to_3d rate-limited (429): no_more_concurrent_tasks")).toBe(true);
  });

  it("classifies pre-execution rejections vs uncertain errors and redacts secrets", async () => {
    const secret = "vx_live_super_secret_token_99999";

    const insufficientFetch: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number };
      return mcpJsonResponse(
        body.id,
        mcpToolResult(
          {
            http_status: 402,
            error: { type: "billing_error", code: "insufficient_credits", message: `No credits for ${secret}` },
          },
          true,
        ),
      );
    });
    await expect(
      submitVoxaMcpModel3dJob(
        { protocol: "voxa-3d-mcp", apiKey: secret, fetchImpl: insufficientFetch },
        {
          idempotencyKey: "k-402",
          providerAccountId: "voxa3d",
          prompt: "lantern",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: false,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof Model3dProviderError &&
      err.category === "bad_request" &&
      err.confirmedNotExecuted === true &&
      !err.message.includes(secret)
    ));

    const uncertainFetch: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number };
      return mcpJsonResponse(
        body.id,
        mcpToolResult(
          {
            error: { type: "request_error", message: `Backend timeout with ${secret}` },
          },
          true,
        ),
      );
    });
    await expect(
      submitVoxaMcpModel3dJob(
        { protocol: "voxa-3d-mcp", apiKey: secret, fetchImpl: uncertainFetch },
        {
          idempotencyKey: "k-uncertain",
          providerAccountId: "voxa3d",
          prompt: "lantern",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: false,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof Model3dProviderError &&
      err.confirmedNotExecuted === false &&
      err.retryable === true &&
      !err.message.includes(secret)
    ));
  });

  it.each([
    { transport: "HTTP", code: "service_maintenance", confirmedNotExecuted: true },
    { transport: "MCP", code: "service_maintenance", confirmedNotExecuted: true },
    { transport: "MCP", code: "upstream_unavailable", confirmedNotExecuted: false },
    { transport: "HTTP", code: "feature_disabled", confirmedNotExecuted: false },
    { transport: "MCP", code: "feature_disabled", confirmedNotExecuted: false },
  ])("classifies $transport 503 with $code", async ({ transport, code, confirmedNotExecuted }) => {
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      const error = { code, message: "Generation is unavailable" };
      if (transport === "HTTP") return Response.json({ error }, { status: 503 });
      const body = JSON.parse(String(init?.body)) as { id: number };
      return mcpJsonResponse(body.id, mcpToolResult({ http_status: 503, error }, true));
    });

    await expect(
      submitVoxaMcpModel3dJob(
        { protocol: "voxa-3d-mcp", apiKey: "vx_live_test_maintenance", fetchImpl },
        {
          idempotencyKey: "k-503",
          providerAccountId: "voxa3d",
          prompt: "lantern",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: false,
        },
      ),
    ).rejects.toMatchObject({ category: "server", httpStatus: 503, retryable: code !== "feature_disabled", confirmedNotExecuted });
  });

  it.each([false, true])("recovers a GLB without a duplicate job after a capacity rejection (%s)", async (capacityRejected) => {
    const glbBytes = makeTinyGlb(64);
    const journal = new InMemoryMediaJobJournal();
    let createCalls = 0;
    const submissionKeys: unknown[] = [];
    let exportTargetSeen: number | undefined;
    let exportTextureSeen: number | undefined;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === DEFAULT_VOXA_MCP_URL) {
        const body = JSON.parse(String(init?.body)) as {
          id: number;
          params: { name: string; arguments: Record<string, unknown> };
        };
        if (body.params.name === "text_to_3d") {
          createCalls += 1;
          submissionKeys.push(body.params.arguments.idempotency_key);
          if (capacityRejected && createCalls === 1) {
            return mcpJsonResponse(body.id, mcpToolResult({
              http_status: 429,
              error: { code: "no_more_concurrent_tasks", message: "Account active-task limit reached" },
            }, true));
          }
          return mcpJsonResponse(body.id, mcpToolResult({ id: "voxa_task_777", status: "PENDING" }));
        }
        if (body.params.name === "get_task") {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({
              id: "voxa_task_777",
              mode: "mesh",
              status: "SUCCEEDED",
              progress: 100,
              model_urls: { glb: "https://cdn.voxa3d.ai/fallback-mesh.glb?X-Amz-Signature=secret" },
            }),
          );
        }
        if (body.params.name === "create_export") {
          exportTargetSeen = Number(body.params.arguments.target_polycount);
          exportTextureSeen = body.params.arguments.texture_size as number | undefined;
          // Simulate export failure -> must fall back cleanly to raw model_urls.glb
          return mcpJsonResponse(
            body.id,
            mcpToolResult({ http_status: 429, error: { code: "rate_limited", message: "export queue full" } }, true),
          );
        }
      }
      if (url.startsWith("https://cdn.voxa3d.ai/fallback-mesh.glb")) {
        expect(headers.get("authorization")).toBeNull();
        return new Response(new Uint8Array(glbBytes), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const cfg = {
      protocol: "voxa-3d-mcp" as const,
      providerId: "voxa3d",
      apiKey: "vx_live_journal_key_1234",
      fetchImpl,
    };

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa",
      config: cfg,
      request: {
        idempotencyKey: "voxa-journal-op-1",
        providerAccountId: "voxa3d",
        prompt: "stone dungeon column",
        mode: "text-to-3d",
        texture: false,
        pbr: false,
        rig: false,
      },
      journal,
      sleepImpl: async () => {},
      readPersistedArtifact: async () => glbBytes,
      persistArtifact: async () => ({ localPath: "assets/models/column.glb" }),
    });

    expect(result.outcome.outcome).toBe("completed");
    if (result.outcome.outcome === "completed") {
      expect(Buffer.from(result.outcome.bytes)).toEqual(glbBytes);
    }
    expect(submissionKeys).toEqual(Array(capacityRejected ? 2 : 1).fill(result.job.jobId));
    // Default skips cloud create_export completely and records 50k standard targetPolycount in resume settings
    expect(exportTargetSeen).toBeUndefined();
    expect(exportTextureSeen).toBeUndefined();
    expect(result.job.model3dResume?.targetPolycount).toBe(DEFAULT_VOXA_EXPORT_POLYCOUNT);
    expect(result.job.model3dResume?.assetTier).toBe("standard");

    // Resuming completed job replays persisted artifact without creating another paid task
    const resumed = await resumeModel3dWithJournal(
      { journal, readPersistedArtifact: async () => glbBytes },
      result.job.jobId,
      cfg,
    );
    expect(resumed.outcome.outcome).toBe("completed");
    expect(createCalls).toBe(capacityRejected ? 2 : 1);
  });

  it("rejects a long text prompt before any RPC, and sends the entire exact-limit prompt", async () => {
    let sentPrompt = "";
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "initialize") {
        return mcpJsonResponse(rpc.id, { protocolVersion: "2025-03-26" });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "text_to_3d") {
        sentPrompt = String(rpc.params.arguments?.prompt ?? "");
        return mcpJsonResponse(rpc.id, {
          content: [{ type: "text", text: JSON.stringify({ id: "task_long_prompt_1" }) }],
        });
      }
      throw new Error(`Unexpected RPC method: ${rpc.method}`);
    });

    const essentialEnding = " seated, boots forward, no background";
    const exact = "x".repeat(MAX_VOXA_PROMPT_CHARS - essentialEnding.length) + essentialEnding;
    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_test_long_prompt", fetchImpl };
    const req = {
      idempotencyKey: "voxa-long-prompt-op-1",
      providerAccountId: "voxa3d",
      prompt: exact + "!",
      mode: "text-to-3d" as const,
      texture: true,
      pbr: true,
      rig: false,
    };
    await expect(submitVoxaMcpModel3dJob(cfg, req)).rejects.toMatchObject({
      message: expect.stringContaining("No request was sent"),
      confirmedNotExecuted: true,
      retryable: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    const submitted = await submitVoxaMcpModel3dJob(cfg, { ...req, prompt: `  ${exact}  ` });
    expect(submitted.providerJobId).toBe("task_long_prompt_1");
    expect(sentPrompt).toBe(exact);
  });

  it("checkpoints Voxa export ID on first poll and reuses existingExportId without calling create_export again", async () => {
    let createExportCalls = 0;
    let getExportCalls = 0;
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const name = rpc.params?.name ?? "";
      if (name === "get_task") {
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({
            id: "task_ckpt_1",
            mode: "textured",
            status: "SUCCEEDED",
            progress: 100,
            model_urls: { glb: "https://cdn.voxa3d.ai/raw.glb" },
          }),
        );
      }
      if (name === "create_export") {
        createExportCalls += 1;
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "exp_ckpt_42", status: "converting" }));
      }
      if (name === "get_export") {
        getExportCalls += 1;
        expect(rpc.params?.arguments?.export_id).toBe("exp_ckpt_42");
        if (getExportCalls <= 12) {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "exp_ckpt_42", status: "converting" }));
        }
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({ id: "exp_ckpt_42", status: "ready", model_url: "https://cdn.voxa3d.ai/ckpt.glb" }),
        );
      }
      throw new Error(`Unexpected Voxa tool: ${name}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, apiKey: "vx_live_ckpt_test", fetchImpl };
    const createdExports: Array<{ exportId: string; targetPolycount?: number; textureSize?: number }> = [];

    // Legacy opt-in poll creates export, fires onExportCreated, and returns ready URL
    const first = await pollVoxaMcpModel3dJob(cfg, "task_ckpt_1", {
      targetPolycount: 10000,
      useCloudExport: true,
      sleepImpl: async () => {},
      onExportCreated: (ckpt) => createdExports.push(ckpt),
    });
    expect(createExportCalls).toBe(1);
    expect(createdExports).toEqual([{ exportId: "exp_ckpt_42", targetPolycount: 10000, textureSize: 1024 }]);
    expect(first.status).toBe("completed");

    // Second poll with existingExportId (backward compat for in-flight checkpointed exports) MUST skip create_export and poll get_export directly!
    const second = await pollVoxaMcpModel3dJob(cfg, "task_ckpt_1", {
      targetPolycount: 10000,
      existingExportId: "exp_ckpt_42",
      sleepImpl: async () => {},
    });
    expect(createExportCalls).toBe(1);
    expect(second).toMatchObject({
      status: "completed",
      downloadUrl: "https://cdn.voxa3d.ai/ckpt.glb",
    });
  });

  it("scopes provider keys by project and retries transient raw GLB download without calling cloud create_export", async () => {
    const journal = new InMemoryMediaJobJournal();
    const glb = makeTinyGlb();
    const keys: unknown[] = [];
    let exports = 0;
    let downloads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).includes("/raw.glb")) {
        if (++downloads === 1) return new Response(null, { status: 503 });
        return new Response(new Uint8Array(glb));
      }
      const rpc = JSON.parse(String(init?.body)) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
      if (rpc.params.name === "text_to_3d") {
        keys.push(rpc.params.arguments.idempotency_key);
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "task-" + keys.length, status: "PENDING" }));
      }
      if (rpc.params.name === "get_task") {
        return mcpJsonResponse(rpc.id, mcpToolResult({
          id: rpc.params.arguments.task_id, mode: "mesh", status: "SUCCEEDED",
          model_urls: { glb: "https://cdn.voxa3d.ai/raw.glb" },
        }));
      }
      exports++;
      throw new Error(`Unexpected export RPC: ${rpc.params.name}`);
    };
    for (const projectId of ["p1", "p2"]) {
      const result = await generateModel3dWithJournal({
        projectId, journal, request: {
          idempotencyKey: "shared-operation", providerAccountId: "voxa3d", prompt: "a crate", mode: "text-to-3d",
          texture: false, pbr: false, rig: false,
        },
        config: { protocol: "voxa-3d-mcp", apiKey: "voxa-test-credential", fetchImpl },
        sleepImpl: async () => {}, maxPollAttempts: 4,
      });
      expect(result.outcome.outcome).toBe("completed");
      expect(result.job.checkpoint).toBeNull();
    }
    expect(exports).toBe(0);
    expect(new Set(keys).size).toBe(2);
    expect(downloads).toBe(3);
    journal.close();
  });

  it("P1-2: preserves backward compatibility for legacy checkpointed voxaExportId across resume_media windows without silently falling back to rawGlbUrl", async () => {
    const journal = new InMemoryMediaJobJournal();
    const decimatedGlb = makeTinyGlb(96);
    const rawGlb = makeTinyGlb(256);
    let createExportCalls = 0;
    let getExportCalls = 0;
    let rawDownloadCalls = 0;
    let decimatedDownloadCalls = 0;
    let fakeNow = Date.parse("2026-12-06T12:00:00.000Z");

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/raw-70mb.glb")) {
        rawDownloadCalls += 1;
        return new Response(new Uint8Array(rawGlb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      if (url.includes("/decimated-20k.glb")) {
        decimatedDownloadCalls += 1;
        return new Response(new Uint8Array(decimatedGlb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        params: { name: string; arguments: Record<string, unknown> };
      };
      if (rpc.params.name === "get_task") {
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({
            id: "task_voxa_p1_2",
            mode: "textured",
            status: "SUCCEEDED",
            progress: 100,
            model_urls: { glb: "https://cdn.voxa3d.ai/raw-70mb.glb" },
          }),
        );
      }
      if (rpc.params.name === "create_export") {
        createExportCalls += 1;
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "exp_resume_77", status: "queued" }));
      }
      if (rpc.params.name === "get_export") {
        getExportCalls += 1;
        expect(rpc.params.arguments.export_id).toBe("exp_resume_77");
        if (getExportCalls === 4) {
          // Transient 503 during cloud decimation must NOT trigger silent rawGlbUrl fallback
          return new Response(JSON.stringify({ error: { message: "temporary gateway blip" } }), { status: 503 });
        }
        if (getExportCalls < 6) {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "exp_resume_77", status: "processing", progress: 65 }));
        }
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({ id: "exp_resume_77", status: "ready", model_url: "https://cdn.voxa3d.ai/decimated-20k.glb" }),
        );
      }
      throw new Error(`Unexpected RPC tool: ${rpc.params.name}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_live_p1_2_resume", fetchImpl };

    // Seed a legacy journal row that already had an in-flight voxaExportId checkpoint before the zero-Blender upgrade.
    const claimed = journal.claimSubmission({
      projectId: "proj-p1-2",
      kind: "model3d",
      providerId: "voxa3d",
      providerAccountId: "voxa3d",
      model: "textured",
      idempotencyKey: "op-voxa-export-resume",
      requestFingerprint: "f".repeat(64),
    });
    const submitted = journal.recordRemoteSubmitted(claimed.job.jobId, {
      providerJobId: "task_voxa_p1_2",
      expectedVersion: claimed.job.version,
    });
    journal.recordCheckpoint(submitted.jobId, {
      checkpoint: {
        voxaExportStarted: true,
        voxaExportId: "exp_resume_77",
        voxaExportPolycount: 20_000,
        voxaExportTextureSize: 1024,
        voxaExportStartedAt: new Date(fakeNow).toISOString(),
      },
      expectedVersion: submitted.version,
    });

    // Window 1: 60s window expires while get_export is still processing -> MUST stay pending with checkpointed voxaExportId!
    const run1 = await resumeModel3dWithJournal(
      {
        journal,
        exportMaxPolls: 3,
        maxPollAttempts: 1,
        nowImpl: () => fakeNow,
        sleepImpl: async () => {
          fakeNow += 20_000;
        },
        persistArtifact: async () => ({ localPath: "assets/models/puppy.glb" }),
        readPersistedArtifact: async () => decimatedGlb,
      },
      submitted.jobId,
      cfg,
    );
    expect(run1.outcome.outcome).toBe("pending");
    expect(run1.job.status).toBe("submitted");
    expect(run1.job.ownerPid).toBeNull();
    expect(createExportCalls).toBe(0);
    expect(rawDownloadCalls).toBe(0);

    // Window 2: hits a transient 503 on get_export -> STILL keeps pending, no create_export duplicate, no raw fallback!
    fakeNow += 10_000;
    const run2 = await resumeModel3dWithJournal(
      {
        journal,
        exportMaxPolls: 2,
        maxPollAttempts: 1,
        nowImpl: () => fakeNow,
        sleepImpl: async () => {
          fakeNow += 5_000;
        },
        persistArtifact: async () => ({ localPath: "assets/models/puppy.glb" }),
        readPersistedArtifact: async () => decimatedGlb,
      },
      submitted.jobId,
      cfg,
    );
    expect(run2.outcome.outcome).toBe("pending");
    expect(createExportCalls).toBe(0);
    expect(rawDownloadCalls).toBe(0);

    // Window 3: resumes exact voxaExportId -> get_export becomes ready -> downloads decimated GLB cleanly!
    fakeNow += 10_000;
    const run3 = await resumeModel3dWithJournal(
      {
        journal,
        exportMaxPolls: 3,
        maxPollAttempts: 2,
        nowImpl: () => fakeNow,
        sleepImpl: async () => {
          fakeNow += 2_500;
        },
        persistArtifact: async () => ({ localPath: "assets/models/puppy.glb" }),
        readPersistedArtifact: async () => decimatedGlb,
      },
      submitted.jobId,
      cfg,
    );
    expect(run3.outcome.outcome).toBe("completed");
    if (run3.outcome.outcome === "completed") {
      expect(Buffer.from(run3.outcome.bytes)).toEqual(decimatedGlb);
      expect(run3.outcome.warning).toBeUndefined();
      expect(run3.outcome.exportFallbackReason).toBeUndefined();
    }
    expect(createExportCalls).toBe(0);
    expect(decimatedDownloadCalls).toBe(1);
    expect(rawDownloadCalls).toBe(0);
    journal.close();
  });

  it("P1-2: falls back to rawGlbUrl with explicit redacted warning ONLY on terminal legacy export failure or explicit long wait ceiling", async () => {
    const secret = "vx_live_secret_fallback_999";
    const rawGlb = makeTinyGlb(128);

    // Case A: legacy checkpointed export explicitly reports status="failed" -> falls back with redacted warning + exportFallbackReason
    const journalA = new InMemoryMediaJobJournal();
    const fetchFailed: typeof fetch = vi.fn(async (input, init) => {
      if (String(input).includes("/raw-failed.glb")) {
        return new Response(new Uint8Array(rawGlb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; params: { name: string } };
      if (rpc.params.name === "get_task") {
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({ id: "task_exp_fail", mode: "textured", status: "SUCCEEDED", model_urls: { glb: "https://cdn.voxa3d.ai/raw-failed.glb" } }),
        );
      }
      if (rpc.params.name === "get_export") {
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({ id: "exp_fail_1", status: "failed", error: { message: `Mesh manifold error for ${secret}` } }),
        );
      }
      throw new Error(`Unexpected RPC tool: ${rpc.params.name}`);
    });
    const cfgA = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: secret, fetchImpl: fetchFailed };
    const claimA = journalA.claimSubmission({
      projectId: "proj-p1-2-fail",
      kind: "model3d",
      providerId: "voxa3d",
      providerAccountId: "voxa3d",
      model: "textured",
      idempotencyKey: "op-voxa-export-fail",
      requestFingerprint: "e".repeat(64),
    });
    const subA = journalA.recordRemoteSubmitted(claimA.job.jobId, {
      providerJobId: "task_exp_fail",
      expectedVersion: claimA.job.version,
    });
    journalA.recordCheckpoint(subA.jobId, {
      checkpoint: { voxaExportStarted: true, voxaExportId: "exp_fail_1", voxaExportStartedAt: new Date().toISOString() },
      expectedVersion: subA.version,
    });
    const resA = await resumeModel3dWithJournal(
      {
        journal: journalA,
        sleepImpl: async () => {},
        persistArtifact: async () => ({ localPath: "assets/models/crown.glb" }),
        readPersistedArtifact: async () => rawGlb,
      },
      subA.jobId,
      cfgA,
    );
    expect(resA.outcome.outcome).toBe("completed");
    if (resA.outcome.outcome === "completed") {
      expect(resA.outcome.warning).toContain('status "failed"');
      expect(resA.outcome.warning).toContain("Mesh manifold error");
      expect(resA.outcome.warning).not.toContain(secret);
      expect(resA.outcome.exportFallbackReason).toBe(resA.outcome.warning);
    }
    // Replaying completed job preserves the persisted export fallback warning
    const replayedA = await resumeModel3dWithJournal(
      { journal: journalA, readPersistedArtifact: async () => rawGlb },
      resA.job.jobId,
      cfgA,
    );
    expect(replayedA.outcome.outcome).toBe("completed");
    if (replayedA.outcome.outcome === "completed") {
      expect(replayedA.outcome.warning).toContain('status "failed"');
      expect(replayedA.outcome.exportFallbackReason).toContain("Mesh manifold error");
    }

    // Case B: get_export exceeds explicit long ceiling (exportMaxWaitMs) -> falls back with explicit ceiling warning
    let clock = Date.parse("2026-12-06T13:00:00.000Z");
    const fetchSlow: typeof fetch = vi.fn(async (_input, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; params: { name: string } };
      if (rpc.params.name === "get_task") {
        return mcpJsonResponse(
          rpc.id,
          mcpToolResult({ id: "task_exp_slow", mode: "textured", status: "SUCCEEDED", model_urls: { glb: "https://cdn.voxa3d.ai/raw-slow.glb" } }),
        );
      }
      if (rpc.params.name === "get_export") {
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "exp_slow_1", status: "processing" }));
      }
      throw new Error(`Unexpected RPC tool: ${rpc.params.name}`);
    });
    const cfgB = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: secret, fetchImpl: fetchSlow };
    const startedAtMs = clock;
    // Still within long ceiling (120s < 600s) -> stays running
    clock = startedAtMs + 120_000;
    const stillRunning = await pollVoxaMcpModel3dJob(cfgB, "task_exp_slow", {
      existingExportId: "exp_slow_1",
      exportStartedAtMs: startedAtMs,
      exportMaxPolls: 2,
      exportMaxWaitMs: 600_000,
      nowImpl: () => clock,
      sleepImpl: async () => {},
    });
    expect(stillRunning.status).toBe("running");
    expect(stillRunning.downloadUrl).toBeUndefined();

    // Past explicit long ceiling (605s >= 600s) -> explicit fallback with structured warning!
    clock = startedAtMs + 605_000;
    const timedOutFallback = await pollVoxaMcpModel3dJob(cfgB, "task_exp_slow", {
      existingExportId: "exp_slow_1",
      exportStartedAtMs: startedAtMs,
      exportMaxPolls: 2,
      exportMaxWaitMs: 600_000,
      nowImpl: () => clock,
      sleepImpl: async () => {},
    });
    expect(timedOutFallback).toMatchObject({
      status: "completed",
      downloadUrl: "https://cdn.voxa3d.ai/raw-slow.glb",
      warning: expect.stringContaining("exceeded 600s limit"),
      exportFallbackReason: expect.stringContaining("exceeded 600s limit"),
    });
    journalA.close();
  });

  it("migrates a legacy export clock once and persists the terminal HTTP warning across a journal reopen", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-voxa-export-"));
    const dbPath = path.join(dir, "media-jobs.sqlite");
    let journal = new MediaJobJournal(dbPath);
    let clock = Date.parse("2026-12-06T00:00:00Z");
    const tools: string[] = [];
    const rawGlb = makeTinyGlb();
    const cfg = { protocol: "voxa-3d-mcp" as const, apiKey: "voxa-test-credential", fetchImpl: vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith("/raw.glb")) return new Response(new Uint8Array(rawGlb));
      const rpc = JSON.parse(String(init?.body)) as { id: number; params: { name: string; arguments: { export_id?: string } } };
      tools.push(rpc.params.name);
      if (rpc.params.name === "get_export") {
        expect(rpc.params.arguments.export_id).toBe("legacy-export-id");
        return Response.json({ error: { message: "provider temporarily unavailable" } }, { status: 503 });
      }
      expect(rpc.params.name).toBe("get_task");
      return mcpJsonResponse(rpc.id, mcpToolResult({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.voxa3d.ai/raw.glb" } }));
    }) };
    try {
      const { job } = journal.claimSubmission({
        providerId: "voxa3d", providerAccountId: "default", projectId: "project-a", kind: "model3d",
        idempotencyKey: "legacy-operation", requestFingerprint: "a".repeat(64), model: "textured",
      });
      const submitted = journal.recordRemoteSubmitted(job.jobId, { providerJobId: "task-a", expectedVersion: job.version });
      journal.recordCheckpoint(job.jobId, {
        checkpoint: { voxaExportStarted: true, voxaExportId: "legacy-export-id" }, expectedVersion: submitted.version,
      });
      const progress = vi.fn();
      const options = { exportMaxWaitMs: 600_000, maxPollAttempts: 1, nowImpl: () => clock, onProgress: progress };
      const pending = await resumeModel3dWithJournal({ ...options, journal }, job.jobId, cfg);
      expect(pending.job.ownerPid).toBeNull();
      expect(pending.job.checkpoint?.voxaExportStartedAt).toBe(new Date(clock).toISOString());
      expect(progress).toHaveBeenCalledWith(expect.objectContaining({ poll: expect.objectContaining({
        status: "running", warning: expect.stringContaining("will retry"),
      }) }));

      journal.close();
      journal = new MediaJobJournal(dbPath);
      clock += 601_000;
      const completed = await resumeModel3dWithJournal({ ...options, journal }, job.jobId, cfg);
      expect(completed.outcome).toMatchObject({ outcome: "completed", exportFallbackReason: expect.stringContaining("503") });
      expect(completed.job.checkpoint?.voxaExportFallbackReason).toContain("provider temporarily unavailable");
      expect(tools).toEqual(["get_export", "get_export", "get_task"]);
    } finally {
      journal.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("composes articulated-vehicle prompts with symmetric 4-wheel/arch-gap/pivot/-Z/no-loose-parts cues within 600 chars across text and image-to-3d", async () => {
    expect(MAX_VOXA_VEHICLE_PROMPT_CHARS).toBe(MAX_VOXA_PROMPT_CHARS);
    const composed = composeVoxaArticulatedVehiclePrompt({
      prompt: "Formula 1 racing car in scarlet livery with carbon wings",
    });
    expect(composed.vehicleClauseApplied).toBe(true);
    expect(composed.vehiclePromptVersion).toBe(VOXA_VEHICLE_ARTICULATION_PROMPT_VERSION);
    expect(composed.truncatedBasePrompt).toBe(false);
    expect(composed.codeUnits).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(composed.prompt.toLowerCase()).not.toContain("detached");
    expect(composed.prompt).toContain("Four complete wheels");
    expect(composed.prompt).toContain("symmetrically mounted");
    expect(composed.prompt).toContain("chassis");
    expect(composed.prompt).toContain("rotation pivot");
    expect(composed.prompt).toContain("front facing -Z");
    expect(composed.prompt).toContain("no base or loose extra parts");

    // Idempotent when called twice
    const twice = composeVoxaArticulatedVehiclePrompt({ prompt: composed.prompt });
    expect(twice.prompt).toBe(composed.prompt);

    // Long description > 600 chars is trimmed cleanly while keeping the entire canonical clause intact
    const longDesc = "Red Formula 1 racing car with detailed aero bargeboards, ".repeat(20);
    const bounded = composeVoxaArticulatedVehiclePrompt({ prompt: longDesc });
    expect(bounded.truncatedBasePrompt).toBe(true);
    expect(bounded.prompt.length).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(bounded.prompt.endsWith(CANONICAL_ARTICULATED_VEHICLE_CLAUSE)).toBe(true);

    // Surrogate pairs are never split during truncation within 600 UTF-16 code units
    const emojiDesc = "🏎️ ".repeat(260);
    const emojiBounded = composeVoxaArticulatedVehiclePrompt({ prompt: emojiDesc });
    expect(emojiBounded.truncatedBasePrompt).toBe(true);
    expect(emojiBounded.prompt.length).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(emojiBounded.prompt.endsWith(CANONICAL_ARTICULATED_VEHICLE_CLAUSE)).toBe(true);
    expect(Buffer.from(emojiBounded.prompt).toString("utf8")).toBe(emojiBounded.prompt);

    // Non-vehicle requests are returned untouched by prepareVoxaVehicleRequest
    const staticReq = {
      idempotencyKey: "static-prop-1",
      providerAccountId: "default",
      prompt: "Stone barrier",
      mode: "text-to-3d" as const,
      assetProfile: "static" as const,
      texture: true,
      pbr: true,
      rig: false,
    };
    expect(prepareVoxaVehicleRequest(staticReq)).toBe(staticReq);

    const seenCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        params: { name: string; arguments: Record<string, unknown> };
      };
      seenCalls.push({ name: rpc.params.name, args: rpc.params.arguments });
      if (rpc.params.name === "upload_image") {
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "img_f1_ref" }));
      }
      return mcpJsonResponse(rpc.id, mcpToolResult({ id: `task_${seenCalls.length}`, status: "PENDING" }));
    });
    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_test_vehicle", fetchImpl };

    await submitVoxaMcpModel3dJob(
      cfg,
      {
        idempotencyKey: "f1-text-claimed",
        providerAccountId: "default",
        prompt: "Formula 1 race car " + "aerodynamic detail ".repeat(45),
        mode: "text-to-3d",
        assetProfile: "articulated-vehicle",
        texture: true,
        pbr: true,
        rig: false,
      },
      undefined,
      "claimed",
    );
    const textCall = seenCalls.find((c) => c.name === "text_to_3d")!;
    expect(typeof textCall.args.prompt).toBe("string");
    expect((textCall.args.prompt as string).length).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(textCall.args.prompt as string).toContain(CANONICAL_ARTICULATED_VEHICLE_CLAUSE);

    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");
    await submitVoxaMcpModel3dJob(
      cfg,
      {
        idempotencyKey: "f1-img-1",
        providerAccountId: "default",
        prompt: "F1 racing car side-front reference",
        mode: "image-to-3d",
        assetProfile: "articulated-vehicle",
        referenceImage: { mediaType: "image/png", bytesBase64: png1x1, role: "concept-mockup" },
        texture: true,
        pbr: true,
        rig: false,
      },
      undefined,
      "claimed",
    );
    const imgCall = seenCalls.find((c) => c.name === "image_to_3d")!;
    expect(imgCall.args.image_id).toBe("img_f1_ref");
    expect(typeof imgCall.args.prompt).toBe("string");
    expect((imgCall.args.prompt as string).length).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(imgCall.args.prompt as string).toContain(CANONICAL_ARTICULATED_VEHICLE_CLAUSE);
  });
});
