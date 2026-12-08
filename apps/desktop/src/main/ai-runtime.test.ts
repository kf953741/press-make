import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcpCodingSession,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  PiCodingSession,
  buildCodexDynamicToolSpecs,
  encodePngRgba,
  wrapPcm16LeToWav,
  type AcpCodingSessionOptions,
  type ClaudeCodeCodingSessionOptions,
  type CodexCodingSessionOptions,
  type PiCodingSessionOptions,
} from "@pressmake/agent";
import { ExternalCliSnapshotSchema, type RuntimeEvent } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";

const probeCodexStatusMock = vi.hoisted(() => vi.fn());
const probeClaudeCodeStatusMock = vi.hoisted(() => vi.fn());
const probeAcpAgentStatusMock = vi.hoisted(() => vi.fn());
const generateImageWithCodexMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir() },
}));

vi.mock("@pressmake/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pressmake/agent")>();
  return {
    ...actual,
    probeCodexStatus: probeCodexStatusMock,
    probeClaudeCodeStatus: probeClaudeCodeStatusMock,
    probeAcpAgentStatus: probeAcpAgentStatusMock,
    generateImageWithCodex: generateImageWithCodexMock,
  };
});

import {
  DesktopAiRuntime,
  detectManagedCloudGateway,
  resolveDesktopToolSurface,
} from "./ai-runtime.js";
import { DesktopGodotService } from "./godot-service.js";

function makeTinyPng(): Buffer {
  return encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(200),
  });
}

describe("DesktopAiRuntime — multi-provider BYOK profiles, Gemini image/TTS routing & Claude Code dispatch", () => {
  let tempDir: string;
  let settingsFilePath: string;
  let secretStore: InMemorySecretStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-ai-runtime-test-"));
    settingsFilePath = path.join(tempDir, "ai-settings.json");
    secretStore = new InMemorySecretStore();
    probeCodexStatusMock.mockReset();
    probeClaudeCodeStatusMock.mockReset();
    probeAcpAgentStatusMock.mockReset();
    generateImageWithCodexMock.mockReset();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it.each(["codex-cli", "claude-code", "acp-cli"] as const)("preserves %s when updating or clearing instructions with a partial save", async (activeEngine) => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      await runtime.saveSettings({ activeEngine, customInstructions: "original" });
      await expect(runtime.saveSettings({ customInstructions: "  Use crisp pixel art  " })).resolves.toMatchObject({
        activeEngine, customInstructions: "Use crisp pixel art",
      });
      const cleared = await runtime.saveSettings({ customInstructions: "" });
      expect(cleared.activeEngine).toBe(activeEngine);
      expect(cleared.customInstructions).toBeUndefined();
      await expect(runtime.saveSettings({ activeEngine: "pi-byok" })).resolves.toMatchObject({ activeEngine: "pi-byok" });
    } finally {
      await runtime.disposeAll();
    }
  });

  it("preserves independent BYOK providerProfiles across preset switches, reloads, and other-tab saves without wiping keys", async () => {
    await secretStore.setSecret("openai", "sk-openai-key-111111111111");
    await secretStore.setSecret("google", "AIzaSyGoogleKey2222222222222222");
    await secretStore.setSecret("custom-openai", "sk-custom-key-333333333333");

    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });

    // 1. Save OpenAI profile
    const s1 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: {
        presetId: "openai",
        modelId: "gpt-6.2-sol",
        thinkingLevel: "high",
      },
    });
    expect(s1.byok.providerProfiles?.openai).toEqual({
      modelId: "gpt-6.2-sol",
      apiProtocol: "openai-responses",
      thinkingLevel: "high",
    });

    // 2. Switch to Google Gemini (without passing providerProfiles in payload)
    const s2 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: {
        presetId: "google",
        modelId: "gemini-4-hydrogen",
        thinkingLevel: "medium",
      },
    });
    expect(s2.byok.presetId).toBe("google");
    expect(s2.byok.providerProfiles?.openai).toEqual({
      modelId: "gpt-6.2-sol",
      apiProtocol: "openai-responses",
      thinkingLevel: "high",
    });
    expect(s2.byok.providerProfiles?.google).toEqual({
      modelId: "gemini-4-hydrogen",
      apiProtocol: "google-generative-ai",
      thinkingLevel: "medium",
    });

    // 3. Switch to custom-openai with custom baseUrl
    const s3 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: {
        presetId: "custom-openai",
        modelId: "qwen-max",
        baseUrl: "https://custom.example.com/v1",
        apiProtocol: "openai-completions",
      },
    });
    expect(s3.byok.providerProfiles?.["custom-openai"]).toEqual({
      modelId: "qwen-max",
      baseUrl: "https://custom.example.com/v1",
      apiProtocol: "openai-completions",
    });
    expect(s3.byok.providerProfiles?.openai?.modelId).toBe("gpt-6.2-sol");
    expect(s3.byok.providerProfiles?.google?.modelId).toBe("gemini-4-hydrogen");

    // 4. Updating Claude Code / Media tab does NOT wipe BYOK profiles
    const s4 = await runtime.saveSettings({
      activeEngine: "claude-code",
      claudeCode: { enabled: true, modelId: "opus", effort: "high", permissionMode: "acceptEdits" },
      media: { imageProvider: "gemini", geminiImageModel: "gemini-2.5-flash-image", geminiTtsModel: "gemini-3.1-flash-tts-preview", geminiTtsVoice: "Leda" },
    });
    expect(s4.byok.providerProfiles?.openai?.modelId).toBe("gpt-6.2-sol");
    expect(s4.byok.providerProfiles?.google?.modelId).toBe("gemini-4-hydrogen");
    expect(s4.byok.providerProfiles?.["custom-openai"]?.baseUrl).toBe("https://custom.example.com/v1");

    // 5. Switching back to openai without specifying modelId restores saved openai profile!
    const s5 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: { presetId: "openai" },
    });
    expect(s5.byok.modelId).toBe("gpt-6.2-sol");
    expect(s5.byok.thinkingLevel).toBe("high");
    expect(s5.byok.baseUrl).toBeUndefined();

    // 6. Fresh DesktopAiRuntime instance reloads all independent profiles & keys remain intact
    const reloaded = new DesktopAiRuntime(secretStore, { settingsFilePath });
    const loaded = await reloaded.getSettings();
    expect(loaded.byok.providerProfiles?.openai?.modelId).toBe("gpt-6.2-sol");
    expect(loaded.byok.providerProfiles?.google?.modelId).toBe("gemini-4-hydrogen");
    expect(loaded.byok.providerProfiles?.["custom-openai"]?.baseUrl).toBe("https://custom.example.com/v1");
    expect(await secretStore.listConfiguredProviders()).toEqual(["custom-openai", "google", "openai"]);

    await runtime.disposeAll();
    await reloaded.disposeAll();
  });

  it("routes generateImage across auto/gemini/codex, routes generateTts via Gemini, and redacts all keys", async () => {
    const png = makeTinyPng();
    const pcm = Buffer.alloc(24000); // 0.5s at 24kHz
    const googleSecret = "AIzaSyDesktopMediaKey1234567890ABCD";

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        generationConfig?: { responseModalities?: string[] };
      };
      if (body.generationConfig?.responseModalities?.includes("IMAGE")) {
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("tts")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(`Unexpected URL ${url}`, { status: 400 });
    });

    generateImageWithCodexMock.mockResolvedValue({ bytes: png, mediaType: "image/png" });
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl: fetchMock });

    // No keys & Codex disabled -> unavailable
    expect(await runtime.getMediaCapabilities()).toMatchObject({
      imageAvailable: false,
      activeImageProvider: "none",
      geminiImageReady: false,
      codexImageReady: false,
      geminiTtsReady: false,
    });
    await expect(runtime.generateImage({ prompt: "sword" }, new AbortController().signal)).rejects.toThrow();
    await expect(runtime.generateTts({ text: "hello" }, new AbortController().signal)).rejects.toThrow();

    // Enable Codex only -> auto falls back to Codex
    await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true, imageGenerationEnabled: true } });
    expect((await runtime.getMediaCapabilities()).activeImageProvider).toBe("codex");
    const codexImg = await runtime.generateImage({ prompt: "shield" }, new AbortController().signal);
    expect(codexImg.provider).toBe("codex-cli");
    expect(generateImageWithCodexMock).toHaveBeenCalledTimes(1);

    // Save Google key -> auto prefers Gemini for image + enables Gemini TTS!
    await secretStore.setSecret("google", googleSecret);
    expect(await runtime.getMediaCapabilities()).toMatchObject({
      imageAvailable: true,
      activeImageProvider: "gemini",
      geminiImageReady: true,
      codexImageReady: true,
      geminiTtsReady: true,
    });
    const geminiImg = await runtime.generateImage({ prompt: "lantern", aspectRatio: "16:9" }, new AbortController().signal);
    expect(geminiImg.provider).toBe("google");
    expect(geminiImg.model).toBe("nano-banana-2.1");
    expect(geminiImg.mediaType).toBe("image/png");

    // Explicit media.imageProvider="codex" routes to Codex even when Google key is saved
    await runtime.saveSettings({
      media: {
        imageProvider: "codex",
        geminiImageModel: "gemini-2.5-flash-image",
        geminiTtsModel: "gemini-3.1-flash-tts-preview",
        geminiTtsVoice: "Leda",
      },
    });
    expect((await runtime.getMediaCapabilities()).activeImageProvider).toBe("codex");
    const forcedCodex = await runtime.generateImage({ prompt: "potion" }, new AbortController().signal);
    expect(forcedCodex.provider).toBe("codex-cli");

    // Explicit media.imageProvider="gemini" requires Google key
    await runtime.saveSettings({
      media: {
        imageProvider: "gemini",
        geminiImageModel: "gemini-2.5-flash-image",
        geminiTtsModel: "gemini-3.1-flash-tts-preview",
        geminiTtsVoice: "Leda",
      },
    });
    const ttsRes = await runtime.generateTts({ text: "Level complete!" }, new AbortController().signal);
    expect(ttsRes.mediaType).toBe("audio/wav");
    expect(ttsRes.voice).toBe("Leda");
    expect(ttsRes.sampleRate).toBe(24000);
    expect(ttsRes.durationSec).toBeCloseTo(0.5, 6);

    // Verify redaction on upstream failure containing stored secret
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: `Denied key ${googleSecret}` } }), { status: 403 }),
    );
    try {
      await runtime.generateTts({ text: "fail me" }, new AbortController().signal);
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(googleSecret);
      expect(msg).toBe("Gemini TTS failed (HTTP 403)");
    }

    // Delete Google key -> explicit providerId="google" rejects cleanly even while Codex is enabled,
    // and auto gracefully falls back to Codex until Codex is also disabled!
    await secretStore.deleteSecret("google");
    await expect(
      runtime.generateImage({ prompt: "star", providerId: "google" }, new AbortController().signal),
    ).rejects.toThrow(/尚未连接|设置 → 服务商/);
    const fallbackCodex = await runtime.generateImage({ prompt: "star" }, new AbortController().signal);
    expect(fallbackCodex.provider).toBe("codex-cli");
    await runtime.saveSettings({ codex: { enabled: false, imageGenerationEnabled: false } });
    await expect(runtime.generateImage({ prompt: "star" }, new AbortController().signal)).rejects.toThrow(
      /设置 → 服务商/,
    );

    await runtime.disposeAll();
  });

  it("routes multi-provider image/speech (OpenAI, OpenRouter, keyless localhost custom), per-request overrides, and custom LLM providers", async () => {
    const png = makeTinyPng();
    const wav = wrapPcm16LeToWav(Buffer.alloc(24000), 24000, 1);
    const mp3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xfb, 0x90, 0x00]),
      Buffer.alloc(4096, 0x55),
    ]);
    const openAiSecret = "sk-openai-multi-secret-1234567890";
    const openRouterSecret = "sk-or-v1-multi-secret-9876543210";

    const seenCalls: Array<{ url: string; auth: string | null; body?: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      seenCalls.push({ url, auth, ...(body ? { body } : {}) });

      if (url.endsWith("/images/generations")) {
        return new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), { status: 200 });
      }
      if (url.endsWith("/chat/completions")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  images: [{ image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.openai.com/v1/audio/speech") {
        return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
      }
      if (url === "http://127.0.0.1:8880/v1/audio/speech") {
        return new Response(new Uint8Array(mp3), { status: 200, headers: { "content-type": "audio/mpeg" } });
      }
      if (url === "http://127.0.0.1:11434/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "qwen2.5-coder:14b" }, { id: "llama3.3:8b" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(`Unexpected ${url}`, { status: 404 });
    });

    await secretStore.setSecret("openai", openAiSecret);
    await secretStore.setSecret("openrouter", openRouterSecret);

    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl: fetchMock });

    // Rejects colliding or duplicate customProvider IDs
    await expect(
      runtime.saveSettings({
        customProviders: [
          {
            id: "openai",
            displayName: "Bad",
            enabled: true,
            baseUrl: "http://127.0.0.1:8000/v1",
            capabilities: ["llm"],
            llmProtocol: "openai-completions",
            llmModels: ["x"],
            imageModels: [],
            speechModels: [],
          },
        ],
      }),
    ).rejects.toThrow(/冲突/);

    // Save custom keyless loopback providers + mediaDefaults + built-in override
    await runtime.saveSettings({
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", defaultSpeechVoice: "coral" },
      },
      customProviders: [
        {
          id: "local-kokoro",
          displayName: "Local Kokoro & Flux",
          enabled: true,
          baseUrl: "http://127.0.0.1:8880/v1",
          capabilities: ["image", "speech"],
          llmProtocol: "openai-completions",
          imageProtocol: "openai-images",
          speechProtocol: "openai-speech",
          llmModels: [],
          imageModels: ["flux-schnell"],
          speechModels: ["kokoro-v1"],
          defaultSpeechVoice: "af_bella",
        },
        {
          id: "local-ollama",
          displayName: "Local Ollama",
          enabled: true,
          baseUrl: "http://127.0.0.1:11434/v1",
          capabilities: ["llm"],
          llmProtocol: "openai-completions",
          llmModels: ["qwen2.5-coder:14b"],
          imageModels: [],
          speechModels: [],
        },
      ],
      mediaDefaults: {
        image: { providerId: "openai", modelId: "gpt-image-1" },
        speech: { providerId: "openai", modelId: "gpt-4o-mini-tts" },
      },
    });

    const caps = await runtime.getMediaCapabilities();
    expect(caps.imageAvailable).toBe(true);
    expect(caps.speechAvailable).toBe(true);
    expect(caps.resolvedDefaults.image).toMatchObject({ providerId: "openai", modelId: "gpt-image-2.6" });
    expect(caps.resolvedDefaults.speech).toMatchObject({ providerId: "openai", modelId: "gpt-4o-mini-tts" });

    // 1. Default image (retired gpt-image-1 auto-migrates to gpt-image-2.6); per-request override -> OpenRouter & keyless localhost Flux
    const openAiImg = await runtime.generateImage({ prompt: "coin", transparentBackground: true }, new AbortController().signal);
    expect(openAiImg.provider).toBe("openai");
    expect(openAiImg.model).toBe("gpt-image-2.6");

    const orImg = await runtime.generateImage(
      { prompt: "dragon", providerId: "openrouter", modelId: "openai/gpt-5-image-mini" },
      new AbortController().signal,
    );
    expect(orImg.provider).toBe("openrouter");
    expect(orImg.model).toBe("openai/gpt-image-2.6");

    const localImg = await runtime.generateImage(
      { prompt: "forest tile", providerId: "local-kokoro", modelId: "flux-schnell" },
      new AbortController().signal,
    );
    expect(localImg.provider).toBe("local-kokoro");
    expect(localImg.model).toBe("flux-schnell");
    const localImgCall = seenCalls.find((c) => c.url === "http://127.0.0.1:8880/v1/images/generations");
    expect(localImgCall?.auth).toBeNull();
    await runtime.saveSettings({
      providers: { openai: { baseUrl: "http://127.0.0.1:8880/V1", imageModels: ["gpt-image-1"] } },
    });
    const redirected = await runtime.generateImage({ prompt: "coin", providerId: "openai" }, new AbortController().signal);
    expect(redirected.model).toBe("gpt-image-1");
    expect(seenCalls.at(-1)?.url).toBe("http://127.0.0.1:8880/V1/images/generations");
    expect((await runtime.getSettings()).providers?.openai?.baseUrl).toBe("http://127.0.0.1:8880/V1");
    await runtime.saveSettings({
      providers: { openai: { baseUrl: "https://api.openai.com/v1", defaultSpeechVoice: "coral" } },
    });

    // 2. Default speech -> OpenAI coral WAV; per-request override -> keyless localhost Kokoro MP3 with default voice af_bella
    const openAiSpeech = await runtime.generateTts({ text: "Welcome!" }, new AbortController().signal);
    expect(openAiSpeech.provider).toBe("openai");
    expect(openAiSpeech.voice).toBe("coral");
    expect(openAiSpeech.mediaType).toBe("audio/wav");

    const localSpeech = await runtime.generateTts(
      { text: "Ready!", providerId: "local-kokoro", model: "kokoro-v1" },
      new AbortController().signal,
    );
    expect(localSpeech.provider).toBe("local-kokoro");
    expect(localSpeech.voice).toBe("af_bella");
    expect(localSpeech.mediaType).toBe("audio/mpeg");

    // 3. Keyless custom LLM provider discovery via listByokModels
    const discovered = await runtime.listByokModels({ providerId: "local-ollama", forceRefresh: true });
    expect(discovered.source).toBe("live");
    expect(discovered.providerId).toBe("local-ollama");
    expect(discovered.models.map((m) => m.id)).toContain("qwen2.5-coder:14b");

    // 4. Keyless custom LLM provider live testByok + PiCodingSession runAgentTurn!
    const localLlmServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen2.5-coder:14b","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
    await new Promise<void>((resolve) => localLlmServer.listen(0, "127.0.0.1", resolve));
    const llmPort = (localLlmServer.address() as { port: number }).port;
    try {
      await runtime.saveSettings({
        customProviders: [
          {
            id: "local-ollama",
            displayName: "Local Ollama",
            enabled: true,
            baseUrl: `http://127.0.0.1:${llmPort}/v1`,
            capabilities: ["llm"],
            llmProtocol: "openai-completions",
            llmModels: ["qwen2.5-coder:14b"],
            imageModels: [],
            speechModels: [],
          },
        ],
        activeEngine: "pi-byok",
        byok: {
          presetId: "custom-openai",
          providerId: "local-ollama",
          modelId: "qwen2.5-coder:14b",
        },
      });

      const testRes = await runtime.testByok({ providerId: "local-ollama" });
      expect(testRes.ok, testRes.errorMessage).toBe(true);
      expect(testRes.providerId).toBe("local-ollama");
      expect(testRes.replyPreview).toContain("OK");

      // Verify runAgentTurn passes keyless custom provider cleanly to PiCodingSession
      let seenCustomPiOpts: PiCodingSessionOptions | undefined;
      vi.spyOn(PiCodingSession.prototype, "run").mockImplementationOnce(async function (
        this: PiCodingSession,
        req,
      ) {
        seenCustomPiOpts = (this as unknown as { options: PiCodingSessionOptions }).options;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "local ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "local-ollama",
          modelId: "qwen2.5-coder:14b",
          snapshot: await this.exportSnapshot(),
        };
      });
      const ts = new Date().toISOString();
      const turn = await runtime.runAgentTurn(
        {
          project: {
            projectId: "proj-local-llm",
            name: "Local LLM Game",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            servingProfile: "standard-static",
            createdAt: ts,
          },
          workspaceDir: tempDir,
          request: {
            attemptId: "att-local-llm",
            workspaceDir: tempDir,
            userPrompt: "Check speed",
            systemPrompt: "Studio system",
            command: {
              commandId: "att-local-llm",
              kind: "edit",
              projectId: "proj-local-llm",
              expectedCasVersion: 1,
              expectedRevision: 1,
              workerEpoch: 1,
              createdAt: ts,
              expiresAt: "2099-01-01T00:00:00.000Z",
              prompt: "Check speed",
            },
          },
        },
        () => {},
        new AbortController().signal,
      );
      expect(turn.settled).toBe(true);
      expect(seenCustomPiOpts?.provider).toBe("local-ollama");
      expect(seenCustomPiOpts?.baseUrl).toBe(`http://127.0.0.1:${llmPort}/v1`);
      expect(seenCustomPiOpts?.presetId).toBeUndefined();
      expect(seenCustomPiOpts?.apiKey).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => localLlmServer.close(() => resolve()));
    }

    await runtime.disposeAll();
  });

  it("caches probeClaudeCode with forceRefresh and dispatches runAgentTurn to ClaudeCodeCodingSession + wires media callbacks", async () => {
    probeClaudeCodeStatusMock
      .mockResolvedValueOnce({
        found: true,
        binaryPath: "/opt/homebrew/bin/claude",
        realPath: "/opt/homebrew/bin/claude",
        source: "common",
        version: "2.1.18",
        compatible: true,
        signedIn: true,
        accountEmail: "dev@pressmake.ai",
        subscriptionType: "max",
        models: [{ id: "sonnet", displayName: "Claude Sonnet" }],
        diagnostic: null,
        checkedAt: "2026-11-29T16:00:00.000Z",
      })
      .mockResolvedValueOnce({
        found: true,
        binaryPath: "/opt/homebrew/bin/claude",
        realPath: "/opt/homebrew/bin/claude",
        source: "common",
        version: "2.1.19",
        compatible: true,
        signedIn: true,
        accountEmail: "dev@pressmake.ai",
        subscriptionType: "max",
        models: [{ id: "sonnet", displayName: "Claude Sonnet" }],
        diagnostic: null,
        checkedAt: "2026-11-29T16:05:00.000Z",
      });

    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    const first = await runtime.probeClaudeCode();
    const second = await runtime.probeClaudeCode();
    expect(first.version).toBe("2.1.18");
    expect(second.version).toBe("2.1.18");
    expect(probeClaudeCodeStatusMock).toHaveBeenCalledTimes(1);

    const refreshed = await runtime.probeClaudeCode({ forceRefresh: true });
    expect(refreshed.version).toBe("2.1.19");
    expect(probeClaudeCodeStatusMock).toHaveBeenCalledTimes(2);

    // Claude Code disabled -> throws clear error
    await runtime.saveSettings({
      activeEngine: "claude-code",
      claudeCode: { enabled: false, permissionMode: "acceptEdits" },
    });
    const ts = new Date().toISOString();
    const makeTurnParams = (attemptId: string) => ({
      project: {
        projectId: "proj-cc",
        name: "CC Game",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static" as const,
        createdAt: ts,
      },
      workspaceDir: tempDir,
      request: {
        attemptId,
        workspaceDir: tempDir,
        userPrompt: "Polish jumps",
        systemPrompt: "Studio system",
        command: {
          commandId: attemptId,
          kind: "edit" as const,
          projectId: "proj-cc",
          expectedCasVersion: 1,
          expectedRevision: 1,
          workerEpoch: 1,
          createdAt: ts,
          expiresAt: "2099-01-01T00:00:00.000Z",
          prompt: "Polish jumps",
        },
      },
    });

    await expect(
      runtime.runAgentTurn(makeTurnParams("att-disabled"), () => {}, new AbortController().signal),
    ).rejects.toThrow(/Claude Code CLI 尚未启用/);

    // Enable Claude Code -> runs WITHOUT needing any BYOK API key, and redacts thinkingSnippet & summary!
    const storedSecret = "AIzaSyStoredSecretToRedact888888";
    await secretStore.setSecret("google", storedSecret);
    await runtime.saveSettings({
      activeEngine: "claude-code",
      claudeCode: {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/claude",
        modelId: "claude-opus-4-6",
        effort: "max",
        permissionMode: "acceptEdits",
      },
    });

    let seenClaudeOpts: ClaudeCodeCodingSessionOptions | undefined;
    const claudeRunSpy = vi
      .spyOn(ClaudeCodeCodingSession.prototype, "run")
      .mockImplementation(async function (this: ClaudeCodeCodingSession, req, emit) {
        seenClaudeOpts = (this as unknown as { options: ClaudeCodeCodingSessionOptions }).options;
        emit?.({
          type: "thinking_pulse",
          attemptId: req.attemptId,
          thinkingChars: 42,
          thinkingSnippet: `checking key ${storedSecret} in env`,
          timestamp: ts,
        });
        emit?.({
          type: "tool_finished",
          attemptId: req.attemptId,
          callId: "c1",
          toolName: "Read",
          ok: true,
          durationMs: 12,
          summary: `read line containing ${storedSecret}`,
          timestamp: ts,
        });
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Done without leaking ${storedSecret}`,
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.002,
          provider: "claude-code",
          modelId: "claude-opus-4-6",
          snapshot: ExternalCliSnapshotSchema.parse({
            formatVersion: 1,
            adapterKind: "claude-code",
            provider: "claude-code",
            modelId: "claude-opus-4-6",
            restoreCapability: "full",
            cliSessionId: "cc-1",
            payloadJson: JSON.stringify({ transcript: [] }),
            activeLeafId: "cc-1",
            savedAt: ts,
          }),
        };
      });

    const events: RuntimeEvent[] = [];
    const ccResult = await runtime.runAgentTurn(
      makeTurnParams("att-cc-ok"),
      (ev) => events.push(ev),
      new AbortController().signal,
    );
    expect(claudeRunSpy).toHaveBeenCalledTimes(1);
    expect(seenClaudeOpts).toMatchObject({
      binaryPath: "/opt/homebrew/bin/claude",
      modelId: "claude-opus-4-6",
      effort: "max",
      permissionMode: "acceptEdits",
    });
    expect(ccResult.settled).toBe(true);
    expect(ccResult.finalText).not.toContain(storedSecret);
    expect(JSON.stringify(events)).not.toContain(storedSecret);
    const pulse = events.find((e) => e.type === "thinking_pulse");
    expect(pulse?.type === "thinking_pulse" && pulse.thinkingSnippet).toContain("[REDACTED_SECRET]");
    const toolEnd = events.find((e) => e.type === "tool_finished");
    expect(toolEnd?.type === "tool_finished" && toolEnd.summary).toContain("[REDACTED_SECRET]");

    // Verify Pi BYOK turn receives wired hostToolCallbacks.generateImage & generateTts when Google key is saved!
    await secretStore.setSecret("openai", "sk-openai-pi-1234567890");
    await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: { presetId: "openai", modelId: "gpt-6.2-sol" },
    });
    let seenPiOpts: PiCodingSessionOptions | undefined;
    const piRunSpy = vi
      .spyOn(PiCodingSession.prototype, "run")
      .mockImplementation(async function (this: PiCodingSession, req) {
        seenPiOpts = (this as unknown as { options: PiCodingSessionOptions }).options;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "openai",
          modelId: "gpt-6.2-sol",
          snapshot: await this.exportSnapshot(),
        };
      });

    await runtime.runAgentTurn(makeTurnParams("att-pi-callbacks"), () => {}, new AbortController().signal);
    expect(piRunSpy).toHaveBeenCalledTimes(1);
    expect(typeof seenPiOpts?.hostToolCallbacks?.generateImage).toBe("function");
    expect(typeof seenPiOpts?.hostToolCallbacks?.generateTts).toBe("function");

    // Finding #1: runAgentTurn rejects disabled built-in AND disabled custom LLM providers
    await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: { presetId: "openai", modelId: "gpt-6.2-sol" },
      providers: { openai: { enabled: false } },
    });
    await expect(
      runtime.runAgentTurn(makeTurnParams("att-disabled-builtin"), () => {}, new AbortController().signal),
    ).rejects.toThrow(/服务商已停用/);

    await runtime.saveSettings({
      activeEngine: "pi-byok",
      providers: { openai: { enabled: true } },
      customProviders: [
        {
          id: "local-disabled-llm",
          displayName: "Disabled Local LLM",
          enabled: false,
          baseUrl: "http://127.0.0.1:11434/v1",
          capabilities: ["llm"],
          llmProtocol: "openai-completions",
          llmModels: ["qwen2.5-coder"],
          imageModels: [],
          speechModels: [],
        },
      ],
      byok: { presetId: "custom-openai", providerId: "local-disabled-llm", modelId: "qwen2.5-coder" },
    });
    await expect(
      runtime.runAgentTurn(makeTurnParams("att-disabled-custom"), () => {}, new AbortController().signal),
    ).rejects.toThrow(/服务商已停用/);

    // M6: Global customInstructions persists across partial saves, clears on empty string, and injects into systemPrompt!
    await runtime.saveSettings({
      activeEngine: "pi-byok",
      providers: { openai: { enabled: true } },
      byok: { presetId: "openai", modelId: "gpt-6.2-sol" },
      customInstructions: "  始终使用简体中文与街机清晰反馈  ",
    });
    // Partial save on another section MUST preserve customInstructions
    const afterPartial = await runtime.saveSettings({
      activeEngine: "pi-byok",
      codex: { enabled: false, imageGenerationEnabled: true, webSearchMode: "cached", projectPermissions: {} },
    });
    expect(afterPartial.customInstructions).toBe("始终使用简体中文与街机清晰反馈");

    let capturedPiSystemPrompt = "";
    piRunSpy.mockImplementationOnce(async function (this: PiCodingSession, req) {
      capturedPiSystemPrompt = req.systemPrompt;
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: "ok",
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        provider: "openai",
        modelId: "gpt-6.2-sol",
        snapshot: await this.exportSnapshot(),
      };
    });
    await runtime.runAgentTurn(makeTurnParams("att-m6-instructions"), () => {}, new AbortController().signal);
    expect(capturedPiSystemPrompt).toContain("[Global Creator Custom Instructions]");
    expect(capturedPiSystemPrompt).toContain("始终使用简体中文与街机清晰反馈");

    const cleared = await runtime.saveSettings({ customInstructions: "   " });
    expect(cleared.customInstructions).toBeUndefined();

    await runtime.disposeAll();
  });

  it("defaults Desktop tool surface to unified 7-tool catalog during turns, respects PRESSMAKE_TOOL_SURFACE=legacy, and detects managed cloud gateway", async () => {
    const prevSurface = process.env.PRESSMAKE_TOOL_SURFACE;
    const prevGateway = process.env.PRESSMAKE_MANAGED_GATEWAY_URL;
    delete process.env.PRESSMAKE_TOOL_SURFACE;
    delete process.env.PRESSMAKE_MANAGED_GATEWAY_URL;
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      expect(resolveDesktopToolSurface({})).toBe("unified");
      expect(resolveDesktopToolSurface({ PRESSMAKE_TOOL_SURFACE: "legacy" })).toBe("legacy");
      expect(runtime.getToolSurface({})).toBe("unified");

      expect(detectManagedCloudGateway(undefined, {}).configured).toBe(false);
      expect(
        detectManagedCloudGateway(undefined, {
          PRESSMAKE_MANAGED_GATEWAY_URL: "https://gateway.pressmake.example/v1",
        }),
      ).toMatchObject({
        configured: true,
        source: "env",
        gatewayUrl: "https://gateway.pressmake.example/v1",
      });
      expect(
        detectManagedCloudGateway(undefined, {
          PRESSMAKE_CLOUD_API_URL: "http://evil.example.com/v1",
        }).configured,
      ).toBe(false);

      // Keyless managed gateway custom preset detected cleanly and permitted during runAgentTurn
      process.env.PRESSMAKE_MANAGED_GATEWAY_URL = "https://gateway.pressmake.example/v1";
      await runtime.saveSettings({
        activeEngine: "pi-byok",
        customProviders: [
          {
            id: "pressmake-managed",
            displayName: "PressMake Cloud",
            baseUrl: "https://gateway.pressmake.example/v1",
            enabled: true,
            capabilities: ["llm"],
            llmProtocol: "openai-completions",
            llmModels: ["pm-cloud-1"],
          },
        ],
        byok: {
          presetId: "custom-openai",
          providerId: "pressmake-managed",
          modelId: "pm-cloud-1",
          baseUrl: "https://gateway.pressmake.example/v1",
          apiProtocol: "openai-completions",
        },
      });
      const managedInfo = await runtime.getManagedCloudInfo();
      expect(managedInfo.configured).toBe(true);

      let webToolNames: string[] = [];
      let godotToolNames: string[] = [];
      let envDuringUnifiedTurn: string | undefined = "sentinel";
      let capturedUnifiedPrompt = "";
      let capturedPiToolSurface: string | undefined;
      vi.spyOn(PiCodingSession.prototype, "run").mockImplementationOnce(async function (this: PiCodingSession, req) {
        const opts = (this as unknown as { options: PiCodingSessionOptions }).options;
        envDuringUnifiedTurn = process.env.PRESSMAKE_TOOL_SURFACE;
        capturedUnifiedPrompt = req.systemPrompt;
        capturedPiToolSurface = opts.hostToolCallbacks?.toolSurface;
        webToolNames = buildCodexDynamicToolSpecs({
          mode: "execute",
          engineId: "three-3d",
          callbacks: {
            ...opts.hostToolCallbacks,
            playtestCandidate: async () => ({ ok: true, promotable: true, passedCount: 1, totalCount: 1, failedAssertions: [], consoleErrors: [], summary: "ok", screenshotDataUrls: [] }),
          },
        }).map((s) => s.name);
        godotToolNames = buildCodexDynamicToolSpecs({
          mode: "execute",
          engineId: "godot-4",
          callbacks: {
            ...opts.hostToolCallbacks,
            godot: { probeStatus: async () => ({}), runHeadless: async () => ({}) },
          },
        }).map((s) => s.name);
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "pressmake-managed",
          modelId: "pm-cloud-1",
          snapshot: await this.exportSnapshot(),
        };
      });
      await runtime.runAgentTurn(
        {
          project: {
            projectId: "proj-managed",
            name: "Managed",
            engineId: "three-3d",
            skeletonId: "blank",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          request: {
            attemptId: "att-managed-unified",
            workspaceDir: tempDir,
            mode: "execute",
            systemPrompt: "sys",
            userPrompt: "make it shine",
          },
        },
        () => {},
        new AbortController().signal,
      );
      // Zero global process.env mutation during or after turn!
      expect(envDuringUnifiedTurn).toBeUndefined();
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBeUndefined();
      expect(capturedPiToolSurface).toBe("unified");
      expect(capturedUnifiedPrompt).toContain("[Registered Press Make Unified Tools (Execute Mode)]");
      expect(capturedUnifiedPrompt).toContain("`pressmake_asset`");
      expect(capturedUnifiedPrompt).not.toContain("`pressmake_godot`");
      expect(webToolNames.length).toBeLessThanOrEqual(5);
      expect(webToolNames).not.toContain("pressmake_godot");
      expect(godotToolNames).toContain("pressmake_godot");

      // Codex CLI also receives explicit toolSurface without mutating process.env
      await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true } });
      let codexOptsSurface: string | undefined;
      let codexTurnSurface: string | undefined;
      let codexEnvDuringTurn: string | undefined = "sentinel";
      vi.spyOn(CodexCodingSession.prototype, "run").mockImplementationOnce(async function (
        this: CodexCodingSession,
        req,
        _emit,
        _callbacks,
        turnOptions,
      ) {
        codexOptsSurface = (this as unknown as { options: CodexCodingSessionOptions }).options.toolSurface;
        codexTurnSurface = turnOptions?.toolSurface;
        codexEnvDuringTurn = process.env.PRESSMAKE_TOOL_SURFACE;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "codex ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "codex-cli",
          modelId: "gpt-6.2-sol",
          snapshot: await this.exportSnapshot(),
        };
      });
      await runtime.runAgentTurn(
        {
          project: {
            projectId: "proj-managed",
            name: "Managed",
            engineId: "three-3d",
            skeletonId: "blank",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          request: {
            attemptId: "att-codex-unified",
            workspaceDir: tempDir,
            mode: "plan",
            systemPrompt: "sys",
            userPrompt: "plan check",
          },
        },
        () => {},
        new AbortController().signal,
      );
      expect(codexOptsSurface).toBe("unified");
      expect(codexTurnSurface).toBe("unified");
      expect(codexEnvDuringTurn).toBeUndefined();

      // Explicit legacy override is respected without injecting unified tool guidance
      await runtime.saveSettings({ activeEngine: "pi-byok" });
      process.env.PRESSMAKE_TOOL_SURFACE = "legacy";
      let legacyCount = 0;
      let capturedLegacyPrompt = "";
      let capturedLegacySurface: string | undefined;
      vi.spyOn(PiCodingSession.prototype, "run").mockImplementationOnce(async function (this: PiCodingSession, req) {
        const opts = (this as unknown as { options: PiCodingSessionOptions }).options;
        capturedLegacyPrompt = req.systemPrompt;
        capturedLegacySurface = opts.hostToolCallbacks?.toolSurface;
        legacyCount = buildCodexDynamicToolSpecs({
          mode: "execute",
          engineId: "three-3d",
          callbacks: opts.hostToolCallbacks,
        }).length;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "pressmake-managed",
          modelId: "pm-cloud-1",
          snapshot: await this.exportSnapshot(),
        };
      });
      await runtime.runAgentTurn(
        {
          project: {
            projectId: "proj-managed",
            name: "Managed",
            engineId: "three-3d",
            skeletonId: "blank",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          request: {
            attemptId: "att-managed-legacy",
            workspaceDir: tempDir,
            mode: "execute",
            systemPrompt: "sys",
            userPrompt: "legacy check",
          },
        },
        () => {},
        new AbortController().signal,
      );
      expect(capturedLegacySurface).toBe("legacy");
      expect(capturedLegacyPrompt).not.toContain("[Registered Press Make Unified Tools");
      expect(legacyCount).toBeGreaterThan(7);
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBe("legacy");
    } finally {
      if (prevSurface === undefined) delete process.env.PRESSMAKE_TOOL_SURFACE;
      else process.env.PRESSMAKE_TOOL_SURFACE = prevSurface;
      if (prevGateway === undefined) delete process.env.PRESSMAKE_MANAGED_GATEWAY_URL;
      else process.env.PRESSMAKE_MANAGED_GATEWAY_URL = prevGateway;
      await runtime.disposeAll();
    }
  });

  it("caches probeAcpAgent, gates disabled Antigravity, dispatches AcpCodingSession, and redacts secrets", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      const ts = new Date().toISOString();
      probeAcpAgentStatusMock
        .mockResolvedValueOnce({
          agentId: "antigravity",
          displayName: "Antigravity CLI",
          found: true,
          binaryPath: "/opt/homebrew/bin/agy",
          realPath: "/opt/homebrew/bin/agy",
          source: "path",
          version: "1.5.24",
          compatible: true,
          signedIn: true,
          authStatus: "signed-in",
          tierName: "Google AI Ultra",
          supportsHttpMcp: true,
          supportsFork: true,
          supportsImages: true,
          models: [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "high", "xhigh"] }],
          modes: ["accept-edits", "auto", "plan"],
          diagnostic: null,
          checkedAt: ts,
        })
        .mockResolvedValueOnce({
          agentId: "antigravity",
          displayName: "Antigravity CLI",
          found: true,
          binaryPath: "/opt/homebrew/bin/agy",
          realPath: "/opt/homebrew/bin/agy",
          source: "path",
          version: "1.5.25",
          compatible: true,
          signedIn: true,
          authStatus: "signed-in",
          tierName: "Google AI Ultra",
          supportsHttpMcp: true,
          supportsFork: true,
          supportsImages: true,
          models: [],
          modes: [],
          diagnostic: null,
          checkedAt: ts,
        });

      const first = await runtime.probeAcpAgent({ agentId: "antigravity" });
      const second = await runtime.probeAcpAgent({ agentId: "antigravity" });
      expect(first.version).toBe("1.5.24");
      expect(second.version).toBe("1.5.24");
      expect(probeAcpAgentStatusMock).toHaveBeenCalledTimes(1);

      const refreshed = await runtime.probeAcpAgent({ agentId: "antigravity", forceRefresh: true });
      expect(refreshed.version).toBe("1.5.25");
      expect(probeAcpAgentStatusMock).toHaveBeenCalledTimes(2);

      // Disabled Antigravity rejects with localized guidance
      await runtime.saveSettings({
        activeEngine: "acp-cli",
        acp: {
          activeAgentId: "antigravity",
          agents: { antigravity: { enabled: false, permissionMode: "accept-edits", sandbox: true } },
        },
      });
      const makeParams = (attemptId: string) => ({
        project: {
          projectId: "proj-agy",
          name: "AGY Game",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          servingProfile: "standard-static" as const,
          createdAt: ts,
        },
        workspaceDir: tempDir,
        request: {
          attemptId,
          workspaceDir: tempDir,
          userPrompt: "Tighten controls",
          systemPrompt: "Studio system",
          command: {
            commandId: attemptId,
            kind: "edit" as const,
            projectId: "proj-agy",
            expectedCasVersion: 1,
            expectedRevision: 1,
            workerEpoch: 1,
            createdAt: ts,
            expiresAt: "2099-01-01T00:00:00.000Z",
            prompt: "Tighten controls",
          },
        },
      });
      await expect(
        runtime.runAgentTurn(makeParams("att-agy-off"), () => {}, new AbortController().signal),
      ).rejects.toThrow(/Antigravity CLI 尚未启用/);

      // Enable Antigravity -> dispatches AcpCodingSession and redacts stored keys
      const secret = "sk-ant-agy-secret-9999999999";
      await secretStore.setSecret("anthropic", secret);
      await runtime.saveSettings({
        activeEngine: "acp-cli",
        acp: {
          activeAgentId: "antigravity",
          agents: {
            antigravity: {
              enabled: true,
              binaryPath: "/opt/homebrew/bin/agy",
              modelId: "gemini-4-neon",
              effort: "xhigh",
              permissionMode: "accept-edits",
              sandbox: true,
            },
          },
        },
      });

      let seenOpts: AcpCodingSessionOptions | undefined;
      vi.spyOn(AcpCodingSession.prototype, "run").mockImplementationOnce(async function (
        this: AcpCodingSession,
        req,
      ) {
        seenOpts = (this as unknown as { options: AcpCodingSessionOptions }).options;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Updated cleanly without leaking ${secret}`,
          inputTokens: 50,
          outputTokens: 20,
          costUsd: 0,
          provider: "antigravity-cli",
          modelId: "gemini-4-neon",
          snapshot: ExternalCliSnapshotSchema.parse({
            formatVersion: 1,
            adapterKind: "acp-cli",
            provider: "antigravity-cli",
            modelId: "gemini-4-neon",
            restoreCapability: "full",
            cliSessionId: "agy-sess-9",
            payloadJson: JSON.stringify({ agentId: "antigravity", transcript: [] }),
            activeLeafId: "agy-sess-9",
            savedAt: ts,
          }),
        };
      });

      const out = await runtime.runAgentTurn(makeParams("att-agy-ok"), () => {}, new AbortController().signal);
      expect(seenOpts).toMatchObject({
        agentId: "antigravity",
        binaryPath: "/opt/homebrew/bin/agy",
        modelId: "gemini-4-neon",
        effort: "xhigh",
        permissionMode: "accept-edits",
        sandbox: true,
      });
      expect(out.settled).toBe(true);
      expect(out.finalText).not.toContain(secret);
      expect(out.finalText).toContain("[REDACTED_SECRET]");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("coalesces concurrent CLI probes, isolates probeCodex override path from cache, and guards non-LLM media providers in testByok", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      let releaseCodex!: () => void;
      const codexGate = new Promise<void>((r) => { releaseCodex = r; });
      const defaultCodexStatus = {
        found: true,
        binaryPath: "/usr/local/bin/codex",
        source: "path",
        version: "0.99.0",
        compatible: true,
        signedIn: true,
        authStatus: "signed-in",
        diagnostic: null,
      };
      const overrideCodexStatus = {
        ...defaultCodexStatus,
        binaryPath: "/tmp/alt-codex",
        found: false,
      };
      probeCodexStatusMock.mockImplementation(async (opts?: { binaryPath?: string }) => {
        if (opts?.binaryPath === "/tmp/alt-codex") return overrideCodexStatus;
        await codexGate;
        return defaultCodexStatus;
      });

      const pA = runtime.probeCodex();
      const pB = runtime.probeCodex();
      releaseCodex();
      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA).toEqual(defaultCodexStatus);
      expect(resB).toEqual(defaultCodexStatus);
      expect(probeCodexStatusMock).toHaveBeenCalledTimes(1);

      // Probing an override binaryPath MUST NOT overwrite the cached default Codex status
      const alt = await runtime.probeCodex({ binaryPath: "/tmp/alt-codex" });
      expect(alt.binaryPath).toBe("/tmp/alt-codex");
      const cachedAgain = await runtime.probeCodex();
      expect(cachedAgain).toEqual(defaultCodexStatus);
      expect(probeCodexStatusMock).toHaveBeenCalledTimes(2);

      // Non-LLM built-in media providers return a clear media-only diagnostic instead of falling through to OpenAI chat test
      const tripoTest = await runtime.testByok({ providerId: "tripo" });
      expect(tripoTest.ok).toBe(false);
      expect(tripoTest.providerId).toBe("tripo");
      expect(tripoTest.errorMessage).toContain("媒体素材生成");

      const elevenTest = await runtime.testByok({ providerId: "elevenlabs" });
      expect(elevenTest.ok).toBe(false);
      expect(elevenTest.providerId).toBe("elevenlabs");
      expect(elevenTest.errorMessage).toContain("媒体素材生成");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("coalesces fresh CLI probes after changing paths and discards late cache updates for old paths", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const probeMocks = [probeCodexStatusMock, probeClaudeCodeStatusMock, probeAcpAgentStatusMock];
    const probePath = async ({ binaryPath }: { binaryPath: string }) => {
      if (path.basename(binaryPath).startsWith("old-")) await oldGate;
      return { binaryPath, found: true };
    };
    probeCodexStatusMock.mockImplementation(probePath);
    probeClaudeCodeStatusMock.mockImplementation(probePath);
    probeAcpAgentStatusMock.mockImplementation((_profile, options) => probePath(options));
    const paths = (prefix: string) => ["codex", "claude", "agy"].map((name) => path.join(tempDir, prefix + "-" + name));
    const savePaths = ([codex, claude, agy]: string[]) => runtime.saveSettings({
      codex: { binaryPath: codex },
      claudeCode: { binaryPath: claude },
      acp: { agents: { antigravity: { binaryPath: agy } } },
    });
    const probes = (forceRefresh = false) => Promise.all([
      runtime.probeCodex({ forceRefresh }),
      runtime.probeClaudeCode({ forceRefresh }),
      runtime.probeAcpAgent({ forceRefresh }),
    ]).then((statuses) => statuses.map((status) => status.binaryPath));

    try {
      const previousPaths = paths("old");
      const latestPaths = paths("new");
      await savePaths(previousPaths);
      const old = probes();
      await vi.waitFor(() => {
        for (const mock of probeMocks) expect(mock).toHaveBeenCalledTimes(1);
      });
      await savePaths(latestPaths);
      const current = probes();
      const force = probes(true);
      await expect(force).resolves.toEqual(latestPaths);
      releaseOld();
      await expect(current).resolves.toEqual(latestPaths);
      await expect(old).resolves.toEqual(previousPaths);
      await expect(probes()).resolves.toEqual(latestPaths);
      for (const mock of probeMocks) expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      releaseOld();
      await runtime.disposeAll();
    }
  });

  it("keeps a custom speech-only provider out of managed AI readiness", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      const settings = await runtime.saveSettings({
        customProviders: [{
          id: "pressmake-cloud-audio",
          displayName: "Cloud Speech",
          baseUrl: "https://audio.example.invalid/v1",
          capabilities: ["speech"],
          speechProtocol: "openai-speech",
          speechModels: ["speech-v1"],
        }],
      });
      expect(detectManagedCloudGateway(settings, {})).toMatchObject({
        configured: false,
        customPresets: [{ id: "pressmake-cloud-audio", capabilities: ["speech"] }],
      });
    } finally {
      await runtime.disposeAll();
    }
  });

  it("cancels a coalesced Godot template install while its environment probe is pending", async () => {
    const service = new DesktopGodotService(path.join(tempDir, "godot.json"));
    const installed = {
      found: true,
      available: true,
      version: "4.7.2.stable.official",
      configuredPath: "",
      problem: null,
      webTemplatesInstalled: true,
      selfContained: false,
    };
    let resolveProbe!: (status: typeof installed) => void;
    const probeGate = new Promise<typeof installed>((resolve) => { resolveProbe = resolve; });
    const probe = vi.spyOn(service, "probeStatus").mockReturnValueOnce(probeGate).mockResolvedValue(installed);
    try {
      const first = service.startWebTemplatesInstall();
      const second = service.startWebTemplatesInstall();
      expect(probe).toHaveBeenCalledTimes(1);
      const cancelled = service.cancelInstall();
      resolveProbe(installed);
      const statuses = await Promise.all([first, second, cancelled]);
      expect(statuses.map((status) => status.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
      await expect(service.startWebTemplatesInstall()).resolves.toMatchObject({ state: "done" });
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      resolveProbe(installed);
      await service.dispose();
    }
  });
});
