import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  createRestrictedWorkspaceOps,
  decodeImageRgba,
  encodePngRgba,
  generateProceduralGlbBuffer,
  inspectGlbBuffer,
  synthesizeProceduralWavBuffer,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildCodexDynamicToolSpecs, executeUnifiedHostTool, type UnifiedHostToolCallbacks } from "./host-tools.js";

function makeWavFixture(label: string): Buffer {
  const payload = Buffer.from(label || "fixture", "utf8");
  const data = payload.length % 2 === 0 ? payload : Buffer.concat([payload, Buffer.from([0])]);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(22050, 24);
  header.writeUInt32LE(22050 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

it("compares the original destination under the write lock for direct and resumed collection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-cas-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const outputPath = "assets/coin.wav";
    const original = Buffer.from("original");
    const changed = Buffer.from("edited while generation was active");
    const collectionOptions = { outputPath, expectedOutputBaseHash: sha256Hex(original) };
    const audio = (text: string) => ({
      outcome: "completed" as const, provider: "fixture", model: "fixture",
      bytesBase64: makeWavFixture(text).toString("base64"), mediaType: "audio/wav" as const,
      sampleRate: 22050, durationSec: 1, costUsd: 0,
    });
    const ctx = {
      workspaceDir: root, ops, mode: "execute" as const,
      callbacks: {
        generateSfx: async () => audio("generated"),
        getMediaCollectionOptions: () => collectionOptions,
        resumeMediaOperation: async (_kind: unknown, operationId: string) => ({
          kind: "sfx" as const, operationId, collectionOptions, result: audio(operationId),
        }),
      },
    };
    await ops.writeBytes(outputPath, changed);
    const direct = await executeUnifiedHostTool(ctx, "pressmake_generate_sfx", {
      operationId: "cached", prompt: "coin", outputPath,
    });
    expect(direct.details?.outcome).toBe("destination_modified_conflict");
    expect(await ops.readBytes(outputPath)).toEqual(changed);
    await ops.deleteFile(outputPath);
    const collect = (operationId: string, dest = outputPath) => executeUnifiedHostTool(ctx, "pressmake_resume_media_operation", {
      kind: "sfx", operationId, outputPath: dest,
    });
    expect((await collect("deleted")).details?.outcome).toBe("destination_modified_conflict");
    await ops.writeBytes(outputPath, original);
    const pair = await Promise.all([collect("first"), collect("second")]);
    expect(pair.filter((result) => result.ok)).toHaveLength(1);
    expect(pair.find((result) => !result.ok)?.details?.outcome).toBe("destination_modified_conflict");
    const winnerId = pair.find((result) => result.ok)?.details?.operationId;
    expect(winnerId).toBeDefined();
    expect(await ops.readBytes(outputPath)).toEqual(makeWavFixture(String(winnerId)));
    expect((await collect("new", "assets/new.wav")).ok).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves other kinds' completion notices when operation IDs are shared", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-kind-notice-"));
  try {
    const notices = (["speech", "sfx"] as const).map((kind) => ({
      jobId: kind, kind, projectId: "same", operationId: "same-id", outputPath: "assets/coin.wav",
      outcome: "completed" as const, provider: "fixture", model: "fixture", settledAt: new Date().toISOString(), version: 1,
    }));
    const result = await executeUnifiedHostTool({
      workspaceDir: root, mode: "execute", ops: createRestrictedWorkspaceOps(root), callbacks: {
        drainMediaReadyNotices: () => notices.splice(0),
        generateSfx: async () => ({
          outcome: "completed", provider: "fixture", model: "fixture", bytesBase64: makeWavFixture("same-id").toString("base64"),
          mediaType: "audio/wav", sampleRate: 22050, durationSec: 1, costUsd: 0,
        }),
      },
    }, "pressmake_generate_sfx", { operationId: "same-id", prompt: "coin", outputPath: "assets/coin.wav" });
    expect(JSON.parse(result.text)).toMatchObject({ kind: "sfx", outcome: "completed" });
    expect(result.notices?.join("\n")).toContain("READY speech");
    expect(result.notices?.join("\n")).not.toContain("READY sfx");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("propagates stable operation IDs for all paid media tools and resumes by ID into the candidate", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-tools-"));
  try {
    const pending = { outcome: "pending", provider: "fixture", model: "fixture" } as const;
    const generateSfx = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateSfx"]>>(async () => {
      throw new Error("Request timed out at https://cdn.example.test/download?signature=private-token");
    });
    const generateMusic = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateMusic"]>>(async () => pending);
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({ ...pending, providerJobId: "fixture-task" }));
    const recoveredAudio = makeWavFixture("recovered");
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(async (_kind, operationId) => ({
      kind: "sfx", operationId,
      result: { ...pending, outcome: "completed", bytesBase64: recoveredAudio.toString("base64"), mediaType: "audio/wav", sampleRate: 22050, durationSec: 1, costUsd: 0 },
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
    expect(await readFile(path.join(workspaceDir, "assets/recovered.wav"))).toEqual(recoveredAudio);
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
    const published = await readFile(path.join(workspaceDir, outputPath));
    const publishedReport = inspectGlbBuffer(published);
    expect(publishedReport.valid).toBe(true);
    expect(publishedReport.extensionsUsed).toContain("KHR_draco_mesh_compression");
    expect(result).toMatchObject({
      ok: true, details: { outputPath, provider: "voxa3d", sha256: sha256Hex(published) },
    });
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
    const read = await executeUnifiedHostTool(context,"pressmake_resume_media_operation",{
      operationId: args.operationId, outputPath: args.outputPath, kind: "model3d",
    });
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

it("returns non-error pending status with elapsedSec, optional progressPct, and propagates mediaWaitBudgetMs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-pending-"));
  try {
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({
      outcome: "pending",
      provider: "voxa3d",
      model: "textured",
      providerJobId: "task-1",
      progressPct: 62,
      elapsedMs: 90_000,
    }));
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(
      async (_kind, operationId) => ({
        kind: "model3d",
        operationId,
        result: {
          outcome: "pending",
          provider: "future-sync-3d",
          model: "v1",
          providerJobId: operationId,
          elapsedMs: 120_000,
        },
      }),
    );
    const ctx = {
      workspaceDir: root,
      ops: createRestrictedWorkspaceOps(root),
      mode: "execute" as const,
      toolSurface: "unified" as const,
      mediaWaitBudgetMs: 90_000,
      callbacks: { generateModel3d, resumeMediaOperation },
    };

    const started = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Tactical soldier",
      outputPath: "art-source/soldier.glb",
      assetUsage: "source",
      operationId: "op-soldier-1",
    });
    expect(started).toMatchObject({
      ok: true,
      details: {
        operationId: "op-soldier-1",
        outputPath: "art-source/soldier.glb",
        kind: "model3d",
        outcome: "pending",
        workspaceFileWritten: false,
        progressPct: 62,
        elapsedSec: 90,
        nextStep: expect.stringContaining('assetUsage: "source"'),
      },
    });
    expect(generateModel3d).toHaveBeenCalledWith(expect.objectContaining({ waitBudgetMs: 90_000 }));

    const polled = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "model3d",
      operationId: "op-soldier-1",
      outputPath: "art-source/soldier.glb",
      assetUsage: "source",
    });
    expect(polled).toMatchObject({
      ok: true,
      details: {
        operationId: "op-soldier-1",
        outcome: "pending",
        workspaceFileWritten: false,
        elapsedSec: 120,
      },
    });
    expect(polled.details?.progressPct).toBeUndefined();
    expect(resumeMediaOperation).toHaveBeenCalledWith("model3d", "op-soldier-1", undefined, {
      waitBudgetMs: 90_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("unifies image (with in-memory bg_remove + art direction), speech, waitSeconds defaults, conflict guard, and piggyback notices", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-unified-5kind-"));
  try {
    // 4x4 PNG with solid green border + red center sprite so in-memory bg_remove clears corners cleanly
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        const isCenter = x >= 1 && x <= 2 && y >= 1 && y <= 2;
        rgba[i] = isCenter ? 220 : 20;
        rgba[i + 1] = isCenter ? 40 : 230;
        rgba[i + 2] = 20;
        rgba[i + 3] = 255;
      }
    }
    const rawPng = encodePngRgba({ width: 4, height: 4, rgba });
    const wav = synthesizeProceduralWavBuffer({ preset: "coin" }).wavBuffer;

    const generateImage = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateImage"]>>(async () => ({
      outcome: "pending",
      provider: "openai",
      model: "gpt-image-1",
      jobId: "job-img-1",
      elapsedMs: 1,
    }));
    const generateTts = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateTts"]>>(async () => ({
      outcome: "pending",
      provider: "gemini",
      model: "gemini-tts",
      jobId: "job-tts-1",
      elapsedMs: 1,
    }));
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({
      outcome: "pending",
      provider: "voxa3d",
      model: "textured",
      jobId: "job-3d-1",
      elapsedMs: 0,
    }));
    const pendingNotices: Array<{
      jobId: string;
      projectId: string;
      kind: "image";
      operationId: string;
      outputPath: string;
      outcome: "completed";
      provider: string;
      model: string;
      settledAt: string;
      version: number;
    }> = [];
    const drainMediaReadyNotices = vi.fn(() => pendingNotices.splice(0));
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(
      async (kind, operationId) => {
        if (kind === "image") {
          return {
            kind: "image",
            operationId,
            collectionOptions: {
              outputPath: "assets/hero.png",
              transparentBackground: true,
              appliedArtDirection: true,
              expectedOutputBaseHash: null,
            },
            result: {
              outcome: "completed",
              provider: "openai",
              model: "gpt-image-1",
              mediaType: "image/png",
              bytesBase64: rawPng.toString("base64"),
              costUsd: 0.04,
            },
          };
        }
        return {
          kind: "speech",
          operationId,
          collectionOptions: { outputPath: "assets/vo/intro.wav", expectedOutputBaseHash: null },
          result: {
            outcome: "completed",
            provider: "gemini",
            model: "gemini-tts",
            voice: "Leda",
            mediaType: "audio/wav",
            bytesBase64: wav.toString("base64"),
            sampleRate: 22050,
            durationSec: 0.4,
            costUsd: 0.01,
          },
        };
      },
    );

    const ctx = {
      workspaceDir: root,
      ops: createRestrictedWorkspaceOps(root),
      mode: "execute" as const,
      toolSurface: "unified" as const,
      mediaAsyncDefaults: true,
      callbacks: {
        generateImage,
        generateTts,
        generateModel3d,
        resumeMediaOperation,
        drainMediaReadyNotices,
      },
    };

    // 1. model3d defaults to waitBudgetMs: 0 under mediaAsyncDefaults
    const m3d = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Sci-fi crate",
      outputPath: "assets/crate.glb",
      operationId: "op-3d-zero",
    });
    expect(m3d).toMatchObject({ ok: true, details: { outcome: "pending", kind: "model3d" } });
    expect(generateModel3d).toHaveBeenCalledWith(expect.objectContaining({ waitBudgetMs: 0 }));

    // 2. image with explicit waitSeconds: 0 returns pending without writing raw file, then resumes with in-memory bg_remove!
    const imgStart = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_image",
      prompt: "Hero sprite",
      outputPath: "assets/hero.png",
      transparentBackground: true,
      operationId: "op-img-1",
      waitSeconds: 0,
    });
    expect(imgStart).toMatchObject({ ok: true, details: { outcome: "pending", kind: "image", workspaceFileWritten: false } });
    expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({ waitBudgetMs: 0 }));
    await expect(readFile(path.join(root, "assets/hero.png"))).rejects.toMatchObject({ code: "ENOENT" });

    // Simulate background image job finishing while agent continues calling other tools
    pendingNotices.push({
      jobId: "job-img-1",
      projectId: "proj-test",
      kind: "image",
      operationId: "op-img-1",
      outputPath: "assets/hero.png",
      outcome: "completed",
      provider: "openai",
      model: "gpt-image-1",
      settledAt: new Date().toISOString(),
      version: 1,
    });

    // 3. Unrelated tool call receives piggyback notice separately in result.notices while result.text stays pure JSON
    const listed = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "library_search" });
    expect(listed.ok).toBe(true);
    expect(() => JSON.parse(listed.text)).not.toThrow();
    expect(listed.notices).toHaveLength(1);
    expect(listed.notices?.[0]).toContain("op-img-1");

    // 4. resume_media defaults to waitBudgetMs: 0 and runs in-memory bg_remove + persists appliedArtDirection + returns inline preview!
    const imgDone = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "image",
      operationId: "op-img-1",
      outputPath: "assets/hero.png",
    });
    expect(imgDone).toMatchObject({
      ok: true,
      details: {
        outcome: "completed",
        kind: "image",
        appliedArtDirection: true,
        backgroundRemoved: true,
      },
    });
    expect(imgDone.images).toHaveLength(1);
    expect(resumeMediaOperation).toHaveBeenCalledWith("image", "op-img-1", undefined, { waitBudgetMs: 0 });
    const writtenImg = decodeImageRgba(await readFile(path.join(root, "assets/hero.png")));
    expect(writtenImg.rgba[3]).toBe(0); // Top-left corner background removed in memory before write!
    expect(writtenImg.rgba[(1 * 4 + 1) * 4 + 3]).toBe(255); // Center sprite preserved!

    // 5. Late-overwrite guard catches modified target file on resume
    await writeFile(path.join(root, "assets/hero.png"), Buffer.from("user-edited-bytes"));
    const conflict = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "image",
      operationId: "op-img-1",
      outputPath: "assets/hero.png",
    });
    expect(conflict).toMatchObject({
      ok: false,
      details: { outcome: "destination_modified_conflict", workspaceFileWritten: false },
    });

    // 6. speech waitSeconds: 0 -> resume_media(kind: "speech")
    const ttsStart = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "tts",
      text: "Mission ready",
      outputPath: "assets/vo/intro.wav",
      operationId: "op-tts-1",
      waitSeconds: 0,
    });
    expect(ttsStart).toMatchObject({ ok: true, details: { outcome: "pending", kind: "speech" } });
    const ttsDone = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "speech",
      operationId: "op-tts-1",
      outputPath: "assets/vo/intro.wav",
      waitSeconds: 10,
    });
    expect(ttsDone).toMatchObject({ ok: true, details: { outcome: "completed", kind: "speech", voice: "Leda" } });
    expect(resumeMediaOperation).toHaveBeenLastCalledWith("speech", "op-tts-1", undefined, { waitBudgetMs: 10_000 });
    expect(await readFile(path.join(root, "assets/vo/intro.wav"))).toEqual(wav);

    // 7. Invalid waitSeconds fails fast
    const badWait = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "speech",
      operationId: "op-tts-1",
      outputPath: "assets/vo/intro.wav",
      waitSeconds: 120,
    });
    expect(badWait.ok).toBe(false);
    expect(badWait.text).toContain("waitSeconds");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("auto-infers assetUsage='source' when writing 3D models under art-source/ without explicit assetUsage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-art-source-infer-"));
  try {
    // Build an oversized GLB (> 12 MiB) that would be rejected under realtime budget
    const raw = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const extra = Buffer.alloc(13 * 1024 * 1024);
    const jsonLen = raw.readUInt32LE(12);
    const doc = JSON.parse(raw.toString("utf8", 20, 20 + jsonLen));
    const binStart = 20 + jsonLen + 8;
    const bin = Buffer.concat([raw.subarray(binStart), extra]);
    doc.buffers[0].byteLength = bin.byteLength;
    const nextJson = Buffer.from(JSON.stringify(doc));
    const pad = Buffer.alloc((4 - (nextJson.length % 4)) % 4, 32);
    const header = Buffer.from(raw.subarray(0, 20));
    header.writeUInt32LE(nextJson.length + pad.length, 12);
    header.writeUInt32LE(20 + nextJson.length + pad.length + 8 + bin.length, 8);
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32LE(bin.length, 0);
    binHeader.writeUInt32LE(0x004e4942, 4);
    const oversized = Buffer.concat([header, nextJson, pad, binHeader, bin]);

    const providerResult = {
      outcome: "completed" as const,
      bytes: oversized,
      mediaType: "model/gltf-binary" as const,
      provider: "voxa3d",
      model: "sculpt",
      costUsd: 0.2,
    };
    const persisted = new Map<string, any>();
    const generateModel3d = vi.fn(async (args: any) => {
      persisted.set(args.operationId, args.collectionOptions);
      return providerResult;
    });
    const resumeMediaOperation = vi.fn(async (_kind: string, operationId: string) => ({
      kind: "model3d" as const,
      operationId,
      collectionOptions: persisted.get(operationId),
      result: providerResult,
    }));
    const ctx = {
      workspaceDir: root,
      ops: createRestrictedWorkspaceOps(root),
      mode: "execute" as const,
      callbacks: { generateModel3d, resumeMediaOperation },
    };

    // Windows-style input is normalized before intake and persistence.
    const directSource = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Chibi corgi brawler raw master",
      outputPath: "art-source\\corgi_raw.glb",
      operationId: "op-art-source-direct",
    });
    expect(directSource.ok, directSource.text).toBe(true);
    expect(directSource.details).toMatchObject({ outcome: "completed", assetUsage: "source", outputPath: "art-source/corgi_raw.glb" });
    expect(sha256Hex(await readFile(path.join(root, "art-source/corgi_raw.glb")))).toBe(sha256Hex(oversized));
    const unsafeOutput = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Reject traversal",
      outputPath: "art-source\\..\\outside.glb",
    });
    expect(unsafeOutput).toMatchObject({ ok: false, text: expect.stringContaining("unsafe segment") });

    // 2. Failed realtime attempt at assets/ -> resume_media to art-source/ WITHOUT assetUsage -> auto-infers "source"!
    const realtimeReject = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Chibi husky brawler",
      outputPath: "assets/models/husky.glb",
      operationId: "op-realtime-then-source",
    });
    expect(realtimeReject.ok).toBe(false);
    expect(realtimeReject.details).toMatchObject({ outcome: "game_asset_budget_rejected" });

    const recoveredToSource = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "model3d",
      operationId: "op-realtime-then-source",
      outputPath: "art-source\\husky_raw.glb",
    });
    expect(recoveredToSource.ok, recoveredToSource.text).toBe(true);
    expect(recoveredToSource.details).toMatchObject({ outcome: "completed", assetUsage: "source", outputPath: "art-source/husky_raw.glb" });

    // 3. Explicit assetUsage: "realtime" under art-source/ is still honored (rejects oversized GLB)
    const explicitRealtime = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Explicit realtime check",
      outputPath: "art-source/strict_rt.glb",
      assetUsage: "realtime",
      operationId: "op-explicit-rt",
    });
    expect(explicitRealtime.ok).toBe(false);
    expect(explicitRealtime.details).toMatchObject({ outcome: "game_asset_budget_rejected" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function makeMp3Fixture(payloadBytes = 4170): Buffer {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frameBytes = 417;
  const bytes = Buffer.alloc(id3.length + Math.max(1, Math.round(payloadBytes / frameBytes)) * frameBytes);
  bytes.set(id3);
  for (let offset = id3.length; offset < bytes.length; offset += frameBytes) bytes.set(frameHeader, offset);
  return bytes;
}

it("aligns ready notice outputPath to mediaType and auto-normalizes mismatched resume_media audio extensions safely", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-audio-ext-align-"));
  try {
    const mp3Bytes = makeMp3Fixture();
    const ops = createRestrictedWorkspaceOps(root);
    const notices = [
      {
        jobId: "job-sfx-mp3",
        projectId: "proj-align",
        kind: "sfx" as const,
        operationId: "op-sfx-mp3",
        outputPath: "assets/audio/boost.wav",
        mediaType: "audio/mpeg",
        outcome: "completed" as const,
        provider: "elevenlabs",
        model: "sound_generation",
        settledAt: new Date().toISOString(),
        version: 1,
      },
      {
        jobId: "job-img-webp",
        projectId: "proj-align",
        kind: "image" as const,
        operationId: "op-img-webp",
        outputPath: "assets/ui/icon.png",
        mediaType: "image/webp",
        outcome: "completed" as const,
        provider: "gemini",
        model: "imagen",
        settledAt: new Date().toISOString(),
        version: 2,
      },
    ];
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(
      async (_kind, operationId) => ({
        kind: "sfx",
        operationId,
        result: {
          outcome: "completed",
          provider: "elevenlabs",
          model: "sound_generation",
          bytesBase64: mp3Bytes.toString("base64"),
          mediaType: "audio/mpeg",
          sampleRate: 44100,
          durationSec: 1.2,
          costUsd: 0.01,
        },
      }),
    );
    const ctx = {
      workspaceDir: root,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: {
        drainMediaReadyNotices: () => notices.splice(0),
        resumeMediaOperation,
      },
    };

    // 1. Piggyback ready notice automatically aligns .wav -> .mp3 and .png -> .webp
    const peek = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "library_search" });
    expect(peek.ok).toBe(true);
    const noticeText = peek.notices?.join("\n") ?? "";
    expect(noticeText).toContain('outputPath: "assets/audio/boost.mp3"');
    expect(noticeText).not.toContain('outputPath: "assets/audio/boost.wav"');
    expect(noticeText).toContain('outputPath: "assets/ui/icon.webp"');
    expect(noticeText).not.toContain('outputPath: "assets/ui/icon.png"');

    // 2. Even if caller passes .wav to resume_media for audio/mpeg, auto-normalize to .mp3 and write safely
    const resumed = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "sfx",
      operationId: "op-sfx-mp3",
      outputPath: "assets/audio/boost.wav",
    });
    expect(resumed.ok, resumed.text).toBe(true);
    expect(resumed.details).toMatchObject({
      outcome: "completed",
      kind: "sfx",
      mediaType: "audio/mpeg",
      outputPath: "assets/audio/boost.mp3",
      normalizedFrom: "assets/audio/boost.wav",
      note: expect.stringContaining("assets/audio/boost.mp3"),
    });
    expect(await readFile(path.join(root, "assets/audio/boost.mp3"))).toEqual(mp3Bytes);
    await expect(readFile(path.join(root, "assets/audio/boost.wav"))).rejects.toMatchObject({ code: "ENOENT" });

    // 3. Guard: never silently overwrite an existing file at the normalized .mp3 target
    const existingBytes = Buffer.from("user-authored-track");
    await ops.writeBytes("assets/audio/existing.mp3", existingBytes);
    const conflict = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "sfx",
      operationId: "op-sfx-mp3",
      outputPath: "assets/audio/existing.wav",
    });
    expect(conflict).toMatchObject({
      ok: false,
      details: {
        outcome: "destination_modified_conflict",
        outputPath: "assets/audio/existing.mp3",
        workspaceFileWritten: false,
      },
    });
    expect(await readFile(path.join(root, "assets/audio/existing.mp3"))).toEqual(existingBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("surfaces plan-restricted HTTP 402 music degradation guidance in failure notices and resume_media without retry loops", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-music-402-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const failureMessage = "ElevenLabs music generation failed (HTTP 402): subscription_required";
    const notices = [
      {
        jobId: "job-bgm-402",
        projectId: "proj-402",
        kind: "music" as const,
        operationId: "op-bgm-402",
        outputPath: "assets/audio/arena.mp3",
        outcome: "failed" as const,
        provider: "elevenlabs",
        model: "music_v1",
        errorMessage: failureMessage,
        settledAt: new Date().toISOString(),
        version: 1,
      },
    ];
    const failedOutcome = {
      outcome: "failed" as const,
      provider: "elevenlabs",
      model: "music_v1",
      retryable: false,
      errorMessage: failureMessage,
    };
    const ctx = {
      workspaceDir: root,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: {
        drainMediaReadyNotices: () => notices.splice(0),
        generateMusic: vi.fn(async () => failedOutcome),
        resumeMediaOperation: vi.fn(async (_kind: unknown, operationId: string) => ({
          kind: "music" as const,
          operationId,
          result: failedOutcome,
        })),
      },
    };

    // 1. Failure notice explicitly tells the model NOT to call resume_media and to use procedural BGM / WebAudio
    const peek = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "library_search" });
    const noticeText = peek.notices?.join("\n") ?? "";
    expect(noticeText).toContain("provider_plan_restricted");
    expect(noticeText).toContain("Do NOT call resume_media");
    expect(noticeText).toContain("procedural");

    // 2. Direct music submit still reports ok: false with structured degradation guidance
    const direct = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "music",
      prompt: "Energetic stadium synthwave loop",
      outputPath: "assets/audio/arena.mp3",
      operationId: "op-bgm-402",
    });
    expect(direct).toMatchObject({
      ok: false,
      details: {
        outcome: "failed",
        workspaceFileWritten: false,
        blockedBy: "provider_plan_restricted",
        retryable: false,
        capabilityDegraded: true,
        fallbackAction: "procedural_bgm_or_webaudio",
        nextStep: expect.stringContaining("Do NOT call resume_media"),
      },
    });

    // 3. Mistakenly calling resume_media on the already 402-failed music task returns structured degradation cleanly
    const resumed = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "music",
      operationId: "op-bgm-402",
      outputPath: "assets/audio/arena.mp3",
    });
    expect(resumed).toMatchObject({
      ok: true,
      details: {
        outcome: "failed",
        workspaceFileWritten: false,
        blockedBy: "provider_plan_restricted",
        retryable: false,
        capabilityDegraded: true,
        fallbackAction: "procedural_bgm_or_webaudio",
        nextStep: expect.stringContaining("procedural"),
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("supports optional limit on asset.library_search and enforces 1..50 bounds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-lib-limit-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const wav = makeWavFixture("sfx");
    for (let i = 1; i <= 5; i++) {
      await ops.writeBytes(`assets/audio/sfx-${i}.wav`, wav);
    }
    const ctx = { workspaceDir: root, ops, mode: "execute" as const, toolSurface: "unified" as const };

    const allRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      kind: "audio",
    });
    expect(allRes.ok).toBe(true);
    expect(JSON.parse(allRes.text).count).toBe(5);

    const limitedRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      kind: "audio",
      limit: 2,
    });
    expect(limitedRes.ok, limitedRes.text).toBe(true);
    const limitedJson = JSON.parse(limitedRes.text) as { count: number; items: unknown[] };
    expect(limitedJson.count).toBe(2);
    expect(limitedJson.items).toHaveLength(2);

    const zeroRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      limit: 0,
    });
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.text).toContain("/limit");

    const hugeRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      limit: 51,
    });
    expect(hugeRes.ok).toBe(false);
    expect(hugeRes.text).toContain("/limit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
