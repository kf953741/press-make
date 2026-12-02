import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { generateProceduralGlbBuffer, MediaJobJournal, synthesizeProceduralWavBuffer } from "@pressmake/core";
import { MAX_MEDIA_FILE_BYTES, MAX_MODEL3D_FILE_BYTES } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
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
  await secretStore.setSecret("tripo", "test-tripo-api-key");
  await secretStore.setSecret("voxa3d", "vx_live_test_runtime_secret_9876");
  const openRuntime = (fetchImpl: typeof fetch, store = secretStore) => {
    const runtime = new DesktopAiRuntime(store, { settingsFilePath, fetchImpl });
    runtimes.push(runtime);
    return runtime;
  };
  const job = (kind: "sfx" | "music" | "model3d", operationId: string) => {
    const journal = new MediaJobJournal(journalPath);
    try { return journal.getJobByOperationId(projectId, kind, operationId); }
    finally { journal.close(); }
  };
  return { root, openRuntime, job };
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.disposeAll()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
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
  for (let i = 0; i < 2; i++) {
    const result = await runtime.generateModel3d(request, signal);
    expect(result.outcome).toBe("completed");
    if (result.outcome === "completed") {
      expect(result.bytes.length).toBe(glb.length);
      expect(sha256Hex(result.bytes)).toBe(hash);
    }
  }
  const completed = job("model3d", operationId)!;
  expect(completed).toMatchObject({ status: "completed", contentHash: hash, providerJobId: "crate-task" });
  expect(JSON.stringify(completed)).not.toContain("signature=");
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  await runtime.disposeAll();
  const noNetwork = vi.fn<typeof fetch>();
  const reopened = openRuntime(noNetwork, new InMemorySecretStore());
  const res = await reopened.resumeMediaOperation(projectId, "model3d", operationId, signal);
  expect(res.kind).toBe("model3d");
  if (res.kind === "model3d" && res.result.outcome === "completed") expect(sha256Hex(res.result.bytes)).toBe(hash);
  else expect.fail("Expected verified GLB bytes after restart");
  expect(noNetwork).not.toHaveBeenCalled();
});

it("tests Voxa 3D MCP connection (tools/list + get_balance) and generates + caches game-ready GLB with restart resume", async () => {
  const { openRuntime, job } = await fixture();
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const hash = sha256Hex(glb);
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
        expect(rpc.params?.arguments?.idempotency_key).toBe(operationId);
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
      if (name === "create_export") {
        expect(rpc.params?.arguments).toMatchObject({
          task_id: "voxa_rt_task_01",
          format: "glb",
          target_polycount: 10000,
          texture_size: 1024,
        });
        return wrap({ id: "exp_rt_01", status: "ready", model_url: "https://cdn.voxa3d.ai/opt.glb?signature=private" });
      }
      throw new Error(`Unexpected Voxa tool: ${name}`);
    }
    if (url.startsWith("https://cdn.voxa3d.ai/opt.glb")) {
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
  if (generated.outcome === "completed") {
    expect(sha256Hex(generated.bytes)).toBe(hash);
  }
  expect(seenTools).toEqual(["get_balance", "text_to_3d", "get_task", "create_export"]);
  expect(JSON.stringify(job("model3d", operationId))).not.toContain("signature=");
  expect(JSON.stringify(job("model3d", operationId))).not.toContain("vx_live_test_runtime_secret_9876");

  await runtime.disposeAll();
  const noNetwork = vi.fn<typeof fetch>();
  const reopened = openRuntime(noNetwork, new InMemorySecretStore());
  const resumed = await reopened.resumeMediaOperation(projectId, "model3d", operationId, signal);
  expect(resumed.kind).toBe("model3d");
  if (resumed.kind === "model3d" && resumed.result.outcome === "completed") {
    expect(sha256Hex(resumed.result.bytes)).toBe(hash);
  } else {
    expect.fail("Expected cached Voxa3D GLB after restart");
  }
  expect(noNetwork).not.toHaveBeenCalled();
});
