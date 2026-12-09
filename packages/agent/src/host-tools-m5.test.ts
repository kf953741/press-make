import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createRestrictedWorkspaceOps, generateProceduralGlbBuffer, type RestrictedWorkspaceOps } from "@pressmake/core";
import {
  ArtDirectionSchema, AssetsManifestSchema, RuntimeEventSchema,
  type AssetSlotEntry, type RuntimeEvent, type TurnCommand,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  CodexCodingSession,
  PiCodingSession,
  READ_ONLY_TOOLS,
  buildCodexDynamicToolSpecs,
  createUnifiedPiHostTools,
  decodePngRgba,
  encodePngRgba,
  executeUnifiedHostTool,
  wrapPcm16LeToWav,
} from "./index.js";

function makeCmd(commandId: string, prompt: string): TurnCommand {
  return {
    commandId,
    kind: "edit",
    projectId: "proj-m5-tools",
    expectedRevision: 1,
    expectedCasVersion: 1,
    workerEpoch: 1,
    prompt,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-11-29T16:30:00.000Z",
  };
}

function makeSpriteWithSolidBackground(w = 16, h = 16): Buffer {
  // White border background + red center square (4..11)
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inCenter = x >= 4 && x < w - 4 && y >= 4 && y < h - 4;
      rgba[idx] = inCenter ? 220 : 255;
      rgba[idx + 1] = inCenter ? 40 : 255;
      rgba[idx + 2] = inCenter ? 40 : 255;
      rgba[idx + 3] = 255;
    }
  }
  return encodePngRgba({ width: w, height: h, rgba });
}

function modelSlot(slotId: string, adoptedPath: string, bytes: Buffer): AssetSlotEntry {
  return {
    slotId, adoptedPath, adoptedHash: sha256Hex(bytes), label: slotId, kind: "model3d", maxAspectDelta: 0.15,
    provenance: { source: "procedural", license: "cc0-procedural" },
  };
}

describe("M5 unified media host tools, userAttachments forwarding & enriched timeline events", () => {
  let tempRoot: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-m5-tools-"));
    workspaceDir = path.join(tempRoot, "ws");
    await mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("rejects malformed actor optimization options before attempting to read or modify the asset", async () => {
    const ctx = { workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const };
    for (const [parameter, value] of [
      ["budgetTier", "boss"], ["budgetTier", ""], ["textureEncoding", "avif"], ["preserveOriginalGeometry", "false"],
    ] as const) {
      await expect(executeUnifiedHostTool(ctx, "pressmake_process_3d_actor", { inputPath: "absent.glb", [parameter]: value }))
        .resolves.toMatchObject({ ok: false, text: expect.stringContaining(parameter) });
    }
  });

  it("exposes simulation only with an execute-mode executor and binds it to the candidate workspace", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-sim-tools-"));
    try {
      const simulateGame = vi.fn(async () => ({
        ok: true, seedsRun: 2, bootPassRate: 1, startPassRate: 1, inputDivergenceRate: 1,
        meanScore: 2, minScore: 1, maxScore: 3, meanTicks: 20, perSeed: [], summary: "passed", durationMs: 1000,
      }));
      const execute = {
        workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const,
        callbacks: { simulateGame },
      };
      const plan = { ...execute, mode: "plan" as const };
      expect(buildCodexDynamicToolSpecs(execute).map(spec => spec.name)).toContain("pressmake_simulate_game");
      expect(buildCodexDynamicToolSpecs(plan).map(spec => spec.name)).not.toContain("pressmake_simulate_game");
      await expect(executeUnifiedHostTool(plan, "pressmake_simulate_game", { seeds: [1, 2] }))
        .resolves.toMatchObject({ ok: false });
      await expect(executeUnifiedHostTool(execute, "pressmake_simulate_game", { seeds: [1, 1] }))
        .resolves.toMatchObject({ ok: false });
      await expect(executeUnifiedHostTool(execute, "pressmake_simulate_game", { seeds: [1, 2], sceneId: "arena", strategies: ["idle"] }))
        .resolves.toMatchObject({ ok: true, details: { seedsRun: 2 } });
      expect(simulateGame).toHaveBeenCalledExactlyOnceWith({ candidateWorkspaceDir: workspaceDir, seeds: [1, 2], sceneId: "arena", strategies: ["idle"] });
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("exposes pressmake_generate_image & pressmake_generate_tts ONLY in execute mode and NEVER in plan mode", async () => {
    expect(READ_ONLY_TOOLS.has("pressmake_generate_image")).toBe(false);
    expect(READ_ONLY_TOOLS.has("pressmake_generate_tts")).toBe(false);

    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const pngBuf = makeSpriteWithSolidBackground(16, 16);
    const wavBuf = wrapPcm16LeToWav(Buffer.alloc(24000), 24000, 1);

    const generateImage = vi.fn(async () => ({
      bytesBase64: pngBuf.toString("base64"),
      mediaType: "image/png" as const,
      provider: "google",
      model: "gemini-2.5-flash-image",
      costUsd: 0,
    }));
    const generateTts = vi.fn(async () => ({
      bytesBase64: wavBuf.toString("base64"),
      mediaType: "audio/wav" as const,
      sampleRate: 24000,
      durationSec: 0.5,
      provider: "google",
      model: "gemini-3.1-flash-tts-preview",
      voice: "Sadaltager",
      costUsd: 0,
    }));

    const baseCtx = {
      workspaceDir,
      ops,
      callbacks: { generateImage, generateTts },
    };

    // Execute mode exposes both to Codex dynamic tools AND Pi custom tools
    const execSpecs = buildCodexDynamicToolSpecs({ ...baseCtx, mode: "execute" });
    expect(execSpecs.map((s) => s.name)).toContain("pressmake_generate_image");
    expect(execSpecs.map((s) => s.name)).toContain("pressmake_generate_tts");

    const piExecTools = createUnifiedPiHostTools({ ...baseCtx, mode: "execute" });
    expect(piExecTools.map((t) => t.name)).toContain("pressmake_generate_image");
    expect(piExecTools.map((t) => t.name)).toContain("pressmake_generate_tts");

    // Plan mode NEVER exposes them and blocks direct execution
    const planSpecs = buildCodexDynamicToolSpecs({ ...baseCtx, mode: "plan" });
    expect(planSpecs.map((s) => s.name)).not.toContain("pressmake_generate_image");
    expect(planSpecs.map((s) => s.name)).not.toContain("pressmake_generate_tts");

    const piPlanTools = createUnifiedPiHostTools({ ...baseCtx, mode: "plan" });
    expect(piPlanTools.map((t) => t.name)).not.toContain("pressmake_generate_image");
    expect(piPlanTools.map((t) => t.name)).not.toContain("pressmake_generate_tts");

    const blockedImg = await executeUnifiedHostTool({ ...baseCtx, mode: "plan" }, "pressmake_generate_image", {
      prompt: "hero",
      outputPath: "assets/hero.png",
    });
    expect(blockedImg.ok).toBe(false);
    expect(blockedImg.text).toContain("blocked in Plan Mode");

    const blockedTts = await executeUnifiedHostTool({ ...baseCtx, mode: "plan" }, "pressmake_generate_tts", {
      text: "hello",
      outputPath: "assets/hello.wav",
    });
    expect(blockedTts.ok).toBe(false);
    expect(blockedTts.text).toContain("blocked in Plan Mode");

    // Pure-text mode exposes ZERO host/plan tools and blocks every tool invocation
    expect(buildCodexDynamicToolSpecs({ ...baseCtx, mode: "text" })).toEqual([]);
    expect(createUnifiedPiHostTools({ ...baseCtx, mode: "text" })).toEqual([]);
    const blockedTextPlan = await executeUnifiedHostTool({ ...baseCtx, mode: "text" }, "pressmake_submit_plan", {
      title: "Should fail",
      summary: "Should fail",
      steps: [{ id: "s1", title: "Step", detail: "Detail" }],
    });
    expect(blockedTextPlan.ok).toBe(false);
    expect(blockedTextPlan.text).toContain("pure-text mode");

    // Execute pressmake_generate_image with transparentBackground=true -> applies bg_remove!
    const imgRes = await executeUnifiedHostTool({ ...baseCtx, mode: "execute" }, "pressmake_generate_image", {
      prompt: "red crystal gem sprite",
      outputPath: "assets/sprites/gem.png",
      aspectRatio: "1:1",
      transparentBackground: true,
    });
    expect(imgRes.ok).toBe(true);
    expect(imgRes.images).toHaveLength(1);
    expect(imgRes.details).toMatchObject({
      outputPath: "assets/sprites/gem.png",
      mediaType: "image/png",
      provider: "google",
      model: "gemini-2.5-flash-image",
    });

    const writtenPng = await readFile(path.join(workspaceDir, "assets/sprites/gem.png"));
    const decoded = decodePngRgba(writtenPng);
    // Top-left background pixel (0,0) became transparent; center pixel (8,8) stayed opaque
    expect(decoded.rgba[3]).toBe(0);
    const centerAlpha = decoded.rgba[(8 * 16 + 8) * 4 + 3];
    expect(centerAlpha).toBe(255);

    // Execute pressmake_generate_tts: validates .wav path & writes WAV bytes
    const badPath = await executeUnifiedHostTool({ ...baseCtx, mode: "execute" }, "pressmake_generate_tts", {
      text: "Victory!",
      outputPath: "assets/audio/victory.mp3",
    });
    expect(badPath.ok).toBe(false);
    expect(badPath.text).toContain(".wav");

    const ttsRes = await executeUnifiedHostTool({ ...baseCtx, mode: "execute" }, "pressmake_generate_tts", {
      text: "Victory achieved!",
      outputPath: "assets/audio/victory.wav",
      voice: "Leda",
      stylePrompt: "Triumphant game announcer:",
    });
    expect(ttsRes.ok).toBe(true);
    expect(ttsRes.details).toMatchObject({
      outputPath: "assets/audio/victory.wav",
      durationSec: 0.5,
      sampleRate: 24000,
      voice: "Sadaltager",
      model: "gemini-3.1-flash-tts-preview",
      bytes: wavBuf.byteLength,
    });
    const writtenWav = await readFile(path.join(workspaceDir, "assets/audio/victory.wav"));
    expect(writtenWav.equals(wavBuf)).toBe(true);

    // M10: pressmake_generate_image automatically injects project Art Style Bible from design-constraints.json
    await writeFile(
      path.join(workspaceDir, "design-constraints.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          gameTitle: "Art Bible Test",
          engineId: "phaser-2d",
          coreFantasy: "Neon arena",
          coreLoop: "Shoot and dodge",
          keyChoices: ["Speed vs power"],
          lockedRules: [],
          visualDirection: {
            palette: ["#0B1026", "#22D3EE"],
            camera: "top-down",
            readabilityHierarchy: ["hero"],
            uiSafeZones: "top",
            referenceAssetHashes: [],
          },
          audioDirection: { mood: "synth", eventCues: [] },
          artDirection: {
            presetId: "neon-cyber",
            stylePrompt: "sleek cyberpunk neon arcade",
            paletteHex: ["#0B1026", "#22D3EE", "#F43F5E"],
            lighting: "emissive neon rim glow",
            cameraStyle: "top-down 2D",
            avoidList: ["watermark"],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    let capturedPrompt = "";
    const styledRes = await executeUnifiedHostTool(
      {
        ...baseCtx,
        mode: "execute",
        callbacks: {
          ...baseCtx.callbacks,
          generateImage: async (req) => {
            capturedPrompt = req.prompt;
            return {
              bytesBase64: writtenPng.toString("base64"),
              mediaType: "image/png",
              provider: "google",
              model: "gemini-2.5-flash-image",
            };
          },
        },
      },
      "pressmake_generate_image",
      {
        prompt: "boss turret sprite",
        outputPath: "assets/sprites/turret.png",
      },
    );
    expect(styledRes.ok).toBe(true);
    expect(styledRes.details).toMatchObject({ appliedArtDirection: true });
    expect(capturedPrompt).toContain("boss turret sprite");
    expect(capturedPrompt).toContain("[Project Art Style Bible]");
    expect(capturedPrompt).toContain("emissive neon rim glow");
    expect(capturedPrompt).toContain("#22D3EE");

    const sealedContext = {
      ...baseCtx,
      mode: "execute" as const,
      baselineArtDirection: ArtDirectionSchema.parse({ stylePrompt: "sealed papercut style" }),
    };
    const spec = buildCodexDynamicToolSpecs(sealedContext).find((tool) => tool.name === "pressmake_generate_image")!;
    expect(spec.inputSchema).toMatchObject({ properties: { ignoreArtDirection: { type: "boolean" } } });
    expect(spec.description).toContain("ignoreArtDirection=true");
    expect(createUnifiedPiHostTools(sealedContext).find((tool) => tool.name === spec.name)?.parameters)
      .toMatchObject({ properties: { ignoreArtDirection: { type: "boolean" } } });
    const args = { prompt: "single icon", outputPath: "assets/sprites/sealed.png" };
    const sealed = await executeUnifiedHostTool(sealedContext, spec.name, args);
    expect(sealed.details).toMatchObject({ appliedArtDirection: true });
    expect(generateImage).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: "single icon\n\n[Project Art Style Bible] Art style: sealed papercut style.",
    }));
    const absent = await executeUnifiedHostTool({ ...sealedContext, baselineArtDirection: null }, spec.name, args);
    expect(absent.details).toMatchObject({ appliedArtDirection: false });
    expect(generateImage).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "single icon" }));
    const optOut = await executeUnifiedHostTool(sealedContext, spec.name, { ...args, ignoreArtDirection: true });
    expect(optOut.details).toMatchObject({ appliedArtDirection: false });
    expect(generateImage).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "single icon" }));
  });

  it("uses the game's camera, target slot and verified reference bytes for an original scene", async () => {
    const art = makeSpriteWithSolidBackground(16, 16);
    const base = JSON.parse(await readFile(new URL("../../engines/phaser-2d/templates/blank/design-constraints.json", import.meta.url), "utf8"));
    base.creatorRequest = "Make a portrait puppet theatre";
    base.visualDirection.camera = "fixed audience eye line";
    base.visualDirection.referenceAssetHashes = [sha256Hex(art)];
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    await ops.writeText("design-constraints.json", JSON.stringify(base));
    await ops.writeBytes("assets/set.png", art);
    await ops.writeText("src/assets.manifest.json", JSON.stringify({ schemaVersion: 1, slots: [{
      slotId: "stage", label: "Stage flats", kind: "background", adoptedHash: sha256Hex(art),
      adoptedPath: "assets/set.png", expectedWidth: 390, expectedHeight: 844,
      provenance: { source: "user-upload", license: "creator-owned" },
    }] }));
    const generateImage = vi.fn(async (_req: unknown) => ({
      bytesBase64: art.toString("base64"), mediaType: "image/png" as const, provider: "test", model: "fixture",
    }));
    const ctx = { workspaceDir, ops, mode: "execute" as const, callbacks: { generateImage } };
    const args = { slotId: "stage", prompt: "Painted stage flats", outputPath: "assets/revised.png" };
    const generated = await executeUnifiedHostTool(ctx, "pressmake_generate_image", args);
    expect(generated.ok, generated.text).toBe(true);
    const first = generateImage.mock.calls[0]?.[0];
    expect(first).toMatchObject({ aspectRatio: "9:16", prompt: expect.stringContaining("fixed audience eye line"),
      referenceImages: [{ mediaType: "image/png", dataBase64: art.toString("base64") }] });
    expect(first).toMatchObject({ prompt: expect.stringContaining("In-game scenery") });
    await ops.writeBytes("assets/set.png", makeSpriteWithSolidBackground(20, 20));
    const changed = await executeUnifiedHostTool(ctx, "pressmake_generate_image", args);
    expect(changed).toMatchObject({ ok: false, text: expect.stringContaining("Selected art reference changed") });
    expect(generateImage).toHaveBeenCalledTimes(1);
  });

  it("forwards userAttachments into PiCodingSession and emits thinkingSnippet & tool_finished summary", async () => {
    const faux = fauxProvider({
      provider: "faux-m5",
      models: [{ id: "faux-vision-1", name: "Faux Vision 1", input: ["text", "image"] }],
    });
    const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    const model = faux.getModel();

    const wavBuf = wrapPcm16LeToWav(Buffer.alloc(4800), 24000, 1);
    const secret = "AIzaSyPiSecretRedactionCheck999999";

    const session = new PiCodingSession({
      cwd: workspaceDir,
      provider: "faux-m5",
      modelId: "faux-vision-1",
      model,
      modelRuntime: runtime,
      apiKey: secret,
      hostToolCallbacks: {
        generateTts: async () => ({
          bytesBase64: wavBuf.toString("base64"),
          mediaType: "audio/wav",
          sampleRate: 24000,
          durationSec: 0.1,
          provider: "google",
          model: "gemini-3.1-flash-tts-preview",
          voice: "Leda",
          costUsd: 0,
        }),
      },
      retrySettings: { enabled: false },
    });

    faux.setResponses([
      fauxAssistantMessage([
        fauxThinking(`Analyzing attached reference sketch and checking secret ${secret} handling.`),
        fauxToolCall("pressmake_generate_tts", {
          text: "Ready, set, go!",
          outputPath: "assets/audio/start.wav",
        }),
      ]),
      fauxAssistantMessage([fauxText("Synthesized start countdown voiceover.")]),
    ]);

    const attachmentPng = makeSpriteWithSolidBackground(16, 16);
    const attUrl = `data:image/png;base64,${attachmentPng.toString("base64")}`;
    const events: RuntimeEvent[] = [];

    const res = await session.run(
      {
        attemptId: "att-pi-m5",
        command: makeCmd("cmd-pi-m5", "Add countdown voice"),
        workspaceDir,
        systemPrompt: "Press Make agent",
        userPrompt: "Add countdown voice based on attached art",
        userAttachments: [
          { id: "u1", name: "countdown-mockup.png", mediaType: "image/png", dataUrl: attUrl },
          { id: "u2", name: "palette.png", mediaType: "image/png", dataUrl: attUrl },
        ],
      },
      (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
    );

    expect(res.settled).toBe(true);
    // Verify the user message stored in Pi SessionManager contains BOTH image attachments + filename caption!
    const entries = session.getInternalSessionManager().getEntries();
    const userMsgEntry = entries.find(
      (e) => e.type === "message" && e.message.role === "user",
    );
    expect(userMsgEntry).toBeDefined();
    if (
      userMsgEntry &&
      userMsgEntry.type === "message" &&
      userMsgEntry.message.role === "user" &&
      Array.isArray(userMsgEntry.message.content)
    ) {
      const imageBlocks = userMsgEntry.message.content.filter((b) => b.type === "image");
      const textBlocks = userMsgEntry.message.content.filter((b) => b.type === "text");
      expect(imageBlocks).toHaveLength(2);
      const joinedText = textBlocks.map((b) => ("text" in b ? b.text : "")).join("\n");
      expect(joinedText).toContain("countdown-mockup.png");
      expect(joinedText).toContain("palette.png");
    } else {
      expect.unreachable("Expected multimodal user message with image blocks");
    }

    // Verify thinking_pulse has redacted thinkingSnippet <= 280 chars (none leak secret, final contains redacted marker)
    const pulses = events.filter((e) => e.type === "thinking_pulse");
    expect(pulses.length).toBeGreaterThan(0);
    for (const p of pulses) {
      expect(p.thinkingSnippet ?? "").not.toContain(secret);
      expect((p.thinkingSnippet ?? "").length).toBeLessThanOrEqual(280);
    }
    const lastPulse = pulses[pulses.length - 1]!;
    expect(lastPulse.thinkingSnippet).toContain("[REDACTED_SECRET]");

    // Verify tool_started target & tool_finished summary <= 200 chars
    const started = events.find((e) => e.type === "tool_started");
    expect(started?.type === "tool_started" && started.target).toBe("assets/audio/start.wav");
    const finished = events.find((e) => e.type === "tool_finished");
    expect(finished?.type === "tool_finished" && finished.ok).toBe(true);
    expect(finished?.type === "tool_finished" && finished.summary).toContain("assets/audio/start.wav");
    expect((finished?.type === "tool_finished" ? finished.summary?.length ?? 0 : 0)).toBeLessThanOrEqual(200);
  });

  it("forwards userAttachments into CodexCodingSession and emits thinkingSnippet & tool summary", async () => {
    const capturePath = path.join(tempRoot, "codex-turn-input.json");
    const fakeCodex = path.join(tempRoot, "fake-codex-m5.mjs");
    await writeFile(
      fakeCodex,
      `
import readline from "node:readline";
import fs from "node:fs";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "fake-codex/0.172.0" } });
  if (msg.method === "config/read") return send({ id: msg.id, result: { config: {} } });
  if (msg.method === "thread/start") {
    const profile = msg.params.permissions;
    const fsPerm = msg.params.config.permissions[profile].filesystem;
    const writableRoots = Object.entries(fsPerm).filter(([, v]) => v === "write").map(([k]) => k);
    return send({
      id: msg.id,
      result: {
        thread: { id: "thr-m5" },
        activePermissionProfile: { id: profile },
        sandbox: { type: "workspaceWrite", writableRoots, networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      },
    });
  }
  if (msg.method === "turn/start") {
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(msg.params.input));
    send({ id: msg.id, result: { turn: { id: "turn-m5" } } });
    send({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId: "thr-m5", turnId: "turn-m5", delta: "Checking attached style reference and HUD spacing." },
    });
    send({
      method: "item/started",
      params: { threadId: "thr-m5", turnId: "turn-m5", item: { id: "cmd-1", type: "commandExecution", command: "ls src" } },
    });
    send({
      method: "item/completed",
      params: {
        threadId: "thr-m5",
        turnId: "turn-m5",
        item: { id: "cmd-1", type: "commandExecution", command: "ls src", status: "completed", aggregatedOutput: "main.ts config.json" },
      },
    });
    send({
      method: "item/agentMessage/delta",
      params: { threadId: "thr-m5", turnId: "turn-m5", delta: "Updated style based on reference." },
    });
    send({
      method: "turn/completed",
      params: { threadId: "thr-m5", turn: { id: "turn-m5", status: "completed" } },
    });
  }
});
`,
      "utf8",
    );

    const pngUrl = `data:image/png;base64,${makeSpriteWithSolidBackground(8, 8).toString("base64")}`;
    const events: RuntimeEvent[] = [];
    const session = new CodexCodingSession({
      sandboxBaseDir: path.join(tempRoot, "codex-sandbox"),
      spawnSpec: { command: process.execPath, args: [fakeCodex] },
    });

    const res = await session.run(
      {
        attemptId: "att-codex-m5",
        command: makeCmd("cmd-codex-m5", "Match reference palette"),
        workspaceDir,
        systemPrompt: "System",
        userPrompt: "Match reference palette",
        stageScreenshotDataUrl: pngUrl,
        userAttachments: [
          { id: "att-1", name: "style-ref.png", mediaType: "image/png", dataUrl: pngUrl },
        ],
      },
      (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
    );

    expect(res.settled).toBe(true);
    const inputItems = JSON.parse(await readFile(capturePath, "utf8")) as Array<Record<string, unknown>>;
    // 1 text item + 1 stageScreenshot + 1 userAttachment = 3 items
    expect(inputItems).toHaveLength(3);
    expect(String(inputItems[0]!.text)).toContain("style-ref.png");
    expect(inputItems[1]!.type).toBe("image");
    expect(inputItems[2]!.type).toBe("image");

    const think = events.find((e) => e.type === "thinking_pulse");
    expect(think?.type === "thinking_pulse" && think.thinkingSnippet).toContain("Checking attached style reference");
    const toolStart = events.find((e) => e.type === "tool_started");
    expect(toolStart?.type === "tool_started" && toolStart.target).toBe("ls src");
    const toolEnd = events.find((e) => e.type === "tool_finished");
    expect(toolEnd?.type === "tool_finished" && toolEnd.summary).toContain("main.ts config.json");
  });

  it("M7: exposes pressmake_check_pixel_art in Plan + Execute modes and supports fix_pixel_art in Execute mode only", async () => {
    expect(READ_ONLY_TOOLS.has("pressmake_check_pixel_art")).toBe(true);
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    await mkdir(path.join(workspaceDir, "assets"), { recursive: true });
    await writeFile(path.join(workspaceDir, "assets/hero.png"), makeSpriteWithSolidBackground(16, 16));

    const planSpecs = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "plan" });
    expect(planSpecs.map((s) => s.name)).toContain("pressmake_check_pixel_art");
    const execSpecs = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "execute" });
    expect(execSpecs.map((s) => s.name)).toContain("pressmake_check_pixel_art");

    // Read-only pixel-art check works in Plan mode!
    const planCheck = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan" },
      "pressmake_check_pixel_art",
      { path: "assets/hero.png", expectedWidth: 13, expectedHeight: 12, baselineRow: 0, outlineHex: "#000000", maxColors: 1 },
    );
    expect(planCheck.ok).toBe(true);
    expect(planCheck.details).toMatchObject({ width: 16, height: 16, passed: false });
    expect(planCheck.details?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "size", status: "fail", expected: "13×12" }),
      expect.objectContaining({ id: "baseline", status: "fail", expected: "0" }),
      expect.objectContaining({ id: "outline", status: "fail" }),
      expect.objectContaining({ id: "colors", status: "fail" }),
    ]));

    // fix_pixel_art is blocked in Plan mode and succeeds in Execute mode!
    const blockedFix = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan" },
      "pressmake_image_process",
      { op: "fix_pixel_art", inputPath: "assets/hero.png", targetWidth: 8, targetHeight: 8 },
    );
    expect(blockedFix.ok).toBe(false);
    expect(blockedFix.text).toContain("blocked in Plan Mode");

    const fixed = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute" },
      "pressmake_image_process",
      {
        op: "fix_pixel_art",
        inputPath: "assets/hero.png",
        outputPath: "assets/hero-fixed.png",
        targetWidth: 8,
        targetHeight: 8,
        preserveScale: false,
      },
    );
    expect(fixed.ok).toBe(true);
    expect(fixed.details).toMatchObject({ outputPath: "assets/hero-fixed.png", width: 8, height: 8 });
  });

  it("Wave1: pressmake_image_process exposes normalize_frames / make_tileable / derive_pbr / despill bg_remove (Execute only)", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const execCtx = { workspaceDir, ops, mode: "execute" as const };
    const spec = buildCodexDynamicToolSpecs(execCtx).find((s) => s.name === "pressmake_image_process");
    const schema = spec?.inputSchema as { properties: Record<string, { enum?: string[] }> } | undefined;
    expect(schema?.properties.op?.enum).toEqual(expect.arrayContaining(["normalize_frames", "make_tileable", "derive_pbr"]));
    for (const key of ["despill", "removeInteriorHoles", "anchor", "blendFraction", "normalOutputPath", "roughnessOutputPath"]) {
      expect(schema?.properties).toHaveProperty(key);
    }
    expect(schema?.properties.anchor?.enum).toEqual(["bottom-center", "center"]);

    // Sprite sheet: 4 cells of 16x16 whose 4x6 subject drifts horizontally and vertically.
    const sheet = new Uint8Array(64 * 16 * 4);
    for (let i = 0; i < 4; i++) {
      const left = i * 16 + 2 + i * 3;
      const top = 4 + (i % 2) * 3;
      for (let y = top; y < top + 6; y++) {
        for (let x = left; x < left + 4; x++) sheet.set([200, 80, 40, 255], (y * 64 + x) * 4);
      }
    }
    await ops.writeBytes("assets/run.png", encodePngRgba({ width: 64, height: 16, rgba: sheet }));
    const blocked = await executeUnifiedHostTool(
      { ...execCtx, mode: "plan" as const }, "pressmake_image_process",
      { op: "normalize_frames", inputPath: "assets/run.png", cols: 4 },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.text).toContain("blocked in Plan Mode");

    const normalized = await executeUnifiedHostTool(execCtx, "pressmake_image_process", {
      op: "normalize_frames", inputPath: "assets/run.png", outputPath: "assets/run_norm.png", cols: 4, rows: 1,
    });
    expect(normalized.ok).toBe(true);
    expect(normalized.details).toMatchObject({
      frameCount: 4, frameWidth: 6, frameHeight: 8, maxAnchorDriftAfterPx: 0, anchor: "bottom-center",
    });
    expect(Number(normalized.details?.maxAnchorDriftBeforePx)).toBeGreaterThan(9);
    expect(decodePngRgba(await readFile(path.join(workspaceDir, "assets/run_norm.png"))).width).toBe(24);

    const tex = new Uint8Array(32 * 32 * 4);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) tex.set([x * 8, 90, y * 8, 255], (y * 32 + x) * 4);
    await ops.writeBytes("assets/ground.png", encodePngRgba({ width: 32, height: 32, rgba: tex }));
    const tiled = await executeUnifiedHostTool(execCtx, "pressmake_image_process", {
      op: "make_tileable", inputPath: "assets/ground.png", outputPath: "assets/ground_tile.png",
    });
    expect(tiled.ok).toBe(true);
    expect(tiled.details).toMatchObject({ blendFraction: 0.15, width: 32, height: 32 });
    expect(Number(tiled.details?.seamErrorAfter)).toBeLessThan(Number(tiled.details?.seamErrorBefore) / 5);

    const pbr = await executeUnifiedHostTool(execCtx, "pressmake_image_process", {
      op: "derive_pbr", inputPath: "assets/ground_tile.png",
      normalOutputPath: "assets/ground_n.png", roughnessOutputPath: "assets/ground_r.png", normalConvention: "directx",
    });
    expect(pbr.ok).toBe(true);
    expect(pbr.details).toMatchObject({
      normalOutputPath: "assets/ground_n.png", roughnessOutputPath: "assets/ground_r.png", normalConvention: "directx",
    });
    for (const rel of ["assets/ground_n.png", "assets/ground_r.png"]) {
      const map = decodePngRgba(await readFile(path.join(workspaceDir, rel)));
      expect([map.width, map.height]).toEqual([32, 32]);
    }

    await writeFile(path.join(workspaceDir, "assets/hero.png"), makeSpriteWithSolidBackground(16, 16));
    const cut = await executeUnifiedHostTool(execCtx, "pressmake_image_process", {
      op: "bg_remove", inputPath: "assets/hero.png", outputPath: "assets/hero_cut.png", despill: true, removeInteriorHoles: true,
    });
    expect(cut.ok).toBe(true);
    expect(cut.details).toMatchObject({ despill: true, removeInteriorHoles: true });
    const cutPng = decodePngRgba(await readFile(path.join(workspaceDir, "assets/hero_cut.png")));
    expect(cutPng.rgba[3]).toBe(0);
    expect(cutPng.rgba[(8 * 16 + 8) * 4 + 3]).toBe(255);

    const badArgs = await executeUnifiedHostTool(execCtx, "pressmake_image_process", {
      op: "make_tileable", inputPath: "assets/ground.png", blendFraction: "lots",
    });
    expect(badArgs.ok).toBe(false);
    expect(badArgs.text).toContain("blendFraction");
  });

  it("reconciles image-process slot hashes and dimensions using the file that was actually replaced", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const ctx = { workspaceDir, ops, mode: "execute" as const };
    const adoptedPath = "assets/hero.png";
    const alias = adoptedPath.toUpperCase();
    const png = makeSpriteWithSolidBackground();
    const slot = {
      slotId: "hero", kind: "sprite", label: "Hero", adoptedPath, adoptedHash: sha256Hex(png),
      expectedWidth: 16, expectedHeight: 16, provenance: { source: "procedural", license: "MIT" },
    };
    await ops.writeBytes(adoptedPath, png);
    await ops.writeText("src/assets.manifest.json", JSON.stringify({ schemaVersion: 1, slots: [slot] }));
    const caseInsensitive = await ops.statFile(alias).then(
      () => true,
      (err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return false; throw err; },
    );
    const resize = async (outputPath: string) => executeUnifiedHostTool(ctx, "pressmake_image_process", {
      op: "resize", inputPath: adoptedPath, outputPath, width: 8, height: 10, interpolation: "nearest",
    });
    await expect(resize(alias)).resolves.toMatchObject({ ok: true });
    if (!caseInsensitive) {
      expect(JSON.parse(await ops.readText("src/assets.manifest.json")).slots).toEqual([slot]);
      expect(await ops.readBytes(adoptedPath)).toEqual(png);
      await expect(resize(adoptedPath)).resolves.toMatchObject({ ok: true });
    }
    const resized = await ops.readBytes(adoptedPath);
    expect(decodePngRgba(resized)).toMatchObject({ width: 8, height: 10 });
    expect(JSON.parse(await ops.readText("src/assets.manifest.json")).slots).toEqual([
      expect.objectContaining({
        ...slot, adoptedHash: sha256Hex(resized), expectedWidth: 8, expectedHeight: 10,
      }),
    ]);
    await expect(resize("dist/hero.png")).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/tracked source/) });
  });

  it("M11: exposes pressmake_generate_3d_prop ONLY in execute mode, writes valid .glb, and blocks plan mode & non-.glb paths", async () => {
    expect(READ_ONLY_TOOLS.has("pressmake_generate_3d_prop")).toBe(false);
    const ops = createRestrictedWorkspaceOps(workspaceDir);

    expect(buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "execute" }).map((s) => s.name)).toContain(
      "pressmake_generate_3d_prop",
    );
    expect(buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "plan" }).map((s) => s.name)).not.toContain(
      "pressmake_generate_3d_prop",
    );

    const blocked = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan" },
      "pressmake_generate_3d_prop",
      { preset: "tower", outputPath: "assets/models/tower.glb" },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.text).toContain("blocked in Plan Mode");

    const badExt = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute" },
      "pressmake_generate_3d_prop",
      { preset: "tower", outputPath: "assets/models/tower.png" },
    );
    expect(badExt.ok).toBe(false);

    const ok = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute" },
      "pressmake_generate_3d_prop",
      { preset: "tower", outputPath: "assets/models/tower.glb", primaryHex: "#64748B", accentHex: "#FBBF24", scale: 1.3 },
    );
    expect(ok.ok).toBe(true);
    expect(ok.details).toMatchObject({
      outputPath: "assets/models/tower.glb",
      preset: "tower",
    });

    const inspected = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan" },
      "pressmake_inspect_glb",
      { path: "assets/models/tower.glb" },
    );
    expect(inspected.ok).toBe(true);
    expect(inspected.details).toMatchObject({ valid: true, selfContained: true });
  });

  it("keeps both model slot hashes after concurrent GLB generation and serializes writes to the same slot", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const manifestPath = "src/assets.manifest.json";
    const heroPath = "assets/models/hero.glb";
    const gemPath = "assets/models/gem.glb";
    const original = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    await ops.writeBytes(heroPath, original);
    await ops.writeBytes(gemPath, original);
    await ops.writeText(manifestPath, JSON.stringify({
      schemaVersion: 1, slots: [modelSlot("hero", heroPath, original), modelSlot("gem", gemPath, original)],
    }));

    // Make a split readText/writeText implementation observe the same old
    // manifest from both tasks. The atomic updater uses the real file lock.
    let releaseReads!: () => void;
    const bothReads = new Promise<void>((resolve) => { releaseReads = resolve; });
    let readers = 0;
    const racingOps = {
      ...ops,
      async readText(relPath: string) {
        const raw = await ops.readText(relPath);
        if (relPath === manifestPath) {
          if (++readers === 2) releaseReads();
          await bothReads;
        }
        return raw;
      },
    };
    const generate = (outputPath: string, preset: "coin" | "tree" | "crystal") =>
      executeUnifiedHostTool({ workspaceDir, ops: racingOps, mode: "execute" }, "pressmake_generate_3d_prop", { outputPath, preset });
    const results = await Promise.all([generate(heroPath, "tree"), generate(gemPath, "crystal")]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    const readSlots = async () => AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath))).slots;
    for (const slot of await readSlots()) {
      expect(slot.adoptedHash).toBe(sha256Hex(await ops.readBytes(slot.adoptedPath)));
      expect(slot.adoptedHash).not.toBe(sha256Hex(original));
    }
    const sameSlot = await Promise.all([generate(heroPath, "coin"), generate(heroPath, "crystal")]);
    expect(sameSlot.map((result) => result.ok)).toEqual([true, true]);
    const hero = (await readSlots()).find((slot) => slot.slotId === "hero")!;
    const finalHash = sha256Hex(await ops.readBytes(heroPath));
    const finalPreset = (["coin", "crystal"] as const).find((preset) =>
      sha256Hex(generateProceduralGlbBuffer({ preset }).glbBuffer) === finalHash);
    expect(finalPreset).toBeDefined();
    expect(hero.adoptedHash).toBe(finalHash);
    expect(hero.provenance.prompt).toContain(`preset:${finalPreset}`);
  });

  it("generates standalone GLBs concurrently into a new output directory without a manifest", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const files = ["assets/models/coin.glb", "assets/models/tree.glb"];
    const calls = await Promise.all(files.map((outputPath) => executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute" }, "pressmake_generate_3d_prop", { preset: "coin", outputPath },
    )));
    expect(calls.map((result) => result.ok)).toEqual([true, true]);
    expect(await ops.listFiles()).toEqual(files);
  });

  it("reconciles a case alias by file identity and hashes bytes read back from disk", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const manifestPath = "src/assets.manifest.json";
    const adoptedPath = "assets/models/hero.glb";
    const alias = "assets/models/HERO.glb";
    const original = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const onDisk = generateProceduralGlbBuffer({ preset: "tree" }).glbBuffer;
    const slot = modelSlot("hero", adoptedPath, original);
    await ops.writeBytes(adoptedPath, original);
    await ops.writeText(manifestPath, JSON.stringify({ schemaVersion: 1, slots: [slot] }));
    const caseInsensitive = await ops.statFile(alias).then(
      () => true,
      (err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return false; throw err; },
    );
    const diskOps = { ...ops, writeBytes: (rel: string) => ops.writeBytes(rel, onDisk) };
    const generate = (outputPath: string) => executeUnifiedHostTool(
      { workspaceDir, ops: diskOps, mode: "execute" }, "pressmake_generate_3d_prop", { preset: "coin", outputPath },
    );
    const readSlot = async () => AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath))).slots[0];
    await expect(generate(alias)).resolves.toMatchObject({ ok: true });
    if (!caseInsensitive) {
      expect(await readSlot()).toEqual(slot);
      expect(await ops.readBytes(adoptedPath)).toEqual(original);
      await expect(generate(adoptedPath)).resolves.toMatchObject({ ok: true });
    }
    expect(await readSlot()).toMatchObject({ adoptedPath, adoptedHash: sha256Hex(onDisk) });
    expect(await ops.readBytes(adoptedPath)).toEqual(onDisk);
  });

  it("surfaces manifest parse and publication errors, including ENOENT after a manifest was read", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const manifestPath = "src/assets.manifest.json";
    const outputPath = "assets/models/hero.glb";
    const generate = (workspaceOps = ops) => executeUnifiedHostTool(
      { workspaceDir, ops: workspaceOps, mode: "execute" }, "pressmake_generate_3d_prop", { preset: "crate", outputPath },
    );
    await ops.writeText(manifestPath, "{invalid");
    await expect(generate()).resolves.toMatchObject({
      ok: false, text: expect.stringContaining("Could not reconcile src/assets.manifest.json"),
    });
    await expect(ops.statFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });

    const original = generateProceduralGlbBuffer({ preset: "coin" }).glbBuffer;
    await ops.writeBytes(outputPath, original);
    await ops.writeText(manifestPath, JSON.stringify({ schemaVersion: 1, slots: [modelSlot("hero", outputPath, original)] }));
    const brokenOps: RestrictedWorkspaceOps = {
      ...ops,
      updateJsonFile: (rel, transform) => ops.updateJsonFile(rel, async (parsed) => {
        await transform(parsed);
        throw Object.assign(new Error("manifest publication lost its destination"), { code: "ENOENT" });
      }),
    };
    await expect(generate(brokenOps)).resolves.toMatchObject({
      ok: false, text: expect.stringContaining("manifest publication lost its destination"),
    });
  });

  it("filters Codex userMessage/dynamicToolCall noise, strips zsh -lc wrapper, and separates commentary from final_answer", async () => {
    const fakeCodex = path.join(tempRoot, "fake-codex-timeline-hygiene.mjs");
    await writeFile(
      fakeCodex,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadId = "thr-hygiene";
let turnId = "turn-hygiene";
let waitingDyn = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "fake-codex/0.172.0" } });
  if (msg.method === "config/read") return send({ id: msg.id, result: { config: {} } });
  if (msg.method === "thread/start") {
    const profile = msg.params.permissions;
    const fsPerm = msg.params.config.permissions[profile].filesystem;
    const writableRoots = Object.entries(fsPerm).filter(([, v]) => v === "write").map(([k]) => k);
    return send({
      id: msg.id,
      result: {
        thread: { id: threadId },
        activePermissionProfile: { id: profile },
        sandbox: { type: "workspaceWrite", writableRoots, networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      },
    });
  }
  if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "item/started", params: { threadId, turnId, item: { id: "um-1", type: "userMessage" } } });
    send({ method: "item/completed", params: { threadId, turnId, item: { id: "um-1", type: "userMessage", status: "completed" } } });
    send({ method: "item/started", params: { threadId, turnId, item: { id: "msg-1", type: "agentMessage", phase: "commentary" } } });
    send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "msg-1", delta: "Inspecting project first." } });
    send({ method: "item/completed", params: { threadId, turnId, item: { id: "msg-1", type: "agentMessage", phase: "commentary", text: "Inspecting project first." } } });
    send({ method: "item/started", params: { threadId, turnId, item: { id: "dyn-call-1", type: "dynamicToolCall", tool: "pressmake_get_stage_context" } } });
    waitingDyn = true;
    send({ id: 77, method: "item/tool/call", params: { threadId, turnId, callId: "dyn-call-1", tool: "pressmake_get_stage_context", arguments: {} } });
    return;
  }
  if (waitingDyn && msg.id === 77) {
    waitingDyn = false;
    send({ method: "item/completed", params: { threadId, turnId, item: { id: "dyn-call-1", type: "dynamicToolCall", status: "completed" } } });
    send({
      method: "item/started",
      params: { threadId, turnId, item: { id: "cmd-zsh", type: "commandExecution", command: "/bin/zsh -lc 'cat scripts/main.gd'" } },
    });
    send({
      method: "item/completed",
      params: { threadId, turnId, item: { id: "cmd-zsh", type: "commandExecution", command: "/bin/zsh -lc 'cat scripts/main.gd'", status: "completed", aggregatedOutput: "extends Node3D" } },
    });
    send({ method: "item/started", params: { threadId, turnId, item: { id: "msg-2", type: "agentMessage", phase: "final_answer" } } });
    send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "msg-2", delta: "Built the clean final answer." } });
    send({ method: "item/completed", params: { threadId, turnId, item: { id: "msg-2", type: "agentMessage", phase: "final_answer", text: "Built the clean final answer." } } });
    send({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } } });
  }
});
`,
      "utf8",
    );

    const events: RuntimeEvent[] = [];
    const session = new CodexCodingSession({
      sandboxBaseDir: path.join(tempRoot, "codex-hygiene-sandbox"),
      spawnSpec: { command: process.execPath, args: [fakeCodex] },
    });

    const res = await session.run(
      {
        attemptId: "att-codex-hygiene",
        command: makeCmd("cmd-codex-hygiene", "Check timeline hygiene"),
        workspaceDir,
        systemPrompt: "System",
        userPrompt: "Check timeline hygiene",
      },
      (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
    );

    expect(res.settled).toBe(true);
    const starts = events.filter((e): e is Extract<RuntimeEvent, { type: "tool_started" }> => e.type === "tool_started");
    const ends = events.filter((e): e is Extract<RuntimeEvent, { type: "tool_finished" }> => e.type === "tool_finished");
    expect(starts.map((e) => e.toolName)).toEqual(["pressmake_get_stage_context", "commandExecution"]);
    expect(ends.map((e) => e.toolName)).toEqual(["pressmake_get_stage_context", "commandExecution"]);
    expect(ends[0]?.summary).not.toBe("completed");
    expect(starts[1]?.target).toBe("cat scripts/main.gd");

    const streamed = events
      .filter((e): e is Extract<RuntimeEvent, { type: "assistant_delta" }> => e.type === "assistant_delta")
      .map((e) => e.text)
      .join("");
    expect(streamed).toBe("Inspecting project first.\n\nBuilt the clean final answer.");
    expect(res.finalText).toBe("Built the clean final answer.");
  });

  it("exposes pressmake_list_art_kit in Plan Mode and blocks/allows pressmake_materialize_art_kit by mode", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const planList = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan" },
      "pressmake_list_art_kit",
      {},
    );
    expect(planList.ok).toBe(true);
    expect(planList.text).toContain("hdri/golden-coast.hdr");

    const planBlocked = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan" },
      "pressmake_materialize_art_kit",
      { assetIds: ["hdri/golden-coast"] },
    );
    expect(planBlocked.ok).toBe(false);
    expect(planBlocked.text).toContain("blocked in Plan Mode");

    const execCopy = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute" },
      "pressmake_materialize_art_kit",
      { assetIds: ["hdri/golden-coast"] },
    );
    expect(execCopy.ok, execCopy.text).toBe(true);
    const copiedBytes = await readFile(path.join(workspaceDir, "assets/art-kit/hdri/golden-coast.hdr"));
    expect(copiedBytes.byteLength).toBeGreaterThan(10_000);
  });

  it("honors maxGameTriangles on process_3d_actor, rejects conflicting limits, and rejects unknown pressmake_asset parameters", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const ctx = { workspaceDir, ops, mode: "execute" as const };
    const { DEFAULT_OPERATION_REGISTRY } = await import("./index.js");

    // 1. Schema documents both maxTriangles and maxGameTriangles as aliases
    const procSpec = DEFAULT_OPERATION_REGISTRY.get("asset.process_3d_actor")!;
    expect(procSpec.inputSchema.properties.maxTriangles).toBeDefined();
    expect(procSpec.inputSchema.properties.maxGameTriangles).toBeDefined();

    // 2. Passing maxGameTriangles genuinely enforces the triangle budget (not silently dropped!)
    const bigMesh = generateProceduralGlbBuffer({ preset: "spaceship" }).glbBuffer;
    await writeFile(path.join(workspaceDir, "spaceship.glb"), bigMesh);
    // In-place simplification triggers separate output path error ONLY when maxGameTriangles is honored and < triangleCount!
    // Use a 256-tri GLB or verify against maxGameTriangles=100 vs crate (12 tris) -> spaceship/tower/tree check:
    const treeGlb = generateProceduralGlbBuffer({ preset: "tree" }).glbBuffer;
    const { inspectGlbBuffer } = await import("@pressmake/core");
    const treeReport = inspectGlbBuffer(treeGlb);
    // Build a >100-triangle GLB using generateProceduralGlbBuffer or minimal multi-tri buffer so maxGameTriangles=100 triggers reduction!
    const denseGlb = (() => {
      const tris = 140;
      const verts = tris * 3;
      const pos = new Float32Array(verts * 3);
      for (let t = 0; t < tris; t++) {
        const x = (t % 10) * 0.1;
        const z = Math.floor(t / 10) * 0.1;
        pos.set([x, 0, z, x + 0.08, 0, z, x, 1, z + 0.08], t * 9);
      }
      const bin = Buffer.from(pos.buffer);
      const doc = {
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        accessors: [{ bufferView: 0, componentType: 5126, count: verts, type: "VEC3", min: [0, 0, 0], max: [1, 1, 2] }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.byteLength, target: 34962 }],
        buffers: [{ byteLength: bin.byteLength }],
      };
      const json = Buffer.from(JSON.stringify(doc));
      const pad = Buffer.alloc((4 - (json.length % 4)) % 4, 32);
      const binPad = Buffer.alloc((4 - (bin.length % 4)) % 4, 0);
      const header = Buffer.alloc(12);
      header.writeUInt32LE(0x46546c67, 0);
      header.writeUInt32LE(2, 4);
      header.writeUInt32LE(12 + 8 + json.length + pad.length + 8 + bin.length + binPad.length, 8);
      const jh = Buffer.alloc(8);
      jh.writeUInt32LE(json.length + pad.length, 0);
      jh.writeUInt32LE(0x4e4f534a, 4);
      const bh = Buffer.alloc(8);
      bh.writeUInt32LE(bin.length + binPad.length, 0);
      bh.writeUInt32LE(0x004e4942, 4);
      return Buffer.concat([header, jh, json, pad, bh, bin, binPad]);
    })();
    expect(inspectGlbBuffer(denseGlb).triangleCount).toBe(140);
    await writeFile(path.join(workspaceDir, "dense.glb"), denseGlb);

    // Passing maxGameTriangles=100 in-place MUST trigger the triangle-reduction separate-output-path check!
    const enforced = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "process_3d_actor",
      inputPath: "dense.glb",
      role: "environment_prop",
      maxGameTriangles: 100,
    });
    expect(enforced.ok).toBe(false);
    expect(enforced.text).toMatch(/Triangle reduction requires a separate output path/i);

    // 3. Passing conflicting maxTriangles and maxGameTriangles MUST fail explicitly
    const conflict = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "process_3d_actor",
      inputPath: "dense.glb",
      outputPath: "assets/out.glb",
      maxTriangles: 1000,
      maxGameTriangles: 2000,
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.text).toMatch(/Conflicting triangle limits/i);

    for (const [tool, args] of [
      ["pressmake_asset", { action: "process_3d_actor", maxGameTriangles: 300, maxTriangles: 300 }],
      ["pressmake_process_3d_actor", { maxGameTriangles: 300 }],
      ["pressmake_process_3d_actor", { maxTriangles: 300 }],
    ] as const) {
      expect(await executeUnifiedHostTool(ctx, tool, {
        ...args, inputPath: "dense.glb", role: "environment_prop",
      })).toMatchObject({ ok: true });
    }

    // 4. Passing unknown/unconsumed keys on pressmake_asset sub-actions MUST NOT be silently dropped
    const unknownKey = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "process_3d_actor",
      inputPath: "dense.glb",
      targetPolycount: 5000,
      decimateRatio: 0.5,
    });
    expect(unknownKey.ok).toBe(false);
    expect(unknownKey.text).toContain("Unsupported parameter(s)");
    expect(unknownKey.text).toContain("<unknown field>");
    expect(unknownKey.text).toContain("Allowed parameters:");
    expect(unknownKey.text).not.toContain("targetPolycount");
    expect(unknownKey.text).not.toContain("decimateRatio");
    expect(treeReport.valid).toBe(true);
  });
});
