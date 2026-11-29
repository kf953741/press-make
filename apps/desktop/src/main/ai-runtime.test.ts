import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeCodeCodingSession,
  PiCodingSession,
  encodePngRgba,
  type ClaudeCodeCodingSessionOptions,
  type PiCodingSessionOptions,
} from "@pressmake/agent";
import { ExternalCliSnapshotSchema, type RuntimeEvent } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";

const probeClaudeCodeStatusMock = vi.hoisted(() => vi.fn());
const generateImageWithCodexMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir() },
}));

vi.mock("@pressmake/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pressmake/agent")>();
  return {
    ...actual,
    probeClaudeCodeStatus: probeClaudeCodeStatusMock,
    generateImageWithCodex: generateImageWithCodexMock,
  };
});

import { DesktopAiRuntime } from "./ai-runtime.js";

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
    probeClaudeCodeStatusMock.mockReset();
    generateImageWithCodexMock.mockReset();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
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
    expect(geminiImg.model).toBe("gemini-2.5-flash-image");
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
      expect(msg).toContain("[REDACTED_SECRET]");
    }

    // Delete Google key while imageProvider="gemini" -> rejects cleanly even though Codex is enabled
    await secretStore.deleteSecret("google");
    await expect(runtime.generateImage({ prompt: "star" }, new AbortController().signal)).rejects.toThrow(/Google Gemini API Key/);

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
      skillPaths: [],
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

    await runtime.disposeAll();
  });
});
