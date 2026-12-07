import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encodePngRgba, MediaJobJournal, readGlbDocument } from "@pressmake/core";
import { buildAnimatedSkinnedHumanoidGlb } from "../../core/dist/humanoid-glb.fixture.js";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  DEFAULT_MESHY_BASE_URL,
  DEFAULT_MESHY_MODEL,
  DEFAULT_TRIPO_BASE_URL,
  DEFAULT_TRIPO_MODEL,
  MESHY_V2_MAX_ANIMATION_ACTIONS,
  TRIPO_V3_MAX_ANIMATION_ACTIONS,
  Model3dProviderError,
  claimModel3dSubmission,
  computeAnimationActionSetFingerprint,
  downloadModel3dArtifact,
  generateModel3dWithJournal,
  pollMeshyModel3dJob,
  pollTripoModel3dJob,
  rigMeshyModel3dTask,
  rigTripoModel3dTask,
  submitMeshyModel3dJob,
  submitTripoModel3dJob,
  resumeModel3dWithJournal,
} from "./tripo-meshy.js";

function makeTinyGlb(payloadBytes = 32): Buffer {
  const header = Buffer.alloc(12);
  // Magic "glTF" (0x67 0x6C 0x54 0x46)
  header[0] = 0x67;
  header[1] = 0x6c;
  header[2] = 0x54;
  header[3] = 0x46;
  header.writeUInt32LE(2, 4); // version 2
  header.writeUInt32LE(12 + payloadBytes, 8);
  const body = Buffer.alloc(payloadBytes, 0x20);
  return Buffer.concat([header, body]);
}

function makeAnimatedGlb(names: readonly string[]): Buffer {
  const source = buildAnimatedSkinnedHumanoidGlb();
  const { doc } = readGlbDocument(source);
  const clips = doc.animations as Array<Record<string, unknown>>;
  doc.animations = names.map((name, i) => ({ ...clips[i % clips.length], name }));
  const json = Buffer.from(JSON.stringify(doc));
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 0x20);
  const binChunk = source.subarray(20 + source.readUInt32LE(12));
  const header = Buffer.from(source.subarray(0, 20));
  header.writeUInt32LE(json.length + padding.length, 12);
  header.writeUInt32LE(20 + json.length + padding.length + binChunk.length, 8);
  return Buffer.concat([header, json, padding, binChunk]);
}

function makeTinyPngBase64(): string {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array(2 * 2 * 4).fill(200),
  }).toString("base64");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const openJournals: MediaJobJournal[] = [];
afterEach(() => {
  for (const journal of openJournals.splice(0)) journal.close();
});

class InMemoryMediaJobJournal extends MediaJobJournal {
  readonly events: string[] = [];

  constructor() {
    super(":memory:");
    openJournals.push(this);
  }

  override recordRemoteSubmitted(...args: Parameters<MediaJobJournal["recordRemoteSubmitted"]>) {
    const job = super.recordRemoteSubmitted(...args);
    this.events.push(`submitted:${job.providerJobId}`);
    return job;
  }
}

describe("Tripo 3D V3 wire contract", () => {
  it("submits text-to-3d, forces pbr=false when texture=false, and polls queued/running/success", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    let pollIdx = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method, auth: headers.get("authorization"), body });

      if (url.endsWith("/generation/text-to-model")) {
        return jsonResponse({ code: 0, data: { task_id: "tripo-t-01" } });
      }
      if (url.endsWith("/tasks/tripo-t-01")) {
        pollIdx += 1;
        if (pollIdx === 1) return jsonResponse({ code: 0, data: { status: "queued", progress: 0 } });
        if (pollIdx === 2) return jsonResponse({ code: 0, data: { status: "running", progress: 45 } });
        return jsonResponse({
          code: 0,
          data: {
            status: "success",
            progress: 100,
            output: { pbr_model: "https://cdn.tripo3d.ai/models/hero.glb" },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const cfg = {
      protocol: "tripo-3d" as const,
      apiKey: "tsk_test_key_1234567890",
      fetchImpl,
    };

    const submitted = await submitTripoModel3dJob(cfg, {
      idempotencyKey: "tripo-k1",
      providerAccountId: "default",
      prompt: "low-poly treasure chest",
      mode: "text-to-3d",
      targetPolycount: 5000,
      texture: false,
      pbr: true, // MUST be forced false because texture is false!
      rig: false,
    });
    expect(submitted).toEqual({
      providerJobId: "tripo-t-01",
      provider: "tripo",
      model: DEFAULT_TRIPO_MODEL,
    });
    expect(calls[0]).toEqual({
      url: `${DEFAULT_TRIPO_BASE_URL}/generation/text-to-model`,
      method: "POST",
      auth: "Bearer tsk_test_key_1234567890",
      body: {
        model: DEFAULT_TRIPO_MODEL,
        prompt: "low-poly treasure chest",
        face_limit: 5000,
        texture: false,
        pbr: false,
      },
    });

    const p1 = await pollTripoModel3dJob(cfg, "tripo-t-01");
    expect(p1.status).toBe("pending");
    const p2 = await pollTripoModel3dJob(cfg, "tripo-t-01");
    expect(p2.status).toBe("running");
    expect(p2.progressPct).toBe(45);
    const p3 = await pollTripoModel3dJob(cfg, "tripo-t-01");
    expect(p3.status).toBe("completed");
    expect(p3.downloadUrl).toBe("https://cdn.tripo3d.ai/models/hero.glb");
    expect(p3.mediaType).toBe("model/gltf-binary");
  });

  it("uploads reference image via POST /files then submits image-to-model", async () => {
    let uploadedFileField: unknown = null;
    let submitPayload: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === `${DEFAULT_TRIPO_BASE_URL}/files`) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBeInstanceOf(FormData);
        uploadedFileField = (init!.body as FormData).get("file");
        return jsonResponse({ code: 0, data: { file_token: "tok_img_777" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/generation/image-to-model`) {
        submitPayload = JSON.parse(String(init?.body));
        return jsonResponse({ code: 0, data: { task_id: "tripo-img-02" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const submitted = await submitTripoModel3dJob(
      { protocol: "tripo-3d", apiKey: "tsk_img_key_12345678", fetchImpl },
      {
        idempotencyKey: "tripo-img-k1",
        providerAccountId: "default",
        prompt: "wooden shield",
        mode: "image-to-3d",
        referenceImage: {
          mediaType: "image/png",
          bytesBase64: makeTinyPngBase64(),
          role: "concept-mockup",
        },
        targetPolycount: 8000,
        texture: true,
        pbr: true,
        rig: false,
      },
    );

    expect(submitted.providerJobId).toBe("tripo-img-02");
    expect(uploadedFileField).toBeTruthy();
    expect(submitPayload).toEqual({
      model: DEFAULT_TRIPO_MODEL,
      input: "tok_img_777",
      face_limit: 8000,
      texture: true,
      pbr: true,
    });
  });

  it("treats undocumented Tripo success envelopes as ambiguous and redacts the API key", async () => {
    const secret = "tsk_super_secret_tripo_999888";

    const authFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({ code: 1001, message: `Invalid token ${secret}` }, 200),
    );
    await expect(
      submitTripoModel3dJob(
        { protocol: "tripo-3d", apiKey: secret, fetchImpl: authFetch },
        {
          idempotencyKey: "k-auth",
          providerAccountId: "default",
          prompt: "cube",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: false,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Model3dProviderError &&
        err.category === "protocol" &&
        err.confirmedNotExecuted === false &&
        !err.message.includes(secret)
      );
    });

    const rateFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({ code: 2000, message: `Rate limit hit for ${secret}` }, 200),
    );
    await expect(
      submitTripoModel3dJob(
        { protocol: "tripo-3d", apiKey: secret, fetchImpl: rateFetch },
        {
          idempotencyKey: "k-rate",
          providerAccountId: "default",
          prompt: "cube",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: false,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Model3dProviderError &&
        err.category === "protocol" &&
        err.confirmedNotExecuted === false &&
        err.retryable === false &&
        !err.message.includes(secret)
      );
    });
  });
});

describe("Meshy v2 text-to-3d & v1 image-to-3d wire contracts", () => {
  it("swaps /v1 to /v2 for text-to-3d preview and runs stage-2 refine when texture=true", async () => {
    const glbBytes = makeTinyGlb(48);
    const seenRequests: Array<{ method: string; url: string; body?: unknown; auth: string | null }> = [];
    const journal = new InMemoryMediaJobJournal();

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seenRequests.push({ method, url, body, auth: headers.get("authorization") });

      if (method === "POST" && url === "https://api.meshy.ai/openapi/v2/text-to-3d") {
        const rec = body as Record<string, unknown>;
        if (rec.mode === "preview") {
          return jsonResponse({ result: "meshy-prev-1" });
        }
        if (rec.mode === "refine") {
          expect(rec.preview_task_id).toBe("meshy-prev-1");
          expect(rec.enable_pbr).toBe(true);
          return jsonResponse({ result: "meshy-ref-2" });
        }
      }
      if (method === "GET" && url === "https://api.meshy.ai/openapi/v2/text-to-3d/meshy-prev-1") {
        return jsonResponse({
          id: "meshy-prev-1",
          status: "SUCCEEDED",
          progress: 100,
          model_urls: { glb: "https://assets.meshy.ai/preview.glb" },
        });
      }
      if (method === "GET" && url === "https://api.meshy.ai/openapi/v2/text-to-3d/meshy-ref-2") {
        return jsonResponse({
          id: "meshy-ref-2",
          status: "SUCCEEDED",
          progress: 100,
          model_urls: { glb: "https://assets.meshy.ai/refined-pbr.glb?X-Amz-Signature=abc" },
        });
      }
      if (method === "GET" && url.startsWith("https://assets.meshy.ai/refined-pbr.glb")) {
        // CDN request MUST NOT carry Authorization header!
        expect(headers.get("authorization")).toBeNull();
        return new Response(new Uint8Array(glbBytes), {
          status: 200,
          headers: { "Content-Type": "model/gltf-binary" },
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-meshy",
      config: {
        protocol: "meshy-3d",
        baseUrl: DEFAULT_MESHY_BASE_URL,
        apiKey: "msy_test_secret_12345678",
        fetchImpl,
      },
      request: {
        idempotencyKey: "meshy-t2m-1",
        providerAccountId: "default",
        prompt: "medieval stone lantern",
        mode: "text-to-3d",
        targetPolycount: 10_000,
        texture: true,
        pbr: true,
        rig: false,
      },
      journal,
      sleepImpl: async () => {},
      persistArtifact: async () => ({ localPath: "assets/models/lantern.glb" }),
    });

    expect(result.outcome.outcome).toBe("completed");
    if (result.outcome.outcome === "completed") {
      expect(result.outcome.providerJobId).toBe("refine:meshy-ref-2");
      expect(Buffer.from(result.outcome.bytes)).toEqual(glbBytes);
    }
    expect(result.localPath).toBe("assets/models/lantern.glb");
    expect(result.job).toMatchObject({ previewProviderJobId: "preview:meshy-prev-1", refineProviderJobId: "refine:meshy-ref-2" });
    expect(seenRequests[0]?.url).toBe("https://api.meshy.ai/openapi/v2/text-to-3d");
    expect(seenRequests[0]?.body).toEqual({
      mode: "preview",
      prompt: "medieval stone lantern",
      ai_model: DEFAULT_MESHY_MODEL,
      target_polycount: 10_000,
      topology: "triangle",
      should_remesh: true,
    });
    expect(journal.events).toContain("submitted:preview:meshy-prev-1");
    expect(journal.events).toContain("submitted:refine:meshy-ref-2");
  });

  it("submits Meshy v1 image-to-3d with data URL and polls v1 endpoint", async () => {
    let submittedUrl = "";
    let submittedBody: Record<string, unknown> | null = null;
    let polledUrl = "";

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") {
        submittedUrl = url;
        submittedBody = JSON.parse(String(init.body));
        return jsonResponse({ result: "meshy-img-9" });
      }
      polledUrl = url;
      return jsonResponse({
        id: "meshy-img-9",
        status: "SUCCEEDED",
        progress: 100,
        model_urls: { glb: "https://assets.meshy.ai/img-model.glb" },
      });
    });

    const cfg = {
      protocol: "meshy-3d" as const,
      apiKey: "msy_img_secret_8888",
      fetchImpl,
    };
    const sub = await submitMeshyModel3dJob(cfg, {
      idempotencyKey: "meshy-i2m-1",
      providerAccountId: "default",
      prompt: "crystal sword",
      mode: "image-to-3d",
      referenceImage: {
        mediaType: "image/png",
        bytesBase64: makeTinyPngBase64(),
        role: "concept-mockup",
      },
      targetPolycount: 6000,
      texture: true,
      pbr: false,
      rig: false,
    });
    expect(sub.providerJobId).toBe("image:meshy-img-9");
    expect(submittedUrl).toBe("https://api.meshy.ai/openapi/v1/image-to-3d");
    expect(submittedBody).not.toBeNull();
    const parsedBody = submittedBody as unknown as Record<string, unknown>;
    expect(String(parsedBody.image_url)).toMatch(/^data:image\/png;base64,/);
    expect(parsedBody.should_texture).toBe(true);
    expect(parsedBody.enable_pbr).toBe(false);
    expect(parsedBody.target_polycount).toBe(6000);
    expect(parsedBody.should_remesh).toBe(true);
    expect(parsedBody.topology).toBe("triangle");

    const poll = await pollMeshyModel3dJob(cfg, sub.providerJobId);
    expect(polledUrl).toBe("https://api.meshy.ai/openapi/v1/image-to-3d/meshy-img-9");
    expect(poll.status).toBe("completed");
    expect(poll.downloadUrl).toBe("https://assets.meshy.ai/img-model.glb");
  });

  it("supports direct unprefixed Meshy task IDs and maps FAILED/EXPIRED statuses", async () => {
    const seenUrls: string[] = [];
    let call = 0;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      seenUrls.push(String(input));
      call += 1;
      if (call === 1) {
        return jsonResponse({ status: "FAILED", task_error: { message: "geometry failed" } });
      }
      return jsonResponse({ status: "EXPIRED" });
    });

    const cfg = { protocol: "meshy-3d" as const, apiKey: "msy_direct_key_1234", fetchImpl };
    const r1 = await pollMeshyModel3dJob(cfg, "raw-task-42");
    expect(seenUrls[0]).toBe("https://api.meshy.ai/openapi/v2/text-to-3d/raw-task-42");
    expect(r1.status).toBe("failed");
    expect(r1.errorMessage).toContain("geometry failed");

    const r2 = await pollMeshyModel3dJob(cfg, "raw-img-99", { mode: "image-to-3d" });
    expect(seenUrls[1]).toBe("https://api.meshy.ai/openapi/v1/image-to-3d/raw-img-99");
    expect(r2.status).toBe("failed");
  });
});

describe("downloadModel3dArtifact security & validation", () => {
  it("strips Authorization headers on CDN download, validates GLB magic, and allows loopback HTTP", async () => {
    const glb = makeTinyGlb(24);
    let capturedHeaders: Headers | null = null;
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response(new Uint8Array(glb), { status: 200 });
    });

    const downloaded = await downloadModel3dArtifact(
      { apiKey: "tsk_never_send_to_cdn_999", fetchImpl },
      "https://cdn.example.com/model.glb?X-Amz-Signature=sig123",
    );
    expect(capturedHeaders!.get("authorization")).toBeNull();
    expect(capturedHeaders!.get("x-api-key")).toBeNull();
    expect(Buffer.from(downloaded.bytes)).toEqual(glb);
    expect(downloaded.mediaType).toBe("model/gltf-binary");
    expect(downloaded.contentHash).toMatch(/^[0-9a-f]{64}$/);

    await expect(downloadModel3dArtifact({ fetchImpl }, "http://127.0.0.1:8787/test.glb")).rejects.toThrow(/public HTTPS/);
    const localDownloaded = await downloadModel3dArtifact(
      { apiKey: "tsk_never_send_to_cdn_999", baseUrl: "http://127.0.0.1:8787", fetchImpl },
      "http://127.0.0.1:8787/test.glb",
    );
    expect(localDownloaded.bytes.byteLength).toBe(glb.byteLength);

    // Non-HTTPS remote URL rejected
    await expect(
      downloadModel3dArtifact(
        { apiKey: "tsk_never_send_to_cdn_999", fetchImpl },
        "http://cdn.evil.example/model.glb",
      ),
    ).rejects.toThrow(/HTTPS/i);
  });

  it("refuses an artifact URL that contains the configured API key", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const apiKey = "fixture-account-key-not-a-credential";
    const url = new URL("https://cdn.example.com/character.glb");
    url.searchParams.set("credential", apiKey);
    await expect(downloadModel3dArtifact({ apiKey, fetchImpl }, url.href)).rejects.toThrow(/provider credentials/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects non-GLB payloads and enforces maxBytes cap", async () => {
    const notGlbFetch: typeof fetch = vi.fn(async () =>
      new Response(Buffer.from("<html>not a glb</html>"), { status: 200 }),
    );
    await expect(
      downloadModel3dArtifact(
        { apiKey: "tsk_secret_11112222", fetchImpl: notGlbFetch },
        "https://cdn.example.com/fake.glb",
      ),
    ).rejects.toThrow(/magic/i);

    const bigGlb = makeTinyGlb(500);
    const bigFetch: typeof fetch = vi.fn(async () =>
      new Response(new Uint8Array(bigGlb), { status: 200 }),
    );
    await expect(
      downloadModel3dArtifact(
        { apiKey: "tsk_secret_11112222", fetchImpl: bigFetch },
        "https://cdn.example.com/huge.glb",
        { maxBytes: 128 },
      ),
    ).rejects.toThrow(/maximum allowed limit/i);
  });

  it("streams an 80 MiB raw GLB with a split header inside the byte limit", async () => {
    const fullLength = 80 * 1024 * 1024;
    const header = makeTinyGlb(0);
    header.writeUInt32LE(fullLength, 8);
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = header.byteLength;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(header.subarray(0, 5)));
        controller.enqueue(new Uint8Array(header.subarray(5)));
      },
      pull(controller) {
        const part = chunk.subarray(0, Math.min(fullLength - sent, chunk.length));
        controller.enqueue(part);
        sent += part.byteLength;
        if (sent === fullLength) controller.close();
      },
    });
    const result = await downloadModel3dArtifact({ fetchImpl: async () => new Response(stream) }, "https://cdn.example.test/raw.glb");
    expect(result.bytes.byteLength).toBe(fullLength);
    expect(result.bytes[fullLength - 1]).toBe(0x20);
    expect(result.contentHash).toBe(sha256Hex(result.bytes));
  });

  it("cancels a stalled body when the download times out", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    await expect(downloadModel3dArtifact(
      { fetchImpl: async () => new Response(stream) },
      "https://cdn.example.test/stalled.glb",
      { timeoutMs: 20 },
    )).rejects.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("generateModel3dWithJournal crash/timeout recovery & idempotency", () => {
  it("binds the effective local mesh target to a new operation's request fingerprint", () => {
    const journal = new InMemoryMediaJobJournal();
    const params = {
      projectId: "project-3d-tier",
      config: { protocol: "tripo-3d" as const },
      journal,
      request: {
        idempotencyKey: "model-tier", providerAccountId: "tripo-3d", prompt: "A wooden crate",
        mode: "text-to-3d" as const, texture: true, pbr: true, rig: false,
      },
    };
    expect(claimModel3dSubmission(params).model3dResume.targetPolycount).toBe(50_000);
    expect(() => claimModel3dSubmission({ ...params, request: { ...params.request, assetTier: "hero" } }))
      .toThrow(/different request fingerprint/);
  });
  it("records providerJobId before polling, resumes after timeout without double-POST, and reuses completed", async () => {
    const glb = makeTinyGlb(64);
    const journal = new InMemoryMediaJobJournal();
    let postCount = 0;
    let pollCount = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/generation/text-to-model")) {
        postCount += 1;
        return jsonResponse({ code: 0, data: { task_id: "tripo-durable-1" } });
      }
      if (url.endsWith("/tasks/tripo-durable-1")) {
        // Verify providerJobId was ALREADY recorded in journal before the very first poll!
        expect(journal.events).toContain("submitted:tripo-durable-1");
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({ code: 0, data: { status: "running", progress: 30 } });
        }
        return jsonResponse({
          code: 0,
          data: {
            status: "success",
            progress: 100,
            output: { model_url: "https://cdn.tripo3d.ai/durable.glb" },
          },
        });
      }
      if (url === "https://cdn.tripo3d.ai/durable.glb") {
        expect(new Headers(init?.headers).get("authorization")).toBeNull();
        return new Response(new Uint8Array(glb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const baseParams = {
      projectId: "proj-durable",
      config: {
        protocol: "tripo-3d" as const,
        apiKey: "tsk_durable_secret_123456",
        fetchImpl,
      },
      request: {
        idempotencyKey: "durable-key-1",
        providerAccountId: "default",
        prompt: "sci-fi hover crate",
        mode: "text-to-3d" as const,
        texture: true,
        pbr: true,
        rig: false,
      },
      journal,
      sleepImpl: async () => {},
    };

    // Run 1: submits once, polls once ("running"), hits maxPollAttempts=1 -> unknown_outcome WITH providerJobId
    const run1 = await generateModel3dWithJournal({
      ...baseParams,
      maxPollAttempts: 1,
    });
    expect(postCount).toBe(1);
    expect(pollCount).toBe(1);
    expect(run1.outcome.outcome).toBe("unknown_outcome");
    expect(run1.job.status).toBe("unknown_outcome");
    expect(run1.job.providerJobId).toBe("tripo-durable-1");

    // Run 2: retries with same idempotencyKey -> MUST resume via poll_remote with ZERO extra POSTs!
    const run2 = await generateModel3dWithJournal({
      ...baseParams,
      maxPollAttempts: 5,
      persistArtifact: async () => ({ localPath: "assets/models/crate.glb" }),
    });
    expect(postCount).toBe(1); // NEVER double-charged!
    expect(pollCount).toBe(2);
    expect(run2.outcome.outcome).toBe("completed");
    expect(run2.reused).toBe(false);
    expect(run2.localPath).toBe("assets/models/crate.glb");
    expect(run2.job.status).toBe("completed");

    // Run 3: retries again -> reuses completed entry with ZERO network requests!
    const run3 = await generateModel3dWithJournal({
      ...baseParams,
      readPersistedArtifact: async () => new Uint8Array(glb),
    });
    expect(postCount).toBe(1);
    expect(pollCount).toBe(2);
    expect(run3.reused).toBe(true);
    expect(run3.outcome.outcome).toBe("completed");
  });

  it("redacts apiKey on network errors and allows retry after confirmed-not-executed 429", async () => {
    const secret = "msy_redaction_test_secret_987654";
    const journal = new InMemoryMediaJobJournal();
    let calls = 0;

    const fetchImpl: typeof fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ message: `Too many requests for key ${secret}` }, 429);
      }
      throw new Error(`ECONNRESET using Authorization: Bearer ${secret}`);
    });

    const params = {
      projectId: "proj-redact",
      config: {
        protocol: "meshy-3d" as const,
        apiKey: secret,
        fetchImpl,
      },
      request: {
        idempotencyKey: "redact-key-1",
        providerAccountId: "default",
        prompt: "iron anvil",
        mode: "text-to-3d" as const,
        texture: false,
        pbr: false,
        rig: false,
      },
      journal,
      sleepImpl: async () => {},
    };

    const r1 = await generateModel3dWithJournal(params);
    expect(r1.outcome.outcome).toBe("failed");
    if (r1.outcome.outcome === "failed") {
      expect(r1.outcome.retryable).toBe(true);
      expect(r1.outcome.errorMessage).not.toContain(secret);
    }
    expect(r1.job.confirmedNotExecuted).toBe(true);
    expect(r1.job.errorMessage).not.toContain(secret);

    // Because 429 was confirmedNotExecuted=true, retry reclaims and attempts submit
    const r2 = await generateModel3dWithJournal(params);
    expect(calls).toBe(2);
    expect(r2.outcome.outcome).toBe("unknown_outcome");
    if (r2.outcome.outcome === "unknown_outcome") {
      expect(r2.outcome.errorMessage).not.toContain(secret);
    }
    expect(r2.job.errorMessage).not.toContain(secret);
  });

  it("recovers from CDN download failure after remote completion without re-submitting", async () => {
    const glb = makeTinyGlb(32);
    const journal = new InMemoryMediaJobJournal();
    let postCount = 0;
    let cdnAttempts = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") {
        postCount += 1;
        return jsonResponse({ code: 0, data: { task_id: "tripo-cdn-retry-1" } });
      }
      if (url.endsWith("/tasks/tripo-cdn-retry-1")) {
        return jsonResponse({
          code: 0,
          data: {
            status: "success",
            progress: 100,
            output: { model_url: "https://cdn.tripo3d.ai/retryable.glb" },
          },
        });
      }
      if (url === "https://cdn.tripo3d.ai/retryable.glb") {
        cdnAttempts += 1;
        if (cdnAttempts <= 3) {
          return new Response("CDN unavailable", { status: 503 });
        }
        return new Response(new Uint8Array(glb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const params = {
      projectId: "proj-cdn",
      config: { protocol: "tripo-3d" as const, apiKey: "tsk_cdn_retry_123456", fetchImpl },
      request: {
        idempotencyKey: "cdn-retry-key",
        providerAccountId: "default",
        prompt: "health potion bottle",
        mode: "text-to-3d" as const,
        texture: true,
        pbr: true,
        rig: false,
      },
      journal,
      sleepImpl: async () => {},
    };

    const run1 = await generateModel3dWithJournal(params);
    expect(postCount).toBe(1);
    expect(cdnAttempts).toBe(3); // Initial download + 2 bounded in-run retries before unknown_outcome
    expect(run1.outcome.outcome).toBe("unknown_outcome");
    expect(run1.job.providerJobId).toBe("tripo-cdn-retry-1");

    const run2 = await generateModel3dWithJournal(params);
    expect(postCount).toBe(1); // NEVER re-POSTed!
    expect(cdnAttempts).toBe(4);
    expect(run2.outcome.outcome).toBe("completed");
    expect(run2.job.status).toBe("completed");
  });

  it("retries transient 503 poll errors on a known running 3D task without failing the job", async () => {
    const journal = new InMemoryMediaJobJournal();
    const glb = makeTinyGlb(32);
    let postCount = 0;
    let pollCount = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") {
        postCount += 1;
        return new Response(JSON.stringify({ code: 0, data: { task_id: "tripo-transient-poll-1" } }), { status: 200 });
      }
      if (url.endsWith("/tasks/tripo-transient-poll-1")) {
        pollCount += 1;
        if (pollCount <= 2) {
          return new Response("Temporary upstream error", { status: 503 });
        }
        return jsonResponse({
          code: 0,
          data: { status: "success", progress: 100, output: { model_url: "https://cdn.tripo3d.ai/recovered.glb" } },
        });
      }
      if (url === "https://cdn.tripo3d.ai/recovered.glb") {
        return new Response(new Uint8Array(glb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-transient-poll",
      config: { protocol: "tripo-3d" as const, apiKey: "tsk_poll_retry_123456", fetchImpl },
      request: {
        idempotencyKey: "poll-transient-key",
        providerAccountId: "default",
        prompt: "iron lantern",
        mode: "text-to-3d" as const,
        texture: true,
        pbr: true,
        rig: false,
      },
      journal,
      sleepImpl: async () => {},
    });

    expect(postCount).toBe(1);
    expect(pollCount).toBe(3);
    expect(result.outcome.outcome).toBe("completed");
    expect(result.job.status).toBe("completed");
  });
});

const terrainRequest = {
  idempotencyKey: "terrain-operation",
  providerAccountId: "fixture",
  prompt: "Stone terrain prop",
  mode: "text-to-3d",
  texture: true,
  pbr: true,
  rig: false,
} as const;

it("claims Meshy refine across SQLite connections before POST and preserves ambiguous refine after reopening", async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pressmake-meshy-refine-"));
  const dbPath = path.join(root, "media-jobs.sqlite");
  const journals = [new MediaJobJournal(dbPath), new MediaJobJournal(dbPath)];
  let firstPolling!: () => void;
  const startedPolling = new Promise<void>((resolve) => { firstPolling = resolve; });
  let releasePreview!: () => void;
  let releaseRefine!: () => void;
  const previewGate = new Promise<void>((resolve) => { releasePreview = resolve; });
  const refineGate = new Promise<void>((resolve) => { releaseRefine = resolve; });
  let posts = 0;
  let previewPolls = 0;
  const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
    if (init?.method === "POST") {
      posts++;
      const body = JSON.parse(String(init.body)) as { mode: string };
      if (body.mode === "preview") return jsonResponse({ result: "preview-id" });
      const claimed = journals[1]!.getJobByOperationId("mesh-project", "model3d", terrainRequest.idempotencyKey);
      expect(claimed).toMatchObject({ status: "claimed", previewProviderJobId: "preview:preview-id", providerJobId: null });
      await refineGate;
      throw new DOMException("Refine response timed out", "TimeoutError");
    }
    if (++previewPolls === 1) firstPolling();
    await previewGate;
    return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.example.test/pre.glb?signature=private-preview" } });
  });
  const cfg = { protocol: "meshy-3d" as const, apiKey: "mock-key", fetchImpl };
  const progress = vi.fn();
  const run = (journal: MediaJobJournal) => generateModel3dWithJournal({
    projectId: "mesh-project", config: cfg, request: terrainRequest, journal, onProgress: progress,
  });

  try {
    const first = run(journals[0]!);
    await startedPolling;
    const second = await run(journals[1]!);
    expect(second.outcome.outcome).toBe("pending");
    expect(previewPolls).toBe(1);
    releasePreview();
    releaseRefine();
    const ambiguous = await first;
    expect(ambiguous.outcome.outcome).toBe("unknown_outcome");
    expect(ambiguous.job).toMatchObject({
      previewProviderJobId: "preview:preview-id", refineProviderJobId: null, providerJobId: null,
    });
    expect(JSON.stringify(progress.mock.calls)).not.toContain("private-preview");
    expect(posts).toBe(2); // One preview and one refine.
    for (const journal of journals) journal.close();
    const reopened = new MediaJobJournal(dbPath);
    journals.push(reopened);
    expect((await resumeModel3dWithJournal({ journal: reopened }, ambiguous.job.jobId, cfg)).outcome.outcome)
      .toBe("unknown_outcome");
    expect((await run(reopened)).outcome.outcome).toBe("unknown_outcome");
    expect(posts).toBe(2);
    expect(previewPolls).toBe(1);
  } finally {
    releasePreview();
    releaseRefine();
    for (const journal of journals) journal.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("collects a legacy cached GLB without fabricating a provider task ID", async () => {
  const journal = new InMemoryMediaJobJournal();
  try {
    const bytes = makeTinyGlb();
    const claim = journal.claimSubmission({
      projectId: "legacy-project", kind: "model3d", providerId: "tripo", model: "legacy-model",
      requestFingerprint: sha256Hex(bytes), idempotencyKey: "legacy-cached-model",
    });
    journal.recordCompleted(claim.job.jobId, {
      localPath: "assets/legacy.glb", contentHash: sha256Hex(bytes), mediaType: "model/gltf-binary",
    });
    const result = await resumeModel3dWithJournal({ journal, readPersistedArtifact: async () => bytes }, claim.job.jobId);
    expect(result).toMatchObject({ outcome: { outcome: "completed" }, job: { jobId: claim.job.jobId } });
    expect(result.outcome).not.toHaveProperty("providerJobId");
  } finally {
    journal.close();
  }
});

it.each([1000, 1001])("keeps Tripo HTTP 500 code %s ambiguous across retries", async (code) => {
  const journal = new InMemoryMediaJobJournal();
  const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ code, message: "Server error" }, 500));
  const params = {
    projectId: "tripo-project", journal, request: terrainRequest,
    config: { protocol: "tripo-3d" as const, apiKey: "mock-key", fetchImpl },
  };
  const first = await generateModel3dWithJournal(params);
  expect(first.job).toMatchObject({ status: "unknown_outcome", confirmedNotExecuted: false });
  expect((await generateModel3dWithJournal(params)).outcome.outcome).toBe("unknown_outcome");
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("permits the same Tripo operation to retry after an explicit pre-execution rejection", async () => {
  const journal = new InMemoryMediaJobJournal();
  const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ code: 1003, message: "Invalid request" }, 400));
  const params = {
    projectId: "tripo-project", journal, request: terrainRequest,
    config: { protocol: "tripo-3d" as const, apiKey: "mock-key", fetchImpl },
  };
  const first = await generateModel3dWithJournal(params);
  expect(first.job).toMatchObject({ status: "failed", confirmedNotExecuted: true });
  expect((await resumeModel3dWithJournal({ journal }, first.job.jobId)).outcome.outcome).toBe("failed");
  expect(fetchImpl).toHaveBeenCalledOnce();
  await generateModel3dWithJournal(params);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each(["meshy-t2", "meshy-t2.5"])("uses Smart Topology for %s in both Meshy modes", async (modelId) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ result: "topology-task" }));
  const cfg = { protocol: "meshy-3d" as const, apiKey: "mock-key", fetchImpl };
  await submitMeshyModel3dJob(cfg, { ...terrainRequest, modelId, targetPolycount: 10_000 });
  await submitMeshyModel3dJob(cfg, {
    ...terrainRequest, modelId, mode: "image-to-3d",
    referenceImage: { bytesBase64: makeTinyPngBase64(), mediaType: "image/png", role: "concept-mockup" },
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [, init] of fetchImpl.mock.calls) {
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ ai_model: modelId, model_type: "smart-topology", topology: "triangle" });
    expect(body).not.toHaveProperty("should_remesh");
    expect(body).not.toHaveProperty("decimation_mode");
  }
});

it("rejects a Tripo WebP reference before upload, based on its bytes", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const webp = Buffer.from("5249464608000000574542505650384c", "hex");
  await expect(submitTripoModel3dJob({ protocol: "tripo-3d", apiKey: "mock-key", fetchImpl }, {
    ...terrainRequest, mode: "image-to-3d",
    referenceImage: { bytesBase64: webp.toString("base64"), mediaType: "image/png", role: "concept-mockup" },
  })).rejects.toThrow("requires a PNG or JPEG");
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("refuses authenticated 3D redirects and discards provider IDs and diagnostics containing secrets", async () => {
  const apiKey = "unprefixed-fixture-key";
  const url = "https://cdn.example.test/private-token/model.glb?signature=private-query";
  const fetchImpl = vi.fn<typeof fetch>();
  const cfg = { protocol: "tripo-3d" as const, apiKey, fetchImpl };
  await expect(submitTripoModel3dJob({ ...cfg, baseUrl: "http://api.example.test/v3" }, terrainRequest))
    .rejects.toThrow(/HTTPS/);
  expect(fetchImpl).not.toHaveBeenCalled();
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: url } }));
  await expect(submitTripoModel3dJob(cfg, terrainRequest)).rejects.toThrow(/refused an API redirect/);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: "manual", headers: { Authorization: `Bearer ${apiKey}` } });
  const journal = new InMemoryMediaJobJournal();
  fetchImpl.mockResolvedValueOnce(jsonResponse({ code: 0, data: { task_id: url } }));
  const invalidId = await generateModel3dWithJournal({ projectId: "security", journal, config: cfg, request: terrainRequest });
  expect(invalidId.job).toMatchObject({ status: "unknown_outcome", providerJobId: null });
  expect(JSON.stringify(invalidId)).not.toContain("private-token");
  fetchImpl.mockResolvedValueOnce(jsonResponse({ code: 0, data: { status: "failed", message: `${url} key ${apiKey}` } }));
  const poll = await pollTripoModel3dJob(cfg, "safe-task");
  expect(poll.errorMessage).toBe("[REDACTED_SIGNED_URL] key [REDACTED_SECRET]");
});

it("validates every CDN redirect before making an unauthenticated request and caps the chain at five hops", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const cfg = { apiKey: "mock-key", fetchImpl };
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "/next.glb?sig=one" } }));
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://other.example.test/file.glb" } }));
  fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(makeTinyGlb())));
  await expect(downloadModel3dArtifact(cfg, "https://cdn.example.test/start")).resolves.toMatchObject({ mediaType: "model/gltf-binary" });
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    "https://cdn.example.test/start", "https://cdn.example.test/next.glb?sig=one", "https://other.example.test/file.glb",
  ]);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(new Headers(init?.headers).has("xi-api-key")).toBe(false);
  }
  fetchImpl.mockClear().mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "http://elsewhere.example.test/secret" } }));
  await expect(downloadModel3dArtifact(cfg, "https://cdn.example.test/start")).rejects.toThrow(/HTTPS/);
  expect(fetchImpl).toHaveBeenCalledOnce();
  fetchImpl.mockClear().mockImplementation(async () => new Response(null, { status: 302, headers: { Location: "/loop" } }));
  await expect(downloadModel3dArtifact(cfg, "https://cdn.example.test/start")).rejects.toThrow(/redirect limit/);
  expect(fetchImpl).toHaveBeenCalledTimes(6);
});

it("accepts detailed 3D prompts longer than 1024 chars and clamps safely per provider API limit", async () => {
  const longPrompt = Array.from({ length: 45 }, (_, i) => `stylized racing kart part_${i} metallic trim and clearcoat`).join(", ");
  expect(longPrompt.length).toBeGreaterThan(2000);

  let tripoSentPrompt = "";
  const tripoFetch: typeof fetch = vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
    tripoSentPrompt = body.prompt ?? "";
    return jsonResponse({ code: 0, data: { task_id: "tripo-long-1" } });
  });
  await expect(
    submitTripoModel3dJob(
      { protocol: "tripo-3d", apiKey: "tripo-key", fetchImpl: tripoFetch },
      { ...terrainRequest, idempotencyKey: "tripo-long-op", prompt: longPrompt },
    ),
  ).resolves.toMatchObject({ providerJobId: "tripo-long-1" });
  expect(tripoSentPrompt.length).toBeGreaterThan(700);
  expect(tripoSentPrompt.length).toBeLessThanOrEqual(1000);

  let meshySentPrompt = "";
  const meshyFetch: typeof fetch = vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
    meshySentPrompt = body.prompt ?? "";
    return jsonResponse({ result: "meshy-long-1" });
  });
  await expect(
    submitMeshyModel3dJob(
      { protocol: "meshy-3d", apiKey: "meshy-key", fetchImpl: meshyFetch },
      { ...terrainRequest, idempotencyKey: "meshy-long-op", prompt: longPrompt },
    ),
  ).resolves.toMatchObject({ providerJobId: "preview:meshy-long-1" });
  expect(meshySentPrompt.length).toBeGreaterThan(400);
  expect(meshySentPrompt.length).toBeLessThanOrEqual(600);
});

it("allows raw 3D GLB downloads up to 100 MiB and rejects responses above 100 MiB", async () => {
  const { DEFAULT_MODEL3D_MAX_BYTES } = await import("./tripo-meshy.js");
  expect(DEFAULT_MODEL3D_MAX_BYTES).toBe(100 * 1024 * 1024);

  const tinyGlb = new Uint8Array(makeTinyGlb());
  const fetchImpl = vi.fn<typeof fetch>();
  // 38 MiB declared Content-Length (e.g. raw Voxa3D hero mesh) must not trip the old 16 MiB limit.
  fetchImpl.mockResolvedValueOnce(
    new Response(tinyGlb, {
      status: 200,
      headers: { "content-length": String(38 * 1024 * 1024) },
    }),
  );
  await expect(
    downloadModel3dArtifact({ apiKey: "mock-key", fetchImpl }, "https://cdn.example.test/hero-38mb.glb"),
  ).resolves.toMatchObject({ mediaType: "model/gltf-binary" });

  // Above 100 MiB must still be rejected cleanly via Content-Length before buffering.
  fetchImpl.mockResolvedValueOnce(
    new Response(tinyGlb, {
      status: 200,
      headers: { "content-length": String(101 * 1024 * 1024) },
    }),
  );
  await expect(
    downloadModel3dArtifact({ apiKey: "mock-key", fetchImpl }, "https://cdn.example.test/hero-101mb.glb"),
  ).rejects.toThrow(`exceeds maximum allowed limit (${100 * 1024 * 1024}B)`);
});

describe("Multi-clip cloud animation (Meshy v2 / Tripo v3) & durable task-ID recovery", () => {
  it("runs Meshy v2 multi-clip rigging + animation (up to 10 action_ids -> single animation_glb_url + explicit slot->clip map) and rejects >10 actions", async () => {
    expect(MESHY_V2_MAX_ANIMATION_ACTIONS).toBe(10);
    const multiClipGlb = makeAnimatedGlb([
      "Idle_Combat", "Walk_Fwd", "Run_Sprint", "Light_Jab", "Heavy_Cleave", "Special_Spin", "Hit_React", "KO_Knockdown",
    ]);
    const submittedAnimationBodies: unknown[] = [];
    let download = multiClipGlb;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      if (url === "https://api.meshy.ai/openapi/v2/rigging" && init?.method === "POST") {
        expect(body).toEqual({ input_task_id: "m-ref-100" });
        return jsonResponse({ id: "m-v2-rig-100", type: "rig", status: "PENDING" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/tasks/m-v2-rig-100") {
        return jsonResponse({ status: "SUCCEEDED", output: { rigged_character_glb_url: "https://cdn.meshy.ai/tpose.glb" } });
      }
      if (url === "https://api.meshy.ai/openapi/v2/animations" && init?.method === "POST") {
        submittedAnimationBodies.push(body);
        return jsonResponse({ id: "m-v2-anim-100", type: "animate", status: "PENDING" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/tasks/m-v2-anim-100") {
        return jsonResponse({
          status: "SUCCEEDED",
          output: { animation_glb_url: "https://cdn.meshy.ai/fighter-multi-clip.glb" },
        });
      }
      if (url === "https://cdn.meshy.ai/fighter-multi-clip.glb") {
        return new Response(new Uint8Array(download), { status: 200 });
      }
      throw new Error(`Unexpected Meshy v2 URL: ${url}`);
    });

    const fighterActions = {
      idle: 0,
      move: 30,
      run: 16,
      light: 4,
      heavy: 92,
      special: 106,
      hit: 7,
      ko: 8,
    };

    const res = await rigMeshyModel3dTask(
      { protocol: "meshy-3d", apiKey: "msy_v2_key", fetchImpl },
      "refine:m-ref-100",
      { animationActions: fighterActions, sleepImpl: async () => {} },
    );

    expect(res.rigged).toBe(true);
    expect(res.rigTaskId).toBe("m-v2-rig-100");
    expect(res.animationTaskId).toBe("m-v2-anim-100");
    expect(submittedAnimationBodies).toEqual([
      { rig_task_id: "m-v2-rig-100", action_ids: [0, 30, 16, 4, 92, 106, 7, 8] },
    ]);
    expect(res.animationClipMap).toEqual({
      idle: "Idle_Combat",
      move: "Walk_Fwd",
      run: "Run_Sprint",
      light: "Light_Jab",
      heavy: "Heavy_Cleave",
      special: "Special_Spin",
      hit: "Hit_React",
      ko: "KO_Knockdown",
    });
    expect(Buffer.from(res.artifact!.bytes)).toEqual(multiClipGlb);

    download = makeAnimatedGlb(["Idle_Combat"]);
    const missingClips = await rigMeshyModel3dTask(
      { protocol: "meshy-3d", apiKey: "msy_v2_key", fetchImpl },
      "refine:m-ref-100",
      { animationActions: fighterActions, sleepImpl: async () => {} },
    );
    expect(missingClips).toMatchObject({ rigged: false, rigFallbackReason: expect.stringContaining("requested clips") });

    // >10 unique action_ids rejected BEFORE making any remote POST
    const overLimitFetch = vi.fn<typeof fetch>();
    const tooMany = await rigMeshyModel3dTask(
      { protocol: "meshy-3d", apiKey: "msy_v2_key", fetchImpl: overLimitFetch },
      "refine:m-ref-100",
      {
        animationActions: {
          a1: 1, a2: 2, a3: 3, a4: 4, a5: 5, a6: 6, a7: 7, a8: 8, a9: 9, a10: 10, a11: 11,
        },
      },
    );
    expect(tooMany.rigged).toBe(false);
    expect(tooMany.rigFallbackReason).toMatch(/at most 10/);
    expect(overLimitFetch).not.toHaveBeenCalled();
  });

  it("runs Tripo v3 multi-animations in-place batch (max 5 clips, single GLB, no separate mesh stitching)", async () => {
    expect(TRIPO_V3_MAX_ANIMATION_ACTIONS).toBe(5);
    const tripoBatchGlb = makeAnimatedGlb(["Tripo_Idle", "Tripo_Walk", "Tripo_Run", "Tripo_Slash", "Tripo_KO"]);
    const retargetBodies: unknown[] = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig-check`) {
        return jsonResponse({ code: 0, data: { task_id: "t-chk-5" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-chk-5`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { riggable: true, rig_type: "biped" } } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig`) {
        return jsonResponse({ code: 0, data: { task_id: "t-rig-5" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-rig-5`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/rigged.glb" } } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/retarget`) {
        retargetBodies.push(body);
        return jsonResponse({ code: 0, data: { task_id: "t-anim-5" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-anim-5`) {
        return jsonResponse({
          code: 0,
          data: {
            status: "success",
            output: {
              model_url: "https://cdn.tripo3d.ai/multi-5.glb",
              animations: [
                { preset: "preset:idle", clip_name: "Tripo_Idle" },
                { preset: "preset:walk", clip_name: "Tripo_Walk" },
                { preset: "preset:run", clip_name: "Tripo_Run" },
                { preset: "preset:slash", clip_name: "Tripo_Slash" },
                { preset: "preset:fall", clip_name: "Tripo_KO" },
              ],
            },
          },
        });
      }
      if (url === "https://cdn.tripo3d.ai/multi-5.glb") {
        return new Response(new Uint8Array(tripoBatchGlb), { status: 200 });
      }
      throw new Error(`Unexpected Tripo v3 URL: ${url}`);
    });

    // Pass 6 slots -> trims cleanly to top 5 in-place clips in ONE retarget batch + emits warning for deferred slot!
    const res = await rigTripoModel3dTask(
      { protocol: "tripo-3d", apiKey: "tsk_multi", fetchImpl },
      "t-base-5",
      {
        animationActions: {
          idle: "preset:idle",
          move: "preset:walk",
          run: "preset:run",
          light: "preset:slash",
          ko: "preset:fall",
          special: "preset:cheer",
        },
        animationInPlace: true,
        sleepImpl: async () => {},
      },
    );

    expect(res.rigged).toBe(true);
    expect(res.checkTaskId).toBe("t-chk-5");
    expect(res.rigTaskId).toBe("t-rig-5");
    expect(res.animationTaskId).toBe("t-anim-5");
    expect(res.warning).toMatch(/at most 5 clips.*special/);
    expect(retargetBodies).toEqual([
      {
        input: "t-rig-5",
        animations: ["preset:idle", "preset:walk", "preset:run", "preset:slash", "preset:fall"],
        out_format: "glb",
        animate_in_place: true,
        export_with_geometry: true,
      },
    ]);
    expect(res.animationClipMap).toEqual({
      idle: "Tripo_Idle",
      move: "Tripo_Walk",
      run: "Tripo_Run",
      light: "Tripo_Slash",
      ko: "Tripo_KO",
    });
    expect(Buffer.from(res.artifact!.bytes)).toEqual(tripoBatchGlb);
  });

  it("persists checkTaskId, rigTaskId, animationTaskId, hashes, and resumes by task ID without double charges after disconnects", async () => {
    const journal = new MediaJobJournal(":memory:");
    const baseGlb = makeTinyGlb(40);
    const animGlb = makeAnimatedGlb(["Idle_Dur", "Jab_Dur"]);
    const baseHash = sha256Hex(baseGlb);
    const animHash = sha256Hex(animGlb);
    const saved = new Map<string, Uint8Array>();

    let rigPostCount = 0;
    let animPostCount = 0;
    let failFirstAnimPoll = true;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "https://api.meshy.ai/openapi/v2/text-to-3d" && method === "POST") {
        return jsonResponse({ result: "m-gen-dur" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/text-to-3d/m-gen-dur") {
        return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.meshy.ai/base-dur.glb" } });
      }
      if (url === "https://cdn.meshy.ai/base-dur.glb") {
        return new Response(new Uint8Array(baseGlb), { status: 200 });
      }
      if (url === "https://api.meshy.ai/openapi/v2/rigging" && method === "POST") {
        rigPostCount += 1;
        return jsonResponse({ result: "m-rig-dur" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/tasks/m-rig-dur") {
        return jsonResponse({ status: "SUCCEEDED", output: { rigged_character_glb_url: "https://cdn.meshy.ai/rig-dur.glb" } });
      }
      if (url === "https://api.meshy.ai/openapi/v2/animations" && method === "POST") {
        animPostCount += 1;
        return jsonResponse({ result: "m-anim-dur" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/tasks/m-anim-dur") {
        if (failFirstAnimPoll) {
          failFirstAnimPoll = false;
          throw new Error("socket hang up network timeout");
        }
        return jsonResponse({
          status: "SUCCEEDED",
          output: {
            animation_glb_url: "https://cdn.meshy.ai/anim-dur.glb",
            clip_names: { "0": "Idle_Dur", "4": "Jab_Dur" },
          },
        });
      }
      if (url === "https://cdn.meshy.ai/anim-dur.glb") {
        return new Response(new Uint8Array(animGlb), { status: 200 });
      }
      throw new Error(`Unexpected durable recovery URL: ${url}`);
    });

    const config = { protocol: "meshy-3d" as const, apiKey: "msy_dur_key", fetchImpl };
    const animationActions = { idle: 0, light: 4 };
    const expectedActionFp = computeAnimationActionSetFingerprint({ animationActions });

    try {
      // First run: base completes, rig POST & anim POST succeed and checkpoint task IDs, then network disconnects during anim poll!
      const first = await generateModel3dWithJournal({
        projectId: "proj-durable-rig",
        config,
        journal,
        meshyRefine: false,
        skipLocalOptimization: true,
        sleepImpl: async () => {},
        request: {
          idempotencyKey: "durable-fighter-1",
          providerAccountId: "default",
          prompt: "cyber ninja fighter",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: true,
          animationActions,
        },
        persistArtifact: async ({ job, bytes }) => {
          const p = `assets/models/${job.jobId}.glb`;
          saved.set(p, bytes);
          return p;
        },
      });
      expect(first.outcome.outcome).toBe("unknown_outcome");
      expect(rigPostCount).toBe(1);
      expect(animPostCount).toBe(1);

      const persisted = journal.getJob(first.job.jobId)!;
      expect(persisted.checkpoint).toMatchObject({
        rigTaskId: "m-rig-dur",
        animationTaskId: "m-anim-dur",
        rigInputGlbHash: baseHash,
        rigActionSetFingerprint: expectedActionFp,
        rigStage: "animation_submitted",
      });

      // Resume after reconnect: MUST poll persisted animationTaskId directly with ZERO extra rig/animation POSTs!
      const resumed = await resumeModel3dWithJournal(
        {
          journal,
          skipLocalOptimization: true,
          sleepImpl: async () => {},
          persistArtifact: async ({ job, bytes }) => {
            const p = `assets/models/${job.jobId}.glb`;
            saved.set(p, bytes);
            return p;
          },
        },
        first.job.jobId,
        config,
      );
      expect(rigPostCount).toBe(1);
      expect(animPostCount).toBe(1);
      expect(resumed.outcome.outcome).toBe("completed");
      if (resumed.outcome.outcome === "completed") {
        expect(resumed.outcome.rigged).toBe(true);
        expect(resumed.outcome.rigTaskId).toBe("m-rig-dur");
        expect(resumed.outcome.animationTaskId).toBe("m-anim-dur");
        expect(resumed.outcome.rigInputGlbHash).toBe(baseHash);
        expect(resumed.outcome.rigActionSetFingerprint).toBe(expectedActionFp);
        expect(resumed.outcome.rigSettledResultHash).toBe(animHash);
        expect(resumed.outcome.animationClipMap).toEqual({ idle: "Idle_Dur", light: "Jab_Dur" });
        expect(Buffer.from(resumed.outcome.bytes)).toEqual(animGlb);
      }

      // Completed replay returns identical metadata with zero additional network calls
      const callsBeforeReplay = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.length;
      const replayed = await resumeModel3dWithJournal(
        { journal, readPersistedArtifact: async (job) => saved.get(job.localPath!)! },
        first.job.jobId,
        config,
      );
      expect((fetchImpl as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeReplay);
      expect(replayed.reused).toBe(true);
      if (replayed.outcome.outcome === "completed") {
        expect(replayed.outcome.animationClipMap).toEqual({ idle: "Idle_Dur", light: "Jab_Dur" });
        expect(replayed.outcome.rigSettledResultHash).toBe(animHash);
      }
    } finally {
      journal.close();
    }
  });

  it("resumes Tripo v3 multi-stage checkTaskId -> rigTaskId -> animationTaskId across disconnects with 1 POST per stage", async () => {
    const journal = new MediaJobJournal(":memory:");
    const baseGlb = makeTinyGlb(36);
    const animGlb = makeAnimatedGlb(["Idle_Clip", "Slash_Clip"]);
    const baseHash = sha256Hex(baseGlb);
    const animHash = sha256Hex(animGlb);

    let checkPosts = 0;
    let rigPosts = 0;
    let retargetPosts = 0;
    let failRigPollOnce = true;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${DEFAULT_TRIPO_BASE_URL}/generation/text-to-model` && method === "POST") {
        return jsonResponse({ code: 0, data: { task_id: "t-gen-rec" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-gen-rec`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { pbr_model: "https://cdn.tripo3d.ai/base-rec.glb" } } });
      }
      if (url === "https://cdn.tripo3d.ai/base-rec.glb") {
        return new Response(new Uint8Array(baseGlb), { status: 200 });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig-check` && method === "POST") {
        checkPosts += 1;
        return jsonResponse({ code: 0, data: { task_id: "t-chk-rec" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-chk-rec`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { riggable: true, rig_type: "biped" } } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig` && method === "POST") {
        rigPosts += 1;
        return jsonResponse({ code: 0, data: { task_id: "t-rig-rec" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-rig-rec`) {
        if (failRigPollOnce) {
          failRigPollOnce = false;
          throw new Error("ECONNRESET network disconnect");
        }
        return jsonResponse({ code: 0, data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/rigged-rec.glb" } } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/retarget` && method === "POST") {
        retargetPosts += 1;
        return jsonResponse({ code: 0, data: { task_id: "t-anim-rec" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/t-anim-rec`) {
        return jsonResponse({
          code: 0,
          data: {
            status: "success",
            output: {
              model_url: "https://cdn.tripo3d.ai/anim-rec.glb",
              clip_names: ["Idle_Clip", "Slash_Clip"],
            },
          },
        });
      }
      if (url === "https://cdn.tripo3d.ai/anim-rec.glb") {
        return new Response(new Uint8Array(animGlb), { status: 200 });
      }
      throw new Error(`Unexpected Tripo recovery URL: ${url}`);
    });

    const config = { protocol: "tripo-3d" as const, apiKey: "tsk_rec_key", fetchImpl };
    try {
      const first = await generateModel3dWithJournal({
        projectId: "proj-tripo-dur",
        config,
        journal,
        skipLocalOptimization: true,
        sleepImpl: async () => {},
        request: {
          idempotencyKey: "tripo-dur-1",
          providerAccountId: "default",
          prompt: "heroic brawler",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: true,
          animationActions: { idle: "preset:idle", light: "preset:slash" },
        },
      });
      expect(first.outcome.outcome).toBe("unknown_outcome");
      expect(checkPosts).toBe(1);
      expect(rigPosts).toBe(1);
      expect(retargetPosts).toBe(0);

      const cp = journal.getJob(first.job.jobId)!.checkpoint!;
      expect(cp.rigCheckTaskId).toBe("t-chk-rec");
      expect(cp.rigTaskId).toBe("t-rig-rec");
      expect(cp.rigInputGlbHash).toBe(baseHash);
      expect(cp.rigStage).toBe("rig_submitted");

      const resumed = await resumeModel3dWithJournal(
        { journal, skipLocalOptimization: true, sleepImpl: async () => {} },
        first.job.jobId,
        config,
      );
      expect(checkPosts).toBe(1);
      expect(rigPosts).toBe(1);
      expect(retargetPosts).toBe(1);
      expect(resumed.outcome.outcome).toBe("completed");
      if (resumed.outcome.outcome === "completed") {
        expect(resumed.outcome.rigged).toBe(true);
        expect(resumed.outcome.checkTaskId).toBe("t-chk-rec");
        expect(resumed.outcome.rigTaskId).toBe("t-rig-rec");
        expect(resumed.outcome.animationTaskId).toBe("t-anim-rec");
        expect(resumed.outcome.rigSettledResultHash).toBe(animHash);
        expect(resumed.outcome.animationClipMap).toEqual({ idle: "Idle_Clip", light: "Slash_Clip" });
      }

      const persistArtifact = vi.fn(async () => "assets/models/recovered.glb");
      const recovered = await resumeModel3dWithJournal({ journal, persistArtifact }, first.job.jobId, config);
      expect(recovered.reused).toBe(true);
      expect(recovered.contentHash).toBe(animHash);
      expect(persistArtifact).toHaveBeenCalledTimes(1);
      expect([checkPosts, rigPosts, retargetPosts]).toEqual([1, 1, 1]);
    } finally {
      journal.close();
    }
  });

  it.each(["meshy-animation", "tripo-rig"] as const)("preserves the base GLB when the %s POST response is lost", async (scenario) => {
    const journal = new InMemoryMediaJobJournal();
    const base = makeTinyGlb();
    const posts: string[] = [];
    const secret = "opaque-diagnostic-fixture";
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST") posts.push(url.pathname);
      if (url.hostname === "cdn.example.com") {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response(new Uint8Array(base));
      }
      if (scenario === "meshy-animation") {
        if (url.pathname === "/openapi/v2/text-to-3d") return jsonResponse({ result: "mesh-base" });
        if (url.pathname === "/openapi/v2/text-to-3d/mesh-base") {
          return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.example.com/base.glb" } });
        }
        if (url.pathname === "/openapi/v2/rigging") return jsonResponse({ id: "rig-known" });
        if (url.pathname === "/openapi/v2/tasks/rig-known") return jsonResponse({ status: "SUCCEEDED" });
        if (url.pathname === "/openapi/v2/animations") throw new Error("network disconnected " + secret);
      } else {
        if (url.pathname === "/v3/generation/text-to-model") return jsonResponse({ code: 0, data: { task_id: "tripo-base" } });
        if (url.pathname === "/v3/tasks/tripo-base") {
          return jsonResponse({ code: 0, data: { status: "success", output: { model_url: "https://cdn.example.com/base.glb" } } });
        }
        if (url.pathname === "/v3/animations/rig-check") return jsonResponse({ code: 0, data: { task_id: "check-known" } });
        if (url.pathname === "/v3/tasks/check-known") {
          return jsonResponse({ code: 0, data: { status: "success", output: { rig_type: "biped", riggable: true } } });
        }
        if (url.pathname === "/v3/animations/rig") throw new Error("network disconnected " + secret);
      }
      throw new Error("Unexpected mocked provider request");
    });
    const config = {
      protocol: scenario === "meshy-animation" ? "meshy-3d" as const : "tripo-3d" as const,
      apiKey: "provider-fixture-key", diagnosticSecrets: [secret], fetchImpl,
    };
    const first = await generateModel3dWithJournal({
      projectId: "rig-lost-response", config, journal, meshyRefine: false, skipLocalOptimization: true,
      request: { idempotencyKey: "fighter", providerAccountId: "default", prompt: "fighter", mode: "text-to-3d",
        texture: true, pbr: true, rig: true, animationActions: { idle: scenario === "meshy-animation" ? 0 : "preset:idle" } },
    });
    expect(first.outcome.outcome).toBe("unknown_outcome");
    expect(first.job.checkpoint?.rigStage).toBe(scenario === "meshy-animation" ? "animation_submitting" : "rig_submitting");
    expect(JSON.stringify(first.job)).not.toContain(secret);
    const initialPosts = [...posts];
    const resumed = await resumeModel3dWithJournal({ journal, skipLocalOptimization: true }, first.job.jobId, config);
    expect(resumed.outcome).toMatchObject({ outcome: "completed", rigged: false, rigFallbackReason: expect.stringContaining("interrupted") });
    expect(resumed.contentHash).toBe(sha256Hex(base));
    expect(posts).toEqual(initialPosts);
    expect(posts).toHaveLength(3);
  });
});
