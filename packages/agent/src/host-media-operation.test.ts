import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps, generateProceduralGlbBuffer, inspectGlbBuffer } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildCodexDynamicToolSpecs, executeUnifiedHostTool, type UnifiedHostToolCallbacks } from "./host-tools.js";

it("propagates stable operation IDs for all paid media tools and resumes by ID into the candidate", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-tools-"));
  try {
    const pending = { outcome: "pending", provider: "fixture", model: "fixture" } as const;
    const generateSfx = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateSfx"]>>(async () => {
      throw new Error("Request timed out at https://cdn.example.test/download?signature=private-token");
    });
    const generateMusic = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateMusic"]>>(async () => pending);
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({ ...pending, providerJobId: "fixture-task" }));
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(async (_kind, operationId) => ({
      kind: "sfx", operationId,
      result: { ...pending, outcome: "completed", bytesBase64: "YXVkaW8=", mediaType: "audio/wav", sampleRate: 22050, durationSec: 1, costUsd: 0 },
    }));
    const ctx = {
      workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const,
      callbacks: { mediaOperationScope: "stable-turn", generateSfx, generateMusic, generateModel3d, resumeMediaOperation },
    };
    const specs = buildCodexDynamicToolSpecs(ctx);
    expect(specs.some((spec) => spec.name === "pressmake_resume_media_operation")).toBe(true);
    const toolCalls = [
      { name: "pressmake_generate_sfx", outputPath: "assets/coin.wav", callback: generateSfx },
      { name: "pressmake_generate_music", outputPath: "assets/bgm.wav", callback: generateMusic },
      { name: "pressmake_generate_3d_model", outputPath: "assets/coin.glb", callback: generateModel3d },
    ];
    for (const { name, outputPath, callback } of toolCalls) {
      const args = { prompt: "fixture", outputPath };
      const first = await executeUnifiedHostTool(ctx, name, args);
      const second = await executeUnifiedHostTool(ctx, name, args);
      expect(first.details?.operationId).toMatch(/^[a-f0-9]{64}$/);
      expect(second.details?.operationId).toBe(first.details?.operationId);
      expect(callback.mock.calls[0]?.[0].operationId).toBe(first.details?.operationId);
      expect(first.text).not.toContain("private-token");
    }
    const supplied = "creator-operation-id";
    await executeUnifiedHostTool(ctx, "pressmake_generate_sfx", { prompt: "fixture", outputPath: "assets/coin.wav", operationId: supplied });
    expect(generateSfx.mock.calls.at(-1)?.[0].operationId).toBe(supplied);
    const resumed = await executeUnifiedHostTool(ctx, "pressmake_resume_media_operation", {
      kind: "sfx", operationId: supplied, outputPath: "assets/recovered.wav",
    });
    expect(resumed).toMatchObject({ ok: true, details: { operationId: supplied } });
    expect(resumeMediaOperation).toHaveBeenCalledWith("sfx", supplied, undefined);
    expect(await readFile(path.join(workspaceDir, "assets/recovered.wav"), "utf8")).toBe("audio");
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

it("returns the verified model hash that the creator uses in the asset manifest", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-model-provenance-"));
  try {
    const { glbBuffer: glb } = generateProceduralGlbBuffer({ preset: "crate" });
    const outputPath = "assets/models/landmark.glb";
    const result = await executeUnifiedHostTool(
      {
        workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute",
        callbacks: {
          generateModel3d: async () => ({
            outcome: "completed", provider: "voxa3d", model: "textured",
            providerJobId: "fixture-task", mediaType: "model/gltf-binary",
            bytes: glb,
          }),
        },
      },
      "pressmake_generate_3d_model",
      { prompt: "A new landmark", outputPath },
    );
    expect(result).toMatchObject({
      ok: true, details: { outputPath, provider: "voxa3d", sha256: sha256Hex(glb) },
    });
    expect(await readFile(path.join(workspaceDir, outputPath))).toEqual(glb);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

it("shares the Asset Library manifest lock across Agent and Core imports", async () => {
  const { importAssetToUserLibrary: coreImport, loadLibraryManifest } = await import("@pressmake/core");
  const { importAssetToUserLibrary: agentImport } = await import("./media-tools.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-shared-library-"));
  try {
    expect(agentImport).toBe(coreImport);
    await Promise.all(Array.from({ length: 12 }, (_, index) => {
      const importer = index % 2 ? agentImport : coreImport;
      return importer({ libraryDir: root, targetRelPath: `audio/sound-${index}.mp3`, bytes: Buffer.from([index + 1]) });
    }));
    expect((await loadLibraryManifest(root))?.entries).toHaveLength(12);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("separates provider completion from realtime intake and recovers oversized raw bytes outside shipped assets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-model-intake-"));
  try {
    const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });
    const probe = inspectGlbBuffer(glbBuffer);
    // This simulates the byte cap of a provider returning a source model without requiring a paid call.
    const jsonSize = glbBuffer.readUInt32LE(12);
    const originalBinOffset = 28 + jsonSize;
    const bin = Buffer.alloc(13 * 1024 * 1024);
    glbBuffer.copy(bin, 0, originalBinOffset);
    const doc = JSON.parse(glbBuffer.subarray(20, 20 + jsonSize).toString("utf8"));
    doc.buffers[0].byteLength = bin.length;
    const json = Buffer.from(JSON.stringify(doc));
    const padded = Buffer.alloc((json.length + 3) & ~3, 0x20);
    json.copy(padded);
    const header = Buffer.alloc(20), binHeader = Buffer.alloc(8);
    glbBuffer.copy(header, 0, 0, 20);
    header.writeUInt32LE(28 + padded.length + bin.length, 8);
    header.writeUInt32LE(padded.length, 12);
    binHeader.writeUInt32LE(bin.length, 0);
    binHeader.writeUInt32LE(0x004e4942, 4);
    const filled = Buffer.concat([header, padded, binHeader, bin]);
    expect(inspectGlbBuffer(filled)).toMatchObject({
      valid: true, selfContained: true, triangleCount: probe.triangleCount,
    });
    const providerResult = {
      outcome: "completed", provider: "voxa3d", model: "textured",
      mediaType: "model/gltf-binary", providerJobId: "raw-source-job", bytes: filled,
    } as const;
    const generateModel3d = vi.fn(async () => providerResult);
    const resumeMediaOperation = vi.fn(async (_kind: string, operationId: string) => ({
      kind: "model3d", operationId, result: providerResult,
    } as const));
    const ctx = { workspaceDir: root, ops: createRestrictedWorkspaceOps(root), mode:"execute" as const,
      callbacks: { generateModel3d, resumeMediaOperation } };
    const args = {prompt:"A kart",outputPath:"assets/kart.glb", targetPolycount:10000, operationId:"fixture-oversized"};
    const rejected = await executeUnifiedHostTool(ctx,"pressmake_generate_3d_model",args);
    expect(rejected).toMatchObject({ok:false,details:{operationId:"fixture-oversized",outcome:"game_asset_budget_rejected",
      providerResultRetained:true,workspaceFileWritten:false,bytes:filled.length}});
    await expect(readFile(path.join(root,"assets/kart.glb"))).rejects.toMatchObject({ code:"ENOENT" });
    const resume = { operationId:args.operationId, kind:"model3d", outputPath:args.outputPath };
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",resume)).toMatchObject({
      ok:false,details:{outcome:"game_asset_budget_rejected"},
    });
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{...resume,assetUsage:"source"}))
      .toMatchObject({ok:false,text:expect.stringContaining("art-source/")});
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{...resume,assetUsage:"source",outputPath:"art-source/kart.glb"}))
      .toMatchObject({ok:true,details:{assetUsage:"source",runtimeVisualReviewRequired:true}});
    expect(sha256Hex(await readFile(path.join(root,"art-source/kart.glb")))).toBe(sha256Hex(filled));
    expect(generateModel3d).toHaveBeenCalledTimes(1);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("reports provider-disabled separately and keeps a resumable operation without starting a replacement", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-voxa-unavailable-"));
  try {
    const response = { outcome:"unknown_outcome", provider:"voxa3d", model:"lowpoly_textured",
      errorMessage:"Voxa3D MCP text_to_3d server error (503): feature_disabled: This capability is temporarily unavailable." } as const;
    const generation = vi.fn(async () => response);
    const context = { workspaceDir, ops:createRestrictedWorkspaceOps(workspaceDir), mode:"execute" as const,
      callbacks: { generateModel3d:generation,
        resumeMediaOperation:async(_kind:string,operationId:string)=>({kind:"model3d",operationId,result:response} as const) } };
    const args = { prompt:"Kart", outputPath:"assets/kart.glb", operationId:"feature-off-receipt" };
    const submit = await executeUnifiedHostTool(context,"pressmake_generate_3d_model",args);
    const read = await executeUnifiedHostTool(context,"pressmake_resume_media_operation",{ ...args, kind:"model3d" });
    for (const result of [submit,read]) expect(result).toMatchObject({ok:false,details:{
      operationId:args.operationId, outcome:"unknown_outcome", blockedBy:"provider_generation_disabled",
      nextStep:expect.stringContaining("Do not submit again"),
    }});
    expect(generation).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(workspaceDir,args.outputPath))).rejects.toMatchObject({code:"ENOENT"});
  } finally {await rm(workspaceDir,{recursive:true,force:true});}
});

it("rejects a role mismatch before adopting a small model, and salvages the exact receipt without paying again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-model-role-"));
  try {
    const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });
    const payload = {
      outcome: "completed", provider:"tripo", model:"fixture", mediaType:"model/gltf-binary",
      providerJobId:"unrigged-source", bytes:glbBuffer,
    } as const;
    const generateModel3d = vi.fn(async () => payload);
    const resumeMediaOperation = vi.fn(async (_kind: string, operationId: string) => ({
      kind: "model3d", operationId, result: payload,
    } as const));
    const ctx = { workspaceDir:root, ops:createRestrictedWorkspaceOps(root), mode:"execute" as const,
      callbacks: { generateModel3d, resumeMediaOperation } };
    const args = { operationId:"fixture-role", outputPath:"assets/hero.glb", assetProfile:"animated-humanoid" };
    expect(await executeUnifiedHostTool(ctx,"pressmake_generate_3d_model",{...args,prompt:"portrait"}))
      .toMatchObject({ok:false,details:{outcome:"game_asset_role_rejected",readiness:{issues:["missing-humanoid-rig"]}}});
    await expect(readFile(path.join(root,args.outputPath))).rejects.toMatchObject({ code:"ENOENT" });
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{...args,kind:"model3d"}))
      .toMatchObject({ok:false,details:{outcome:"game_asset_role_rejected"}});
    const source = "art-source/hero.glb";
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{
      ...args,kind:"model3d",assetUsage:"source",outputPath:source,
    })).toMatchObject({ok:true,details:{readiness:{status:"source-only"}}});
    expect(await readFile(path.join(root,source))).toEqual(glbBuffer);
    expect(await executeUnifiedHostTool(ctx,"pressmake_inspect_glb",{path:source,assetProfile:"static"}))
      .toMatchObject({ok:true,details:{readiness:{status:"eligible-for-scene-review",sceneReviewRequired:true}}});
    expect(generateModel3d).toHaveBeenCalledTimes(1);
  } finally { await rm(root,{recursive:true,force:true}); }
});
