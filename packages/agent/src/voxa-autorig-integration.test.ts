/**
 * Item 66 & Item 121 · Agent Voxa T-Pose default prompt composition (with explicit A-pose support),
 * fingerprint versioning, host-tools staged local auto-rigging, zero playwright-core leakage,
 * and skill prompt budget verification.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRestrictedWorkspaceOps,
  inspectGlbBufferAsync,
  LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
  MAX_SKILL_FILE_BYTES,
  MediaJobJournal,
} from "@pressmake/core";
import { buildStaticHumanoidGlb } from "@pressmake/core/test-fixtures";

/** Compact zero-dep static humanoid GLB builder for agent collection tests (A-pose vs fused-hands). */
function buildAgentTestHumanoidGlb(fusedHands: boolean): Buffer {
  const pts: number[] = [];
  const idx: number[] = [];
  const addBox = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
    const b = pts.length / 3;
    const c = [
      [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ];
    for (const p of c) pts.push(p[0]!, p[1]!, p[2]!);
    const faces = [
      [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
      [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6],
      [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
    ];
    for (const f of faces) idx.push(b + f[0]!, b + f[1]!, b + f[2]!);
  };
  const H = 1.75;
  // Legs (separated), pelvis, torso, neck, head
  addBox(0.06 * H, 0, -0.05 * H, 0.16 * H, 0.49 * H, 0.05 * H);
  addBox(-0.16 * H, 0, -0.05 * H, -0.06 * H, 0.49 * H, 0.05 * H);
  addBox(-0.13 * H, 0.48 * H, -0.09 * H, 0.13 * H, 0.80 * H, 0.09 * H);
  addBox(-0.045 * H, 0.79 * H, -0.045 * H, 0.045 * H, 0.86 * H, 0.045 * H);
  addBox(-0.08 * H, 0.855 * H, -0.08 * H, 0.08 * H, 1.0 * H, 0.08 * H);
  if (fusedHands) {
    // Upper arms go out, then forearms fuse solidly back into thighs!
    addBox(0.12 * H, 0.62 * H, -0.04 * H, 0.25 * H, 0.79 * H, 0.04 * H);
    addBox(0.08 * H, 0.42 * H, -0.04 * H, 0.25 * H, 0.63 * H, 0.04 * H);
    addBox(-0.25 * H, 0.62 * H, -0.04 * H, -0.12 * H, 0.79 * H, 0.04 * H);
    addBox(-0.25 * H, 0.42 * H, -0.04 * H, -0.08 * H, 0.63 * H, 0.04 * H);
  } else {
    // Clean symmetric A-pose (~39° below horizontal) via stepped diagonal arm boxes
    for (let s = 0; s < 5; s++) {
      const t0 = s / 5;
      const t1 = (s + 1) / 5;
      const xA = (0.12 + 0.28 * t0) * H;
      const xB = (0.12 + 0.28 * t1) * H;
      const yA = (0.78 - 0.26 * t0) * H;
      const yB = (0.78 - 0.26 * t1) * H;
      addBox(xA - 0.02 * H, yB - 0.03 * H, -0.035 * H, xB + 0.02 * H, yA + 0.03 * H, 0.035 * H);
      addBox(-xB - 0.02 * H, yB - 0.03 * H, -0.035 * H, -xA + 0.02 * H, yA + 0.03 * H, 0.035 * H);
    }
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pts.length; i += 3) {
    minX = Math.min(minX, pts[i]!); maxX = Math.max(maxX, pts[i]!);
    minY = Math.min(minY, pts[i + 1]!); maxY = Math.max(maxY, pts[i + 1]!);
    minZ = Math.min(minZ, pts[i + 2]!); maxZ = Math.max(maxZ, pts[i + 2]!);
  }
  const posBuf = Buffer.from(new Float32Array(pts).buffer);
  const idxBuf = Buffer.from(new Uint16Array(idx).buffer);
  const idxPad = (4 - (idxBuf.length % 4)) % 4;
  const bin = Buffer.concat([posBuf, idxBuf, Buffer.alloc(idxPad)]);
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "TestFighter", mesh: 0 }],
    meshes: [{ name: "TestFighter", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pts.length / 3, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      { bufferView: 1, componentType: 5123, count: idx.length, type: "SCALAR" },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const json = Buffer.from(JSON.stringify(doc));
  const jsonPad = Buffer.alloc((4 - (json.length % 4)) % 4, 32);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + json.length + jsonPad.length + 8 + bin.length, 8);
  header.writeUInt32LE(json.length + jsonPad.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, jsonPad, binHeader, bin]);
}
import {
  CANONICAL_HUMANOID_APOSE_CLAUSE,
  CANONICAL_HUMANOID_TPOSE_CLAUSE,
  CANONICAL_HUMANOID_TPOSE_CLAUSE_V1,
  composeModel3dPromptForProfile,
  MAX_VOXA_PROMPT_CHARS,
  VOXA_HUMANOID_POSE_PROMPT_VERSION,
} from "@pressmake/protocol";
import { executeUnifiedHostTool, type UnifiedHostToolContext } from "./host-tools.js";
import { claimModel3dSubmission, computeModel3dRequestFingerprint } from "./tripo-meshy.js";
import { DEFAULT_VOXA_MCP_URL, submitVoxaMcpModel3dJob } from "./voxa-mcp.js";
import { computeCanonicalFingerprint } from "@pressmake/protocol/node";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function mcpJsonResponse(id: number, result: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Item 66 & Item 121 · Voxa T-pose default prompt composition & fingerprinting", () => {
  it("injects canonical T-pose clause by default for humanoid text requests within <= 600 UTF-16 code units, drops optional style first, and surfaces pose/weapon conflicts", () => {
    const res = composeModel3dPromptForProfile({
      prompt: "Crimson armored martial artist warrior holding sword in dynamic combat pose, jade pauldrons, silk sash, ornate boots",
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
      optionalStylePadding: "highly detailed 4k unreal engine stylized PBR cinematic studio lighting volumetric rim glow masterpiece",
      maxChars: MAX_VOXA_PROMPT_CHARS,
    });
    expect(res.poseClauseApplied).toBe(true);
    expect(res.posePreset).toBe("t-pose");
    expect(res.poseEncodingVersion).toBe(VOXA_HUMANOID_POSE_PROMPT_VERSION);
    expect(res.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);
    expect(res.prompt).not.toContain(CANONICAL_HUMANOID_APOSE_CLAUSE);
    expect(res.codeUnits).toBe(res.prompt.length);
    expect(res.codeUnits).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(res.droppedStylePadding).toBe(true);
    expect(res.conflicts).toContain("held_weapon_conflict");
    expect(res.conflicts).toContain("incompatible_pose_conflict");

    // Idempotent: re-composing does NOT duplicate the pose clause!
    const again = composeModel3dPromptForProfile({
      prompt: res.prompt,
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
    });
    expect(again.prompt).toBe(res.prompt);
    expect(again.prompt.split(CANONICAL_HUMANOID_TPOSE_CLAUSE).length - 1).toBe(1);

    // Explicit A-pose preset still supported for backward compatibility
    const apose = composeModel3dPromptForProfile({
      prompt: "Cyberpunk boxer hero with glowing visor",
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
      posePreset: "a-pose",
    });
    expect(apose.poseClauseApplied).toBe(true);
    expect(apose.posePreset).toBe("a-pose");
    expect(apose.prompt).toContain(CANONICAL_HUMANOID_APOSE_CLAUSE);
    expect(apose.codeUnits).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);

    // Extremely long base prompt still strictly fits <= 600 UTF-16 code units with full T-pose clause preserved!
    const longBase = "Armored samurai fighter with gilded plates and dragon motif ".repeat(20);
    const clamped = composeModel3dPromptForProfile({
      prompt: longBase,
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
    });
    expect(clamped.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);
    expect(clamped.truncatedBasePrompt).toBe(true);
    expect(clamped.codeUnits).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);

    // Image mode, static props, and vehicles MUST NEVER receive T-pose/A-pose injection!
    const imgMode = composeModel3dPromptForProfile({
      prompt: "Martial hero",
      mode: "image-to-3d",
      assetProfile: "animated-humanoid",
    });
    expect(imgMode.poseClauseApplied).toBe(false);
    expect(imgMode.prompt).toBe("Martial hero");

    const propMode = composeModel3dPromptForProfile({
      prompt: "Wooden arena crate",
      mode: "text-to-3d",
      assetProfile: "static",
    });
    expect(propMode.poseClauseApplied).toBe(false);
    expect(propMode.prompt).toBe("Wooden arena crate");

    const vehicleMode = composeModel3dPromptForProfile({
      prompt: "Neon racing kart with four wheels",
      mode: "text-to-3d",
      assetProfile: "articulated-vehicle",
    });
    expect(vehicleMode.poseClauseApplied).toBe(false);
    expect(vehicleMode.prompt).toBe("Neon racing kart with four wheels");
  });

  it("applies T-pose composition before fingerprinting in claimModel3dSubmission and sends <= 600 chars in submitVoxaMcpModel3dJob", async () => {
    const journal = new MediaJobJournal(":memory:");
    let sentPrompt = "";
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "initialize") return mcpJsonResponse(rpc.id, { protocolVersion: "2025-03-26" });
      if (rpc.method === "tools/call" && rpc.params?.name === "text_to_3d") {
        sentPrompt = String(rpc.params.arguments?.prompt ?? "");
        return mcpJsonResponse(rpc.id, { content: [{ type: "text", text: JSON.stringify({ id: "task_tpose_1" }) }] });
      }
      throw new Error(`Unexpected RPC: ${rpc.method}`);
    });
    const cfg = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_test_tpose", fetchImpl };

    const claimed = claimModel3dSubmission({
      projectId: "proj-1",
      config: cfg,
      journal,
      request: {
        idempotencyKey: "op-fighter-1",
        providerAccountId: "default",
        prompt: "Astral monk martial artist with silver robe trim",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: false,
      },
    });
    expect(claimed.request.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);
    expect(claimed.request.posePreset).toBe("t-pose");
    expect(claimed.request.prompt.length).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
    expect(claimed.request.poseEncodingVersion).toBe(VOXA_HUMANOID_POSE_PROMPT_VERSION);

    // Fingerprint differs from a non-humanoid request without poseEncodingVersion
    const fpWithPose = computeModel3dRequestFingerprint({
      protocol: "voxa-3d-mcp",
      providerId: "voxa3d",
      model: "textured",
      request: claimed.request,
    });
    const fpWithoutPose = computeModel3dRequestFingerprint({
      protocol: "voxa-3d-mcp",
      providerId: "voxa3d",
      model: "textured",
      request: {
        idempotencyKey: "op-fighter-1",
        providerAccountId: "default",
        prompt: "Astral monk martial artist with silver robe trim",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
      },
    });
    expect(fpWithPose).not.toBe(fpWithoutPose);

    // Direct submitVoxaMcpModel3dJob also enforces idempotent single injection within 600 chars
    const submitted = await submitVoxaMcpModel3dJob(cfg, claimed.request);
    expect(submitted.providerJobId).toBe("task_tpose_1");
    expect(sentPrompt).toBe(claimed.request.prompt);
    expect(sentPrompt.length).toBeLessThanOrEqual(MAX_VOXA_PROMPT_CHARS);
  });

  it("keeps legacy claims stable and carries explicit A-pose or T-pose through desktop collection options", async () => {
    const journal = new MediaJobJournal(":memory:");
    const config = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_fixture" };
    const request = {
      idempotencyKey: "existing-fighter",
      providerAccountId: "default",
      mode: "text-to-3d" as const,
      prompt: "Fighter with embroidered sleeves",
      texture: true, pbr: true, rig: false,
    };
    const existing = claimModel3dSubmission({ projectId: "legacy", config, journal, request });
    const retried = claimModel3dSubmission({
      projectId: "legacy", config, journal, request: { ...request, assetProfile: "animated-humanoid" },
    });
    expect(retried.claim.job.jobId).toBe(existing.claim.job.jobId);
    expect(retried.request.prompt).toBe(request.prompt);
    expect(retried.model3dResume.poseEncodingVersion).toBeUndefined();
    const next = claimModel3dSubmission({
      projectId: "new", config, journal, request,
      collectionOptions: { assetProfile: "animated-humanoid", posePreset: "a-pose" },
    });
    expect(next.request.prompt).toContain(CANONICAL_HUMANOID_APOSE_CLAUSE);
    expect(next.model3dResume.posePreset).toBe("a-pose");
    expect(next.request.prompt).not.toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);

    const fetchImpl: typeof fetch = vi.fn(async () => { throw new Error("Provider should be untouched"); });
    const conflicting = { ...request, assetProfile: "animated-humanoid" as const, prompt: "fighter holding a sword" };
    await expect(submitVoxaMcpModel3dJob({ ...config, fetchImpl }, conflicting)).rejects.toThrow(/empty hands/);
    expect(fetchImpl).not.toHaveBeenCalled();
    const prependedClause = composeModel3dPromptForProfile({
      assetProfile: "animated-humanoid", posePreset: "t-pose",
      prompt: `${"🥋".repeat(180)} ${CANONICAL_HUMANOID_APOSE_CLAUSE}`,
    });
    expect(prependedClause.prompt.endsWith(CANONICAL_HUMANOID_TPOSE_CLAUSE)).toBe(true);
    expect(prependedClause.prompt).not.toContain(CANONICAL_HUMANOID_APOSE_CLAUSE);
    expect(prependedClause.prompt.length).toBeLessThanOrEqual(600);
    expect(Buffer.from(prependedClause.prompt).toString("utf8")).toBe(prependedClause.prompt);
  });

  it("preserves legacy humanoid-pose-v1 A-pose fingerprint when retrying existing operations after upgrade to humanoid-pose-v2", () => {
    const journal = new MediaJobJournal(":memory:");
    const config = { protocol: "voxa-3d-mcp" as const, providerId: "voxa3d", apiKey: "vx_v1_compat" };
    const rawRequest = {
      idempotencyKey: "op-v1-queued",
      providerAccountId: "default",
      mode: "text-to-3d" as const,
      assetProfile: "animated-humanoid" as const,
      prompt: "Crimson martial artist hero",
      texture: true,
      pbr: true,
      rig: false,
    };

    // Simulate a journal row persisted under historical humanoid-pose-v1 (defaulted to a-pose)
    const v1Composed = composeModel3dPromptForProfile({
      prompt: rawRequest.prompt,
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
      posePreset: "a-pose",
    });
    const v1Request = {
      ...rawRequest,
      prompt: v1Composed.prompt,
      posePreset: "a-pose" as const,
      poseEncodingVersion: "humanoid-pose-v1",
      targetPolycount: 100_000,
    };
    const endpointFingerprint = computeCanonicalFingerprint({ protocol: "voxa-3d-mcp", url: DEFAULT_VOXA_MCP_URL });
    const v1Semantic = computeModel3dRequestFingerprint({
      protocol: "voxa-3d-mcp",
      providerId: "voxa3d",
      model: "textured",
      request: v1Request,
    });
    const v1Fingerprint = computeCanonicalFingerprint({
      request: v1Semantic,
      endpoint: endpointFingerprint,
      refine: false,
    });
    const v1Claim = journal.claimSubmission({
      projectId: "proj-v1-upgrade",
      kind: "model3d",
      providerId: "voxa3d",
      providerAccountId: "default",
      model: "textured",
      idempotencyKey: rawRequest.idempotencyKey,
      operationScoped: true,
      initialStatus: "queued",
      requestFingerprint: v1Fingerprint,
      model3dResume: {
        protocol: "voxa-3d-mcp",
        endpointFingerprint,
        mode: "text-to-3d",
        refine: false,
        pbr: true,
        targetPolycount: 100_000,
        assetTier: "hero",
        assetProfile: "animated-humanoid",
        posePreset: "a-pose",
        poseEncodingVersion: "humanoid-pose-v1",
      },
      collectionOptions: { assetProfile: "animated-humanoid", posePreset: "a-pose" },
    });
    expect(v1Claim.job.model3dResume?.poseEncodingVersion).toBe("humanoid-pose-v1");
    expect(v1Claim.job.model3dResume?.posePreset).toBe("a-pose");

    // Retrying the exact same original operationId & input (with NO explicit posePreset) under v2 MUST NOT throw fingerprint mismatch!
    const retried = claimModel3dSubmission({
      projectId: "proj-v1-upgrade",
      config,
      journal,
      request: rawRequest,
    });
    expect(retried.claim.job.jobId).toBe(v1Claim.job.jobId);
    expect(retried.request.poseEncodingVersion).toBe("humanoid-pose-v1");
    expect(retried.request.posePreset).toBe("a-pose");
    expect(retried.request.prompt).toContain(CANONICAL_HUMANOID_APOSE_CLAUSE);
    expect(retried.request.prompt).not.toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);

    // Brand-new operationId with identical raw input uses new humanoid-pose-v2 (T-Pose default)
    const fresh = claimModel3dSubmission({
      projectId: "proj-v1-upgrade",
      config,
      journal,
      request: { ...rawRequest, idempotencyKey: "op-v2-new" },
    });
    expect(fresh.request.poseEncodingVersion).toBe(VOXA_HUMANOID_POSE_PROMPT_VERSION);
    expect(fresh.request.posePreset).toBe("t-pose");
    expect(fresh.request.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);

    // Historical humanoid-pose-v1 row with explicit T-pose MUST preserve v1 T-pose wording & fingerprint
    const v1ExplicitTposeReq = {
      ...rawRequest,
      idempotencyKey: "op-v1-explicit-tpose",
      posePreset: "t-pose" as const,
    };
    const v1TposeComposed = composeModel3dPromptForProfile({
      prompt: v1ExplicitTposeReq.prompt,
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
      posePreset: "t-pose",
      poseEncodingVersion: "humanoid-pose-v1",
    });
    expect(v1TposeComposed.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE_V1);
    expect(v1TposeComposed.prompt).not.toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);
    const v1TposeSemantic = computeModel3dRequestFingerprint({
      protocol: "voxa-3d-mcp",
      providerId: "voxa3d",
      model: "textured",
      request: {
        ...v1ExplicitTposeReq,
        prompt: v1TposeComposed.prompt,
        poseEncodingVersion: "humanoid-pose-v1",
        targetPolycount: 100_000,
      },
    });
    const v1TposeFingerprint = computeCanonicalFingerprint({
      request: v1TposeSemantic,
      endpoint: endpointFingerprint,
      refine: false,
    });
    const v1TposeClaim = journal.claimSubmission({
      projectId: "proj-v1-upgrade",
      kind: "model3d",
      providerId: "voxa3d",
      providerAccountId: "default",
      model: "textured",
      idempotencyKey: v1ExplicitTposeReq.idempotencyKey,
      operationScoped: true,
      initialStatus: "queued",
      requestFingerprint: v1TposeFingerprint,
      model3dResume: {
        protocol: "voxa-3d-mcp",
        endpointFingerprint,
        mode: "text-to-3d",
        refine: false,
        pbr: true,
        targetPolycount: 100_000,
        assetTier: "hero",
        assetProfile: "animated-humanoid",
        posePreset: "t-pose",
        poseEncodingVersion: "humanoid-pose-v1",
      },
      collectionOptions: { assetProfile: "animated-humanoid", posePreset: "t-pose" },
    });
    const retriedV1Tpose = claimModel3dSubmission({
      projectId: "proj-v1-upgrade",
      config,
      journal,
      request: v1ExplicitTposeReq,
    });
    expect(retriedV1Tpose.claim.job.jobId).toBe(v1TposeClaim.job.jobId);
    expect(retriedV1Tpose.request.poseEncodingVersion).toBe("humanoid-pose-v1");
    expect(retriedV1Tpose.request.posePreset).toBe("t-pose");
    expect(retriedV1Tpose.request.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE_V1);
    expect(retriedV1Tpose.request.prompt).not.toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);
  });
});

describe("Item 66 · host-tools staged local auto-rigging & package boundaries", () => {
  it("stages local auto-rigging for static A-pose Voxa humanoid collection, and preserves receipt on fused humanoid failure", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-host-autorig-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);
    const cleanHumanoid = buildAgentTestHumanoidGlb(false);
    const fusedHumanoid = buildAgentTestHumanoidGlb(true);

    let capturedProfile: string | undefined;
    const makeCtx = (bytesToReturn: Buffer): UnifiedHostToolContext => ({
      workspaceDir: ws,
      ops,
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateModel3d: async (args) => {
          capturedProfile = args.assetProfile;
          return {
            outcome: "completed",
            bytes: new Uint8Array(bytesToReturn),
            mediaType: "model/gltf-binary",
            provider: "voxa3d",
            model: "textured",
            providerJobId: "voxa_job_123",
          };
        },
      },
    });

    // 1. Clean A-pose static Voxa output -> auto-rigged locally before runtime rejection!
    const okRes = await executeUnifiedHostTool(makeCtx(cleanHumanoid), "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Martial fighter hero",
      outputPath: "assets/models/hero.glb",
      assetProfile: "animated-humanoid",
      assetUsage: "realtime",
    });
    expect(capturedProfile).toBe("animated-humanoid");
    expect(okRes.ok).toBe(true);
    expect(okRes.details?.rigged).toBe(true);
    expect(okRes.details?.rigRoute).toBe("local-autorig");
    expect(okRes.details?.rigOutcome).toBe("verified");
    const written = await readFile(path.join(ws, "assets/models/hero.glb"));
    const inspect = await inspectGlbBufferAsync(written);
    expect(inspect.hasSkinningAttributes).toBe(true);
    expect(inspect.jointCount).toBe(22);
    expect(inspect.playableAnimationCount).toBe(10);
    const sidecar = await ops.readText("assets/models/hero.actor.json");
    await ops.writeText("assets/models/conflict.actor.json", sidecar);
    const conflict = await executeUnifiedHostTool(makeCtx(cleanHumanoid), "pressmake_asset", {
      action: "generate_3d_model", prompt: "Martial fighter hero",
      outputPath: "assets/models/conflict.glb", assetProfile: "animated-humanoid",
    });
    expect(conflict.ok).toBe(false);
    await expect(ops.statFile("assets/models/conflict.glb")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await ops.readText("assets/models/conflict.actor.json")).toBe(sidecar);

    // 2. Clean T-pose static Voxa output -> auto-rigged locally without regression!
    const tposeHumanoid = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 1_800 });
    const tposeRes = await executeUnifiedHostTool(makeCtx(tposeHumanoid), "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "T-pose cyber hero",
      outputPath: "assets/models/tpose-hero.glb",
      assetProfile: "animated-humanoid",
      assetUsage: "realtime",
    });
    expect(tposeRes.ok).toBe(true);
    expect(tposeRes.details?.rigged).toBe(true);
    expect(tposeRes.details?.rigRoute).toBe("local-autorig");
    const tposeWritten = await readFile(path.join(ws, "assets/models/tpose-hero.glb"));
    const tposeInspect = await inspectGlbBufferAsync(tposeWritten);
    expect(tposeInspect.hasSkinningAttributes).toBe(true);
    expect(tposeInspect.jointCount).toBe(22);
    expect(tposeInspect.playableAnimationCount).toBe(10);

    // 3. Fused static Voxa output -> rejected cleanly WITHOUT writing workspace file, retaining provider receipt!
    const failRes = await executeUnifiedHostTool(makeCtx(fusedHumanoid), "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Fused statue hero",
      outputPath: "assets/models/fused-hero.glb",
      assetProfile: "animated-humanoid",
      assetUsage: "realtime",
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.details?.providerResultRetained).toBe(true);
    expect(failRes.details?.workspaceFileWritten).toBe(false);
    expect(failRes.details?.rigOutcome).toBe("needs-pins");
    expect(failRes.details?.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
  });

  it("verifies zero playwright-core leakage in packages/agent and enforces skill byte/char caps", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const agentPkg = JSON.parse(await readFile(path.join(repoRoot, "packages/agent/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(agentPkg.dependencies?.["playwright-core"]).toBeUndefined();
    expect(agentPkg.dependencies?.["playwright"]).toBeUndefined();
    expect(agentPkg.optionalDependencies?.["playwright-core"]).toBeUndefined();

    // Verify 3D skill UTF-8 byte caps (<= 32 KiB) & combined prompt budget (<= 48,000 chars)
    const pipeSkill = await readFile(path.join(repoRoot, "packages/agent/skills/3d-asset-pipeline/SKILL.md"), "utf8");
    const threeSkill = await readFile(
      path.join(repoRoot, "packages/engines/three-3d/skills/three-3d-creator/SKILL.md"),
      "utf8",
    );
    expect(Buffer.byteLength(pipeSkill, "utf8")).toBeLessThanOrEqual(MAX_SKILL_FILE_BYTES);
    expect(Buffer.byteLength(threeSkill, "utf8")).toBeLessThanOrEqual(MAX_SKILL_FILE_BYTES);
    expect(pipeSkill.length + threeSkill.length).toBeLessThanOrEqual(48_000);
  });
});
