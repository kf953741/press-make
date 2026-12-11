import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assessGlbRuntimeIntake,
  createRestrictedWorkspaceOps,
  generateProceduralGlbBuffer,
  inspectGlbBuffer,
} from "@pressmake/core";
import {
  AmbientCgMaterialManifestSchema,
  AssetsManifestSchema,
  INFLATE_3D_PROVIDER,
  VFX_RECIPE_LIMITS,
  type ExecutionPlanProposal,
  type TurnQuestionnaire,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  CodexCodingSession,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  READ_ONLY_TOOLS,
  UNIFIED_TOOL_NAMES,
  buildCodexDynamicToolSpecs,
  buildUnifiedHostTools,
  createUnifiedPiHostTools,
  encodePngRgba,
  executeUnifiedHostTool,
  formatUnifiedToolGuidance,
  listRegisteredHostToolNames,
  resolveToolSurface,
  resolveUnifiedToolDispatch,
  wrapPcm16LeToWav,
  type UnifiedHostPlaySessionArgs,
  type UnifiedHostPlaySessionOutput,
  type UnifiedHostToolCallbacks,
} from "./index.js";

function makeTinyPng(w = 16, h = 16): Buffer {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const center = x >= 4 && x < w - 4 && y >= 4 && y < h - 4;
      rgba[idx] = center ? 220 : 255;
      rgba[idx + 1] = center ? 60 : 255;
      rgba[idx + 2] = center ? 60 : 255;
      rgba[idx + 3] = 255;
    }
  }
  return encodePngRgba({ width: w, height: h, rgba });
}

function makeTinyPngDataUrl(): string {
  return `data:image/png;base64,${makeTinyPng(16, 16).toString("base64")}`;
}

function makeAllMockCallbacks() {
  const pngBuf = makeTinyPng(16, 16);
  const wavBuf = wrapPcm16LeToWav(Buffer.alloc(2400), 24000, 1);
  const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });

  const callbacks: UnifiedHostToolCallbacks = {
    godot: {
      probeStatus: vi.fn(async () => ({ available: true, version: "4.3.0" })),
      runHeadless: vi.fn(async (opts) => ({ ok: true, frames: opts?.quitAfterFrames ?? 60 })),
      exportWeb: vi.fn(async (opts) => ({ ok: true, timeoutMs: opts?.timeoutMs ?? 120_000 })),
    },
    playtestCandidate: vi.fn(async () => ({
      ok: true,
      promotable: true,
      passedCount: 4,
      totalCount: 4,
      failedAssertions: [],
      consoleErrors: [],
      summary: "All playtest gates passed",
      screenshotDataUrls: [makeTinyPngDataUrl()],
    })),
    playSession: vi.fn(async (args: UnifiedHostPlaySessionArgs): Promise<UnifiedHostPlaySessionOutput> => ({
      ok: true,
      action: args.action,
      sessionId: args.sessionId ?? "ps-unified-1",
      viewport: args.viewport ?? "desktop",
      screenshotDataUrls: args.action === "capture" ? [makeTinyPngDataUrl()] : [],
    })),
    simulateGame: vi.fn(async () => ({
      ok: true,
      seedsRun: 2,
      bootPassRate: 1,
      startPassRate: 1,
      inputDivergenceRate: 1,
      meanScore: 10,
      minScore: 8,
      maxScore: 12,
      meanTicks: 30,
      perSeed: [],
      summary: "Simulation passed",
      durationMs: 250,
    })),
    generateImage: vi.fn(async () => ({
      bytesBase64: pngBuf.toString("base64"),
      mediaType: "image/png" as const,
      provider: "google",
      model: "gemini-2.5-flash-image",
    })),
    generateTts: vi.fn(async () => ({
      bytesBase64: wavBuf.toString("base64"),
      mediaType: "audio/wav" as const,
      sampleRate: 24000,
      durationSec: 0.1,
      provider: "google",
      model: "gemini-3.1-flash-tts-preview",
      voice: "Sadaltager",
      costUsd: 0,
    })),
    generateSfx: vi.fn(async () => ({
      outcome: "completed" as const,
      provider: "elevenlabs",
      model: "sfx-v3",
      mediaType: "audio/wav" as const,
      bytesBase64: wavBuf.toString("base64"),
      sampleRate: 24000,
      durationSec: 0.1,
      costUsd: 0,
    })),
    generateMusic: vi.fn(async () => ({
      outcome: "completed" as const,
      provider: "elevenlabs",
      model: "music-v1",
      mediaType: "audio/wav" as const,
      bytesBase64: wavBuf.toString("base64"),
      sampleRate: 24000,
      durationSec: 0.1,
      costUsd: 0,
    })),
    generateModel3d: vi.fn(async () => ({
      outcome: "completed" as const,
      provider: "voxa3d",
      model: "textured",
      providerJobId: "job-1",
      mediaType: "model/gltf-binary" as const,
      bytes: glbBuffer,
    })),
    resumeMediaOperation: vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(async (kind, operationId) => {
      if (kind === "model3d") {
        return {
          kind,
          operationId,
          result: {
            outcome: "completed",
            provider: "voxa3d",
            model: "textured",
            providerJobId: "job-resumed",
            mediaType: "model/gltf-binary",
            bytes: glbBuffer,
          },
        };
      }
      if (kind === "image") {
        return {
          kind,
          operationId,
          result: {
            outcome: "completed",
            provider: "google",
            model: "gemini-2.5-flash-image",
            mediaType: "image/png",
            bytesBase64: pngBuf.toString("base64"),
            costUsd: 0,
          },
        };
      }
      if (kind === "speech") {
        return {
          kind,
          operationId,
          result: {
            outcome: "completed",
            provider: "google",
            model: "gemini-tts",
            voice: "Sadaltager",
            mediaType: "audio/wav",
            bytesBase64: wavBuf.toString("base64"),
            sampleRate: 24000,
            durationSec: 0.1,
            costUsd: 0,
          },
        };
      }
      return {
        kind,
        operationId,
        result: {
          outcome: "completed",
          provider: "elevenlabs",
          model: "sfx-v3",
          mediaType: "audio/wav",
          bytesBase64: wavBuf.toString("base64"),
          sampleRate: 24000,
          durationSec: 0.1,
          costUsd: 0,
        },
      };
    }),
    onQuestionnaire: vi.fn(),
    onPlanProposed: vi.fn(),
  };
  return { callbacks, pngBuf, wavBuf, glbBuffer };
}

function getActionEnum(spec: { inputSchema: Record<string, unknown> } | undefined): string[] {
  const props = (spec?.inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
  return props.action?.enum ?? [];
}

describe("Cut 4 — Unified High-Cohesion Agent Tool Surface", () => {
  let tempRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "pm-unified-tools-"));
    workspaceDir = path.join(tempRoot, "ws");
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await mkdir(path.join(workspaceDir, "assets"), { recursive: true });
    await writeFile(
      path.join(workspaceDir, "src/config.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          specs: [
            { key: "speed", label: "Speed", type: "number", min: 1, max: 20, step: 1, defaultValue: 8, category: "feel" },
            { key: "turbo", label: "Turbo", type: "boolean", defaultValue: false, category: "feel" },
          ],
          values: { speed: 8, turbo: false },
        },
        null,
        2,
      ),
    );
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("keeps VFX recipe writes inside a Three.js execute workspace and rejects oversized inputs", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const write = vi.spyOn(ops, "writeBytes");
    const previewVfxRecipe = vi.fn();
    const callbacks = { previewVfxRecipe };
    const ctx = { workspaceDir, ops, callbacks, mode: "execute" as const, engineId: "three-3d" };
    const recipe = { schemaVersion: 1, id: "safe", name: "Safe Recipe", basePreset: "crescent-slash" };
    const args = { action: "create_vfx_recipe", recipe };
    const plan = { ...ctx, mode: "plan" as const };
    const spec = buildUnifiedHostTools(plan).find((t) => t.name === "pressmake_asset");
    expect(getActionEnum(spec)).not.toContain(args.action);
    expect(spec?.inputSchema.properties).not.toHaveProperty("recipe");
    expect(await executeUnifiedHostTool(plan, "pressmake_asset", args)).toMatchObject({
      ok: false, errorCode: "PLAN_MODE_READ_ONLY",
    });
    const unknownEngine = { workspaceDir, ops, callbacks, mode: "execute" as const };
    expect(await executeUnifiedHostTool(unknownEngine, "pressmake_asset", args)).toMatchObject({
      ok: false, errorCode: "ENGINE_MISMATCH",
    });

    const outside = path.join(tempRoot, "outside");
    const outsideFile = path.join(outside, "protected.vfx.json");
    await mkdir(outside);
    await writeFile(outsideFile, "keep this file");
    await symlink(outside, path.join(workspaceDir, "src/linked"), process.platform === "win32" ? "junction" : "dir");
    const unsafePaths = [
      outsideFile, "C:/outside.vfx.json", "src/../outside.vfx.json", "src/linked/protected.vfx.json",
      "src/linked/new.vfx.json", "src/other.json",
    ];
    if (process.platform !== "win32") {
      await symlink(outsideFile, path.join(workspaceDir, "src/linked-leaf.vfx.json"), "file");
      unsafePaths.push("src/linked-leaf.vfx.json");
    }
    for (const outputPath of unsafePaths) {
      expect((await executeUnifiedHostTool(ctx, "pressmake_asset", { ...args, outputPath })).ok, outputPath).toBe(false);
    }
    const oversized = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      ...args, recipe: { ...recipe, extra: "x".repeat(VFX_RECIPE_LIMITS.maxJsonBytes) },
    });
    expect(oversized.ok).toBe(false);
    expect(oversized.details).toMatchObject({ issues: [{ code: "RECIPE_TOO_LARGE" }] });
    expect(write).not.toHaveBeenCalled();
    expect(previewVfxRecipe).not.toHaveBeenCalled();
    expect(await readFile(outsideFile, "utf8")).toBe("keep this file");
    await expect(readFile(path.join(outside, "new.vfx.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the saved recipe receipt when its optional preview fails", async () => {
    const previewVfxRecipe = vi.fn(async () => { throw new Error("Browser unavailable"); });
    const result = await executeUnifiedHostTool({
      workspaceDir,
      ops: createRestrictedWorkspaceOps(workspaceDir),
      mode: "execute",
      engineId: "three-3d",
      callbacks: { previewVfxRecipe },
    }, "pressmake_asset", {
      action: "create_vfx_recipe",
      recipe: { schemaVersion: 1, id: "saved", name: "Saved Recipe", layers: [{ type: "mesh" }] },
    });
    expect(result.ok).toBe(true);
    expect(result.details).toMatchObject({
      outputPath: "src/vfx/saved.vfx.json",
      preview: { ok: false, error: "Browser unavailable" },
    });
    expect(JSON.parse(await readFile(path.join(workspaceDir, "src/vfx/saved.vfx.json"), "utf8")).id).toBe("saved");
    expect(previewVfxRecipe).toHaveBeenCalledTimes(1);
  });

  it("exposes <= 10 unified tools for Web 2D/3D projects (zero Godot leakage) and <= 11 for Godot 4 projects", () => {
    const { callbacks } = makeAllMockCallbacks();

    for (const engineId of ["phaser-2d", "three-3d"] as const) {
      const webTools = buildUnifiedHostTools({ mode: "execute", engineId, callbacks });
      const names = webTools.map((t) => t.name);
      expect(webTools.length).toBeLessThanOrEqual(10);
      expect(names).toEqual([
        "pressmake_context",
        "pressmake_asset",
        "pressmake_audio",
        "pressmake_tuning",
        "pressmake_verify",
      ]);
      expect(names).not.toContain("pressmake_godot");
      expect(names.some((n) => n.includes("godot"))).toBe(false);
      expect(names).not.toContain("pressmake_plan");
    }

    const godotTools = buildUnifiedHostTools({ mode: "execute", engineId: "godot-4", callbacks });
    const godotNames = godotTools.map((t) => t.name);
    expect(godotTools.length).toBeLessThanOrEqual(11);
    expect(godotNames).toEqual([
      "pressmake_context",
      "pressmake_asset",
      "pressmake_audio",
      "pressmake_tuning",
      "pressmake_verify",
      "pressmake_godot",
    ]);
    expect(getActionEnum(godotTools.find((t) => t.name === "pressmake_godot"))).toEqual([
      "status",
      "run_headless",
      "export_web",
    ]);

    // Explicit Godot callback without engineId still exposes pressmake_godot; omitting both keeps Godot hidden
    expect(buildUnifiedHostTools({ mode: "execute", callbacks: { godot: callbacks.godot } }).map((t) => t.name)).toContain(
      "pressmake_godot",
    );
    expect(buildUnifiedHostTools({ mode: "execute", callbacks: {} }).map((t) => t.name)).not.toContain(
      "pressmake_godot",
    );
  });

  it("only lists wired callback actions in tool schemas and hides unavailable tools", () => {
    const minimal = buildUnifiedHostTools({ mode: "execute", engineId: "three-3d", callbacks: {} });
    expect(minimal.map((t) => t.name)).toEqual([
      "pressmake_context",
      "pressmake_asset",
      "pressmake_audio",
      "pressmake_tuning",
    ]);

    const assetSpec = minimal.find((t) => t.name === "pressmake_asset")!;
    const assetActions = getActionEnum(assetSpec);
    expect(assetActions).not.toContain("generate_image");
    expect(assetActions).not.toContain("generate_3d_model");
    expect(assetActions).not.toContain("resume_media");
    expect(assetSpec.description).not.toContain("generate_image");
    expect(assetSpec.description).not.toContain("generate_3d_model");
    expect(assetSpec.description).not.toContain("resume_media");

    const audioSpec = minimal.find((t) => t.name === "pressmake_audio")!;
    expect(getActionEnum(audioSpec)).toEqual(["procedural"]);
    expect(audioSpec.description).not.toContain("`sfx`");
    expect(audioSpec.description).not.toContain("`music`");
    expect(audioSpec.description).not.toContain("`tts`");

    // Wiring specific callbacks selectively adds ONLY those actions
    const { callbacks } = makeAllMockCallbacks();
    const partial = buildUnifiedHostTools({
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateImage: callbacks.generateImage,
        generateTts: callbacks.generateTts,
        playtestCandidate: callbacks.playtestCandidate,
      },
    });
    expect(getActionEnum(partial.find((t) => t.name === "pressmake_asset"))).toContain("generate_image");
    expect(getActionEnum(partial.find((t) => t.name === "pressmake_asset"))).not.toContain("generate_3d_model");
    expect(getActionEnum(partial.find((t) => t.name === "pressmake_audio"))).toEqual(["procedural", "tts"]);
    expect(getActionEnum(partial.find((t) => t.name === "pressmake_verify"))).toEqual(["playtest_candidate"]);

    // Godot without exportWeb omits export_web from schema
    const godotNoExport = buildUnifiedHostTools({
      mode: "execute",
      engineId: "godot-4",
      callbacks: { godot: { probeStatus: callbacks.godot!.probeStatus, runHeadless: callbacks.godot!.runHeadless } },
    });
    expect(getActionEnum(godotNoExport.find((t) => t.name === "pressmake_godot"))).toEqual([
      "status",
      "run_headless",
    ]);
  });

  it("keeps generated audio inside the candidate and collects existing receipts with the correct extension", async () => {
    const { callbacks } = makeAllMockCallbacks();
    const generateSfx = vi.mocked(callbacks.generateSfx!);
    const generate = { action: "sfx", prompt: "Click", operationId: "existing-audio", outputPath: "assets/audio/click.mp3" };
    const ctx = { workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const, callbacks };
    await expect(executeUnifiedHostTool({ ...ctx, mode: "plan" }, "pressmake_audio", generate))
      .resolves.toMatchObject({ ok: false });
    await expect(executeUnifiedHostTool(ctx, "pressmake_audio", { ...generate, outputPath: "../click.wav" }))
      .resolves.toMatchObject({ ok: false });
    expect(generateSfx).not.toHaveBeenCalled();
    const mismatch = await executeUnifiedHostTool(ctx, "pressmake_audio", generate);
    expect(mismatch).toMatchObject({ ok: false });
    expect(mismatch.text).toContain("assets/audio/click.wav");
    expect(mismatch.text).toContain("existing-audio");
    await expect(readFile(path.join(workspaceDir, generate.outputPath))).rejects.toMatchObject({ code: "ENOENT" });
    const generated = await generateSfx.mock.results[0]!.value;
    const resumeMediaOperation = vi.fn(async () => ({
      kind: "sfx" as const, operationId: "existing-audio", result: generated,
    }));
    await expect(executeUnifiedHostTool({ ...ctx, callbacks: { ...callbacks, resumeMediaOperation } }, "pressmake_asset", {
      action: "resume_media", kind: "sfx", operationId: "existing-audio", outputPath: "assets/audio/click.wav",
    })).resolves.toMatchObject({ ok: true, details: { mediaType: "audio/wav" } });
    expect(generateSfx).toHaveBeenCalledOnce();
  });

  it("exposes strictly read-only unified surface in plan mode and zero tools in text mode", () => {
    const { callbacks } = makeAllMockCallbacks();

    const webPlan = buildUnifiedHostTools({ mode: "plan", engineId: "phaser-2d", callbacks });
    expect(webPlan.map((t) => t.name)).toEqual(["pressmake_context", "pressmake_asset", "pressmake_plan"]);
    expect(getActionEnum(webPlan.find((t) => t.name === "pressmake_asset"))).toEqual([
      "library_search",
      "search_pbr_materials",
      "check_pixel_art",
      "inspect_glb",
    ]);
    expect(getActionEnum(webPlan.find((t) => t.name === "pressmake_plan"))).toEqual([
      "ask_questionnaire",
      "submit_plan",
    ]);

    const godotPlan = buildUnifiedHostTools({ mode: "plan", engineId: "godot-4", callbacks });
    expect(godotPlan.map((t) => t.name)).toEqual([
      "pressmake_context",
      "pressmake_asset",
      "pressmake_plan",
      "pressmake_godot",
    ]);
    expect(getActionEnum(godotPlan.find((t) => t.name === "pressmake_godot"))).toEqual(["status"]);

    expect(buildUnifiedHostTools({ mode: "text", engineId: "godot-4", callbacks })).toEqual([]);
    expect(buildCodexDynamicToolSpecs({ mode: "text", toolSurface: "unified", engineId: "godot-4", callbacks })).toEqual([]);
  });

  it("resolves tool surfaces cleanly and keeps legacy callers & registry 100% compatible", () => {
    expect(resolveToolSurface(undefined, { env: {} })).toBe("unified");
    expect(resolveToolSurface("legacy", { env: {} })).toBe("legacy");
    expect(resolveToolSurface("unified", { env: {} })).toBe("unified");
    expect(resolveToolSurface(undefined, { env: { PRESSMAKE_TOOL_SURFACE: "legacy" } })).toBe("legacy");
    expect(resolveToolSurface(undefined, { defaultSurface: "legacy", env: {} })).toBe("legacy");

    const { callbacks } = makeAllMockCallbacks();
    const ops = createRestrictedWorkspaceOps(workspaceDir);

    const legacySpecs = buildCodexDynamicToolSpecs({ mode: "execute", engineId: "three-3d", callbacks });
    expect(legacySpecs.length).toBeGreaterThan(20);
    expect(legacySpecs.map((s) => s.name)).toContain("pressmake_generate_image");

    const unifiedSpecs = buildCodexDynamicToolSpecs({
      mode: "execute",
      engineId: "three-3d",
      toolSurface: "unified",
      callbacks,
    });
    expect(unifiedSpecs.map((s) => s.name)).toEqual([
      "pressmake_context",
      "pressmake_asset",
      "pressmake_audio",
      "pressmake_tuning",
      "pressmake_verify",
    ]);

    const piUnified = createUnifiedPiHostTools({
      workspaceDir,
      ops,
      mode: "execute",
      engineId: "three-3d",
      toolSurface: "unified",
      callbacks,
    });
    expect(piUnified.map((t) => t.name)).toEqual(unifiedSpecs.map((s) => s.name));

    // Registry contains all 30 legacy tools AND all 7 unified tools
    const registered = listRegisteredHostToolNames();
    for (const unifiedName of UNIFIED_TOOL_NAMES) {
      expect(registered).toContain(unifiedName);
    }
    expect(Object.keys(LEGACY_TO_UNIFIED_TOOL_MAP)).toHaveLength(30);
    for (const legacyName of Object.keys(LEGACY_TO_UNIFIED_TOOL_MAP)) {
      expect(registered).toContain(legacyName);
    }
  });

  it("dispatches every unified intent action identically to underlying host handlers with full validation", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const { callbacks, pngBuf } = makeAllMockCallbacks();
    const libDir = path.join(tempRoot, "asset-lib");
    await mkdir(libDir, { recursive: true });
    await writeFile(path.join(libDir, "hero-badge.png"), pngBuf);
    callbacks.libraryRoots = [libDir];

    const ctx = {
      workspaceDir,
      ops,
      mode: "execute" as const,
      engineId: "three-3d",
      callbacks,
    };

    // 1. pressmake_context (default stage_context, art_kit_list, blender_status, invalid)
    const stageRes = await executeUnifiedHostTool(ctx, "pressmake_context", {});
    expect(stageRes.ok).toBe(true);
    expect(JSON.parse(stageRes.text).config.values.speed).toBe(8);

    const kitRes = await executeUnifiedHostTool(ctx, "pressmake_context", { action: "art_kit_list" });
    expect(kitRes.ok).toBe(true);

    const badCtx = await executeUnifiedHostTool(ctx, "pressmake_context", { action: "unknown" });
    expect(badCtx.ok).toBe(false);
    expect(badCtx.text).toContain("Unsupported pressmake_context action");

    // 2. pressmake_asset (library_search, library_use, library_import, generate_image, process_image, check_pixel_art, generate_3d_prop, inspect_glb, generate_3d_model, resume_media)
    const searchRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      query: "hero-badge",
      kind: "image",
    });
    expect(searchRes.ok).toBe(true);
    const foundItems = JSON.parse(searchRes.text).items as Array<{ id: string }>;
    expect(foundItems.length).toBeGreaterThanOrEqual(1);

    const useRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_use",
      assetId: foundItems[0]!.id,
      targetPath: "assets/badge-used.png",
    });
    expect(useRes.ok).toBe(true);

    const importRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_import",
      assetId: foundItems[0]!.id,
      targetPath: "assets/badge-imported.png",
    });
    expect(importRes.ok).toBe(true);

    const checkPxRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "check_pixel_art",
      path: "assets/badge-used.png",
    });
    expect(checkPxRes.ok).toBe(true);

    const procImgRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "process_image",
      op: "bg_remove",
      inputPath: "assets/badge-used.png",
      outputPath: "assets/badge-clean.png",
    });
    expect(procImgRes.ok).toBe(true);

    const genImgRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_image",
      prompt: "ruby crystal icon",
      outputPath: "assets/ruby.png",
      aspectRatio: "1:1",
    });
    expect(genImgRes.ok).toBe(true);
    expect(genImgRes.images?.length).toBe(1);
    expect(callbacks.generateImage).toHaveBeenCalledTimes(1);

    const propRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_prop",
      preset: "crystal",
      outputPath: "assets/crystal.glb",
    });
    expect(propRes.ok).toBe(true);

    // Custom 3D GPU VFX recipe creation, sanitization, atomic write, optional preview hook & security checks
    const previewHook = vi.fn(async (args) => ({
      ok: true,
      surfaceMode: args.surfaceMode,
      pngPath: "/tmp/mock-vfx-preview.png",
      pngDataUrl: makeTinyPngDataUrl(),
      hasVisibleVfx: true,
      clippedWhiteRatio: 0.02,
      nonBgPixels: 4200,
      consoleErrors: [],
      glErrors: [],
      disposedResources: 0,
    }));
    const vfxCtx = { ...ctx, callbacks: { ...callbacks, previewVfxRecipe: previewHook } };
    const vfxRes = await executeUnifiedHostTool(vfxCtx, "pressmake_asset", {
      action: "create_vfx_recipe",
      surfaceMode: "daylight",
      recipe: {
        schemaVersion: 1,
        id: "azure-dragon-slash",
        name: "Azure Dragon Slash",
        paths: [
          { id: "arc", points: [[-2, 1, 0.5], [0, 1.4, 1.8], [2, 1, -0.4]] },
        ],
        layers: [
          {
            type: "ribbon",
            name: "Blade",
            pathId: "arc",
            noise: "clouds",
            grad: ["#081b4b", "#0ea5e9", "#a5f3fc"],
            sizeCurve: "bell",
          },
          {
            type: "particles",
            name: "Sparks",
            count: 999,
            sprite: "shard",
            grad: ["#0f172a", "#06b6d4", "#cffafe"],
          },
        ],
      },
    });
    expect(vfxRes.ok).toBe(true);
    expect(vfxRes.images?.length).toBe(1);
    expect(previewHook).toHaveBeenCalledTimes(1);
    const vfxJson = JSON.parse(vfxRes.text);
    expect(vfxJson).toMatchObject({
      ok: true,
      recipeId: "azure-dragon-slash",
      outputPath: "src/vfx/azure-dragon-slash.vfx.json",
      surfaceMode: "daylight",
      preview: {
        hasVisibleVfx: true,
        clippedWhiteRatio: 0.02,
        nonBgPixels: 4200,
      },
    });
    expect(vfxJson.warnings.some((w: string) => w.includes("clamped down to 400"))).toBe(true);
    const writtenVfx = JSON.parse(await readFile(path.join(workspaceDir, "src/vfx/azure-dragon-slash.vfx.json"), "utf8"));
    expect(writtenVfx.id).toBe("azure-dragon-slash");
    expect(writtenVfx.layers[1].count).toBe(400);

    // preview: false skips host preview hook
    const vfxNoPreview = await executeUnifiedHostTool(vfxCtx, "pressmake_asset", {
      action: "create_vfx_recipe",
      preview: false,
      outputPath: "src/vfx/sakura-remix.vfx.json",
      recipe: {
        schemaVersion: 1,
        id: "sakura-remix",
        name: "Sakura Remix",
        basePreset: "petal-storm",
        palette: "rose",
      },
    });
    expect(vfxNoPreview.ok).toBe(true);
    expect(previewHook).toHaveBeenCalledTimes(1);
    expect(vfxNoPreview.images).toBeUndefined();

    // Invalid recipe returns clear field-level errors without writing
    const badVfx = await executeUnifiedHostTool(vfxCtx, "pressmake_asset", {
      action: "create_vfx_recipe",
      recipe: { schemaVersion: 1, id: "../evil", name: "Bad", layers: [] },
    });
    expect(badVfx.ok).toBe(false);
    expect(badVfx.text).toContain("INVALID_ID");
    expect(badVfx.text).toContain("NO_SPATIAL_LAYERS");

    // Path traversal & wrong suffix blocked
    const escapeVfx = await executeUnifiedHostTool(vfxCtx, "pressmake_asset", {
      action: "create_vfx_recipe",
      outputPath: "../outside.vfx.json",
      recipe: { schemaVersion: 1, id: "ok-vfx", name: "Ok", basePreset: "crescent-slash" },
    });
    expect(escapeVfx.ok).toBe(false);
    const badSuffixVfx = await executeUnifiedHostTool(vfxCtx, "pressmake_asset", {
      action: "create_vfx_recipe",
      outputPath: "src/vfx/ok.json",
      recipe: { schemaVersion: 1, id: "ok-vfx", name: "Ok", basePreset: "crescent-slash" },
    });
    expect(badSuffixVfx.ok).toBe(false);
    expect(badSuffixVfx.text).toContain(".vfx.json");

    // Non-three-3d engines reject create_vfx_recipe cleanly
    const vfxBlockedOn2d = await executeUnifiedHostTool({ ...vfxCtx, engineId: "phaser-2d" }, "pressmake_asset", {
      action: "create_vfx_recipe",
      recipe: { schemaVersion: 1, id: "ok-vfx", name: "Ok", basePreset: "crescent-slash" },
    });
    expect(vfxBlockedOn2d.ok).toBe(false);
    expect(vfxBlockedOn2d.text).toContain("three-3d");

    const glbRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "inspect_glb",
      path: "assets/crystal.glb",
      assetProfile: "static",
    });
    expect(glbRes.ok).toBe(true);
    expect(glbRes.details).toMatchObject({ valid: true, selfContained: true });

    const model3dRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "stylized wooden crate",
      outputPath: "assets/crate.glb",
      operationId: "op-crate-1",
    });
    expect(model3dRes.ok).toBe(true);
    expect(callbacks.generateModel3d).toHaveBeenCalledTimes(1);

    const resumeRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "model3d",
      operationId: "op-crate-1",
      outputPath: "assets/crate-resumed.glb",
    });
    expect(resumeRes.ok).toBe(true);
    expect(callbacks.resumeMediaOperation).toHaveBeenCalledWith("model3d", "op-crate-1", undefined);

    // Validation errors propagate cleanly for asset actions
    await expect(
      executeUnifiedHostTool(ctx, "pressmake_asset", { action: "generate_kitbash", recipe: "nonexistent", outputPath: "assets/k.glb" }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringContaining("Unsupported kitbash recipe") });
    await expect(
      executeUnifiedHostTool(ctx, "pressmake_asset", { action: "materialize_art_kit", assetIds: [] }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringContaining("assetIds") });
    await expect(
      executeUnifiedHostTool(ctx, "pressmake_asset", { action: "blend_to_glb", inputPath: "", outputPath: "" }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringContaining("inputPath") });
    await expect(
      executeUnifiedHostTool(ctx, "pressmake_asset", { action: "process_3d_actor", inputPath: "assets/x.glb", budgetTier: "boss" }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringContaining("budgetTier") });
    await expect(
      executeUnifiedHostTool(ctx, "pressmake_asset", { action: "not_real" }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringContaining("Unsupported pressmake_asset action") });

    // 3. pressmake_audio (procedural, sfx, music, tts)
    const procWav = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "procedural",
      preset: "coin",
      outputPath: "assets/coin.wav",
    });
    expect(procWav.ok).toBe(true);

    const sfxRes = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "sfx",
      prompt: "laser zap",
      outputPath: "assets/laser.wav",
    });
    expect(sfxRes.ok).toBe(true);
    expect(callbacks.generateSfx).toHaveBeenCalledTimes(1);

    const musicRes = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "music",
      prompt: "upbeat coastal synth",
      outputPath: "assets/bgm.wav",
    });
    expect(musicRes.ok).toBe(true);
    expect(callbacks.generateMusic).toHaveBeenCalledTimes(1);

    const ttsRes = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "tts",
      text: "Ready, set, race!",
      outputPath: "assets/announcer.wav",
    });
    expect(ttsRes.ok).toBe(true);
    expect(callbacks.generateTts).toHaveBeenCalledTimes(1);

    // 4. pressmake_tuning
    const tuneRes = await executeUnifiedHostTool(ctx, "pressmake_tuning", {
      patch: { speed: 14, turbo: true },
    });
    expect(tuneRes.ok).toBe(true);
    const updatedCfg = JSON.parse(await readFile(path.join(workspaceDir, "src/config.json"), "utf8"));
    expect(updatedCfg.values).toEqual({ speed: 14, turbo: true });

    // 5. pressmake_verify (playtest_candidate, play_session, simulate)
    const ptRes = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "playtest_candidate",
      seed: 42,
      viewports: ["desktop"],
    });
    expect(ptRes.ok).toBe(true);
    expect(ptRes.images?.length).toBe(1);
    expect(callbacks.playtestCandidate).toHaveBeenCalledWith(expect.objectContaining({ seed: 42, viewports: ["desktop"] }));

    // Full-viewport omission, mobile-landscape support & deduplication, and strict rejection of empty/invalid viewports
    const ptFull = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "playtest_candidate",
      seed: 7,
    });
    expect(ptFull.ok).toBe(true);
    expect(callbacks.playtestCandidate).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ viewports: expect.anything() }),
    );
    const ptLandscape = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "playtest_candidate",
      viewports: ["mobile-landscape", "desktop", "mobile-landscape"],
    });
    expect(ptLandscape.ok).toBe(true);
    expect(callbacks.playtestCandidate).toHaveBeenLastCalledWith(
      expect.objectContaining({ viewports: ["mobile-landscape", "desktop"] }),
    );
    const ptEmpty = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "playtest_candidate",
      viewports: [],
    });
    expect(ptEmpty.ok).toBe(false);
    expect(ptEmpty.text).toMatch(/viewports.*(?:must not be empty|must not have fewer than 1 items)/i);
    const ptInvalid = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "playtest_candidate",
      viewports: ["tablet"],
    });
    expect(ptInvalid.ok).toBe(false);
    expect(ptInvalid.text).toMatch(/Invalid viewport|must be equal to one of the allowed values/i);

    const psOpen = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "play_session",
      sessionAction: "open",
      viewport: "mobile",
      seed: 7,
    });
    expect(psOpen.ok).toBe(true);
    expect(callbacks.playSession).toHaveBeenCalledWith(
      expect.objectContaining({ action: "open", viewport: "mobile", seed: 7, candidateWorkspaceDir: workspaceDir }),
    );

    const psMissing = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "play_session",
    });
    expect(psMissing.ok).toBe(false);
    expect(psMissing.text).toContain("sessionAction is required");

    const simRes = await executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "simulate",
      seeds: [1, 2],
      strategies: ["idle"],
    });
    expect(simRes.ok).toBe(true);
    expect(callbacks.simulateGame).toHaveBeenCalledWith(
      expect.objectContaining({ seeds: [1, 2], strategies: ["idle"], candidateWorkspaceDir: workspaceDir }),
    );

    // 6. pressmake_godot blocked on Web 3D engine even if callback exists, works on godot-4
    const godotBlockedOnWeb = await executeUnifiedHostTool(ctx, "pressmake_godot", { action: "status" });
    expect(godotBlockedOnWeb.ok).toBe(false);
    expect(godotBlockedOnWeb.text).toContain("only available on godot-4 projects");

    const godotCtx = { ...ctx, engineId: "godot-4" };
    expect((await executeUnifiedHostTool(godotCtx, "pressmake_godot", { action: "status" })).ok).toBe(true);
    expect((await executeUnifiedHostTool(godotCtx, "pressmake_godot", { action: "run_headless", quitAfterFrames: 30 })).ok).toBe(true);
    expect((await executeUnifiedHostTool(godotCtx, "pressmake_godot", { action: "export_web", timeoutMs: 30_000 })).ok).toBe(true);
    expect(callbacks.godot!.probeStatus).toHaveBeenCalledTimes(1);
    expect(callbacks.godot!.runHeadless).toHaveBeenCalledWith({ quitAfterFrames: 30, timeoutMs: 20_000 });
    expect(callbacks.godot!.exportWeb).toHaveBeenCalledWith({ timeoutMs: 30_000 });

    // 7. pressmake_plan blocked in execute mode, works in plan mode
    expect(
      (await executeUnifiedHostTool(ctx, "pressmake_plan", {
        action: "submit_plan",
        title: "Should fail",
        summary: "Execute mode",
        steps: [{ id: "s1", title: "Step 1", detail: "Detail" }],
      })).ok,
    ).toBe(false);
  });

  it("enforces Plan Mode read-only boundary at action granularity and supports pressmake_plan", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const { callbacks } = makeAllMockCallbacks();
    let capturedQ: TurnQuestionnaire | undefined;
    let capturedPlan: ExecutionPlanProposal | undefined;
    callbacks.onQuestionnaire = (q) => { capturedQ = q; };
    callbacks.onPlanProposed = (p) => { capturedPlan = p; };

    const planCtx = {
      workspaceDir,
      ops,
      mode: "plan" as const,
      engineId: "godot-4",
      baseSourceRev: "a".repeat(64),
      baseRevision: 2,
      userPrompt: "Design a lantern jumper",
      callbacks,
    };

    // Allowed read-only unified calls in Plan Mode
    expect((await executeUnifiedHostTool(planCtx, "pressmake_context", {})).ok).toBe(true);
    expect((await executeUnifiedHostTool(planCtx, "pressmake_asset", { action: "library_search" })).ok).toBe(true);
    expect((await executeUnifiedHostTool(planCtx, "pressmake_godot", { action: "status" })).ok).toBe(true);

    const qRes = await executeUnifiedHostTool(planCtx, "pressmake_plan", {
      action: "ask_questionnaire",
      title: "Choose Style",
      questions: [{ id: "q1", question: "Camera?", options: ["Side", "Top-down"] }],
    });
    expect(qRes.ok).toBe(true);
    expect(capturedQ?.questions).toHaveLength(1);

    const planRes = await executeUnifiedHostTool(planCtx, "pressmake_plan", {
      action: "submit_plan",
      title: "Lantern Plan",
      summary: "Build 2D lantern platformer",
      directorSpec: { openingShot: "Warm twilight rooftops", verificationChecklist: ["Jump feels crisp"] },
      steps: [{ id: "s1", title: "Core loop", detail: "Implement jumping" }],
    });
    expect(planRes.ok).toBe(true);
    expect(capturedPlan?.directorSpec?.openingShot).toBe("Warm twilight rooftops");

    // Blocked mutating unified calls in Plan Mode
    for (const [tool, args] of [
      ["pressmake_asset", { action: "fetch_pbr_material", assetId: "Asphalt033" }],
      ["pressmake_asset", { action: "generate_image", prompt: "x", outputPath: "assets/x.png" }],
      ["pressmake_asset", { action: "generate_3d_prop", preset: "crate", outputPath: "assets/c.glb" }],
      ["pressmake_asset", { action: "inflate_image_to_3d", inputPath: "assets/x.png", outputPath: "assets/models/x.glb" }],
      ["pressmake_audio", { action: "procedural", preset: "coin", outputPath: "assets/c.wav" }],
      ["pressmake_tuning", { patch: { speed: 12 } }],
      ["pressmake_verify", { action: "playtest_candidate" }],
      ["pressmake_godot", { action: "run_headless" }],
      ["pressmake_godot", { action: "export_web" }],
    ] as const) {
      const res = await executeUnifiedHostTool(planCtx, tool, args as Record<string, unknown>);
      expect(res.ok, `Expected ${tool} to be blocked in plan mode`).toBe(false);
      expect(res.text).toMatch(/blocked in Plan Mode/i);
    }
    expect(callbacks.generateImage).not.toHaveBeenCalled();
    expect(callbacks.playtestCandidate).not.toHaveBeenCalled();
    expect(callbacks.godot!.runHeadless).not.toHaveBeenCalled();
    expect(READ_ONLY_TOOLS.has("pressmake_audio")).toBe(false);
    expect(READ_ONLY_TOOLS.has("pressmake_tuning")).toBe(false);
    expect(READ_ONLY_TOOLS.has("pressmake_verify")).toBe(false);
  });

  it("continues executing all legacy tool aliases seamlessly alongside unified names", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const { callbacks } = makeAllMockCallbacks();
    const ctx = { workspaceDir, ops, mode: "execute" as const, engineId: "godot-4", callbacks };

    expect((await executeUnifiedHostTool(ctx, "pressmake_get_stage_context", {})).ok).toBe(true);
    expect((await executeUnifiedHostTool(ctx, "pressmake_update_tuning_config", { patch: { speed: 11 } })).ok).toBe(true);
    expect((await executeUnifiedHostTool(ctx, "pressmake_generate_audio", { preset: "jump", outputPath: "assets/j.wav" })).ok).toBe(true);
    expect((await executeUnifiedHostTool(ctx, "pressmake_playtest_candidate", { seed: 9 })).ok).toBe(true);
    expect((await executeUnifiedHostTool(ctx, "pressmake_play_session", { action: "open" })).ok).toBe(true);
    expect((await executeUnifiedHostTool(ctx, "godot_status", {})).ok).toBe(true);

    // Direct dispatch helper returns null for legacy tool names
    expect(resolveUnifiedToolDispatch("pressmake_generate_image", { prompt: "x" })).toBeNull();

    // Pi unified wrapper executes unified tools cleanly
    const piTools = createUnifiedPiHostTools({ ...ctx, toolSurface: "unified" });
    const contextPiTool = piTools.find((t) => t.name === "pressmake_context")!;
    const piOut = await contextPiTool.execute("call-1", { action: "stage_context" }, undefined, undefined, {} as never);
    expect(piOut.details).toMatchObject({ ok: true });
    expect(piOut.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("\"speed\": 11") });
  });

  it("executes pressmake_asset(action='inflate_image_to_3d'), validates intake, registers src/assets.manifest.json, and enforces assets/models sandbox", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const { callbacks } = makeAllMockCallbacks();
    const ctx = { workspaceDir, ops, mode: "execute" as const, engineId: "three-3d", callbacks };

    // Write a clean 64x64 RGBA badge PNG into workspace assets/props/
    const size = 64;
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (Math.hypot(x - 32, y - 32) <= 22) {
          const i = (y * size + x) * 4;
          rgba[i] = 244;
          rgba[i + 1] = 63;
          rgba[i + 2] = 94;
          rgba[i + 3] = 255;
        }
      }
    }
    const pngBuf = encodePngRgba({ width: size, height: size, rgba });
    await ops.writeBytes("assets/props/neon-badge.png", pngBuf, { maxFileBytes: 1024 * 1024 });

    // Rejects outputPath outside assets/models/ with schema-locked minimal example
    const badPath = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "inflate_image_to_3d",
      inputPath: "assets/props/neon-badge.png",
      outputPath: "assets/neon-badge.glb",
      preset: "sign",
    });
    expect(badPath.ok).toBe(false);
    expect(badPath.text).toContain("assets/models/");
    expect(badPath.text).toContain('"action":"inflate_image_to_3d"');

    // Rejects conflicting widthMeters + heightMeters
    const badDims = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "inflate_image_to_3d",
      inputPath: "assets/props/neon-badge.png",
      outputPath: "assets/models/neon-badge.glb",
      widthMeters: 1.0,
      heightMeters: 1.0,
    });
    expect(badDims.ok).toBe(false);
    expect(badDims.text).toContain("widthMeters");

    // Happy path: inflates PNG to assets/models/neon-badge.glb and registers manifest slot
    const okRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "inflate_image_to_3d",
      inputPath: "assets/props/neon-badge.png",
      outputPath: "assets/models/neon-badge.glb",
      preset: "sign",
      widthMeters: 1.4,
      orient: "upright",
    });
    expect(okRes.ok, okRes.text).toBe(true);
    const details = okRes.details as {
      outputPath: string;
      adoptedHash: string;
      slotId: string;
      manifestUpdated: boolean;
      preset: string;
      intake: { status: string; issues: string[] };
      dimensionsMeters: { x: number; y: number; z: number };
    };
    expect(details.outputPath).toBe("assets/models/neon-badge.glb");
    expect(details.slotId).toBe("neon-badge");
    expect(details.manifestUpdated).toBe(true);
    expect(details.preset).toBe("sign");
    expect(details.intake.status).toBe("eligible-for-scene-review");
    expect(details.intake.issues).toEqual([]);
    expect(details.dimensionsMeters.x).toBeCloseTo(1.4, 1);

    const writtenGlb = await readFile(path.join(workspaceDir, "assets/models/neon-badge.glb"));
    expect(sha256Hex(writtenGlb)).toBe(details.adoptedHash);
    expect(inspectGlbBuffer(writtenGlb).valid).toBe(true);
    expect(assessGlbRuntimeIntake(writtenGlb).status).toBe("eligible-for-scene-review");

    const manifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(workspaceDir, "src/assets.manifest.json"), "utf8")),
    );
    const slot = manifest.slots.find((s) => s.slotId === "neon-badge");
    expect(slot).toMatchObject({
      slotId: "neon-badge",
      kind: "model3d",
      adoptedPath: "assets/models/neon-badge.glb",
      adoptedHash: details.adoptedHash,
      provenance: {
        source: "procedural",
        provider: INFLATE_3D_PROVIDER,
        referenceHash: sha256Hex(pngBuf),
      },
    });
  });

  it("formats dynamic unified tool guidance strictly matching registered tools/actions and honors callbacks.toolSurface without env mutation", () => {
    const { callbacks } = makeAllMockCallbacks();
    const ops = createRestrictedWorkspaceOps(workspaceDir);

    // 1. Minimal execute Web 3D: omits unavailable callbacks, pressmake_verify, pressmake_plan, pressmake_godot
    const minimalGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "three-3d",
      callbacks: {},
    });
    expect(minimalGuidance).toContain("`pressmake_context`");
    expect(minimalGuidance).toContain("`pressmake_asset`");
    expect(minimalGuidance).toContain("`pressmake_audio`");
    expect(minimalGuidance).toContain("`pressmake_tuning`");
    expect(minimalGuidance).not.toContain("generate_image");
    expect(minimalGuidance).not.toContain("generate_3d_model");
    expect(minimalGuidance).not.toContain("resume_media");
    expect(minimalGuidance).not.toContain("\"sfx\"");
    expect(minimalGuidance).toContain("`procedural`");
    expect(minimalGuidance).toContain("Web Audio");
    expect(minimalGuidance).not.toContain("pressmake_verify");
    expect(minimalGuidance).not.toContain("pressmake_plan");
    expect(minimalGuidance).not.toContain("pressmake_godot");

    // 1b. External audio actions wired -> proactive BGM + SFX guidance to assets/audio/
    const fullAudioGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateSfx: callbacks.generateSfx,
        generateMusic: callbacks.generateMusic,
      },
    });
    expect(fullAudioGuidance).toContain("`music` + `sfx`");
    expect(fullAudioGuidance).toContain("assets/audio/");
    expect(fullAudioGuidance).toContain("1 首循环 BGM");
    expect(fullAudioGuidance).toContain("3–5 个核心交互/战斗音效");
    expect(fullAudioGuidance).toContain("createThreeAudioBridge");

    // 1c. Only SFX wired -> mentions `sfx` without leaking unregistered `music`
    const sfxOnlyGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "phaser-2d",
      callbacks: { generateSfx: callbacks.generateSfx },
    });
    expect(sfxOnlyGuidance).toContain("`sfx`");
    expect(sfxOnlyGuidance).not.toContain("`music`");
    expect(sfxOnlyGuidance).toContain("assets/audio/");

    // 1d. Built-in procedural-only audio providers -> does NOT falsely claim external audio is active
    const proceduralOnlyGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateSfx: callbacks.generateSfx,
        generateMusic: callbacks.generateMusic,
      },
      audioProviders: {
        sfx: { providerId: "pressmake-procedural", providerName: "内置程序化音频", protocol: "procedural-wav" },
        music: { providerId: "pressmake-procedural", providerName: "内置程序化音频", protocol: "procedural-wav" },
      },
    });
    expect(proceduralOnlyGuidance).toContain("当前未接入外部音频生成服务");
    expect(proceduralOnlyGuidance).toContain("`procedural`");
    expect(proceduralOnlyGuidance).toContain("createThreeAudioBridge");
    expect(proceduralOnlyGuidance).not.toContain("当前已接入外部音效/音乐生成服务");

    // 1e. Partial external audio (MiniMax music + procedural SFX) -> only claims external `music`
    const minimaxMusicOnlyGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateSfx: callbacks.generateSfx,
        generateMusic: callbacks.generateMusic,
      },
      audioProviders: {
        sfx: { providerId: "pressmake-procedural", providerName: "内置程序化音频", protocol: "procedural-wav" },
        music: { providerId: "minimax", providerName: "MiniMax 音频", protocol: "minimax-music" },
      },
    });
    expect(minimaxMusicOnlyGuidance).toContain("当前已接入外部音效/音乐生成服务（MiniMax 音频）");
    expect(minimaxMusicOnlyGuidance).toContain("`music`");
    expect(minimaxMusicOnlyGuidance).not.toContain("`music` + `sfx`");
    expect(minimaxMusicOnlyGuidance).toContain("1 首循环 BGM");
    expect(minimaxMusicOnlyGuidance).not.toContain("3–5 个核心交互/战斗音效");

    // 2. Partial callbacks: lists ONLY wired actions
    const partialGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "three-3d",
      callbacks: {
        generateImage: callbacks.generateImage,
        generateTts: callbacks.generateTts,
        playtestCandidate: callbacks.playtestCandidate,
      },
    });
    expect(partialGuidance).toContain("\"generate_image\"");
    expect(partialGuidance).not.toContain("\"generate_3d_model\"");
    expect(partialGuidance).toContain("\"tts\"");
    expect(partialGuidance).not.toContain("\"music\"");
    expect(partialGuidance).toContain("`pressmake_verify`");
    expect(partialGuidance).toContain("\"playtest_candidate\"");
    expect(partialGuidance).not.toContain("\"play_session\"");
    expect(partialGuidance).not.toContain("\"simulate\"");

    // 3. Plan mode: strictly read-only actions + pressmake_plan
    const planGuidance = formatUnifiedToolGuidance({
      mode: "plan",
      engineId: "phaser-2d",
      callbacks,
    });
    expect(planGuidance).toContain("Plan Mode — Read-Only");
    expect(planGuidance).toContain("`pressmake_plan`");
    expect(planGuidance).toContain("\"ask_questionnaire\"");
    expect(planGuidance).toContain("\"submit_plan\"");
    expect(planGuidance).not.toContain("\"generate_image\"");
    expect(planGuidance).not.toContain("`pressmake_audio`");
    expect(planGuidance).not.toContain("`pressmake_verify`");
    expect(planGuidance).not.toContain("`pressmake_godot`");
    expect(planGuidance).not.toContain("Progressive Live-Growth");
    expect(planGuidance).not.toContain("playable graybox");

    // 4. Godot execute mode includes pressmake_godot; text mode returns empty string
    const godotGuidance = formatUnifiedToolGuidance({
      mode: "execute",
      engineId: "godot-4",
      callbacks: { godot: { probeStatus: callbacks.godot!.probeStatus, runHeadless: callbacks.godot!.runHeadless } },
    });
    expect(godotGuidance).toContain("`pressmake_godot`");
    expect(godotGuidance).toContain("\"run_headless\"");
    expect(godotGuidance).not.toContain("\"export_web\"");
    expect(godotGuidance).toContain("Progressive Live-Growth Workflow");
    expect(godotGuidance).toContain("runnable playable scene");
    expect(godotGuidance).not.toContain("src/main.ts");
    expect(formatUnifiedToolGuidance({ mode: "text", engineId: "godot-4", callbacks })).toBe("");

    // 5. Explicit callbacks.toolSurface selects unified surface without mutating process.env
    const prevEnv = process.env.PRESSMAKE_TOOL_SURFACE;
    delete process.env.PRESSMAKE_TOOL_SURFACE;
    try {
      const specs = buildCodexDynamicToolSpecs({
        mode: "execute",
        engineId: "three-3d",
        callbacks: { ...callbacks, toolSurface: "unified" },
      });
      expect(specs.map((s) => s.name)).toEqual([
        "pressmake_context",
        "pressmake_asset",
        "pressmake_audio",
        "pressmake_tuning",
        "pressmake_verify",
      ]);
      const piTools = createUnifiedPiHostTools({
        workspaceDir,
        ops,
        mode: "execute",
        engineId: "three-3d",
        callbacks: { ...callbacks, toolSurface: "unified" },
      });
      expect(piTools.map((t) => t.name)).toEqual(specs.map((s) => s.name));
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env.PRESSMAKE_TOOL_SURFACE;
      else process.env.PRESSMAKE_TOOL_SURFACE = prevEnv;
    }
  });

  it("injects Progressive Live-Growth 60-second graybox guidance in execute mode and omits it in plan/text mode", () => {
    const { callbacks } = makeAllMockCallbacks();

    for (const engineId of ["three-3d", "phaser-2d"] as const) {
      const executeGuidance = formatUnifiedToolGuidance({ mode: "execute", engineId, callbacks });
      expect(executeGuidance).toContain("[Progressive Live-Growth Workflow (60-Second First Playable)]");
      expect(executeGuidance).toContain("playable graybox (`src/main.ts`)");
      expect(executeGuidance).toContain("~60s");
      expect(executeGuidance).toContain("hot-swap async generated assets one-by-one");
      expect(executeGuidance).toContain("An occupied stage offers the next candidate");
      expect(executeGuidance).toContain("Exercise the main action and restart");
    }

    const planGuidance = formatUnifiedToolGuidance({ mode: "plan", engineId: "three-3d", callbacks });
    expect(planGuidance).not.toContain("Progressive Live-Growth");
    expect(planGuidance).not.toContain("playable graybox");
    expect(planGuidance).not.toContain("hot-swap async generated assets");

    const textGuidance = formatUnifiedToolGuidance({ mode: "text", engineId: "three-3d", callbacks });
    expect(textGuidance).toBe("");
  });

  it("emits surface-matched Plan Mode instructions and dynamicTools in CodexCodingSession without mutating process.env", async () => {
    const fakeServerPath = path.join(tempRoot, "fake-codex-surface.mjs");
    const fakeServerSrc = `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let lastMeta = {};
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-01-01" } });
          return;
        }
        if (msg.method === "config/read") {
          send({ jsonrpc: "2.0", id: msg.id, result: { config: { mcp_servers: {} } } });
          return;
        }
        if (msg.method === "thread/start") {
          const p = msg.params ?? {};
          lastMeta = {
            developerInstructions: p.developerInstructions ?? "",
            toolNames: (p.dynamicTools ?? []).map((t) => t.name),
          };
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              thread: { id: "thr-surface" },
              activePermissionProfile: { id: p.permissions },
              sandbox: { type: "readOnly", writableRoots: [], networkAccess: false },
            },
          });
          return;
        }
        if (msg.method === "turn/start") {
          const threadId = msg.params?.threadId ?? "thr-surface";
          const turnId = "turn-surface-1";
          send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
          send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "msg-1", type: "agentMessage", phase: "final_answer", text: JSON.stringify(lastMeta) },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        }
      });
    `;
    await writeFile(fakeServerPath, fakeServerSrc, "utf8");
    const prevEnv = process.env.PRESSMAKE_TOOL_SURFACE;
    delete process.env.PRESSMAKE_TOOL_SURFACE;
    const sandboxBaseDir = path.join(tempRoot, "codex-sb");
    const ts = new Date().toISOString();
    const makeReq = (attemptId: string) => ({
      attemptId,
      mode: "plan" as const,
      workspaceDir,
      systemPrompt: "Base system prompt",
      userPrompt: "Plan a drift upgrade",
      baseSourceRev: "a".repeat(64),
      baseRevision: 1,
      command: {
        commandId: attemptId,
        projectId: "proj-surface",
        expectedRevision: 1,
        expectedCasVersion: 1,
        workerEpoch: 1,
        kind: "edit" as const,
        prompt: "Plan a drift upgrade",
        createdAt: ts,
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    });
    try {
      const unifiedSession = new CodexCodingSession({
        engineId: "three-3d",
        toolSurface: "unified",
        sandboxBaseDir,
        spawnSpec: { command: process.execPath, args: [fakeServerPath] },
      });
      const unifiedRes = await unifiedSession.run(makeReq("att-plan-unified"));
      expect(unifiedRes.settled, unifiedRes.errorMessage).toBe(true);
      const unifiedMeta = JSON.parse(unifiedRes.finalText) as {
        developerInstructions: string;
        toolNames: string[];
      };
      expect(unifiedMeta.toolNames).toEqual(["pressmake_context", "pressmake_asset", "pressmake_plan"]);
      expect(unifiedMeta.developerInstructions).toContain('pressmake_plan (action: "ask_questionnaire")');
      expect(unifiedMeta.developerInstructions).toContain('pressmake_plan (action: "submit_plan")');
      expect(unifiedMeta.developerInstructions).not.toContain("pressmake_ask_questionnaire");
      expect(unifiedMeta.developerInstructions).not.toContain("pressmake_submit_plan");
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBeUndefined();

      const legacySession = new CodexCodingSession({
        engineId: "three-3d",
        toolSurface: "legacy",
        sandboxBaseDir,
        spawnSpec: { command: process.execPath, args: [fakeServerPath] },
      });
      const legacyRes = await legacySession.run(makeReq("att-plan-legacy"));
      expect(legacyRes.settled, legacyRes.errorMessage).toBe(true);
      const legacyMeta = JSON.parse(legacyRes.finalText) as {
        developerInstructions: string;
        toolNames: string[];
      };
      expect(legacyMeta.toolNames).toContain("pressmake_submit_plan");
      expect(legacyMeta.developerInstructions).toContain("pressmake_ask_questionnaire");
      expect(legacyMeta.developerInstructions).toContain("pressmake_submit_plan");
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env.PRESSMAKE_TOOL_SURFACE;
      else process.env.PRESSMAKE_TOOL_SURFACE = prevEnv;
    }
  });

  it("executes pressmake_asset search_pbr_materials & fetch_pbr_material with NormalGL priority, manifest registration, sandbox guards, and local cache hits", async () => {
    const colorPng = makeTinyPng(16, 16);
    const normalGlPng = makeTinyPng(16, 16);
    const normalDxPng = makeTinyPng(12, 12);
    const roughPng = makeTinyPng(16, 16);

    const buildZip = (items: Array<{ name: string; data: Buffer }>): Buffer => {
      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
      const crc32 = (buf: Uint8Array) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const localParts: Buffer[] = [];
      const centralParts: Buffer[] = [];
      let offset = 0;
      for (const item of items) {
        const nameBytes = Buffer.from(item.name, "utf8");
        const compressed = deflateRawSync(item.data);
        const sum = crc32(item.data);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0x0800, 6);
        lh.writeUInt16LE(8, 8);
        lh.writeUInt32LE(sum, 14);
        lh.writeUInt32LE(compressed.byteLength, 18);
        lh.writeUInt32LE(item.data.byteLength, 22);
        lh.writeUInt16LE(nameBytes.byteLength, 26);
        localParts.push(lh, nameBytes, compressed);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE((3 << 8) | 20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(0x0800, 8);
        ch.writeUInt16LE(8, 10);
        ch.writeUInt32LE(sum, 16);
        ch.writeUInt32LE(compressed.byteLength, 20);
        ch.writeUInt32LE(item.data.byteLength, 24);
        ch.writeUInt16LE(nameBytes.byteLength, 28);
        ch.writeUInt32LE((0o100644 << 16) >>> 0, 38);
        ch.writeUInt32LE(offset, 42);
        centralParts.push(ch, nameBytes);
        offset += lh.byteLength + nameBytes.byteLength + compressed.byteLength;
      }
      const cd = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(items.length, 8);
      eocd.writeUInt16LE(items.length, 10);
      eocd.writeUInt32LE(cd.byteLength, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cd, eocd]);
    };

    const zipBuf = buildZip([
      { name: "Asphalt033_1K-PNG_Color.png", data: colorPng },
      { name: "Asphalt033_1K-PNG_NormalGL.png", data: normalGlPng },
      { name: "Asphalt033_1K-PNG_NormalDX.png", data: normalDxPng },
      { name: "Asphalt033_1K-PNG_Roughness.png", data: roughPng },
    ]);

    const ambientCgFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://ambientcg.com/api/v3/assets")) {
        return new Response(
          JSON.stringify({
            totalResults: 1,
            assets: [
              {
                id: "Asphalt033",
                type: "material",
                title: "Asphalt 033",
                url: "https://ambientcg.com/a/Asphalt033",
                tags: ["asphalt", "road"],
                maps: ["color", "normal", "roughness"],
                downloads: [
                  {
                    attributes: "1K-PNG",
                    extension: "zip",
                    url: "https://ambientcg.com/get?file=Asphalt033_1K-PNG.zip",
                    size: zipBuf.byteLength,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://ambientcg.com/get?file=Asphalt033_1K-PNG.zip") {
        return new Response(new Uint8Array(zipBuf), {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const cacheDir = path.join(tempRoot, "ambientcg-secret-cache");
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const ctx = {
      workspaceDir,
      ops,
      mode: "execute" as const,
      engineId: "three-3d",
      callbacks: { ambientCgCacheDir: cacheDir, ambientCgFetch },
    };

    // 1. search_pbr_materials works in BOTH Plan and Execute modes without external callbacks
    const planSearch = await executeUnifiedHostTool(
      { ...ctx, mode: "plan" },
      "pressmake_asset",
      { action: "search_pbr_materials", query: "asphalt", type: "material", limit: 5 },
    );
    expect(planSearch.ok).toBe(true);
    const searchPayload = JSON.parse(planSearch.text) as {
      provider: string;
      license: string;
      assets: Array<{ id: string }>;
    };
    expect(searchPayload.provider).toBe("ambientcg");
    expect(searchPayload.license).toBe("CC0-1.0");
    expect(searchPayload.assets[0]?.id).toBe("Asphalt033");

    // 2. Sandbox rejection on outputDir outside assets/ returns schema-locked hint & never writes
    const badDir = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "fetch_pbr_material",
      assetId: "Asphalt033",
      outputDir: "src/textures",
    });
    expect(badDir.ok).toBe(false);
    expect(badDir.text).toContain("inside assets/");
    expect(badDir.text).toContain('"action":"fetch_pbr_material"');
    expect(badDir.text).not.toContain(cacheDir);

    // 3. Valid fetch_pbr_material writes maps + material.json + src/assets.manifest.json, never leaks cacheDir
    const fetched = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "fetch_pbr_material",
      assetId: "Asphalt033",
      resolution: "1K",
      format: "PNG",
    });
    expect(fetched.ok).toBe(true);
    expect(fetched.text).not.toContain(cacheDir);
    expect(fetched.details).toMatchObject({
      assetId: "Asphalt033",
      cacheHit: false,
      normalConvention: "OpenGL",
      license: "CC0-1.0",
      outputDir: "assets/textures/ambientcg/Asphalt033",
      materialJsonPath: "assets/textures/ambientcg/Asphalt033/material.json",
      manifestUpdated: true,
    });

    const materialJson = AmbientCgMaterialManifestSchema.parse(
      JSON.parse(await readFile(path.join(workspaceDir, "assets/textures/ambientcg/Asphalt033/material.json"), "utf8")),
    );
    expect(materialJson.maps.normalGL).toBe("Asphalt033_1K-PNG_NormalGL.png");
    expect(Object.values(materialJson.maps).some((f) => /NormalDX/i.test(f ?? ""))).toBe(false);

    const manifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(workspaceDir, "src/assets.manifest.json"), "utf8")),
    );
    expect(manifest.slots.find((s) => s.slotId === "ambientcg-asphalt033-normalgl")).toMatchObject({
      adoptedHash: sha256Hex(normalGlPng),
      provenance: {
        source: "library-cc0",
        license: "CC0-1.0",
        provider: "ambientcg",
        sourceUrl: "https://ambientcg.com/a/Asphalt033",
      },
    });

    // 4. Second call hits local cache with 0 network requests
    const zeroFetch = vi.fn(async () => {
      throw new Error("Should hit cache without network");
    }) as unknown as typeof fetch;
    const cachedRes = await executeUnifiedHostTool(
      { ...ctx, callbacks: { ambientCgCacheDir: cacheDir, ambientCgFetch: zeroFetch } },
      "pressmake_asset",
      {
        action: "fetch_pbr_material",
        assetId: "Asphalt033",
        resolution: "1K",
        format: "PNG",
        outputDir: "assets/textures/road-copy",
      },
    );
    expect(cachedRes.ok).toBe(true);
    expect(cachedRes.details).toMatchObject({
      cacheHit: true,
      outputDir: "assets/textures/road-copy",
    });
    expect(zeroFetch).not.toHaveBeenCalled();
  });
});
