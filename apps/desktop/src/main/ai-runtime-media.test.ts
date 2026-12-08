import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { executeUnifiedHostTool } from "@pressmake/agent";
import {
  createRestrictedWorkspaceOps,
  encodePngRgba,
  generateProceduralGlbBuffer,
  inspectGlbBufferAsync,
  MediaJobFingerprintMismatchError,
  MediaJobJournal,
  synthesizeProceduralWavBuffer,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  DEFAULT_OPENAI_UI_IMAGE_MODEL,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  PlaytestEvidenceSchema,
  type MediaOperationKind,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "@pressmake/studio-host";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { DesktopAiRuntime } from "./ai-runtime.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));

const roots: string[] = [];
const runtimes: DesktopAiRuntime[] = [];
const projectId = "media-project";
const signal = new AbortController().signal;

async function fixture() {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pressmake-media-runtime-"));
  roots.push(root);
  const settingsFilePath = path.join(root, "ai-settings.json");
  const journalPath = path.join(root, "media-jobs.sqlite");
  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("elevenlabs", "test-elevenlabs-api-key");
  await secretStore.setSecret("minimax", "test-minimax-api-key");
  await secretStore.setSecret("fal", "test-fal-api-key");
  await secretStore.setSecret("tripo", "test-tripo-api-key");
  await secretStore.setSecret("voxa3d", "vx_live_test_runtime_secret_9876");
  await secretStore.setSecret("openai", "sk-test-openai-runtime-key");
  const openRuntime = (fetchImpl: typeof fetch, store = secretStore) => {
    const runtime = new DesktopAiRuntime(store, { settingsFilePath, fetchImpl });
    runtimes.push(runtime);
    return runtime;
  };
  const job = (kind: MediaOperationKind, operationId: string, targetProjectId = projectId) => {
    const journal = new MediaJobJournal(journalPath);
    try { return journal.getJobByOperationId(targetProjectId, kind, operationId); }
    finally { journal.close(); }
  };
  return { root, openRuntime, job };
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.disposeAll()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each([400, 503])("classifies image rejection using HTTP status %s instead of the provider error body", async (status) => {
  const { openRuntime, job } = await fixture();
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: { message: "Worker returned HTTP 400" } }, { status }));
  const runtime = openRuntime(fetchImpl);
  const operationId = "failed-image-receipt";
  const request = { projectId, idempotencyKey: operationId, providerId: "openai", prompt: "A red sprite" };
  const expected = status === 400 ? "failed" : "unknown_outcome";
  await expect(runtime.generateImageOperation(request, signal)).resolves.toMatchObject({ outcome: expected });
  await expect(runtime.generateImageOperation(request, signal)).resolves.toMatchObject({ outcome: expected });
  expect(job("image", operationId)?.confirmedNotExecuted).toBe(status === 400);
  expect(fetchImpl).toHaveBeenCalledTimes(status === 400 ? 2 : 1);
});

it("returns a terminal 3D receipt on a zero wait and recovers older completed GLBs without a local artifact", async () => {
  const { root, openRuntime, job } = await fixture();
  const bytes = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const journal = new MediaJobJournal(path.join(root, "media-jobs.sqlite"));
  const claim = (operationId: string) => journal.claimSubmission({
    projectId, kind: "model3d", idempotencyKey: operationId, providerId: "tripo", providerAccountId: "tripo",
    model: "v3.0-20250812", requestFingerprint: sha256Hex(Buffer.from(operationId)),
  }).job;
  const failed = claim("failed-3d");
  const historical = claim("historical-3d");
  try {
    journal.recordFailed(failed.jobId, { errorMessage: "Bad prompt", confirmedNotExecuted: true });
    journal.recordRemoteSubmitted(historical.jobId, { providerJobId: "historical-task" });
    journal.recordCompleted(historical.jobId, { contentHash: sha256Hex(bytes), mediaType: "model/gltf-binary" });
  } finally {
    journal.close();
  }
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    expect(init?.method).not.toBe("POST");
    if (String(input).startsWith("https://cdn.example.test/")) return new Response(new Uint8Array(bytes));
    return Response.json({ code: 0, data: { status: "success", output: { model_url: "https://cdn.example.test/old.glb" } } });
  });
  const runtime = openRuntime(fetchImpl);
  await expect(runtime.resumeMediaOperation(projectId, "model3d", "failed-3d", signal, { waitBudgetMs: 0 }))
    .resolves.toMatchObject({ result: { outcome: "failed", retryable: true } });
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(runtime.resumeMediaOperation(projectId, "model3d", "historical-3d", signal))
    .resolves.toMatchObject({ result: { outcome: "completed" } });
  expect(job("model3d", "historical-3d")?.localPath).toBeTruthy();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each(["sfx", "music"] as const)("journals paid %s before POST, deduplicates concurrent calls, and replays verified bytes after reopening", async (kind) => {
  const { root, openRuntime, job } = await fixture();
  const operationId = `paid-${kind}`;
  const request = { projectId, idempotencyKey: operationId, providerId: "elevenlabs", prompt: "game ambience", durationSec: 10 };
  const audio = synthesizeProceduralWavBuffer({ preset: "coin" }).wavBuffer;
  let started!: () => void;
  let release!: () => void;
  const submitted = new Promise<void>((resolve) => { started = resolve; });
  const releaseAudio = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toContain(kind === "sfx" ? "/sound-generation?" : "/music?");
    expect(init?.method).toBe("POST");
    expect(job(kind, operationId)).toMatchObject({ status: "claimed", idempotencyKey: operationId });
    started();
    await releaseAudio;
    return new Response(new Uint8Array(audio));
  });
  const runtime = openRuntime(fetchImpl);
  const generate = () => kind === "sfx" ? runtime.generateSfx(request, signal) : runtime.generateMusic(request, signal);
  const first = generate();
  await submitted;
  try {
    await expect(generate()).resolves.toMatchObject({ outcome: "pending" });
  } finally { release(); }
  await expect(first).resolves.toMatchObject({ outcome: "completed", bytesBase64: audio.toString("base64") });
  await expect(generate()).resolves.toMatchObject({ outcome: "completed", bytesBase64: audio.toString("base64") });
  expect(fetchImpl).toHaveBeenCalledOnce();
  const completed = job(kind, operationId)!;
  expect(completed).toMatchObject({ status: "completed", contentHash: sha256Hex(audio), mediaType: "audio/wav" });
  expect(path.dirname(completed.localPath!)).toBe(path.join(root, "media-artifacts"));

  await runtime.disposeAll();
  const noNetwork = vi.fn<typeof fetch>();
  const reopened = openRuntime(noNetwork, new InMemorySecretStore());
  await expect(reopened.resumeMediaOperation(projectId, kind, operationId, signal)).resolves.toMatchObject({
    operationId, kind, result: { outcome: "completed", bytesBase64: audio.toString("base64") },
  });
  await expect(reopened.resumeMediaOperation("different-project", kind, operationId, signal)).rejects.toThrow(/current project/);
  await writeFile(completed.localPath!, Buffer.alloc(audio.length));
  await expect(reopened.resumeMediaOperation(projectId, kind, operationId, signal)).rejects.toThrow(/SHA-256/);
  expect(noNetwork).not.toHaveBeenCalled();
});

it.each(["sfx", "music"] as const)("keeps timed-out paid %s pending reconciliation across reopen and same-key retries", async (kind) => {
  const { openRuntime, job } = await fixture();
  const operationId = `timeout-${kind}`;
  const request = { projectId, idempotencyKey: operationId, providerId: "elevenlabs", prompt: "ambient game audio" };
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    expect(job(kind, operationId)?.status).toBe("claimed");
    throw new DOMException("https://cdn.example.test/private-signed-path?signature=secret-query test-elevenlabs-api-key", "TimeoutError");
  });
  const runtime = openRuntime(fetchImpl);
  const generate = (ai: DesktopAiRuntime) => kind === "sfx" ? ai.generateSfx(request, signal) : ai.generateMusic(request, signal);
  expect(await generate(runtime)).toMatchObject({ outcome: "unknown_outcome" });
  await runtime.disposeAll();
  const reopened = openRuntime(fetchImpl);
  const result = await reopened.resumeMediaOperation(projectId, kind, operationId, signal);
  expect(result.result.outcome).toBe("unknown_outcome");
  expect(JSON.stringify([result, job(kind, operationId)])).not.toMatch(/private-signed-path|secret-query|test-elevenlabs-api-key/);
  expect(await generate(reopened)).toMatchObject({ outcome: "unknown_outcome" });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("caches and verifies a completed GLB larger than 16 MiB up to the 100 MiB 3D model budget", async () => {
  const { openRuntime, job } = await fixture();
  const base = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const extensionChunk = Buffer.alloc(18 * 1024 * 1024);
  extensionChunk.writeUInt32LE(extensionChunk.length - 8, 0);
  extensionChunk.writeUInt32LE(0x4e4b4e55, 4); // Unknown GLB chunks may be skipped.
  const glb = Buffer.concat([base, extensionChunk]);
  glb.writeUInt32LE(glb.length, 8);
  expect(glb.length).toBeGreaterThan(MAX_MEDIA_FILE_BYTES);
  expect(glb.length).toBeLessThan(MAX_MODEL3D_FILE_BYTES);
  const hash = sha256Hex(glb);
  const operationId = "large-glb";
  const request = { projectId, idempotencyKey: operationId, providerId: "tripo", prompt: "Crate" };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (init?.method === "POST") {
      expect(job("model3d", operationId)).toMatchObject({ status: "claimed" });
      return Response.json({ code: 0, data: { task_id: "crate-task" } });
    }
    if (String(input).startsWith("https://cdn.example.test/")) return new Response(new Uint8Array(glb));
    return Response.json({ code: 0, data: { status: "success", output: { model_url: "https://cdn.example.test/item.glb?signature=private" } } });
  });
  const runtime = openRuntime(fetchImpl);
  let optimizedHash = "";
  for (let i = 0; i < 2; i++) {
    const result = await runtime.generateModel3d(request, signal);
    expect(result.outcome).toBe("completed");
    if (result.outcome === "completed") {
      // Downloaded >16 MiB GLB is automatically Draco-optimized before caching!
      const inspected = await inspectGlbBufferAsync(result.bytes, {
        strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
      });
      expect(inspected.geometryVerified).toBe(true);
      expect(inspected.extensionsUsed).toContain("KHR_draco_mesh_compression");
      expect(result.bytes.length).toBeLessThan(glb.length);
      if (i === 0) optimizedHash = sha256Hex(result.bytes);
      else expect(sha256Hex(result.bytes)).toBe(optimizedHash);
    }
  }
  const completed = job("model3d", operationId)!;
  expect(completed).toMatchObject({ status: "completed", contentHash: optimizedHash, providerJobId: "crate-task" });
  expect(JSON.stringify(completed)).not.toContain("signature=");
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  await runtime.disposeAll();
  const noNetwork = vi.fn<typeof fetch>();
  const reopened = openRuntime(noNetwork, new InMemorySecretStore());
  const operation = { kind: "model3d", operationId } as const;
  expect(reopened.readCompletedMediaOperationHashes(projectId, [operation])).toEqual(new Map([[optimizedHash, [operation]]]));
  expect(reopened.readCompletedMediaOperationHashes("other-project", [operation]).size).toBe(0);
  const res = await reopened.resumeMediaOperation(projectId, "model3d", operationId, signal);
  expect(res.kind).toBe("model3d");
  if (res.kind === "model3d" && res.result.outcome === "completed") expect(sha256Hex(res.result.bytes)).toBe(optimizedHash);
  else expect.fail("Expected verified GLB bytes after restart");
  expect(noNetwork).not.toHaveBeenCalled();
});

it("tests Voxa 3D MCP connection (tools/list + get_balance) and generates + caches locally Draco-optimized GLB skipping create_export", async () => {
  const { openRuntime, job } = await fixture();
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const operationId = "voxa-mcp-crate";
  const seenTools: string[] = [];

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url === "https://voxa3d.ai/mcp") {
      expect(headers.get("authorization")).toBe("Bearer vx_live_test_runtime_secret_9876");
      expect(headers.get("accept")).toContain("application/json");
      const rpc = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "get_balance" }] },
        });
      }
      const name = rpc.params?.name ?? "";
      seenTools.push(name);
      const wrap = (payload: unknown) =>
        Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
        });
      if (name === "get_balance") return wrap({ balance_exact: "180" });
      if (name === "text_to_3d") {
        expect(job("model3d", operationId)).toMatchObject({ status: "claimed", idempotencyKey: operationId });
        expect(rpc.params?.arguments?.idempotency_key).toBe(job("model3d", operationId)?.jobId);
        return wrap({ id: "voxa_rt_task_01", status: "PENDING" });
      }
      if (name === "get_task") {
        return wrap({
          id: "voxa_rt_task_01",
          mode: "textured",
          status: "SUCCEEDED",
          progress: 100,
          model_urls: { glb: "https://cdn.voxa3d.ai/raw.glb?signature=private" },
        });
      }
      throw new Error(`Unexpected Voxa tool: ${name}`);
    }
    if (url.startsWith("https://cdn.voxa3d.ai/raw.glb")) {
      expect(headers.get("authorization")).toBeNull();
      return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const runtime = openRuntime(fetchImpl);
  const probe = await runtime.testByok({ providerId: "voxa3d" });
  expect(probe.ok).toBe(true);
  expect(probe.replyPreview).toContain("3 个工具");
  expect(probe.replyPreview).toContain("180 积分");

  const generated = await runtime.generateModel3d(
    {
      projectId,
      idempotencyKey: operationId,
      providerId: "voxa3d",
      modelId: "textured",
      prompt: "Stylized wooden crate",
      targetPolycount: 10000,
    },
    signal,
  );
  expect(generated.outcome).toBe("completed");
  let optimizedHash = "";
  if (generated.outcome === "completed") {
    optimizedHash = sha256Hex(generated.bytes);
    const inspected = await inspectGlbBufferAsync(generated.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(inspected.geometryVerified).toBe(true);
    expect(inspected.extensionsUsed).toContain("KHR_draco_mesh_compression");
  }
  // Voxa skips cloud create_export completely and pulls watertight model_urls.glb directly!
  expect(seenTools).toEqual(["get_balance", "text_to_3d", "get_task"]);
  expect(JSON.stringify(job("model3d", operationId))).not.toContain("signature=");
  expect(JSON.stringify(job("model3d", operationId))).not.toContain("vx_live_test_runtime_secret_9876");

  await runtime.disposeAll();
  const noNetwork = vi.fn<typeof fetch>();
  const reopened = openRuntime(noNetwork, new InMemorySecretStore());
  const resumed = await reopened.resumeMediaOperation(projectId, "model3d", operationId, signal);
  expect(resumed.kind).toBe("model3d");
  if (resumed.kind === "model3d" && resumed.result.outcome === "completed") {
    expect(sha256Hex(resumed.result.bytes)).toBe(optimizedHash);
  } else {
    expect.fail("Expected cached Voxa3D GLB after restart");
  }
  expect(noNetwork).not.toHaveBeenCalled();
});

it("keeps slow Voxa 3D generation running in host background across bounded waitBudgetMs and collects via resumeMediaOperation", async () => {
  const { openRuntime } = await fixture();
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const hash = sha256Hex(glb);
  const operationId = "voxa-bounded-bg";
  let textTo3dCalls = 0;
  let releaseReady!: () => void;
  let ready = false;
  const gate = new Promise<void>((resolve) => {
    releaseReady = () => {
      ready = true;
      resolve();
    };
  });

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url === "https://voxa3d.ai/mcp") {
      const rpc = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params?: { name?: string };
      };
      const wrap = (payload: unknown) =>
        Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
        });
      const name = rpc.params?.name ?? "";
      if (name === "text_to_3d") {
        textTo3dCalls += 1;
        return wrap({ id: "voxa_slow_01", status: "PENDING" });
      }
      if (name === "get_task") {
        if (!ready) {
          await new Promise((r) => setTimeout(r, 15));
          return wrap({ id: "voxa_slow_01", mode: "textured", status: "IN_PROGRESS", progress: 45, model_urls: {} });
        }
        return wrap({
          id: "voxa_slow_01",
          mode: "textured",
          status: "SUCCEEDED",
          progress: 100,
          model_urls: { glb: "https://cdn.voxa3d.ai/slow.glb" },
        });
      }
      if (name === "create_export") {
        return wrap({ id: "exp_slow_01", status: "ready", model_url: "https://cdn.voxa3d.ai/slow.glb" });
      }
    }
    if (url === "https://cdn.voxa3d.ai/slow.glb") {
      return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const runtime = openRuntime(fetchImpl);
  const first = await runtime.generateModel3d(
    {
      projectId,
      idempotencyKey: operationId,
      providerId: "voxa3d",
      modelId: "textured",
      prompt: "Slow soldier",
      targetPolycount: 10000,
    },
    signal,
    // Allow enough headroom on Windows NTFS SQLite WAL sync for submit + first progress poll before returning pending.
    { waitBudgetMs: 600 },
  );
  expect(first).toMatchObject({
    outcome: "pending",
    provider: "voxa3d",
    model: "textured",
    providerJobId: "voxa_slow_01",
    progressPct: 45,
  });
  expect(textTo3dCalls).toBe(1);

  releaseReady();
  await gate;
  const collected = await runtime.resumeMediaOperation(projectId, "model3d", operationId, signal, {
    waitBudgetMs: 10_000,
  });
  expect(collected.kind).toBe("model3d");
  if (collected.kind === "model3d" && collected.result.outcome === "completed") {
    const inspected = await inspectGlbBufferAsync(collected.result.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(inspected.geometryVerified).toBe(true);
    expect(inspected.extensionsUsed).toContain("KHR_draco_mesh_compression");
  } else {
    expect.fail(`Expected completed background 3D model, got ${JSON.stringify(collected)}`);
  }
  expect(textTo3dCalls).toBe(1);
});

it("keeps pure synchronous blocking media requests running in background across bounded waitBudgetMs without progress APIs", async () => {
  const { openRuntime } = await fixture();
  const audio = synthesizeProceduralWavBuffer({ preset: "coin" }).wavBuffer;
  const operationId = "blocking-music-bg";
  let postCount = 0;
  let releaseHttp!: () => void;
  const httpGate = new Promise<void>((resolve) => {
    releaseHttp = resolve;
  });

  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    postCount += 1;
    expect(init?.method).toBe("POST");
    await httpGate;
    return new Response(new Uint8Array(audio), { status: 200, headers: { "Content-Type": "audio/wav" } });
  });

  const runtime = openRuntime(fetchImpl);
  const first = await runtime.generateMusic(
    { projectId, idempotencyKey: operationId, providerId: "elevenlabs", prompt: "tactical synth loop", durationSec: 12 },
    signal,
    { waitBudgetMs: 45 },
  );
  expect(first).toMatchObject({
    outcome: "pending",
    provider: "elevenlabs",
  });
  expect(postCount).toBe(1);

  setTimeout(() => releaseHttp(), 20);
  const collected = await runtime.resumeMediaOperation(projectId, "music", operationId, signal, {
    waitBudgetMs: 5_000,
  });
  expect(collected).toMatchObject({
    kind: "music",
    operationId,
    result: { outcome: "completed", bytesBase64: audio.toString("base64") },
  });
  expect(postCount).toBe(1);
});

it("commits 3D locally in queued state for instant 0-wait return, rejects fingerprint collision on active job, and recovers after provider/key removal", async () => {
  const { openRuntime, job } = await fixture();
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const hash = sha256Hex(glb);
  const operationId = "voxa-zero-wait-collision";
  let releaseSubmit!: () => void;
  const submitGate = new Promise<void>((resolve) => {
    releaseSubmit = resolve;
  });

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url === "https://voxa3d.ai/mcp") {
      const rpc = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
      const wrap = (payload: unknown) =>
        Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
        });
      const name = rpc.params?.name ?? "";
      if (name === "text_to_3d") {
        await submitGate;
        return wrap({ id: "voxa_zero_task_01", status: "PENDING" });
      }
      if (name === "get_task") {
        return wrap({
          id: "voxa_zero_task_01",
          mode: "textured",
          status: "SUCCEEDED",
          progress: 100,
          model_urls: { glb: "https://cdn.voxa3d.ai/zero.glb" },
        });
      }
      if (name === "create_export") {
        return wrap({ id: "exp_zero_01", status: "ready", model_url: "https://cdn.voxa3d.ai/zero.glb" });
      }
    }
    if (url === "https://cdn.voxa3d.ai/zero.glb") {
      return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const runtime = openRuntime(fetchImpl);
  const readyNotices: Array<{ kind: string; operationId: string; outcome: string }> = [];
  const unsub = runtime.subscribeMediaJobReady((notice) => {
    readyNotices.push({ kind: notice.kind, operationId: notice.operationId, outcome: notice.outcome });
  });
  try {
    const t0 = Date.now();
    const accepted = await runtime.generateModel3d(
      {
        projectId,
        idempotencyKey: operationId,
        providerId: "voxa3d",
        modelId: "textured",
        prompt: "Armored turret",
        collectionOptions: { outputPath: "assets/turret.glb", assetProfile: "static" },
      },
      signal,
      { waitBudgetMs: 0 },
    );
    // Cold SQLite WAL sync on Windows NTFS can exceed 100ms, while staying well under remote generation latency.
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(accepted).toMatchObject({
      outcome: "pending",
      provider: "voxa3d",
      model: "textured",
    });
    if (accepted.outcome === "pending") {
      // Never fabricate providerJobId before remote submit returns!
      expect(accepted.providerJobId).toBeUndefined();
      expect(accepted.jobId).toBeTruthy();
    }
    expect(job("model3d", operationId)?.status).toBe("queued");

    // Different prompt reusing the same active operationId MUST fail fingerprint check before attaching!
    await expect(
      runtime.generateModel3d(
        {
          projectId,
          idempotencyKey: operationId,
          providerId: "voxa3d",
          modelId: "textured",
          prompt: "Completely different helicopter",
        },
        signal,
        { waitBudgetMs: 0 },
      ),
    ).rejects.toBeInstanceOf(MediaJobFingerprintMismatchError);

    releaseSubmit();
    await vi.waitFor(() => expect(readyNotices).toContainEqual({ kind: "model3d", operationId, outcome: "completed" }));
    const collected = await runtime.resumeMediaOperation(projectId, "model3d", operationId, signal, {
      waitBudgetMs: 10_000,
    });
    expect(collected).toMatchObject({
      kind: "model3d",
      operationId,
      collectionOptions: { outputPath: "assets/turret.glb", assetProfile: "static" },
    });
    if (collected.kind === "model3d" && collected.result.outcome === "completed") {
      const inspected = await inspectGlbBufferAsync(collected.result.bytes, {
        strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
      });
      expect(inspected.geometryVerified).toBe(true);
      expect(inspected.extensionsUsed).toContain("KHR_draco_mesh_compression");
    } else {
      expect.fail(`Expected completed 3D outcome, got ${JSON.stringify(collected)}`);
    }
    expect(readyNotices).toHaveLength(1);
  } finally {
    unsub();
    releaseSubmit();
  }

  // Reopen with ZERO credentials configured: cached receipt MUST still be recoverable!
  await runtime.disposeAll();
  const emptyRuntime = openRuntime(vi.fn<typeof fetch>(), new InMemorySecretStore());
  const resumed = await emptyRuntime.resumeMediaOperation(projectId, "model3d", operationId, signal, {
    waitBudgetMs: 0,
  });
  expect(resumed.kind).toBe("model3d");
  if (resumed.kind === "model3d" && resumed.result.outcome === "completed") {
    expect(sha256Hex(resumed.result.bytes)).toBe(job("model3d", operationId)?.contentHash);
  } else {
    expect.fail("Expected completed receipt recovery without credentials");
  }
});

it("journals async image and speech operations with reference-byte fingerprinting, 0-wait queuing, and restart resume", async () => {
  const { openRuntime, job } = await fixture();
  const pngBytes = encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array(2 * 2 * 4).fill(180),
  });
  const refA = Buffer.from([1, 2, 3, 4]).toString("base64");
  const refB = Buffer.from([9, 8, 7, 6]).toString("base64");
  const wavBytes = synthesizeProceduralWavBuffer({ preset: "coin" }).wavBuffer;

  let releaseImage!: () => void;
  const imgGate = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });

  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.includes("/images/")) {
      await imgGate;
      return Response.json({
        data: [{ b64_json: pngBytes.toString("base64") }],
      });
    }
    if (url.includes("/audio/speech")) {
      return new Response(new Uint8Array(wavBytes), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const runtime = openRuntime(fetchImpl);
  try {
    const imgAccepted = await runtime.generateImageOperation(
      {
        projectId,
        idempotencyKey: "op-img-async-1",
        providerId: "openai",
        modelId: DEFAULT_OPENAI_UI_IMAGE_MODEL,
        prompt: "Isometric mech icon",
        transparentBackground: true,
        referenceImages: [{ dataBase64: refA, mediaType: "image/png", role: "style-reference" }],
        collectionOptions: {
          outputPath: "assets/mech.png",
          transparentBackground: true,
          appliedArtDirection: true,
        },
      },
      signal,
      { waitBudgetMs: 0 },
    );
    expect(imgAccepted).toMatchObject({ outcome: "pending", provider: "openai", model: DEFAULT_OPENAI_UI_IMAGE_MODEL });

    // Different reference bytes with same operationId MUST be rejected by fingerprint!
    await expect(
      runtime.generateImageOperation(
        {
          projectId,
          idempotencyKey: "op-img-async-1",
          providerId: "openai",
          modelId: DEFAULT_OPENAI_UI_IMAGE_MODEL,
          prompt: "Isometric mech icon",
          transparentBackground: true,
          referenceImages: [{ dataBase64: refB, mediaType: "image/png", role: "style-reference" }],
        },
        signal,
        { waitBudgetMs: 0 },
      ),
    ).rejects.toBeInstanceOf(MediaJobFingerprintMismatchError);

    releaseImage();
    const imgDone = await runtime.resumeMediaOperation(projectId, "image", "op-img-async-1", signal, {
      waitBudgetMs: 5_000,
    });
    expect(imgDone).toMatchObject({
      kind: "image",
      operationId: "op-img-async-1",
      collectionOptions: { outputPath: "assets/mech.png", transparentBackground: true, appliedArtDirection: true },
      result: { outcome: "completed", bytesBase64: pngBytes.toString("base64") },
    });
    expect(job("image", "op-img-async-1")?.status).toBe("completed");

    // Journaled speech operation
    const ttsDone = await runtime.generateTtsOperation(
      {
        projectId,
        idempotencyKey: "op-speech-async-1",
        providerId: "openai",
        text: "Objective secured!",
        voice: "alloy",
        collectionOptions: { outputPath: "assets/vo/win.wav" },
      },
      signal,
      { waitBudgetMs: 5_000 },
    );
    expect(ttsDone).toMatchObject({
      outcome: "completed",
      provider: "openai",
      bytesBase64: wavBytes.toString("base64"),
    });
    expect(job("speech", "op-speech-async-1")?.status).toBe("completed");
  } finally {
    releaseImage();
  }

  // Reopen with zero credentials -> both image and speech recover from disk cache
  await runtime.disposeAll();
  const offline = openRuntime(vi.fn<typeof fetch>(), new InMemorySecretStore());
  await expect(offline.resumeMediaOperation(projectId, "image", "op-img-async-1", signal, { waitBudgetMs: 0 })).resolves.toMatchObject({
    kind: "image",
    result: { outcome: "completed", bytesBase64: pngBytes.toString("base64") },
  });
  await expect(offline.resumeMediaOperation(projectId, "speech", "op-speech-async-1", signal, { waitBudgetMs: 0 })).resolves.toMatchObject({
    kind: "speech",
    result: { outcome: "completed", bytesBase64: wavBytes.toString("base64") },
  });
});

it("P0-3 & P1-6: DesktopMediaExecutor routes Voxa image-to-3d with 100k hero tier, skips create_export, falls back legacy lowpoly_textured, and exposes friendly pending phase", async () => {
  const { openRuntime, job } = await fixture();
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const pngBytes = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
  let createExportCalls = 0;
  let imageModeSeen: string | undefined;
  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://cdn.voxa3d.ai/raw.glb")) {
      await downloadGate;
      return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
    }
    const rpc = JSON.parse(String(init?.body)) as {
      id: number;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const wrap = (payload: unknown) =>
      Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
      });
    const name = rpc.params?.name ?? "";
    if (name === "upload_image") return wrap({ id: "img_voxa_01" });
    if (name === "image_to_3d") {
      imageModeSeen = String(rpc.params?.arguments?.mode ?? "");
      return wrap({ id: "task_voxa_i23d_01", status: "PENDING" });
    }
    if (name === "get_task") {
      return wrap({
        id: "task_voxa_i23d_01",
        mode: "textured",
        status: "SUCCEEDED",
        progress: 100,
        model_urls: { glb: "https://cdn.voxa3d.ai/raw.glb" },
      });
    }
    if (name === "create_export") {
      createExportCalls += 1;
      throw new Error("create_export should not be called by default");
    }
    throw new Error(`Unexpected Voxa tool: ${name}`);
  });

  const runtime = openRuntime(fetchImpl);
  try {
    const accepted = await runtime.generateModel3d(
      {
        projectId,
        idempotencyKey: "op-voxa-i23d-hero",
        providerId: "voxa3d",
        modelId: "lowpoly_textured",
        mode: "image-to-3d",
        prompt: "Astral hero from concept art",
        referenceImage: {
          dataBase64: pngBytes.toString("base64"),
          mediaType: "image/png",
        },
      },
      signal,
      { waitBudgetMs: 0 },
    );
    expect(accepted).toMatchObject({
      outcome: "pending",
      provider: "voxa3d",
      model: "textured",
      phase: "queued",
      stageMessage: expect.stringContaining("排队等待空位"),
    });

    releaseDownload();
    const collected = await runtime.resumeMediaOperation(projectId, "model3d", "op-voxa-i23d-hero", signal, {
      waitBudgetMs: 5_000,
    });
    expect(collected.kind).toBe("model3d");
    expect(collected.result.outcome).toBe("completed");
    expect(imageModeSeen).toBe("textured");
    expect(createExportCalls).toBe(0);
    expect(job("model3d", "op-voxa-i23d-hero")?.model3dResume).toMatchObject({
      assetTier: "hero",
      targetPolycount: 100_000,
    });
  } finally {
    releaseDownload();
    await runtime.disposeAll();
  }
});

it("dispatches MiniMax music/TTS, fal.ai SFX, and custom OpenAI-compat audio gateways through the paid media journal", async () => {
  const { root, openRuntime, job } = await fixture();
  const wav = synthesizeProceduralWavBuffer({ preset: "coin", durationSec: 0.25 }).wavBuffer;

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url === "https://api.minimax.io/v1/music_generation") {
      expect(headers.get("authorization")).toBe("Bearer test-minimax-api-key");
      expect(job("music", "op-minimax-bgm")?.status).toBe("claimed");
      return Response.json({
        base_resp: { status_code: 0, status_msg: "success" },
        data: { audio: wav.toString("hex") },
      });
    }
    if (url === "https://api.minimax.io/v1/t2a_v2") {
      expect(headers.get("authorization")).toBe("Bearer test-minimax-api-key");
      expect(job("speech", "op-minimax-tts")?.status).toBe("claimed");
      return Response.json({
        base_resp: { status_code: 0, status_msg: "success" },
        data: { audio: wav.toString("hex") },
      });
    }
    if (url === "https://queue.fal.run/fal-ai/stable-audio-25/text-to-audio") {
      expect(headers.get("authorization")).toBe("Key test-fal-api-key");
      expect(job("sfx", "op-fal-sfx")?.status).toBe("claimed");
      return Response.json({ audio_file: { url: "https://v3.fal.media/files/sword.wav" } });
    }
    if (url === "https://v3.fal.media/files/sword.wav") {
      expect(headers.get("authorization")).toBeNull();
      return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
    }
    if (url === "https://queue.fal.run/cassetteai/music-generator") {
      expect(headers.get("authorization")).toBe("Key test-fal-api-key");
      expect(job("music", "op-fal-music")?.status).toBe("claimed");
      return new Response(new Uint8Array(wav));
    }
    if (url === "http://127.0.0.1:9455/v1/audio/sound-effects") {
      expect(headers.get("authorization")).toBeNull();
      expect(job("sfx", "op-compat-sfx")?.status).toBe("claimed");
      return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
    }
    if (url === "http://127.0.0.1:9455/v1/audio/music") {
      expect(headers.get("authorization")).toBeNull();
      expect(job("music", "op-compat-music")?.status).toBe("claimed");
      return Response.json({ data: [{ b64_json: wav.toString("base64") }] });
    }
    if (url === "https://queue.fal.run/cassetteai/sound-effects-generator") {
      return new Response(JSON.stringify({ detail: "Invalid API key test-fal-api-key" }), { status: 401 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const runtime = openRuntime(fetchImpl);
  await runtime.saveSettings({
    ...(await runtime.getSettings()),
    customProviders: [
      {
        id: "local-compat-audio",
        displayName: "Local Compat Audio",
        enabled: true,
        baseUrl: "http://127.0.0.1:9455/v1",
        capabilities: ["sfx", "music"],
        llmProtocol: "openai-completions",
        sfxProtocol: "openai-compat-sfx",
        musicProtocol: "openai-compat-music",
        llmModels: [],
        imageModels: [],
        speechModels: [],
        sfxModels: ["sfx-local"],
        musicModels: ["music-local"],
        model3dModels: [],
      },
    ],
  });

  // 1. MiniMax Music journaled + idempotent replay
  const mmMusic = await runtime.generateMusic(
    { projectId, idempotencyKey: "op-minimax-bgm", providerId: "minimax", prompt: "cozy village flute loop", durationSec: 12 },
    signal,
  );
  expect(mmMusic).toMatchObject({ outcome: "completed", provider: "minimax", model: "music-3.0", mediaType: "audio/wav" });
  const mmMusicReplay = await runtime.generateMusic(
    { projectId, idempotencyKey: "op-minimax-bgm", providerId: "minimax", prompt: "cozy village flute loop", durationSec: 12 },
    signal,
  );
  expect(mmMusicReplay).toMatchObject({ outcome: "completed", bytesBase64: wav.toString("base64") });
  expect(job("music", "op-minimax-bgm")).toMatchObject({ status: "completed", contentHash: sha256Hex(wav) });

  // 2. MiniMax TTS
  const mmTts = await runtime.generateTtsOperation(
    { projectId, idempotencyKey: "op-minimax-tts", providerId: "minimax", text: "准备出发！" },
    signal,
  );
  expect(mmTts).toMatchObject({ outcome: "completed", provider: "minimax", model: "speech-02-hd", voice: "male-qn-qingse" });

  // 3. fal.ai SFX with external URL download
  const falSfx = await runtime.generateSfx(
    { projectId, idempotencyKey: "op-fal-sfx", providerId: "fal", prompt: "sword clang", durationSec: 1.5 },
    signal,
  );
  expect(falSfx).toMatchObject({ outcome: "completed", provider: "fal", mediaType: "audio/wav" });
  expect(path.dirname(job("sfx", "op-fal-sfx")!.localPath!)).toBe(path.join(root, "media-artifacts"));

  // 4. Custom OpenAI-compat keyless localhost gateway
  const customSfx = await runtime.generateSfx(
    { projectId, idempotencyKey: "op-compat-sfx", providerId: "local-compat-audio", prompt: "coin pickup", durationSec: 1.0 },
    signal,
  );
  expect(customSfx).toMatchObject({ outcome: "completed", provider: "local-compat-audio", model: "sfx-local" });

  await expect(runtime.generateMusic({
    projectId, idempotencyKey: "op-compat-music", providerId: "local-compat-audio", prompt: "Menu theme",
  }, signal)).resolves.toMatchObject({ outcome: "completed", model: "music-local" });
  await expect(runtime.generateMusic({
    projectId, idempotencyKey: "op-fal-music", providerId: "fal", model: "cassetteai/music-generator", prompt: "Menu theme",
  }, signal)).resolves.toMatchObject({ outcome: "completed", provider: "fal" });

  // 5. Pre-execution 401 from fal.ai records confirmedNotExecuted=true (retryable) with redacted secret
  const authFail = await runtime.generateSfx(
    {
      projectId,
      idempotencyKey: "op-fal-auth-fail",
      providerId: "fal",
      model: "cassetteai/sound-effects-generator",
      prompt: "laser",
    },
    signal,
  );
  expect(authFail).toMatchObject({ outcome: "failed", retryable: true });
  expect(JSON.stringify(authFail)).not.toContain("test-fal-api-key");
  expect(job("sfx", "op-fal-auth-fail")?.confirmedNotExecuted).toBe(true);

  await runtime.disposeAll();
  const noFetch = vi.fn<typeof fetch>();
  const reopened = openRuntime(noFetch, new InMemorySecretStore());
  const paidOperations = [
    ["music", "op-minimax-bgm"],
    ["speech", "op-minimax-tts"],
    ["sfx", "op-fal-sfx"],
    ["music", "op-fal-music"],
    ["sfx", "op-compat-sfx"],
    ["music", "op-compat-music"],
  ] as const;
  for (const [kind, operationId] of paidOperations) {
    expect(job(kind, operationId)).toMatchObject({ status: "completed", contentHash: sha256Hex(wav) });
    await expect(reopened.resumeMediaOperation(projectId, kind, operationId, signal))
      .resolves.toMatchObject({ result: { outcome: "completed", bytesBase64: wav.toString("base64") } });
  }
  expect(noFetch).not.toHaveBeenCalled();
});

it("resumes a known fal.ai queue receipt after a connection loss and restart with GET requests only", async () => {
  const { openRuntime, job } = await fixture();
  const wav = synthesizeProceduralWavBuffer({ preset: "coin", durationSec: 0.25 }).wavBuffer;
  const requestId = "12345678-1234-4321-8123-1234567890ab";
  const endpoint = "https://queue.fal.run/fal-ai/stable-audio-25";
  const resultUrl = endpoint + "/requests/" + requestId;
  const statusUrl = resultUrl + "/status";
  const operationId = "recover-paid-fal";
  const request = { projectId, idempotencyKey: operationId, providerId: "fal", prompt: "Game theme" };
  const initialFetch = vi.fn<typeof fetch>(async (input, init) => {
    if (init?.method === "POST") {
      expect(String(input)).toBe(endpoint + "/text-to-audio");
      return Response.json({ status: "IN_QUEUE", request_id: requestId, status_url: statusUrl, response_url: resultUrl });
    }
    expect(String(input)).toBe(statusUrl);
    expect(job("music", operationId)).toMatchObject({ status: "submitted", providerJobId: requestId, ownerPid: process.pid });
    return new Response(null, { status: 401 });
  });
  const initial = openRuntime(initialFetch);
  await expect(initial.generateMusic(request, signal)).resolves.toMatchObject({
    outcome: "unknown_outcome", providerJobId: requestId,
  });
  const receipt = job("music", operationId);
  expect(receipt).toMatchObject({
    status: "unknown_outcome", confirmedNotExecuted: false,
    checkpoint: { falQueueEndpointFingerprint: sha256Hex(Buffer.from(endpoint)) },
  });
  expect(JSON.stringify(receipt)).not.toContain(endpoint);
  await initial.disposeAll();

  const readFetch = vi.fn<typeof fetch>(async (input, init) => {
    expect(init?.method).toBe("GET");
    if (String(input) === statusUrl) return Response.json({ status: "COMPLETED" });
    expect(String(input)).toBe(resultUrl);
    return new Response(new Uint8Array(wav));
  });
  const reopened = openRuntime(readFetch);
  await expect(reopened.resumeMediaOperation(projectId, "music", operationId, signal))
    .resolves.toMatchObject({ result: { outcome: "completed", bytesBase64: wav.toString("base64") } });
  await expect(reopened.generateMusic(request, signal)).resolves.toMatchObject({ outcome: "completed" });
  expect(initialFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect(readFetch).toHaveBeenCalledTimes(2);
});

it("keeps free procedural SFX and music out of the paid-job journal", async () => {
  const { root, openRuntime, job } = await fixture();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const runtime = openRuntime(fetch);
  const base = { projectId, providerId: "pressmake-procedural", prompt: "warm game audio", durationSec: 3 };
  await expect(runtime.generateSfx({ ...base, idempotencyKey: "free-sfx" }, signal))
    .resolves.toMatchObject({ outcome: "completed", mediaType: "audio/wav", journaled: false });
  await expect(runtime.generateMusic({ ...base, idempotencyKey: "free-music" }, signal))
    .resolves.toMatchObject({ outcome: "completed", mediaType: "audio/wav", journaled: false });
  await expect(realpath(path.join(root, "media-jobs.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(job("sfx", "free-sfx")).toBeNull();
  expect(job("music", "free-music")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("retains regenerated procedural audio for verification and returns its journal job ID on recovery", async () => {
  const { openRuntime, job } = await fixture();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const runtime = openRuntime(fetch);
  const request = {
    projectId, providerId: "pressmake-procedural", prompt: "game audio",
    idempotencyKey: "fresh-sfx-operation", retainForAdoption: true,
  };
  const generated = await runtime.generateSfx(request, signal);
  const receipt = job("sfx", request.idempotencyKey);
  expect(receipt).toMatchObject({ status: "completed", contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(generated).toMatchObject({ outcome: "completed", jobId: receipt?.jobId });
  expect(receipt?.jobId).not.toBe(request.idempotencyKey);
  const recovered = await runtime.resumeMediaOperation(projectId, "sfx", request.idempotencyKey, signal);
  expect(recovered).toMatchObject({ kind: "sfx", operationId: request.idempotencyKey, result: generated });
  expect(fetch).not.toHaveBeenCalled();
});

it("Round 3 Lane C: kill/reopen receipt polling (0 extra POSTs), repeated clicks, zero-cred recovery, project isolation, unknown receipt, corrupted SHA, destination conflict, and explicit adoption preserving playable previewRev/CAS", async () => {
  const { root, openRuntime, job } = await fixture();
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const glbSha = sha256Hex(glb);
  const journalPath = path.join(root, "media-jobs.sqlite");
  const projDir = path.join(root, "playable-proj");
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 170, 240, 255]) });
  const stubPlaytest: PlaytestExecutor = {
    suiteVersion: "2.0.0",
    async run(params) {
      await mkdir(params.evidenceOutputDir, { recursive: true });
      const rel = (p: string) =>
        params.evidenceBaseDir ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(p)).split(path.sep).join("/") : p;
      const frames: string[] = [];
      for (const vp of params.profile.viewports) {
        const abs = path.join(params.evidenceOutputDir, `${vp.id}.png`);
        await writeFile(abs, png1x1);
        frames.push(rel(abs));
      }
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-media-${Math.random().toString(36).slice(2, 8)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium", browserVersion: "136.0.0.0", gpuBackend: "angle-metal", renderMode: "hardware",
          webgl2Available: true, viewportId: vp.id, viewportWidth: vp.width, viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp, idx) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id, viewportId: vp.id, name: id, mandatory: true, passed: true, screenshotPath: frames[idx]!,
          })),
        ),
        contactSheetPaths: frames,
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 10,
        createdAt: "2026-12-09T00:00:00.000Z",
      });
    },
  };
  const host = new StudioHost({ playtest: stubPlaytest, mediaJobsDbPath: journalPath });
  try {
    const created = await host.createProject({
      targetDir: projDir,
      name: "Stage Preserved",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const projectId = created.project.projectId;
    const beforeSnap = (await host.getProjectState())!;
    const beforeRev = beforeSnap.pointers.previewRev;
    const beforeCas = beforeSnap.pointers.casVersion;
    const beforeArtifactSha = beforeSnap.revisions[0]?.artifactDigestHex;
    expect(beforeRev).not.toBeNull();
    expect(beforeArtifactSha).toMatch(/^[a-f0-9]{64}$/);

    let postSubmits = 0;
    let pollGets = 0;
    let downloads = 0;

    // 1. Seed a durable SQLite submitted 3D job (simulating process kill right after receiving provider receipt!)
    const opId = "op-r3c-restart-3d";
    const unknownOpId = "op-r3c-unknown-receipt";
    const seededJournal = new MediaJobJournal(journalPath);
    let realJobId!: string;
    try {
      const claimed = seededJournal.claimSubmission({
        projectId,
        kind: "model3d",
        providerId: "tripo",
        providerAccountId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: opId,
        requestFingerprint: sha256Hex("tripo-crate-request"),
        ownerPid: 999_999, // dead PID
        model3dResume: {
          protocol: "tripo-3d",
          endpointFingerprint: computeCanonicalFingerprint({
            protocol: "tripo-3d",
            url: "https://openapi.tripo3d.ai/v3",
          }),
          mode: "text-to-3d",
          refine: false,
          pbr: true,
          targetPolycount: 50_000,
          assetProfile: "static",
        },
        collectionOptions: {
          assetProfile: "static",
          outputPath: "assets/models/crate.glb",
          expectedOutputBaseHash: null,
        },
      });
      seededJournal.recordRemoteSubmitted(claimed.job.jobId, {
        providerJobId: "tripo-task-restart-42",
        expectedVersion: claimed.job.version,
      });
      realJobId = claimed.job.jobId;

      // Also seed a crashed-before-receipt job (claimed with dead PID, no providerJobId -> unknown_outcome)
      seededJournal.claimSubmission({
        projectId,
        kind: "model3d",
        providerId: "tripo",
        providerAccountId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: unknownOpId,
        requestFingerprint: sha256Hex("tripo-unknown"),
        ownerPid: 999_998,
      });
    } finally {
      seededJournal.close();
    }

    // 2. Fake local provider: rejects any POST, serves GET poll + GLB download only!
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        postSubmits += 1;
        throw new Error(`Resume must NEVER POST a new provider job (${url})`);
      }
      if (url.includes("/tasks/tripo-task-restart-42")) {
        pollGets += 1;
        return Response.json({
          code: 0,
          data: {
            task_id: "tripo-task-restart-42",
            status: "success",
            progress: 100,
            output: { pbr_model: "https://cdn.tripo3d.ai/models/crate-42.glb" },
          },
        });
      }
      if (url === "https://cdn.tripo3d.ai/models/crate-42.glb") {
        downloads += 1;
        return new Response(new Uint8Array(glb), {
          status: 200,
          headers: { "Content-Type": "model/gltf-binary" },
        });
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    });

    // 3. Reopen runtime after kill: resume polls/downloads ONLY (0 POSTs!) and preserves persisted collectionOptions.assetProfile="static"
    const reopened = openRuntime(fetchImpl);
    const firstResume = await reopened.resumeMediaOperation(projectId, "model3d", opId, signal, { waitBudgetMs: 5_000 });
    expect(firstResume).toMatchObject({
      kind: "model3d",
      operationId: opId,
      collectionOptions: { assetProfile: "static", outputPath: "assets/models/crate.glb" },
      result: { outcome: "completed" },
    });
    expect(job("model3d", opId, projectId)).toMatchObject({ jobId: realJobId, status: "completed" });
    const cachedGlbSha =
      firstResume.kind === "model3d" && firstResume.result.outcome === "completed"
        ? sha256Hex(firstResume.result.bytes)
        : "";
    expect(cachedGlbSha).toMatch(/^[a-f0-9]{64}$/);
    expect(glbSha).toMatch(/^[a-f0-9]{64}$/);
    expect(postSubmits).toBe(0);
    expect(pollGets).toBe(1);
    expect(downloads).toBe(1);

    // 4. Repeated resume clicks hit verified cache with 0 extra network calls (0 POSTs, 0 extra polls/downloads)
    const secondResume = await reopened.resumeMediaOperation(projectId, "model3d", opId, signal, { waitBudgetMs: 0 });
    expect(secondResume.result).toMatchObject({ outcome: "completed" });
    expect(postSubmits).toBe(0);
    expect(pollGets).toBe(1);
    expect(downloads).toBe(1);

    // 5. Same operationId in another project is rejected!
    await expect(
      reopened.resumeMediaOperation("other-project", "model3d", opId, signal, { waitBudgetMs: 0 }),
    ).rejects.toThrow(/current project/);

    // 6. Unknown receipt (crashed before providerJobId) returns unknown_outcome with 0 provider POSTs!
    const unknownRes = await reopened.resumeMediaOperation(projectId, "model3d", unknownOpId, signal, { waitBudgetMs: 0 });
    expect(unknownRes.result.outcome).toBe("unknown_outcome");
    expect(postSubmits).toBe(0);

    // 7. Reopen with ZERO credentials configured: completed job still recovers from verified local cache!
    await reopened.disposeAll();
    const offlineFetch = vi.fn<typeof fetch>();
    const offlineRuntime = openRuntime(offlineFetch, new InMemorySecretStore());
    const offlineRes = await offlineRuntime.resumeMediaOperation(projectId, "model3d", opId, signal, { waitBudgetMs: 0 });
    expect(offlineRes.kind).toBe("model3d");
    if (offlineRes.kind === "model3d" && offlineRes.result.outcome === "completed") {
      expect(sha256Hex(offlineRes.result.bytes)).toBe(cachedGlbSha);
      expect(offlineRes.collectionOptions?.assetProfile).toBe("static");
    } else {
      expect.fail("Expected completed model3d recovery without credentials");
    }

    await expect(offlineRuntime.resumeMediaOperation(projectId, "model3d", opId, signal, { waitBudgetMs: 0 }))
      .resolves.toMatchObject({ result: { outcome: "completed" } });
    await expect(readFile(path.join(projDir, "assets/models/crate.glb"))).rejects.toMatchObject({ code: "ENOENT" });
    const afterResumeSnap = (await host.getProjectState())!;
    expect(afterResumeSnap.pointers.previewRev).toBe(beforeRev);
    expect(afterResumeSnap.pointers.casVersion).toBe(beforeCas);
    expect(afterResumeSnap.revisions[0]?.artifactDigestHex).toBe(beforeArtifactSha);

    // Explicit collection checks the journal's expected destination hash.
    const ops = createRestrictedWorkspaceOps(projDir);
    await ops.writeBytes("assets/models/crate.glb", Buffer.from("user-authored-custom-glb"));
    const collect = (outputPath: string) => executeUnifiedHostTool({
      workspaceDir: projDir,
      ops,
      mode: "execute",
      callbacks: {
        resumeMediaOperation: (kind, operationId, resumeSignal, options) =>
          offlineRuntime.resumeMediaOperation(projectId, kind, operationId, resumeSignal ?? signal, options),
      },
    }, "pressmake_asset", { action: "resume_media", kind: "model3d", operationId: opId, outputPath, waitSeconds: 0 });
    await expect(collect("assets/models/crate.glb")).resolves.toMatchObject({
      ok: false,
      details: { outcome: "destination_modified_conflict", providerResultRetained: true, workspaceFileWritten: false },
    });
    expect((await readFile(path.join(projDir, "assets/models/crate.glb"), "utf8"))).toBe("user-authored-custom-glb");
    const freshPath = "assets/models/recovered-crate.glb";
    await expect(collect(freshPath)).resolves.toMatchObject({
      ok: true,
      details: { outcome: "completed", sha256: cachedGlbSha },
    });
    expect(sha256Hex(await readFile(path.join(projDir, freshPath)))).toBe(cachedGlbSha);
    expect(offlineFetch).not.toHaveBeenCalled();
    expect((await host.getProjectState())!.pointers).toMatchObject({ previewRev: beforeRev, casVersion: beforeCas });

    // 9. Corrupt cached media file on disk -> SHA-256 verification fails closed!
    const row = job("model3d", opId, projectId)!;
    expect(row.localPath).toBeTruthy();
    await writeFile(path.resolve(root, row.localPath!), Buffer.from("corrupted-glb-bytes"));
    await expect(
      offlineRuntime.resumeMediaOperation(projectId, "model3d", opId, signal, { waitBudgetMs: 0 }),
    ).rejects.toThrow(/SHA-256/);
  } finally {
    await host.closeProject().catch(() => {});
  }
});
