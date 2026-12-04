import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaJobJournal } from "@pressmake/core";
import { Model3dGenerationRequestSchema, Model3dResumeSettingsSchema } from "@pressmake/protocol";
import {
  DEFAULT_MESHY_BASE_URL,
  DEFAULT_TRIPO_BASE_URL,
  generateModel3dWithJournal,
  resumeModel3dWithJournal,
  rigMeshyModel3dTask,
  rigTripoModel3dTask,
} from "./tripo-meshy.js";

function makeNamedGlb(tag: string, payloadBytes = 48): Buffer {
  const header = Buffer.alloc(12);
  header[0] = 0x67;
  header[1] = 0x6c;
  header[2] = 0x54;
  header[3] = 0x46;
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + payloadBytes, 8);
  const body = Buffer.alloc(payloadBytes, 0x20);
  Buffer.from(tag.slice(0, payloadBytes)).copy(body);
  return Buffer.concat([header, body]);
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

function createJournal(): MediaJobJournal {
  const journal = new MediaJobJournal(":memory:");
  openJournals.push(journal);
  return journal;
}

describe("Cloud 3D auto-rigging & motion retargeting (Meshy & Tripo)", () => {
  it("keeps protocol schemas 100% backward compatible while supporting animationPreset and rig resume fields", () => {
    const legacy = Model3dGenerationRequestSchema.parse({
      idempotencyKey: "k-legacy",
      prompt: "chibi knight",
    });
    expect(legacy.rig).toBe(false);
    expect(legacy.animationPreset).toBeUndefined();

    const withPreset = Model3dGenerationRequestSchema.parse({
      idempotencyKey: "k-rig",
      prompt: "chibi knight",
      rig: true,
      animationPreset: "preset:walk",
    });
    expect(withPreset.rig).toBe(true);
    expect(withPreset.animationPreset).toBe("preset:walk");

    const resumeLegacy = Model3dResumeSettingsSchema.parse({
      protocol: "tripo-3d",
      endpointFingerprint: "a".repeat(64),
      mode: "text-to-3d",
      refine: false,
      pbr: true,
    });
    expect(resumeLegacy.rig).toBeUndefined();

    const resumeRig = Model3dResumeSettingsSchema.parse({
      protocol: "tripo-3d",
      endpointFingerprint: "a".repeat(64),
      mode: "text-to-3d",
      refine: false,
      pbr: true,
      rig: true,
      animationPreset: "preset:run",
    });
    expect(resumeRig.rig).toBe(true);
    expect(resumeRig.animationPreset).toBe("preset:run");
  });

  it("claims paid rigging once across concurrent resumes and recovers the base after cancellation", async () => {
    const journal = createJournal();
    const cancel = new AbortController();
    const baseGlb = makeNamedGlb("BASE_FOR_INTERRUPTED_RIG");
    let rigPosts = 0;
    let rigStarted!: () => void;
    const started = new Promise<void>(resolve => { rigStarted = resolve; });
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/text-to-3d") && init?.method === "POST") return jsonResponse({ result: "preview-1" });
      if (url.endsWith("/text-to-3d/preview-1")) {
        return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.meshy.ai/base.glb" } });
      }
      if (url === "https://cdn.meshy.ai/base.glb") return new Response(new Uint8Array(baseGlb));
      if (url.endsWith("/rigging") && init?.method === "POST") {
        rigPosts++;
        rigStarted();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      throw new Error("Unexpected provider call");
    });
    const config = { protocol: "meshy-3d" as const, apiKey: "test-token", fetchImpl };
    const request = {
      idempotencyKey: "rig-once", providerAccountId: "default", prompt: "Character",
      mode: "text-to-3d" as const, texture: true, pbr: true, rig: true,
    };
    const first = generateModel3dWithJournal({ projectId: "rig-journal", config, journal, request,
      meshyRefine: false, signal: cancel.signal });
    await started;
    const job = journal.getJobByKey({ projectId: "rig-journal", kind: "model3d", idempotencyKey: request.idempotencyKey });
    expect(job?.status).toBe("claimed");
    const concurrent = await resumeModel3dWithJournal({ journal }, job!.jobId, config);
    expect(concurrent.outcome.outcome).toBe("pending");
    cancel.abort();
    await expect(first).resolves.toMatchObject({ outcome: { outcome: "unknown_outcome" } });
    const recovered = await resumeModel3dWithJournal({ journal }, job!.jobId, config);
    expect(recovered.outcome).toMatchObject({ outcome: "completed", rigged: false, bytes: new Uint8Array(baseGlb) });
    expect(rigPosts).toBe(1);
  });

  it("runs Meshy preview -> refine -> /v1/rigging and downloads rigged_character_glb_url", async () => {
    const baseGlb = makeNamedGlb("MESHY_BASE_REFINE");
    const riggedGlb = makeNamedGlb("MESHY_RIGGED_HERO");
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const saved = new Map<string, Uint8Array>();

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });

      if (url === "https://api.meshy.ai/openapi/v2/text-to-3d" && body?.mode === "preview") {
        return jsonResponse({ result: "m-prev-1" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/text-to-3d/m-prev-1") {
        return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.meshy.ai/prev.glb" } });
      }
      if (url === "https://api.meshy.ai/openapi/v2/text-to-3d" && body?.mode === "refine") {
        expect(body.preview_task_id).toBe("m-prev-1");
        return jsonResponse({ result: "m-ref-1" });
      }
      if (url === "https://api.meshy.ai/openapi/v2/text-to-3d/m-ref-1") {
        return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.meshy.ai/base.glb" } });
      }
      if (url === "https://cdn.meshy.ai/base.glb") {
        return new Response(new Uint8Array(baseGlb), { status: 200 });
      }
      if (url === `${DEFAULT_MESHY_BASE_URL}/rigging`) {
        expect(body).toEqual({ input_task_id: "m-ref-1" });
        return jsonResponse({ result: "m-rig-1" });
      }
      if (url === `${DEFAULT_MESHY_BASE_URL}/rigging/m-rig-1`) {
        return jsonResponse({
          status: "SUCCEEDED",
          result: {
            rigged_character_glb_url: "https://cdn.meshy.ai/rigged.glb",
            basic_animations: { walking_glb_url: "https://cdn.meshy.ai/walk.glb" },
          },
        });
      }
      if (url === "https://cdn.meshy.ai/rigged.glb") {
        return new Response(new Uint8Array(riggedGlb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const journal = createJournal();
    const res = await generateModel3dWithJournal({
      projectId: "proj-meshy-rig",
      config: { protocol: "meshy-3d", apiKey: "msy_key_12345", fetchImpl },
      request: {
        idempotencyKey: "meshy-rig-1",
        providerAccountId: "default",
        prompt: "chibi samurai character",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: true,
      },
      journal,
      sleepImpl: async () => {},
      persistArtifact: async ({ job, bytes }) => {
        const localPath = `assets/models/${job.jobId}.glb`;
        saved.set(localPath, bytes);
        return localPath;
      },
    });

    expect(res.outcome.outcome).toBe("completed");
    if (res.outcome.outcome === "completed") {
      expect(res.outcome.rigged).toBe(true);
      expect(res.outcome.animationPresetApplied).toBeUndefined();
      expect(Buffer.from(res.outcome.bytes)).toEqual(riggedGlb);
    }
    expect(calls.some((c) => c.url.endsWith("/rigging") && c.method === "POST")).toBe(true);

    // Replaying completed job restores rigged=true with zero network requests.
    const callsBeforeReplay = calls.length;
    const replay = await generateModel3dWithJournal({
      projectId: "proj-meshy-rig",
      config: { protocol: "meshy-3d", apiKey: "msy_key_12345", fetchImpl },
      request: {
        idempotencyKey: "meshy-rig-1",
        providerAccountId: "default",
        prompt: "chibi samurai character",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: true,
      },
      journal,
      readPersistedArtifact: async (job) => saved.get(job.localPath!)!,
    });
    expect(calls.length).toBe(callsBeforeReplay);
    expect(replay.reused).toBe(true);
    if (replay.outcome.outcome === "completed") {
      expect(replay.outcome.rigged).toBe(true);
    }
  });

  it("selects Meshy basic_animations walking_glb_url when animationPreset requests walk", async () => {
    const walkGlb = makeNamedGlb("MESHY_WALK_ANIM");
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === `${DEFAULT_MESHY_BASE_URL}/rigging`) {
        return jsonResponse({ result: "m-rig-walk" });
      }
      if (url === `${DEFAULT_MESHY_BASE_URL}/rigging/m-rig-walk`) {
        return jsonResponse({
          status: "SUCCEEDED",
          result: {
            rigged_character_glb_url: "https://cdn.meshy.ai/tpose.glb",
            basic_animations: {
              walking_glb_url: "https://cdn.meshy.ai/walk.glb",
              running_glb_url: "https://cdn.meshy.ai/run.glb",
            },
          },
        });
      }
      if (url === "https://cdn.meshy.ai/walk.glb") {
        return new Response(new Uint8Array(walkGlb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const rig = await rigMeshyModel3dTask(
      { protocol: "meshy-3d", apiKey: "msy_key_walk", fetchImpl },
      "image:m-img-1",
      { animationPreset: "preset:walk", sleepImpl: async () => {} },
    );
    expect(rig.rigged).toBe(true);
    expect(rig.animationPresetApplied).toBe("preset:walk");
    expect(Buffer.from(rig.artifact!.bytes)).toEqual(walkGlb);
  });

  it("gracefully falls back to the paid textured base GLB when Meshy /rigging rejects (422) or FAILS on non-humanoid meshes", async () => {
    const baseGlb = makeNamedGlb("MESHY_SPIDER_HIGHPOLY");
    for (const failureMode of ["http-422", "task-failed"] as const) {
      const secret = "msy_secret_redact_999";
      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (url === "https://api.meshy.ai/openapi/v2/text-to-3d") {
          return jsonResponse({ result: "m-prev-fb" });
        }
        if (url === "https://api.meshy.ai/openapi/v2/text-to-3d/m-prev-fb") {
          return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.meshy.ai/spider.glb" } });
        }
        if (url === "https://cdn.meshy.ai/spider.glb") {
          return new Response(new Uint8Array(baseGlb), { status: 200 });
        }
        if (url === `${DEFAULT_MESHY_BASE_URL}/rigging`) {
          expect(body).toEqual({ input_task_id: "m-prev-fb" });
          if (failureMode === "http-422") {
            return jsonResponse({ message: `Non-humanoid mesh cannot auto-rig ${secret}` }, 422);
          }
          return jsonResponse({ result: "m-rig-fail" });
        }
        if (url === `${DEFAULT_MESHY_BASE_URL}/rigging/m-rig-fail`) {
          return jsonResponse({
            status: "FAILED",
            task_error: { message: "Skeleton detection failed for non-humanoid spider" },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const journal = createJournal();
      const res = await generateModel3dWithJournal({
        projectId: "proj-meshy-fb",
        config: { protocol: "meshy-3d", apiKey: secret, fetchImpl },
        request: {
          idempotencyKey: `meshy-fallback-${failureMode}`,
          providerAccountId: "default",
          prompt: "mechanical spider",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: true,
        },
        meshyRefine: false,
        journal,
        sleepImpl: async () => {},
      });

      expect(res.outcome.outcome).toBe("completed");
      if (res.outcome.outcome === "completed") {
        expect(res.outcome.rigged).toBe(false);
        expect(res.outcome.rigFallbackReason).toBeTruthy();
        expect(res.outcome.rigFallbackReason).not.toContain(secret);
        expect(Buffer.from(res.outcome.bytes)).toEqual(baseGlb);
      }
    }
  });

  it("runs Tripo V3 rig-check -> rig -> retarget pipeline and downloads animated GLB", async () => {
    const baseGlb = makeNamedGlb("TRIPO_BASE_MODEL");
    const animGlb = makeNamedGlb("TRIPO_WALK_ANIM");
    const calls: Array<{ url: string; body: unknown }> = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, body });

      if (url === `${DEFAULT_TRIPO_BASE_URL}/generation/text-to-model`) {
        return jsonResponse({ code: 0, data: { task_id: "tripo-gen-1" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-gen-1`) {
        return jsonResponse({
          code: 0,
          data: { status: "success", output: { pbr_model: "https://cdn.tripo3d.ai/base.glb" } },
        });
      }
      if (url === "https://cdn.tripo3d.ai/base.glb") {
        return new Response(new Uint8Array(baseGlb), { status: 200 });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig-check`) {
        expect(body).toEqual({ input: "tripo-gen-1" });
        return jsonResponse({ code: 0, data: { task_id: "tripo-check-1" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-check-1`) {
        return jsonResponse({
          code: 0,
          data: { status: "success", output: { riggable: true, rig_type: "biped" } },
        });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig`) {
        expect(body).toEqual({
          input: "tripo-gen-1",
          model: "v3.0-20260909",
          rig_type: "biped",
          spec: "tripo",
          out_format: "glb",
        });
        return jsonResponse({ code: 0, data: { task_id: "tripo-rig-1" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-rig-1`) {
        return jsonResponse({
          code: 0,
          data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/rigged.glb" } },
        });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/retarget`) {
        expect(body).toEqual({
          input: "tripo-rig-1",
          animations: ["preset:walk"],
          out_format: "glb",
          bake_animation: true,
          export_with_geometry: true,
        });
        return jsonResponse({ code: 0, data: { task_id: "tripo-ret-1" } });
      }
      if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-ret-1`) {
        return jsonResponse({
          code: 0,
          data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/walk.glb" } },
        });
      }
      if (url === "https://cdn.tripo3d.ai/walk.glb") {
        return new Response(new Uint8Array(animGlb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const journal = createJournal();
    const res = await generateModel3dWithJournal({
      projectId: "proj-tripo-rig",
      config: { protocol: "tripo-3d", apiKey: "tsk_test_rig", fetchImpl },
      request: {
        idempotencyKey: "tripo-rig-walk",
        providerAccountId: "default",
        prompt: "stylized cute mecha ranger",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "preset:walk",
      },
      journal,
      sleepImpl: async () => {},
    });

    expect(res.outcome.outcome).toBe("completed");
    if (res.outcome.outcome === "completed") {
      expect(res.outcome.rigged).toBe(true);
      expect(res.outcome.animationPresetApplied).toBe("preset:walk");
      expect(Buffer.from(res.outcome.bytes)).toEqual(animGlb);
    }
    expect(calls.map((c) => c.url)).toEqual([
      `${DEFAULT_TRIPO_BASE_URL}/generation/text-to-model`,
      `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-gen-1`,
      "https://cdn.tripo3d.ai/base.glb",
      `${DEFAULT_TRIPO_BASE_URL}/animations/rig-check`,
      `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-check-1`,
      `${DEFAULT_TRIPO_BASE_URL}/animations/rig`,
      `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-rig-1`,
      `${DEFAULT_TRIPO_BASE_URL}/animations/retarget`,
      `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-ret-1`,
      "https://cdn.tripo3d.ai/walk.glb",
    ]);
  });

  it("supports Tripo V2 animate_prerigcheck -> animate_rig -> animate_retarget payloads", async () => {
    const v2Base = "https://api.tripo3d.ai/v2/openapi";
    const runGlb = makeNamedGlb("TRIPO_V2_RUN");
    const submittedBodies: unknown[] = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === `${v2Base}/task` && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        submittedBodies.push(body);
        if (body.type === "animate_prerigcheck") return jsonResponse({ code: 0, data: { task_id: "v2-chk" } });
        if (body.type === "animate_rig") return jsonResponse({ code: 0, data: { task_id: "v2-rig" } });
        if (body.type === "animate_retarget") return jsonResponse({ code: 0, data: { task_id: "v2-ret" } });
      }
      if (url === `${v2Base}/task/v2-chk`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { riggable: true } } });
      }
      if (url === `${v2Base}/task/v2-rig`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { model: "https://cdn.tripo3d.ai/v2-rig.glb" } } });
      }
      if (url === `${v2Base}/task/v2-ret`) {
        return jsonResponse({ code: 0, data: { status: "success", output: { model: "https://cdn.tripo3d.ai/v2-run.glb" } } });
      }
      if (url === "https://cdn.tripo3d.ai/v2-run.glb") {
        return new Response(new Uint8Array(runGlb), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await rigTripoModel3dTask(
      { protocol: "tripo-3d", baseUrl: v2Base, apiKey: "tsk_v2", fetchImpl },
      "orig-task-99",
      { animationPreset: "preset:run", sleepImpl: async () => {} },
    );

    expect(submittedBodies).toEqual([
      { type: "animate_prerigcheck", original_model_task_id: "orig-task-99" },
      { type: "animate_rig", original_model_task_id: "orig-task-99", out_format: "glb" },
      { type: "animate_retarget", original_model_task_id: "v2-rig", animation: "preset:run", out_format: "glb" },
    ]);
    expect(res.rigged).toBe(true);
    expect(res.animationPresetApplied).toBe("preset:run");
    expect(Buffer.from(res.artifact!.bytes)).toEqual(runGlb);
  });

  it("preserves original GLB and sets rigged=false when Tripo prerigcheck is false or rig/retarget fails", async () => {
    const baseGlb = makeNamedGlb("TRIPO_BUILDING_MESH");

    for (const failStage of ["prerigcheck-false", "rig-failed", "retarget-failed"] as const) {
      let rigSubmitted = false;
      const fetchImpl: typeof fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url === `${DEFAULT_TRIPO_BASE_URL}/generation/text-to-model`) {
          return jsonResponse({ code: 0, data: { task_id: "tripo-static-1" } });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/tripo-static-1`) {
          return jsonResponse({
            code: 0,
            data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/building.glb" } },
          });
        }
        if (url === "https://cdn.tripo3d.ai/building.glb") {
          return new Response(new Uint8Array(baseGlb), { status: 200 });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig-check`) {
          return jsonResponse({ code: 0, data: { task_id: "chk-1" } });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/chk-1`) {
          return jsonResponse({
            code: 0,
            data: { status: "success", output: { riggable: failStage !== "prerigcheck-false", rig_type: "biped" } },
          });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/rig`) {
          rigSubmitted = true;
          return jsonResponse({ code: 0, data: { task_id: "rig-1" } });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/rig-1`) {
          if (failStage === "rig-failed") {
            return jsonResponse({ code: 0, data: { status: "failed", message: "Topology not supported" } });
          }
          return jsonResponse({
            code: 0,
            data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/rigged.glb" } },
          });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/animations/retarget`) {
          return jsonResponse({ code: 0, data: { task_id: "ret-1" } });
        }
        if (url === `${DEFAULT_TRIPO_BASE_URL}/tasks/ret-1`) {
          return jsonResponse({ code: 0, data: { status: "failed", message: "Preset unsupported" } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const journal = createJournal();
      const res = await generateModel3dWithJournal({
        projectId: "proj-tripo-fb",
        config: { protocol: "tripo-3d", apiKey: "tsk_fb_123", fetchImpl },
        request: {
          idempotencyKey: `tripo-fb-${failStage}`,
          providerAccountId: "default",
          prompt: "stone fortress tower",
          mode: "text-to-3d",
          texture: true,
          pbr: true,
          rig: true,
          animationPreset: "preset:idle",
        },
        journal,
        sleepImpl: async () => {},
      });

      if (failStage === "prerigcheck-false") {
        expect(rigSubmitted).toBe(false);
      }
      expect(res.outcome.outcome).toBe("completed");
      if (res.outcome.outcome === "completed") {
        expect(res.outcome.rigged).toBe(false);
        expect(res.outcome.rigFallbackReason).toBeTruthy();
        expect(Buffer.from(res.outcome.bytes)).toEqual(baseGlb);
      }
    }
  });

  it("makes zero extra rigging requests when rig=false on both Tripo and Meshy", async () => {
    const tripoGlb = makeNamedGlb("TRIPO_STATIC_PROP");
    const tripoCalls: string[] = [];
    const tripoFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      tripoCalls.push(url);
      if (url.endsWith("/generation/text-to-model")) return jsonResponse({ code: 0, data: { task_id: "t-static-1" } });
      if (url.endsWith("/tasks/t-static-1")) {
        return jsonResponse({ code: 0, data: { status: "success", output: { model_url: "https://cdn.tripo3d.ai/prop.glb" } } });
      }
      if (url === "https://cdn.tripo3d.ai/prop.glb") return new Response(new Uint8Array(tripoGlb), { status: 200 });
      throw new Error(`Unexpected Tripo rig request: ${url}`);
    });

    const tripoRes = await generateModel3dWithJournal({
      projectId: "proj-no-rig",
      config: { protocol: "tripo-3d", apiKey: "tsk_norig", fetchImpl: tripoFetch },
      request: {
        idempotencyKey: "no-rig-tripo",
        providerAccountId: "default",
        prompt: "wooden barrel",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
      },
      journal: createJournal(),
      sleepImpl: async () => {},
    });
    expect(tripoRes.outcome.outcome).toBe("completed");
    expect(tripoCalls).toHaveLength(3);
    expect(tripoCalls.some((u) => u.includes("/animations/") || u.endsWith("/task"))).toBe(false);

    const meshyGlb = makeNamedGlb("MESHY_STATIC_PROP");
    const meshyCalls: string[] = [];
    const meshyFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      meshyCalls.push(url);
      if (url.endsWith("/v2/text-to-3d")) return jsonResponse({ result: "m-static-1" });
      if (url.endsWith("/v2/text-to-3d/m-static-1")) {
        return jsonResponse({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.meshy.ai/prop.glb" } });
      }
      if (url === "https://cdn.meshy.ai/prop.glb") return new Response(new Uint8Array(meshyGlb), { status: 200 });
      throw new Error(`Unexpected Meshy rig request: ${url}`);
    });

    const meshyRes = await generateModel3dWithJournal({
      projectId: "proj-no-rig",
      config: { protocol: "meshy-3d", apiKey: "msy_norig", fetchImpl: meshyFetch },
      request: {
        idempotencyKey: "no-rig-meshy",
        providerAccountId: "default",
        prompt: "wooden barrel",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
      },
      meshyRefine: false,
      journal: createJournal(),
      sleepImpl: async () => {},
    });
    expect(meshyRes.outcome.outcome).toBe("completed");
    expect(meshyCalls).toHaveLength(3);
    expect(meshyCalls.some((u) => u.includes("rigging"))).toBe(false);
  });
});
