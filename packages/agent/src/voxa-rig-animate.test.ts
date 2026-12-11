import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assessGlbRuntimeIntakeAsync,
  createConfiguredNodeIO,
  createRestrictedWorkspaceOps,
  inspectGlbBufferAsync,
  MediaJobJournal,
  readGlbDocument,
  readOptimizationDocument,
  runLocalHumanoidAutoRig,
} from "@pressmake/core";
import { buildStaticHumanoidGlb, buildVoxa52BoneHumanoidGlb } from "@pressmake/core/test-fixtures";
import { sha256Hex } from "@pressmake/protocol/node";
import { Model3dGenerationRequestSchema } from "@pressmake/protocol";
import { executeUnifiedHostTool, type UnifiedHostToolContext } from "./host-tools.js";
import { generateModel3dWithJournal, resumeModel3dWithJournal } from "./tripo-meshy.js";
import {
  DEFAULT_VOXA_MCP_URL,
  resolveVoxa3dFriendlyStatus,
  VOXA_3D_PHASE_MESSAGES,
} from "./voxa-mcp.js";
import { resolveVoxaRequestedAnimations, rigVoxaModel3dTask } from "./voxa-rig-animate.js";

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

interface RealHumanoidRigFixtures {
  staticTPose: Buffer;
  riggedNoAnim: Uint8Array;
  singleClips: Record<string, Uint8Array>;
}

let cachedFixtures: Promise<RealHumanoidRigFixtures> | null = null;

async function getRealHumanoidFixtures(): Promise<RealHumanoidRigFixtures> {
  if (!cachedFixtures) {
    cachedFixtures = (async () => {
      const staticTPose = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 1_800 });
      const rigged = await runLocalHumanoidAutoRig(staticTPose, { posePreset: "t-pose" });
      if (rigged.status !== "verified" || !rigged.bytes) {
        throw new Error(`Fixture autorig failed: ${rigged.reasonCodes.join(",")}`);
      }
      const { io } = await createConfiguredNodeIO(false);
      const stripExcept = async (keep?: string): Promise<Uint8Array> => {
        const doc = await readOptimizationDocument(io, new Uint8Array(rigged.bytes!));
        for (const anim of [...doc.getRoot().listAnimations()]) {
          if (!keep || anim.getName() !== keep) anim.dispose();
        }
        return io.writeBinary(doc);
      };
      return {
        staticTPose,
        riggedNoAnim: await stripExcept(undefined),
        singleClips: {
          idle: await stripExcept("idle"),
          walk: await stripExcept("walk"),
          run: await stripExcept("run"),
          wave: await stripExcept("guard"),
          combat_idle: await stripExcept("guard"),
          light_attack: await stripExcept("light_attack"),
          heavy_attack: await stripExcept("heavy_attack"),
        },
      };
    })();
  }
  return cachedFixtures;
}

const openJournals: MediaJobJournal[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const j of openJournals.splice(0)) j.close();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function createJournal(): MediaJobJournal {
  const journal = new MediaJobJournal(":memory:");
  openJournals.push(journal);
  return journal;
}

describe("Item 121 · Voxa3D cloud auto-rigging, animation, remesh & fallback", () => {
  it("runs text_to_3d -> get_task(include_beta) -> rig_model -> default 3-clip animate_model -> merge -> Draco equivalence gate", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const rpcCalls: Array<{ method: string; tool?: string | undefined; args?: Record<string, unknown> | undefined }> = [];
    const progressWarnings: string[] = [];
    let animSeq = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));
      if (url === "https://cdn.voxa3d.ai/anim-walk.glb") return new Response(new Uint8Array(fx.singleClips.walk!));
      if (url === "https://cdn.voxa3d.ai/anim-run.glb") return new Response(new Uint8Array(fx.singleClips.run!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      rpcCalls.push({ method: rpc.method, tool: rpc.params?.name, args: rpc.params?.arguments });

      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, {
          tools: [
            { name: "text_to_3d" },
            { name: "get_task" },
            { name: "rig_model" },
            { name: "animate_model" },
            { name: "remesh_model" },
          ],
        });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") {
        expect(String(args.prompt)).toContain("symmetric T-pose");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_gen_1", status: "PENDING" }));
      }
      if (name === "get_task") {
        expect(args).not.toHaveProperty("include_beta");
        if (args.task_id === "vx_gen_1") {
          return mcpJsonResponse(
            rpc.id,
            mcpToolResult({
              id: "vx_gen_1",
              status: "SUCCEEDED",
              model_id: "mdl_base_100",
              model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" },
            }),
          );
        }
        if (args.task_id === "vx_rig_1") {
          return mcpJsonResponse(
            rpc.id,
            mcpToolResult({
              id: "vx_rig_1",
              status: "SUCCEEDED",
              result: {
                model_id: "mdl_rigged_100",
                rig_version_id: "7",
                model_url: "https://cdn.voxa3d.ai/rigged.glb",
              },
            }),
          );
        }
        if (args.task_id === "vx_anim_1") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_anim_1", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-idle.glb" } }));
        }
        if (args.task_id === "vx_anim_2") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_anim_2", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-walk.glb" } }));
        }
        if (args.task_id === "vx_anim_3") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_anim_3", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-run.glb" } }));
        }
      }
      if (name === "rig_model") {
        expect(args.model_id).toBe("mdl_base_100");
        expect(typeof args.idempotency_key).toBe("string");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_rig_1", status: "PENDING" }));
      }
      if (name === "animate_model") {
        expect(args.model_id).toBe("mdl_rigged_100");
        expect(typeof args.idempotency_key).toBe("string");
        animSeq += 1;
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: `vx_anim_${animSeq}`, status: "PENDING" }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const res = await generateModel3dWithJournal({
      projectId: "proj-voxa-rig",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_test_rig", fetchImpl },
      request: {
        idempotencyKey: "hero-voxa-rig-1",
        providerAccountId: "default",
        prompt: "cyberpunk ranger hero",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
      },
      journal,
      sleepImpl: async () => {},
      onProgress: ({ poll }) => {
        if (poll.warning) progressWarnings.push(poll.warning);
      },
    });

    expect(res.outcome.outcome).toBe("completed");
    if (res.outcome.outcome === "completed") {
      expect(res.outcome.rigged).toBe(true);
      expect(res.outcome.rigTaskId).toBe("vx_rig_1");
      expect(res.outcome.voxaModelId).toBe("mdl_base_100");
      expect(res.outcome.animationClipMap).toEqual({
        idle: "idle",
        move: "walk",
        run: "run",
      });
      const inspected = await inspectGlbBufferAsync(res.outcome.bytes);
      expect(inspected.valid).toBe(true);
      expect(inspected.hasSkinningAttributes).toBe(true);
      expect(inspected.playableAnimationCount).toBe(3);
      expect(inspected.extensionsUsed).toContain("KHR_draco_mesh_compression");
      const { doc } = readGlbDocument(Buffer.from(res.outcome.bytes));
      expect((doc.animations as Array<{ name: string }>).map((a) => a.name)).toEqual(["idle", "walk", "run"]);
    }

    // Friendly Chinese stage messages (no raw technical terms leaked)
    expect(progressWarnings).toContain(VOXA_3D_PHASE_MESSAGES.rigging);
    expect(progressWarnings).toContain(VOXA_3D_PHASE_MESSAGES.animating);
    expect(resolveVoxa3dFriendlyStatus({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.rigging })).toMatchObject({
      phase: "rigging",
      label: "正在自动绑定骨骼",
    });
    expect(resolveVoxa3dFriendlyStatus({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.animating })).toMatchObject({
      phase: "animating",
      label: "正在生成角色动作",
    });
    expect(resolveVoxa3dFriendlyStatus({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.remeshing })).toMatchObject({
      phase: "remeshing",
      label: "正在优化模型面数",
    });
  });

  it("supports custom natural-language prompt animations, clip naming, and 5-clip cost cap protection", async () => {
    // 1. Schema rejects > 5 animationPrompts upfront
    expect(() =>
      Model3dGenerationRequestSchema.parse({
        idempotencyKey: "k-over",
        prompt: "hero",
        rig: true,
        animationPrompts: [
          { clipName: "a", prompt: "one" },
          { clipName: "b", prompt: "two" },
          { clipName: "c", prompt: "three" },
          { clipName: "d", prompt: "four" },
          { clipName: "e", prompt: "five" },
          { clipName: "f", prompt: "six" },
        ],
      }),
    ).toThrow();

    // 2. Plan caps > 5 animationActions to 5 clips with warning
    const capped = resolveVoxaRequestedAnimations({
      animationActions: {
        idle: "idle",
        move: "walk",
        run: "run",
        light: "prompt:rapid horizontal sword slash",
        heavy: "prompt:leaping overhead slam",
        special: "prompt:spinning whirlwind slash",
      },
    });
    expect(capped.plan?.uniqueActions).toHaveLength(5);
    expect(capped.plan?.warning).toMatch(/capped at 5 clips.*special/);

    // 3. End-to-end natural-language prompt submission to animate_model
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const animatePayloads: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-slash.glb") return new Response(new Uint8Array(fx.singleClips.light_attack!));
      if (url === "https://cdn.voxa3d.ai/anim-smash.glb") return new Response(new Uint8Array(fx.singleClips.heavy_attack!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_p1", status: "PENDING" }));
      if (name === "rig_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1", status: "PENDING" }));
      if (name === "animate_model") {
        animatePayloads.push(args);
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: `anim_p_${animatePayloads.length}`, status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "gen_p1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_p1", status: "SUCCEEDED", model_id: "mdl_p1", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "rig_p1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1", status: "SUCCEEDED", result: { model_id: "mdl_rig_p1", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
        if (args.task_id === "anim_p_1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p_1", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-slash.glb" } }));
        if (args.task_id === "anim_p_2") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p_2", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-smash.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const res = await generateModel3dWithJournal({
      projectId: "proj-voxa-prompts",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_prompt_key", fetchImpl },
      request: {
        idempotencyKey: "hero-prompts-1",
        providerAccountId: "default",
        prompt: "blade master hero",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
        animationPrompts: [
          { clipName: "light_attack", prompt: "Fast horizontal katana slash with quick recovery" },
          { clipName: "heavy_attack", prompt: "Power overhead jump smash" },
        ],
      },
      journal,
      sleepImpl: async () => {},
    });

    expect(res.outcome.outcome).toBe("completed");
    expect(animatePayloads).toHaveLength(2);
    expect(animatePayloads[0]).toMatchObject({
      model_id: "mdl_rig_p1",
      prompt: "Fast horizontal katana slash with quick recovery",
    });
    expect(animatePayloads[1]).toMatchObject({
      model_id: "mdl_rig_p1",
      prompt: "Power overhead jump smash",
    });
    if (res.outcome.outcome === "completed") {
      expect(res.outcome.rigged).toBe(true);
      expect(res.outcome.animationClipMap).toEqual({
        light_attack: "light_attack",
        heavy_attack: "heavy_attack",
      });
    }
  });

  it("runs remesh_model guardrail when rig_model rejects with 422 too_many_faces (>200k), then retries rig_model with new model_id and distinct idempotency_key", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const rigCalls: Array<{ model_id: unknown; idempotency_key: unknown }> = [];
    const remeshCalls: Array<Record<string, unknown>> = [];
    const progressWarnings: string[] = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }, { name: "remesh_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_hp", status: "PENDING" }));
      if (name === "rig_model") {
        rigCalls.push({ model_id: args.model_id, idempotency_key: args.idempotency_key });
        if (args.model_id === "mdl_highpoly_260k") {
          return mcpJsonResponse(
            rpc.id,
            mcpToolResult({
              http_status: 422,
              error: {
                code: "too_many_faces",
                message: "Model exceeds 200000 face limit",
                details: { actual_faces: 260_000, face_limit: 200_000 },
              },
            }, true),
          );
        }
        expect(args.model_id).toBe("mdl_remeshed_100k");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_after_remesh", status: "PENDING" }));
      }
      if (name === "remesh_model") {
        remeshCalls.push(args);
        expect(args.model_id).toBe("mdl_highpoly_260k");
        expect(Number(args.target_faces)).toBeLessThanOrEqual(100_000);
        expect(Number(args.target_faces)).toBeLessThan(260_000);
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "remesh_1", status: "PENDING" }));
      }
      if (name === "animate_model") {
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_hp_1", status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "gen_hp") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_hp", status: "SUCCEEDED", model_id: "mdl_highpoly_260k", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "remesh_1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "remesh_1", status: "SUCCEEDED", result: { model_id: "mdl_remeshed_100k", model_url: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "rig_after_remesh") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_after_remesh", status: "SUCCEEDED", result: { model_id: "mdl_rigged_hp", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
        if (args.task_id === "anim_hp_1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_hp_1", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-idle.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const res = await generateModel3dWithJournal({
      projectId: "proj-voxa-remesh",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_remesh_key", fetchImpl },
      request: {
        idempotencyKey: "hero-highpoly-1",
        providerAccountId: "default",
        prompt: "paladin hero knight",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        assetTier: "hero",
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "idle",
      },
      journal,
      sleepImpl: async () => {},
      onProgress: ({ poll }) => {
        if (poll.warning) progressWarnings.push(poll.warning);
      },
    });

    expect(res.outcome.outcome).toBe("completed");
    expect(remeshCalls).toHaveLength(1);
    expect(rigCalls).toHaveLength(2);
    expect(rigCalls[0]!.idempotency_key).not.toBe(rigCalls[1]!.idempotency_key);
    expect(progressWarnings).toContain(VOXA_3D_PHASE_MESSAGES.remeshing);
    if (res.outcome.outcome === "completed") {
      expect(res.outcome.rigged).toBe(true);
      expect(res.outcome.remeshTaskId).toBe("remesh_1");
      expect(res.outcome.rigTaskId).toBe("rig_after_remesh");
    }
  });

  it("recovers cleanly after mid-animation network crash with zero duplicate charges and refreshes expired 1h signed URLs", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();

    let rigPosts = 0;
    const animKeysByValue: Array<{ value: unknown; key: unknown }> = [];
    let failSecondAnimPollsRemaining = 5;
    let expireRigUrlOnce = true;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged-expired.glb") {
        if (expireRigUrlOnce) {
          expireRigUrlOnce = false;
          return new Response("Signature expired", { status: 403 });
        }
        return new Response(new Uint8Array(fx.riggedNoAnim));
      }
      if (url === "https://cdn.voxa3d.ai/rigged-fresh.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));
      if (url === "https://cdn.voxa3d.ai/anim-walk.glb") return new Response(new Uint8Array(fx.singleClips.walk!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_rec", status: "PENDING" }));
      if (name === "rig_model") {
        rigPosts += 1;
        // First rig_model attempt hits transient 429 concurrency_limit -> must retry with identical idempotency_key
        if (rigPosts === 1) {
          return mcpJsonResponse(rpc.id, mcpToolResult({
            http_status: 429,
            error: { code: "concurrency_limit", message: "too many concurrent tasks" },
          }, true));
        }
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_rec", status: "PENDING" }));
      }
      if (name === "animate_model") {
        animKeysByValue.push({ value: args.preset, key: args.idempotency_key });
        const idx = animKeysByValue.length;
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: `anim_rec_${idx}`, status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "gen_rec") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_rec", status: "SUCCEEDED", model_id: "mdl_rec", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "rig_rec") {
          return mcpJsonResponse(rpc.id, mcpToolResult({
            id: "rig_rec",
            status: "SUCCEEDED",
            result: {
              model_id: "mdl_rig_rec",
              model_url: expireRigUrlOnce ? "https://cdn.voxa3d.ai/rigged-expired.glb" : "https://cdn.voxa3d.ai/rigged-fresh.glb",
            },
          }));
        }
        if (args.task_id === "anim_rec_1") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_rec_1", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-idle.glb" } }));
        }
        if (args.task_id === "anim_rec_2") {
          if (failSecondAnimPollsRemaining > 0) {
            failSecondAnimPollsRemaining -= 1;
            throw new Error("socket hang up network disconnect");
          }
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_rec_2", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-walk.glb" } }));
        }
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_rec_key", fetchImpl };
    const first = await generateModel3dWithJournal({
      projectId: "proj-voxa-rec",
      config: cfg,
      request: {
        idempotencyKey: "hero-rec-1",
        providerAccountId: "default",
        prompt: "astral fighter",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
        animationPresets: ["idle", "walk"],
      },
      journal,
      sleepImpl: async () => {},
    });

    expect(first.outcome.outcome).toBe("unknown_outcome");
    expect(rigPosts).toBe(2); // 1 rejected with 429 concurrency_limit + 1 retried with same key
    expect(animKeysByValue).toHaveLength(2);

    const checkpoint = journal.getJob(first.job.jobId)!.checkpoint!;
    expect(checkpoint.rigTaskId).toBe("rig_rec");
    expect(checkpoint.voxaAnimationSubtasks).toHaveLength(2);
    expect(checkpoint.voxaAnimationSubtasks![0]!.status).toBe("completed");
    expect(checkpoint.voxaAnimationSubtasks![1]!.taskId).toBe("anim_rec_2");

    // Resume after reconnect: ZERO new rig_model or animate_model POSTs! Refreshes expired rigged URL too!
    const resumed = await resumeModel3dWithJournal(
      { journal, sleepImpl: async () => {} },
      first.job.jobId,
      cfg,
    );
    expect(rigPosts).toBe(2);
    expect(animKeysByValue).toHaveLength(2);
    expect(resumed.outcome.outcome).toBe("completed");
    if (resumed.outcome.outcome === "completed") {
      expect(resumed.outcome.rigged).toBe(true);
      expect(resumed.outcome.animationClipMap).toEqual({ idle: "idle", move: "walk" });
    }
  });

  it.each([
    { code: "insufficient_credits", httpStatus: 402, missingTool: false },
    { code: "daily_quota_exceeded", httpStatus: 429, missingTool: false },
    { code: "feature_disabled", httpStatus: 503, missingTool: false },
    { code: "model_not_riggable", httpStatus: 400, missingTool: false },
    { code: "missing_rig_tool", httpStatus: 200, missingTool: true },
  ])("honestly falls back to zero-Blender local auto-rigging on Voxa3D %s without stalling creation", async ({ code, httpStatus, missingTool }) => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-voxa-fallback-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, {
          tools: missingTool
            ? [{ name: "text_to_3d" }, { name: "get_task" }]
            : [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }],
        });
      }
      const name = rpc.params?.name;
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_fb", status: "PENDING" }));
      if (name === "get_task") {
        return mcpJsonResponse(rpc.id, mcpToolResult({
          id: "gen_fb",
          status: "SUCCEEDED",
          model_id: "mdl_fb_1",
          model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" },
        }));
      }
      if (name === "rig_model") {
        return mcpJsonResponse(rpc.id, mcpToolResult({ http_status: httpStatus, error: { code, message: `Rejected: ${code}` } }, true));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const ctx: UnifiedHostToolContext = {
      workspaceDir: ws,
      ops,
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateModel3d: async (args) => {
          const out = await generateModel3dWithJournal({
            projectId: `proj-fb-${code}`,
            config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_fb_key", fetchImpl },
            request: {
              idempotencyKey: args.operationId,
              providerAccountId: "default",
              prompt: args.prompt,
              mode: "text-to-3d",
              assetProfile: args.assetProfile,
              texture: true,
              pbr: true,
              rig: args.rig ?? false,
            },
            journal,
            sleepImpl: async () => {},
            ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
          });
          return out.outcome;
        },
      },
    };

    const res = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "T-pose cyber fighter hero",
      outputPath: "assets/models/hero.glb",
      assetProfile: "animated-humanoid",
      assetUsage: "realtime",
      rig: true,
    });

    expect(res.ok).toBe(true);
    expect(res.details?.rigged).toBe(true);
    expect(res.details?.rigRoute).toBe("local-autorig");
    expect(res.details?.cloudRigFallbackReason).toBeTruthy();

    const written = await readFile(path.join(ws, "assets/models/hero.glb"));
    const inspected = await inspectGlbBufferAsync(written);
    expect(inspected.hasSkinningAttributes).toBe(true);
    expect(inspected.jointCount).toBe(22);
    expect(inspected.playableAnimationCount).toBe(10);
  });

  it("falls back when tools/list omits animate_model, replays persisted rig_model idempotency_key after pre-taskId crash, and emits cloud-rig receipt via pressmake_asset", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();

    // 1. tools/list has rig_model but lacks animate_model -> fallback cleanly before spending rig credits
    let rigCalled = false;
    const noAnimToolFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: { name?: string } };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }] });
      }
      if (rpc.params?.name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_noanim", status: "PENDING" }));
      if (rpc.params?.name === "get_task") {
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_noanim", status: "SUCCEEDED", model_id: "mdl_noanim", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
      }
      if (rpc.params?.name === "rig_model") {
        rigCalled = true;
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${rpc.params?.name ?? ""}`);
    });
    const noAnimRes = await generateModel3dWithJournal({
      projectId: "proj-noanim",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_noanim", fetchImpl: noAnimToolFetch },
      request: {
        idempotencyKey: "noanim-1",
        providerAccountId: "default",
        prompt: "knight hero",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
      },
      journal,
      sleepImpl: async () => {},
    });
    expect(rigCalled).toBe(false);
    expect(noAnimRes.outcome).toMatchObject({ outcome: "completed", rigged: false });

    // 2. Network timeout BEFORE rig_model returns taskId -> resume replays exact same idempotency_key!
    const seenRigKeys: string[] = [];
    const crashPreRigFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_prerig", status: "PENDING" }));
      if (name === "rig_model") {
        seenRigKeys.push(String(args.idempotency_key));
        if (seenRigKeys.length <= 7) {
          throw new Error("network socket timeout");
        }
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "r_prerig", status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "g_prerig") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_prerig", status: "SUCCEEDED", model_id: "mdl_prerig", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "r_prerig") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "r_prerig", status: "SUCCEEDED", result: { model_id: "mdl_r_prerig", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });
    const cfgPreRig = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_prerig", fetchImpl: crashPreRigFetch };
    const preCrash = await generateModel3dWithJournal({
      projectId: "proj-prerig",
      config: cfgPreRig,
      request: {
        idempotencyKey: "prerig-1",
        providerAccountId: "default",
        prompt: "ranger hero",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "none",
      },
      journal,
      sleepImpl: async () => {},
    });
    expect(preCrash.outcome.outcome).toBe("unknown_outcome");
    expect(new Set(seenRigKeys).size).toBe(1);
    const recoveredPreRig = await resumeModel3dWithJournal({ journal, sleepImpl: async () => {} }, preCrash.job.jobId, cfgPreRig);
    expect(recoveredPreRig.outcome).toMatchObject({ outcome: "completed", rigged: true, rigTaskId: "r_prerig" });
    expect(new Set(seenRigKeys).size).toBe(1);

    // 3. pressmake_asset (generate_3d_model) cloud-rig success emits rigRoute: "cloud-rig" + clipMap
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-voxa-cloud-asset-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);
    const cloudSuccessFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_cloud", status: "PENDING" }));
      if (name === "rig_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "r_cloud", status: "PENDING" }));
      if (name === "animate_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "a_cloud", status: "PENDING" }));
      if (name === "get_task") {
        if (args.task_id === "g_cloud") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_cloud", status: "SUCCEEDED", model_id: "mdl_cloud", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "r_cloud") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "r_cloud", status: "SUCCEEDED", result: { model_id: "mdl_r_cloud", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
        if (args.task_id === "a_cloud") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "a_cloud", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-idle.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });
    const hostRes = await executeUnifiedHostTool(
      {
        workspaceDir: ws,
        ops,
        mode: "execute",
        engineId: "three-3d",
        callbacks: {
          generateModel3d: async (args) => {
            const out = await generateModel3dWithJournal({
              projectId: "proj-cloud-tool",
              config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_cloud", fetchImpl: cloudSuccessFetch },
              request: {
                idempotencyKey: args.operationId,
                providerAccountId: "default",
                prompt: args.prompt,
                mode: "text-to-3d",
                assetProfile: args.assetProfile,
                texture: true,
                pbr: true,
                rig: args.rig ?? false,
                ...(args.animationPrompts ? { animationPrompts: args.animationPrompts } : {}),
              },
              journal,
              sleepImpl: async () => {},
              ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
            });
            return out.outcome;
          },
        },
      },
      "pressmake_asset",
      {
        action: "generate_3d_model",
        prompt: "cyber ninja hero",
        outputPath: "assets/models/ninja.glb",
        assetProfile: "animated-humanoid",
        assetUsage: "realtime",
        rig: true,
        animationPrompts: [{ clipName: "idle", prompt: "relaxed breathing martial stance" }],
      },
    );
    expect(hostRes.ok).toBe(true);
    expect(hostRes.details?.rigged).toBe(true);
    expect(hostRes.details?.rigRoute).toBe("cloud-rig");
    expect(hostRes.details?.clipMap).toEqual({ idle: "idle" });
  });

  it("P1-1: resumes in-flight remesh even when base voxaRigSourceModelId exists and atomically pairs remeshed model_id with post-remesh rig idempotency_key", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const rigCalls: Array<{ model_id: unknown; idempotency_key: unknown }> = [];
    let remeshPosts = 0;
    let failFirstRemeshPollCount = 5;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }, { name: "remesh_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_p1_1", status: "PENDING" }));
      if (name === "remesh_model") {
        remeshPosts += 1;
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "remesh_p1_1", status: "PENDING" }));
      }
      if (name === "rig_model") {
        rigCalls.push({ model_id: args.model_id, idempotency_key: args.idempotency_key });
        if (args.model_id === "mdl_base_260k") {
          return mcpJsonResponse(rpc.id, mcpToolResult({
            http_status: 422,
            error: { code: "too_many_faces", message: "too many faces", details: { actual_faces: 260_000 } },
          }, true));
        }
        // Must NEVER receive the old :rig key with the new remeshed model_id!
        if (!String(args.idempotency_key).endsWith(":rig:remeshed")) {
          return mcpJsonResponse(rpc.id, mcpToolResult({
            http_status: 409,
            error: { code: "idempotency_key_reused", message: "key reused with different body" },
          }, true));
        }
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_1", status: "PENDING" }));
      }
      if (name === "animate_model") {
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_1", status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "gen_p1_1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_p1_1", status: "SUCCEEDED", model_id: "mdl_base_260k", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "remesh_p1_1") {
          if (failFirstRemeshPollCount > 0) {
            failFirstRemeshPollCount -= 1;
            throw new Error("network disconnect during remesh poll");
          }
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "remesh_p1_1", status: "SUCCEEDED", result: { model_id: "mdl_remeshed_p1_1", model_url: "https://cdn.voxa3d.ai/base.glb" } }));
        }
        if (args.task_id === "rig_p1_1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_1", status: "SUCCEEDED", result: { model_id: "mdl_rig_p1_1", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
        if (args.task_id === "anim_p1_1") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_1", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-idle.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_p1_1", fetchImpl };
    const first = await generateModel3dWithJournal({
      projectId: "proj-p1-1",
      config: cfg,
      request: {
        idempotencyKey: "op-p1-1",
        providerAccountId: "default",
        prompt: "hero knight",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "idle",
      },
      journal,
      sleepImpl: async () => {},
    });

    expect(first.outcome.outcome).toBe("unknown_outcome");
    const ckptAfterCrash = journal.getJob(first.job.jobId)!.checkpoint!;
    expect(ckptAfterCrash.rigStage).toBe("remesh_submitted");
    expect(ckptAfterCrash.voxaRemeshTaskId).toBe("remesh_p1_1");
    // Base source model ID was already stored by initial rig_submitting; resume MUST still finish remesh!
    expect(ckptAfterCrash.voxaRigSourceModelId).toBe("mdl_base_260k");

    const resumed = await resumeModel3dWithJournal({ journal, sleepImpl: async () => {} }, first.job.jobId, cfg);
    expect(remeshPosts).toBe(1);
    expect(resumed.outcome).toMatchObject({ outcome: "completed", rigged: true, remeshTaskId: "remesh_p1_1", rigTaskId: "rig_p1_1" });
    expect(rigCalls).toHaveLength(2);
    expect(rigCalls[0]).toEqual({ model_id: "mdl_base_260k", idempotency_key: `${first.job.jobId}:rig` });
    expect(rigCalls[1]).toEqual({ model_id: "mdl_remeshed_p1_1", idempotency_key: `${first.job.jobId}:rig:remeshed` });
  });

  it("P1-2: keeps job unknown_outcome (never fallback_base) when paid rig_model or animate_model gets empty SSE or missing taskId, then replays same idempotency_key", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const rigKeysSeen: string[] = [];
    const animKeysSeen: string[] = [];
    let rigEmptySseRemaining = 7;
    let animMissingIdRemaining = 7;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/anim-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }] });
      }
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_p1_2", status: "PENDING" }));
      if (name === "rig_model") {
        rigKeysSeen.push(String(args.idempotency_key));
        if (rigEmptySseRemaining > 0) {
          rigEmptySseRemaining -= 1;
          return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_2", status: "PENDING" }));
      }
      if (name === "animate_model") {
        animKeysSeen.push(String(args.idempotency_key));
        if (animMissingIdRemaining > 0) {
          animMissingIdRemaining -= 1;
          return mcpJsonResponse(rpc.id, mcpToolResult({ status: "PENDING" }));
        }
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_2", status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "gen_p1_2") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_p1_2", status: "SUCCEEDED", model_id: "mdl_p1_2", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        if (args.task_id === "rig_p1_2") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_2", status: "SUCCEEDED", result: { model_id: "mdl_rig_p1_2", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
        if (args.task_id === "anim_p1_2") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_2", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/anim-idle.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name ?? ""}`);
    });

    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_p1_2", fetchImpl };
    const first = await generateModel3dWithJournal({
      projectId: "proj-p1-2",
      config: cfg,
      request: {
        idempotencyKey: "op-p1-2",
        providerAccountId: "default",
        prompt: "hero knight",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "idle",
      },
      journal,
      sleepImpl: async () => {},
    });
    expect(first.outcome.outcome).toBe("unknown_outcome");
    expect(journal.getJob(first.job.jobId)!.checkpoint?.rigStage).toBe("rig_submitting");

    // Resume 1: rig_model succeeds with identical idempotency_key, then animate_model gets missing taskId -> still unknown_outcome (not fallback_base!)
    const second = await resumeModel3dWithJournal({ journal, sleepImpl: async () => {} }, first.job.jobId, cfg);
    expect(second.outcome.outcome).toBe("unknown_outcome");
    expect(journal.getJob(first.job.jobId)!.checkpoint?.rigStage).toBe("animation_submitting");
    expect(new Set(rigKeysSeen).size).toBe(1);

    // Resume 2: animate_model replays exact same idempotency_key and completes rigged+animated!
    const third = await resumeModel3dWithJournal({ journal, sleepImpl: async () => {} }, first.job.jobId, cfg);
    expect(third.outcome).toMatchObject({ outcome: "completed", rigged: true, rigTaskId: "rig_p1_2", animationTaskId: "anim_p1_2" });
    expect(new Set(animKeysSeen).size).toBe(1);
  });

  it("P1-3: proactively remeshes static bases exceeding game budget before paying for rig_model, and falls back to decimated static base + local-autorig if cloud rig still exceeds budget", async () => {
    const fx = await getRealHumanoidFixtures();
    const highStatic = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 3_600 });
    const highRigged = await runLocalHumanoidAutoRig(highStatic, { posePreset: "t-pose" });
    expect(highRigged.status).toBe("verified");
    const highInspect = await inspectGlbBufferAsync(highStatic);
    expect(highInspect.triangleCount).toBeGreaterThan(2_500);

    // Case A: sourceTriangleCount (3600) > targetPolycount (2200), even though <= 200k Voxa limit -> remesh_model runs BEFORE rig_model!
    const journalA = createJournal();
    const callOrder: string[] = [];
    let remeshTargetSeen = 0;

    const preRemeshFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/high-base.glb") return new Response(new Uint8Array(highStatic));
      if (url === "https://cdn.voxa3d.ai/low-rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/low-idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }, { name: "remesh_model" }] });
      }
      const name = rpc.params?.name ?? "";
      const args = rpc.params?.arguments ?? {};
      callOrder.push(name);
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_p1_3a", status: "PENDING" }));
      if (name === "remesh_model") {
        remeshTargetSeen = Number(args.target_faces);
        expect(args.model_id).toBe("mdl_3600");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rm_p1_3a", status: "PENDING" }));
      }
      if (name === "rig_model") {
        expect(args.model_id).toBe("mdl_2200");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_3a", status: "PENDING" }));
      }
      if (name === "animate_model") {
        expect(args.model_id).toBe("mdl_rig_2200");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_3a", status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "g_p1_3a") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_p1_3a", status: "SUCCEEDED", model_id: "mdl_3600", model_urls: { glb: "https://cdn.voxa3d.ai/high-base.glb" } }));
        if (args.task_id === "rm_p1_3a") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rm_p1_3a", status: "SUCCEEDED", result: { model_id: "mdl_2200", model_url: "https://cdn.voxa3d.ai/low-rigged.glb" } }));
        if (args.task_id === "rig_p1_3a") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_3a", status: "SUCCEEDED", result: { model_id: "mdl_rig_2200", model_url: "https://cdn.voxa3d.ai/low-rigged.glb" } }));
        if (args.task_id === "anim_p1_3a") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_3a", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/low-idle.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name}`);
    });

    const preRemeshRes = await generateModel3dWithJournal({
      projectId: "proj-p1-3a",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_p1_3a", fetchImpl: preRemeshFetch },
      request: {
        idempotencyKey: "op-p1-3a",
        providerAccountId: "default",
        prompt: "knight hero",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        targetPolycount: 2_200,
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "idle",
      },
      journal: journalA,
      sleepImpl: async () => {},
    });
    expect(preRemeshRes.outcome).toMatchObject({ outcome: "completed", rigged: true, remeshTaskId: "rm_p1_3a" });
    expect(remeshTargetSeen).toBeLessThanOrEqual(2_200);
    expect(callOrder.indexOf("remesh_model")).toBeGreaterThan(-1);
    expect(callOrder.indexOf("remesh_model")).toBeLessThan(callOrder.indexOf("rig_model"));

    // Case B: If cloud rig STILL outputs an over-budget rigged GLB (e.g. remesh returned > targetPolycount),
    // continueModel3dJob rejects it and falls back to the decimated static base GLB -> host-tools stages local-autorig!
    const journalB = createJournal();
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-voxa-p1-3b-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);

    const { io } = await createConfiguredNodeIO(false);
    const highRigNoAnimDoc = await io.readBinary(new Uint8Array(highRigged.bytes!));
    for (const a of [...highRigNoAnimDoc.getRoot().listAnimations()]) a.dispose();
    const highRigNoAnim = await io.writeBinary(highRigNoAnimDoc);

    const highRigIdleDoc = await io.readBinary(new Uint8Array(highRigged.bytes!));
    for (const a of [...highRigIdleDoc.getRoot().listAnimations()]) {
      if (a.getName() !== "idle") a.dispose();
    }
    const highRigIdle = await io.writeBinary(highRigIdleDoc);

    let animateCalledB = false;
    const overBudgetRigFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/high-base.glb") return new Response(new Uint8Array(highStatic));
      if (url === "https://cdn.voxa3d.ai/high-rigged.glb") return new Response(new Uint8Array(highRigNoAnim));
      if (url === "https://cdn.voxa3d.ai/high-idle.glb") return new Response(new Uint8Array(highRigIdle));

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }, { name: "remesh_model" }] });
      }
      const name = rpc.params?.name ?? "";
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_p1_3b", status: "PENDING" }));
      if (name === "remesh_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rm_p1_3b", status: "PENDING" }));
      if (name === "rig_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_3b", status: "PENDING" }));
      if (name === "animate_model") {
        animateCalledB = true;
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_3b", status: "PENDING" }));
      }
      if (name === "get_task") {
        if (args.task_id === "g_p1_3b") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_p1_3b", status: "SUCCEEDED", model_id: "mdl_3600_b", model_urls: { glb: "https://cdn.voxa3d.ai/high-base.glb" } }));
        if (args.task_id === "rm_p1_3b") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rm_p1_3b", status: "SUCCEEDED", result: { model_id: "mdl_still_3600", model_url: "https://cdn.voxa3d.ai/high-base.glb" } }));
        if (args.task_id === "rig_p1_3b") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_p1_3b", status: "SUCCEEDED", result: { model_id: "mdl_rig_3600", model_url: "https://cdn.voxa3d.ai/high-rigged.glb" } }));
        if (args.task_id === "anim_p1_3b") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_p1_3b", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/high-idle.glb" } }));
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name}`);
    });

    const hostFallbackRes = await executeUnifiedHostTool(
      {
        workspaceDir: ws,
        ops,
        mode: "execute",
        engineId: "three-3d",
        callbacks: {
          generateModel3d: async (args) => {
            const out = await generateModel3dWithJournal({
              projectId: "proj-p1-3b",
              config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_p1_3b", fetchImpl: overBudgetRigFetch },
              request: {
                idempotencyKey: args.operationId,
                providerAccountId: "default",
                prompt: args.prompt,
                mode: "text-to-3d",
                assetProfile: args.assetProfile,
                ...(args.targetPolycount !== undefined ? { targetPolycount: args.targetPolycount } : {}),
                texture: true,
                pbr: true,
                rig: args.rig ?? false,
                animationPreset: "idle",
              },
              journal: journalB,
              sleepImpl: async () => {},
              ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
            });
            return out.outcome;
          },
        },
      },
      "pressmake_asset",
      {
        action: "generate_3d_model",
        prompt: "knight hero",
        outputPath: "assets/models/knight.glb",
        assetProfile: "animated-humanoid",
        assetUsage: "realtime",
        maxGameTriangles: 1_500,
        rig: true,
      },
    );
    expect(animateCalledB).toBe(false);
    expect(hostFallbackRes.ok).toBe(true);
    expect(hostFallbackRes.details?.rigged).toBe(true);
    expect(hostFallbackRes.details?.rigRoute).toBe("local-autorig");
    expect(hostFallbackRes.details?.cloudRigFallbackReason).toMatch(/triangle-budget|failed runtime intake/);
    const knightBytes = await readFile(path.join(ws, "assets/models/knight.glb"));
    const knightInspect = await inspectGlbBufferAsync(knightBytes);
    expect(knightInspect.triangleCount).toBeLessThanOrEqual(1_500);
    expect(knightInspect.hasSkinningAttributes).toBe(true);
    expect(knightInspect.playableAnimationCount).toBe(10);
  });

  it("replays rig_submitting without pre-remesh, upgrades legacy remesh_completed base rig keys, and treats HTTP 200 {} / mismatched RPC IDs as retryable", async () => {
    const fx = await getRealHumanoidFixtures();

    // A. HTTP 200 {} on rig_model leaves unknown_outcome + rig_submitting;
    //    resuming rig_submitting with persisted voxaRigIdempotencyKey skips pre-remesh even when sourceTriangleCount > targetPolycount!
    const journalA = createJournal();
    const highStatic = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 3_600 });
    const reqA = {
      idempotencyKey: "op-rig-submitting-replay",
      providerAccountId: "default",
      prompt: "knight hero",
      mode: "text-to-3d" as const,
      assetProfile: "animated-humanoid" as const,
      targetPolycount: 5_000,
      texture: true,
      pbr: true,
      rig: true,
      animationPreset: "idle",
    };
    const claimA = await generateModel3dWithJournal({
      projectId: "proj-rig-replay",
      config: {
        protocol: "voxa-3d-mcp",
        providerId: "voxa3d",
        apiKey: "vx_replay",
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url === "https://cdn.voxa3d.ai/high.glb") return new Response(new Uint8Array(highStatic));
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
          if (rpc.method === "tools/list") return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }] });
          const name = rpc.params?.name ?? "";
          if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_rs", status: "PENDING" }));
          if (name === "rig_model") return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
          if (name === "get_task") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "g_rs", status: "SUCCEEDED", model_id: "mdl_rs_base", model_urls: { glb: "https://cdn.voxa3d.ai/high.glb" } }));
          throw new Error(`Unexpected RPC: ${name}`);
        },
      },
      request: reqA,
      journal: journalA,
      sleepImpl: async () => {},
    });
    expect(claimA.outcome.outcome).toBe("unknown_outcome");
    const jobA = journalA.getJob(claimA.job.jobId)!;
    expect(jobA.checkpoint?.rigStage).toBe("rig_submitting");
    const persistedRigKeyA = jobA.checkpoint?.voxaRigIdempotencyKey;
    expect(persistedRigKeyA).toBe(`${jobA.jobId}:rig`);

    let remeshCalledOnReplay = false;
    let replayedRigKey: string | undefined;
    const { rigVoxaModel3dTask } = await import("./voxa-rig-animate.js");
    const replayedDirect = await rigVoxaModel3dTask(
      {
        protocol: "voxa-3d-mcp",
        providerId: "voxa3d",
        apiKey: "vx_replay",
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
          if (url === "https://cdn.voxa3d.ai/idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
          if (rpc.method === "tools/list") return mcpJsonResponse(rpc.id, { tools: [{ name: "text_to_3d" }, { name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }, { name: "remesh_model" }] });
          const name = rpc.params?.name ?? "";
          const args = rpc.params?.arguments ?? {};
          if (name === "remesh_model") {
            remeshCalledOnReplay = true;
            throw new Error("Should not remesh while resuming rig_submitting");
          }
          if (name === "rig_model") {
            replayedRigKey = String(args.idempotency_key);
            expect(args.model_id).toBe("mdl_rs_base");
            return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_rs_done", status: "PENDING" }));
          }
          if (name === "animate_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_rs_done", status: "PENDING" }));
          if (name === "get_task") {
            if (args.task_id === "rig_rs_done") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_rs_done", status: "SUCCEEDED", result: { model_id: "mdl_rs_rigged", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
            if (args.task_id === "anim_rs_done") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_rs_done", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/idle.glb" } }));
          }
          throw new Error(`Unexpected RPC: ${name}`);
        },
      },
      "g_rs",
      async (cfg, url) => {
        const res = await (cfg.fetchImpl ?? fetch)(url);
        const buf = new Uint8Array(await res.arrayBuffer());
        return { bytes: buf, mediaType: "model/gltf-binary", contentHash: "h" };
      },
      {
        jobId: jobA.jobId,
        targetPolycount: 2_200,
        sourceTriangleCount: 3_600,
        animationPreset: "idle",
        resumeState: {
          voxaModelId: "mdl_rs_base",
          voxaRigSourceModelId: "mdl_rs_base",
          voxaRigIdempotencyKey: persistedRigKeyA,
          rigStage: "rig_submitting",
        },
        sleepImpl: async () => {},
      },
    );
    expect(remeshCalledOnReplay).toBe(false);
    expect(replayedRigKey).toBe(persistedRigKeyA);
    expect(replayedDirect).toMatchObject({ rigged: true, rigTaskId: "rig_rs_done" });

    // B. Historical remesh_completed row with voxaRigSourceModelId !== voxaModelId and legacy `:rig` key
    //    switches to a source-ID-distinguished post-remesh key instead of reusing `:rig`.
    let capturedPostRemeshKey: string | undefined;
    const legacyRemeshDone = await rigVoxaModel3dTask(
      {
        protocol: "voxa-3d-mcp",
        providerId: "voxa3d",
        apiKey: "vx_legacy",
        fetchImpl: async (_input, init) => {
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
          const name = rpc.params?.name ?? "";
          const args = rpc.params?.arguments ?? {};
          if (name === "rig_model") {
            capturedPostRemeshKey = String(args.idempotency_key);
            expect(args.model_id).toBe("mdl_remeshed_new");
            return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_leg_done", status: "PENDING" }));
          }
          if (name === "get_task" && args.task_id === "rig_leg_done") {
            return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_leg_done", status: "SUCCEEDED", result: { model_id: "mdl_rig_leg", model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
          }
          throw new Error(`Unexpected RPC: ${name}`);
        },
      },
      "gen_leg",
      async () => ({ bytes: fx.riggedNoAnim, mediaType: "model/gltf-binary", contentHash: "h" }),
      {
        jobId: "job_leg",
        animationPreset: "none",
        resumeState: {
          voxaModelId: "mdl_base_old",
          voxaRigSourceModelId: "mdl_remeshed_new",
          voxaRemeshTaskId: "rm_leg",
          voxaRigIdempotencyKey: "job_leg:rig",
          rigStage: "remesh_completed",
        },
        sleepImpl: async () => {},
      },
    );
    expect(legacyRemeshDone.rigged).toBe(true);
    expect(capturedPostRemeshKey).toBe("job_leg:rig:remeshed:mdl_remeshed_new");
  });

  it("omits include_beta on MCP get_task when schema lacks it and falls back to REST GET /openapi/v1/tasks/{id}?include_beta=true for model_id", async () => {
    const fx = await getRealHumanoidFixtures();
    const journal = createJournal();
    const restCalls: Array<{ url: string; auth: string | null }> = [];
    const getTaskArgsSeen: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://cdn.voxa3d.ai/base.glb") return new Response(new Uint8Array(fx.staticTPose));
      if (url === "https://cdn.voxa3d.ai/rigged.glb") return new Response(new Uint8Array(fx.riggedNoAnim));
      if (url === "https://cdn.voxa3d.ai/idle.glb") return new Response(new Uint8Array(fx.singleClips.idle!));

      if (url.startsWith("https://voxa3d.ai/openapi/v1/tasks/")) {
        expect(init?.method).toBe("GET");
        const headers = new Headers(init?.headers);
        restCalls.push({ url, auth: headers.get("Authorization") });
        if (url === "https://voxa3d.ai/openapi/v1/tasks/vx_no_beta_gen?include_beta=true") {
          return new Response(
            JSON.stringify({ id: "vx_no_beta_gen", status: "SUCCEEDED", model_id: "mdl_rest_base" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === "https://voxa3d.ai/openapi/v1/tasks/vx_no_beta_rig?include_beta=true") {
          return new Response(
            JSON.stringify({ data: { id: "vx_no_beta_rig", status: "SUCCEEDED", result: { model_id: "mdl_rest_rigged", model_url: "https://cdn.voxa3d.ai/rigged.glb" } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        return mcpJsonResponse(rpc.id, {
          tools: [
            { name: "text_to_3d" },
            {
              name: "get_task",
              inputSchema: {
                type: "object",
                properties: { task_id: { type: "string" }, wait_seconds: { type: "integer" } },
                additionalProperties: false,
              },
            },
            { name: "rig_model" },
            { name: "animate_model" },
          ],
        });
      }
      const name = rpc.params?.name ?? "";
      const args = rpc.params?.arguments ?? {};
      if (name === "text_to_3d") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_no_beta_gen", status: "PENDING" }));
      if (name === "rig_model") {
        expect(args.model_id).toBe("mdl_rest_base");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_no_beta_rig", status: "PENDING" }));
      }
      if (name === "animate_model") {
        expect(args.model_id).toBe("mdl_rest_rigged");
        return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_no_beta_anim", status: "PENDING" }));
      }
      if (name === "get_task") {
        getTaskArgsSeen.push(args);
        if ("include_beta" in args) {
          return mcpJsonResponse(
            rpc.id,
            mcpToolResult(
              { error: { message: 'invalid params: validating "arguments": validating root: unexpected additional properties ["include_beta"]' } },
              true,
            ),
          );
        }
        if (args.task_id === "vx_no_beta_gen") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_no_beta_gen", status: "SUCCEEDED", model_urls: { glb: "https://cdn.voxa3d.ai/base.glb" } }));
        }
        if (args.task_id === "vx_no_beta_rig") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_no_beta_rig", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/rigged.glb" } }));
        }
        if (args.task_id === "vx_no_beta_anim") {
          return mcpJsonResponse(rpc.id, mcpToolResult({ id: "vx_no_beta_anim", status: "SUCCEEDED", result: { model_url: "https://cdn.voxa3d.ai/idle.glb" } }));
        }
      }
      throw new Error(`Unexpected RPC: ${rpc.method} ${name} (${url})`);
    });

    const res = await generateModel3dWithJournal({
      projectId: "proj-no-include-beta",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_real_key", fetchImpl },
      request: {
        idempotencyKey: "op-no-include-beta",
        providerAccountId: "default",
        prompt: "knight hero",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: true,
        animationPreset: "idle",
      },
      journal,
      sleepImpl: async () => {},
    });
    expect(res.outcome).toMatchObject({
      outcome: "completed",
      rigged: true,
      voxaModelId: "mdl_rest_base",
      rigTaskId: "vx_no_beta_rig",
      animationTaskId: "vx_no_beta_anim",
    });
    expect(getTaskArgsSeen.length).toBeGreaterThan(0);
    for (const seen of getTaskArgsSeen) {
      expect(seen).not.toHaveProperty("include_beta");
    }
    expect(restCalls).toEqual([
      { url: "https://voxa3d.ai/openapi/v1/tasks/vx_no_beta_gen?include_beta=true", auth: "Bearer vx_real_key" },
      { url: "https://voxa3d.ai/openapi/v1/tasks/vx_no_beta_rig?include_beta=true", auth: "Bearer vx_real_key" },
    ]);
  });

  it("enables lockHorizontalRootMotion by default in rigVoxaModel3dTask (clamping 2.94m drift on Voxa 52-bone rigs while preserving Y bob) and honors explicit opt-out", async () => {
    const restX = 0.002;
    const restZ = -0.004;
    const baseRigged52 = buildVoxa52BoneHumanoidGlb({
      includeAnimations: false,
      rootRestXZ: [restX, restZ],
    });
    const fullDrifting52 = buildVoxa52BoneHumanoidGlb({
      includeAnimations: true,
      horizontalDriftMeters: 2.94,
      horizontalDriftXMeters: 0.35,
      rootRestXZ: [restX, restZ],
    });
    const { io } = await createConfiguredNodeIO(false);
    const driveDoc = await readOptimizationDocument(io, fullDrifting52);
    for (const anim of [...driveDoc.getRoot().listAnimations()]) {
      if (anim.getName() !== "drive") anim.dispose();
    }
    const driveDonorBytes = await io.writeBinary(driveDoc);

    const makeFetch = () =>
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (rpc.method === "tools/list") {
          return mcpJsonResponse(rpc.id, {
            tools: [{ name: "get_task" }, { name: "rig_model" }, { name: "animate_model" }],
          });
        }
        const name = rpc.params?.name ?? "";
        const args = rpc.params?.arguments ?? {};
        if (name === "rig_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "rig_rl_1", status: "PENDING" }));
        if (name === "animate_model") return mcpJsonResponse(rpc.id, mcpToolResult({ id: "anim_rl_1", status: "PENDING" }));
        if (name === "get_task") {
          if (args.task_id === "gen_rl_1") {
            return mcpJsonResponse(rpc.id, mcpToolResult({ id: "gen_rl_1", status: "SUCCEEDED", model_id: "mdl_rl_base" }));
          }
          if (args.task_id === "rig_rl_1") {
            return mcpJsonResponse(rpc.id, mcpToolResult({
              id: "rig_rl_1",
              status: "SUCCEEDED",
              result: { model_id: "mdl_rl_rig", model_url: "https://cdn.voxa3d.ai/voxa52-rigged.glb" },
            }));
          }
          if (args.task_id === "anim_rl_1") {
            return mcpJsonResponse(rpc.id, mcpToolResult({
              id: "anim_rl_1",
              status: "SUCCEEDED",
              result: { model_url: "https://cdn.voxa3d.ai/voxa52-drive.glb" },
            }));
          }
        }
        throw new Error(`Unexpected RPC: ${rpc.method} ${name}`);
      }) as typeof fetch;

    const downloadStub = async (_cfg: unknown, url: string) => {
      const bytes = url.includes("rigged") ? new Uint8Array(baseRigged52) : new Uint8Array(driveDonorBytes);
      return { bytes, mediaType: "model/gltf-binary" as const, contentHash: sha256Hex(bytes) };
    };

    // 1. Default behavior: lockHorizontalRootMotion defaults to true -> 2.94m drift clamped!
    const defaultRes = await rigVoxaModel3dTask(
      { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_rl_key", fetchImpl: makeFetch() },
      "gen_rl_1",
      downloadStub,
      {
        animationPrompts: [{ clipName: "drive", prompt: "seated kart driver steering wheel" }],
        sleepImpl: async () => {},
      },
    );
    expect(defaultRes.rigged).toBe(true);
    expect(defaultRes.artifact).toBeDefined();

    const defaultDoc = await readOptimizationDocument(io, defaultRes.artifact!.bytes);
    const defaultRootAcc = defaultDoc
      .getRoot()
      .listAnimations()[0]!
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "translation")!
      .getSampler()!
      .getOutput()!;
    const defaultArr = defaultRootAcc.getArray()!;
    for (let i = 0; i < defaultArr.length; i += 3) {
      expect(Math.abs(Number(defaultArr[i]!) - restX)).toBeLessThan(1e-4);
      expect(Math.abs(Number(defaultArr[i + 2]!) - restZ)).toBeLessThan(1e-4);
    }
    expect(defaultRootAcc.getMin([])[1]!).toBeCloseTo(0.84, 4);
    expect(defaultRootAcc.getMax([])[1]!).toBeCloseTo(0.96, 4);

    // Intake also admits the merged 52-bone Voxa GLB with coverage=1!
    const intake = await assessGlbRuntimeIntakeAsync(Buffer.from(defaultRes.artifact!.bytes), {
      profile: "animated-humanoid",
      role: "humanoid_actor",
      budgetTier: "hero",
    });
    expect(intake.status).toBe("eligible-for-scene-review");
    expect(intake.actual.hasUsableHumanoidRig).toBe(true);
    expect(intake.actual.mappedHumanoidCoverage).toBe(1);

    // 2. Explicit opt-out: lockHorizontalRootMotion: false preserves the original 2.94m horizontal drift.
    const unlockedRes = await rigVoxaModel3dTask(
      { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_rl_key", fetchImpl: makeFetch() },
      "gen_rl_1",
      downloadStub,
      {
        animationPrompts: [{ clipName: "drive", prompt: "seated kart driver steering wheel" }],
        lockHorizontalRootMotion: false,
        sleepImpl: async () => {},
      },
    );
    expect(unlockedRes.rigged).toBe(true);
    const unlockedDoc = await readOptimizationDocument(io, unlockedRes.artifact!.bytes);
    const unlockedRootAcc = unlockedDoc
      .getRoot()
      .listAnimations()[0]!
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "translation")!
      .getSampler()!
      .getOutput()!;
    expect(unlockedRootAcc.getMax([])[2]!).toBeCloseTo(restZ + 2.94, 3);
  });
});
