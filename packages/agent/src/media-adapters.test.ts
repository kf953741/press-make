import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  AiSettingsSchema,
  GEMINI_TTS_VOICES,
  OPENAI_SPEECH_VOICES,
} from "@pressmake/protocol";
import {
  BUILTIN_PROVIDER_DEFINITIONS,
  classifyAudioProviderError,
  clearProviderDnsCache,
  encodePngRgba,
  executeUnifiedHostTool,
  generateImageViaProtocol,
  generateImageWithOpenAiCompat,
  generateImageWithOpenRouterChat,
  generateSpeechViaProtocol,
  generateSpeechWithOpenAiCompat,
  isLoopbackBaseUrl,
  resolveMediaCapabilitiesStatus,
  validateCustomProviders,
  wrapPcm16LeToWav,
} from "./index.js";
import { generateImageWithGemini } from "./gemini-media.js";

function mockImageTransport(respond: (url: URL, options: https.RequestOptions, addresses: LookupAddress[]) => {
  body?: Buffer;
  statusCode?: number;
  headers?: IncomingMessage["headers"];
}) {
  return vi.spyOn(https, "request").mockImplementation(((
    url: URL, options: https.RequestOptions, onResponse: (incoming: IncomingMessage) => void,
  ) => {
    let pinnedAddresses: LookupAddress[] = [];
    const request = Object.assign(new EventEmitter(), {
      end() {
        const { body, statusCode = 200, headers = {} } = respond(url, options, pinnedAddresses);
        const incoming = Object.assign(Readable.from(body ? [body] : []), { statusCode, headers });
        onResponse(incoming as unknown as IncomingMessage);
      },
    });
    queueMicrotask(() => {
      options.lookup!(url.hostname, { all: true }, (err, addresses) => {
        if (err) {
          request.emit("error", err);
          return;
        }
        pinnedAddresses = addresses as LookupAddress[];
        request.emit("socket", Object.assign(new EventEmitter(), { authorized: true }));
      });
    });
    return request as unknown as ClientRequest;
  }) as typeof https.request);
}

function makeTinyPng(): Buffer {
  return encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(180),
  });
}

function makeFakeJpeg(): Buffer {
  // Minimal JPEG magic bytes (FF D8 FF E0 ...) >= 12 bytes
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
  ]);
}

function makeFakeMp3(payloadBytes = 3200): Buffer {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frameBytes = 417; // MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding.
  const bytes = Buffer.alloc(id3.length + Math.max(1, Math.round(payloadBytes / frameBytes)) * frameBytes);
  bytes.set(id3);
  for (let offset = id3.length; offset < bytes.length; offset += frameBytes) bytes.set(frameHeader, offset);
  return bytes;
}

describe("Provider Registry (provider-registry.ts)", () => {
  it("detects loopback URLs accurately and rejects spoofed remote hosts", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:8188/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://[::1]:8000/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://kokoro.localhost:8880/v1")).toBe(true);
    expect(isLoopbackBaseUrl("https://127.0.0.2:9000/v1")).toBe(true);

    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://localhost.evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://127.0.0.1.evil.example/v1")).toBe(false);
    expect(isLoopbackBaseUrl("ftp://127.0.0.1/v1")).toBe(false);
    expect(isLoopbackBaseUrl("")).toBe(false);
    expect(isLoopbackBaseUrl(undefined)).toBe(false);
  });

  it("exposes all 15 built-in provider definitions and validates custom provider IDs", () => {
    const ids = BUILTIN_PROVIDER_DEFINITIONS.map((d) => d.id);
    expect(ids).toEqual([
      "openai",
      "google",
      "anthropic",
      "deepseek",
      "openrouter",
      "elevenlabs",
      "minimax",
      "fal",
      "voxa3d",
      "tripo",
      "meshy",
      "codex-cli",
      "claude-code",
      "antigravity-cli",
      "pressmake-procedural",
    ]);

    expect(() =>
      validateCustomProviders([
        {
          id: "openai",
          displayName: "Duplicate OpenAI",
          enabled: true,
          baseUrl: "http://127.0.0.1:8000/v1",
          capabilities: ["llm"],
          llmProtocol: "openai-completions",
          llmModels: ["m1"],
          imageModels: [],
          speechModels: [],
        },
      ]),
    ).toThrow(/冲突/);

    expect(() =>
      validateCustomProviders([
        {
          id: "local-gw",
          displayName: "GW 1",
          enabled: true,
          baseUrl: "http://127.0.0.1:8000/v1",
          capabilities: ["llm"],
          llmProtocol: "openai-completions",
          llmModels: ["m1"],
          imageModels: [],
          speechModels: [],
        },
        {
          id: "local-gw",
          displayName: "GW 2",
          enabled: true,
          baseUrl: "http://127.0.0.1:8001/v1",
          capabilities: ["image"],
          llmProtocol: "openai-completions",
          imageProtocol: "openai-images",
          llmModels: [],
          imageModels: ["flux"],
          speechModels: [],
        },
      ]),
    ).toThrow(/重复/);
  });

  it("resolves capabilities, voice lists, enable/disable toggles, keyless loopback custom providers, and legacy migration", () => {
    // 1. Clean empty settings -> procedural audio always ready, image/speech unavailable
    const empty = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({}),
      configuredProviders: [],
    });
    expect(empty.imageAvailable).toBe(false);
    expect(empty.speechAvailable).toBe(false);
    expect(empty.sfxAvailable).toBe(true);
    expect(empty.musicAvailable).toBe(true);
    expect(empty.videoAvailable).toBe(false);
    expect(empty.model3dAvailable).toBe(false);
    expect(empty.resolvedDefaults.sfx?.providerId).toBe("pressmake-procedural");
    expect(empty.resolvedDefaults.music?.providerId).toBe("pressmake-procedural");
    expect(empty.activeImageProvider).toBe("none");

    // 2. OpenAI connected -> populates OpenAI image + speech models with OPENAI_SPEECH_VOICES
    const withOpenAi = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        providers: {
          openai: {
            imageModels: ["gpt-image-2-custom"],
            speechModels: ["gpt-4o-mini-tts-hq"],
            defaultSpeechVoice: "nova",
          },
        },
      }),
      configuredProviders: ["openai"],
    });
    expect(withOpenAi.imageAvailable).toBe(true);
    expect(withOpenAi.speechAvailable).toBe(true);
    expect(withOpenAi.activeImageProvider).toBe("openai");
    expect(withOpenAi.availableModels.image.map((m) => m.modelId)).toEqual([
      "gpt-image-2.6",
      "gpt-image-1.5",
      "gpt-image-2-custom",
    ]);
    expect(withOpenAi.availableModels.speech.map((m) => m.modelId)).toEqual([
      "gpt-4o-mini-tts",
      "tts-1",
      "tts-1-hd",
      "gpt-4o-mini-tts-hq",
    ]);
    expect(withOpenAi.resolvedDefaults.speech?.voices?.map((v) => v.id)).toEqual(
      OPENAI_SPEECH_VOICES.map((v) => v.id),
    );
    expect(withOpenAi.resolvedDefaults.speech?.supportsFreeformVoice).toBe(true);

    // 3. Disabling OpenAI falls back cleanly to Google Gemini (with GEMINI_TTS_VOICES)
    const disabledOpenAi = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        providers: { openai: { enabled: false } },
      }),
      configuredProviders: ["openai", "google"],
    });
    expect(disabledOpenAi.resolvedDefaults.image?.providerId).toBe("google");
    expect(disabledOpenAi.resolvedDefaults.speech?.providerId).toBe("google");
    expect(disabledOpenAi.resolvedDefaults.speech?.voices?.map((v) => v.id)).toEqual(
      GEMINI_TTS_VOICES.map((v) => v.id),
    );
    expect(disabledOpenAi.availableModels.image.some((m) => m.providerId === "openai")).toBe(false);

    // 4. Keyless localhost custom provider + remote custom provider requiring secret
    const withCustom = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        customProviders: [
          {
            id: "local-kokoro",
            displayName: "Local Comfy & Kokoro",
            enabled: true,
            baseUrl: "http://127.0.0.1:8880/v1",
            capabilities: ["llm", "image", "speech"],
            llmProtocol: "openai-completions",
            imageProtocol: "openai-images",
            speechProtocol: "openai-speech",
            llmModels: ["qwen2.5-coder"],
            imageModels: ["flux-dev"],
            speechModels: ["kokoro-v1"],
            defaultSpeechVoice: "af_bella",
          },
          {
            id: "remote-gw",
            displayName: "Remote Gateway",
            enabled: true,
            baseUrl: "https://gateway.example.com/v1",
            capabilities: ["image"],
            llmProtocol: "openai-completions",
            imageProtocol: "openai-images",
            llmModels: [],
            imageModels: ["sdxl"],
            speechModels: [],
          },
        ],
      }),
      configuredProviders: [],
    });
    const localEntry = withCustom.providers.find((p) => p.id === "local-kokoro");
    const remoteEntry = withCustom.providers.find((p) => p.id === "remote-gw");
    expect(localEntry?.connected).toBe(true);
    expect(localEntry?.requiresSecret).toBe(false);
    expect(remoteEntry?.connected).toBe(false);
    expect(remoteEntry?.requiresSecret).toBe(true);
    expect(withCustom.resolvedDefaults.image).toMatchObject({
      providerId: "local-kokoro",
      modelId: "flux-dev",
    });
    expect(withCustom.resolvedDefaults.speech).toMatchObject({
      providerId: "local-kokoro",
      modelId: "kokoro-v1",
      supportsFreeformVoice: true,
    });

    // 5. Legacy settings.media migration when mediaDefaults is unset
    const legacyCodex = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        codex: { enabled: true, imageGenerationEnabled: true },
        media: {
          imageProvider: "codex",
          geminiImageModel: "gemini-3.1-flash-image-preview",
          geminiTtsModel: "gemini-3.1-flash-tts-preview",
          geminiTtsVoice: "Leda",
        },
      }),
      configuredProviders: ["google"],
    });
    expect(legacyCodex.resolvedDefaults.image).toMatchObject({
      providerId: "codex-cli",
      modelId: "codex-image",
    });
    expect(legacyCodex.activeImageProvider).toBe("codex");

    const legacyGemini = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        codex: { enabled: true, imageGenerationEnabled: true },
        media: {
          imageProvider: "gemini",
          geminiImageModel: "gemini-3.1-flash-image-preview",
          geminiTtsModel: "gemini-2.5-flash-preview-tts",
          geminiTtsVoice: "Leda",
        },
      }),
      configuredProviders: ["openai", "google"],
    });
    expect(legacyGemini.resolvedDefaults.image).toMatchObject({
      providerId: "google",
      modelId: "nano-banana-2.1",
    });
    expect(legacyGemini.activeImageProvider).toBe("gemini");
  });

  it("respects pressmake-procedural enabled toggle and fills protocol default models for empty custom image/speech lists", () => {
    // Finding #5: disabling pressmake-procedural hides its sfx/music models
    const disabledProc = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        providers: {
          "pressmake-procedural": { enabled: false },
        },
      }),
      configuredProviders: [],
    });
    const procEntry = disabledProc.providers.find((p) => p.id === "pressmake-procedural");
    expect(procEntry?.enabled).toBe(false);
    expect(procEntry?.connected).toBe(true);
    expect(disabledProc.sfxAvailable).toBe(false);
    expect(disabledProc.musicAvailable).toBe(false);
    expect(disabledProc.availableModels.sfx).toEqual([]);
    expect(disabledProc.availableModels.music).toEqual([]);
    expect(disabledProc.resolvedDefaults.sfx).toBeNull();
    expect(disabledProc.resolvedDefaults.music).toBeNull();

    // Finding #6: empty imageModels/speechModels on custom providers receive protocol defaults
    const emptyModelCustoms = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        customProviders: [
          {
            id: "local-openai-img",
            displayName: "Local OpenAI Img/Speech",
            enabled: true,
            baseUrl: "http://127.0.0.1:8101/v1",
            capabilities: ["image", "speech"],
            llmProtocol: "openai-completions",
            imageProtocol: "openai-images",
            speechProtocol: "openai-speech",
            llmModels: [],
            imageModels: [],
            speechModels: [],
          },
          {
            id: "local-gemini-mirror",
            displayName: "Local Gemini Mirror",
            enabled: true,
            baseUrl: "http://127.0.0.1:8102/v1beta",
            capabilities: ["image", "speech"],
            llmProtocol: "google-generative-ai",
            imageProtocol: "gemini-image",
            speechProtocol: "gemini-tts",
            llmModels: [],
            imageModels: [],
            speechModels: [],
          },
          {
            id: "local-or-img",
            displayName: "Local OpenRouter Img",
            enabled: true,
            baseUrl: "http://127.0.0.1:8103/v1",
            capabilities: ["image"],
            llmProtocol: "openai-completions",
            imageProtocol: "openrouter-chat-image",
            llmModels: [],
            imageModels: [],
            speechModels: [],
          },
        ],
      }),
      configuredProviders: [],
    });
    expect(
      emptyModelCustoms.availableModels.image.map((m) => `${m.providerId}:${m.modelId}`),
    ).toEqual([
      "local-openai-img:gpt-image-2.6",
      "local-gemini-mirror:nano-banana-2.1",
      "local-or-img:google/gemini-2.5-flash-image-preview",
    ]);
    expect(
      emptyModelCustoms.availableModels.speech.map((m) => `${m.providerId}:${m.modelId}`),
    ).toEqual([
      "local-openai-img:tts-1",
      "local-gemini-mirror:gemini-3.1-flash-tts-preview",
    ]);
  });
});

describe("Protocol Media Adapters (media-adapters.ts)", () => {
  it("generates images via OpenAI-compat /images/generations (b64_json, size mapping, transparent background, keyless loopback, URL download & redaction)", async () => {
    const png = makeTinyPng();
    const jpeg = makeFakeJpeg();
    const secret = "sk-openai-media-secret-999999999";

    const seenRequests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/images/generations")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenRequests.push({ url, auth: headers.get("authorization"), body });
        if (body.model === "dall-e-3") {
          return new Response(
            JSON.stringify({ data: [{ url: "https://cdn.example.invalid/generated.jpg" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://cdn.example.invalid/generated.jpg") {
        // Must NEVER forward Authorization header when downloading image URL
        expect(headers.get("authorization")).toBeNull();
        return new Response(new Uint8Array(jpeg), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    // 1. gpt-image-1 with 16:9 + transparentBackground -> size 1536x1024 + background="transparent"
    const res1 = await generateImageWithOpenAiCompat({
      baseUrl: "https://api.openai.com/v1/",
      apiKey: secret,
      providerId: "openai",
      model: "gpt-image-1",
      prompt: "pixel art potion bottle",
      aspectRatio: "16:9",
      transparentBackground: true,
      fetchImpl: fetchMock,
    });
    expect(res1.mediaType).toBe("image/png");
    expect(res1.provider).toBe("openai");
    expect(res1.model).toBe("gpt-image-1");
    expect(seenRequests[0]).toMatchObject({
      url: "https://api.openai.com/v1/images/generations",
      auth: `Bearer ${secret}`,
      body: {
        model: "gpt-image-1",
        size: "1536x1024",
        background: "transparent",
      },
    });

    // 2. dall-e-3 with 9:16 -> size 1024x1536, no background param, bounded URL download -> JPEG sniffed
    const res2 = await generateImageWithOpenAiCompat({
      baseUrl: "https://api.openai.com/v1",
      apiKey: secret,
      providerId: "openai",
      model: "dall-e-3",
      prompt: "tall lighthouse",
      aspectRatio: "9:16",
      transparentBackground: true,
      fetchImpl: fetchMock,
    });
    expect(res2.mediaType).toBe("image/jpeg");
    expect(seenRequests[1]?.body.size).toBe("1024x1536");
    expect(seenRequests[1]?.body.background).toBeUndefined();

    // 3. Keyless localhost ComfyUI/Flux gateway omits Authorization header
    const res3 = await generateImageWithOpenAiCompat({
      baseUrl: "http://127.0.0.1:8188/v1",
      providerId: "local-comfy",
      model: "flux-dev",
      prompt: "isometric grass tile",
      aspectRatio: "4:3",
      fetchImpl: fetchMock,
    });
    expect(res3.provider).toBe("local-comfy");
    expect(seenRequests[2]?.auth).toBeNull();
    expect(seenRequests[2]?.body.size).toBe("1536x1024");

    // 4. Rejects oversized URL download (> 16 MiB)
    const oversizedFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ url: "https://cdn.example.invalid/huge.png" }] }),
          { status: 200 },
        );
      }
      return new Response(new Uint8Array(10), {
        status: 200,
        headers: { "content-length": String(17 * 1024 * 1024) },
      });
    });
    await expect(
      generateImageWithOpenAiCompat({
        baseUrl: "https://api.openai.com/v1",
        apiKey: secret,
        prompt: "huge",
        fetchImpl: oversizedFetch,
      }),
    ).rejects.toThrow(/exceeds maximum allowed limit/);

    // 5. Redacts API key from HTTP errors
    const errFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { message: `Invalid token ${secret}` } }), { status: 401 }),
    );
    try {
      await generateImageWithOpenAiCompat({
        baseUrl: "https://api.openai.com/v1",
        apiKey: secret,
        prompt: "secret leak check",
        fetchImpl: errFetch,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).toContain("[REDACTED_SECRET]");
    }
  });

  it("generates images via OpenRouter /chat/completions with reference images, extracts from images[] and content[], and redacts keys", async () => {
    const png = makeTinyPng();
    const secret = "sk-or-v1-secret-openrouter-7777777";
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Here is your sprite.",
                images: [
                  {
                    type: "image_url",
                    image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res1 = await generateImageWithOpenRouterChat({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: secret,
      providerId: "openrouter",
      model: "google/gemini-2.5-flash-image-preview",
      prompt: "cozy fishing boat",
      aspectRatio: "16:9",
      referenceImages: [{ dataBase64: png.toString("base64"), mediaType: "image/png" }],
      fetchImpl: fetchMock,
    });
    expect(res1.mediaType).toBe("image/png");
    expect(res1.provider).toBe("openrouter");
    expect(capturedBody?.modalities).toEqual(["image", "text"]);
    expect(capturedBody?.image_config).toEqual({ aspect_ratio: "16:9" });
    const msgContent = (capturedBody?.messages as Array<{ content: Array<{ type: string }> }>)[0]?.content;
    expect(msgContent?.map((p) => p.type)).toEqual(["image_url", "text"]);

    // Also handles image returned inside message.content array parts
    const contentPartFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [
                  { type: "text", text: "Done" },
                  {
                    type: "image_url",
                    image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const res2 = await generateImageWithOpenRouterChat({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: secret,
      prompt: "treasure chest",
      fetchImpl: contentPartFetch,
    });
    expect(res2.mediaType).toBe("image/png");

    // Redacts key on error
    const failFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { message: `Denied ${secret}` } }), { status: 403 }),
    );
    try {
      await generateImageWithOpenRouterChat({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: secret,
        prompt: "fail",
        fetchImpl: failFetch,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).toContain("[REDACTED_SECRET]");
    }
  });

  it("generates speech via OpenAI-compat /audio/speech supporting WAV header parsing, MP3 fallback, keyless loopback, and redaction", async () => {
    const wav = wrapPcm16LeToWav(Buffer.alloc(48000), 24000, 1); // 1.0s at 24kHz mono 16-bit
    const mp3 = makeFakeMp3(16000);
    const secret = "sk-openai-tts-secret-444444444";

    let lastReq: { auth: string | null; body: Record<string, unknown> } | undefined;
    const wavFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      lastReq = {
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      };
      return new Response(new Uint8Array(wav), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      });
    });

    const wavRes = await generateSpeechWithOpenAiCompat({
      baseUrl: "https://api.openai.com/v1",
      apiKey: secret,
      providerId: "openai",
      model: "gpt-4o-mini-tts",
      voice: "coral",
      stylePrompt: "Warm game narrator",
      text: "Welcome aboard!",
      fetchImpl: wavFetch,
    });
    expect(wavRes.mediaType).toBe("audio/wav");
    expect(wavRes.sampleRate).toBe(24000);
    expect(wavRes.durationSec).toBeCloseTo(1.0, 5);
    expect(wavRes.provider).toBe("openai");
    expect(wavRes.voice).toBe("coral");
    expect(lastReq?.auth).toBe(`Bearer ${secret}`);
    expect(lastReq?.body).toMatchObject({
      model: "gpt-4o-mini-tts",
      voice: "coral",
      response_format: "wav",
      instructions: "Warm game narrator",
    });

    // MP3 fallback + keyless localhost gateway
    const mp3Fetch = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBeNull();
      return new Response(new Uint8Array(mp3), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    });
    const mp3Res = await generateSpeechWithOpenAiCompat({
      baseUrl: "http://127.0.0.1:8880/v1",
      providerId: "local-kokoro",
      model: "kokoro-v1",
      voice: "af_bella",
      text: "Local voice line",
      fetchImpl: mp3Fetch,
    });
    expect(mp3Res.mediaType).toBe("audio/mpeg");
    expect(mp3Res.sampleRate).toBe(44100);
    expect(mp3Res.durationSec).toBeGreaterThan(0.5);
    expect(mp3Res.provider).toBe("local-kokoro");

    // Redacts key on error
    const errFetch = vi.fn<typeof fetch>(async () =>
      new Response(`Unauthorized key ${secret}`, { status: 401 }),
    );
    try {
      await generateSpeechWithOpenAiCompat({
        baseUrl: "https://api.openai.com/v1",
        apiKey: secret,
        text: "fail",
        fetchImpl: errFetch,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).toBe("Speech synthesis failed (HTTP 401)");
    }
  });

  it("dispatches all image and speech protocols via generateImageViaProtocol & generateSpeechViaProtocol", async () => {
    const png = makeTinyPng();
    const pcm = Buffer.alloc(24000);

    // Codex CLI protocol dispatch
    const codexMock = vi.fn(async () => ({ bytes: png, mediaType: "image/png" as const }));
    const codexRes = await generateImageViaProtocol({
      protocol: "codex-cli",
      providerId: "codex-cli",
      prompt: "shield icon",
      codexImageImpl: codexMock,
    });
    expect(codexRes.provider).toBe("codex-cli");
    expect(codexRes.model).toBe("codex-image");
    expect(codexMock).toHaveBeenCalledTimes(1);

    // Custom Gemini mirror baseUrl dispatch (both image & speech)
    let seenMirrorUrl = "";
    const geminiMirrorFetch = vi.fn<typeof fetch>(async (input, init) => {
      seenMirrorUrl = String(input);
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
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }],
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const mirrorImg = await generateImageViaProtocol({
      protocol: "gemini-image",
      providerId: "gemini-mirror",
      baseUrl: "http://127.0.0.1:9001/v1beta",
      model: "gemini-2.5-flash-image",
      prompt: "castle",
      fetchImpl: geminiMirrorFetch,
    });
    expect(mirrorImg.provider).toBe("gemini-mirror");
    expect(seenMirrorUrl).toBe("http://127.0.0.1:9001/v1beta/models/gemini-2.5-flash-image:generateContent");

    const mirrorTts = await generateSpeechViaProtocol({
      protocol: "gemini-tts",
      providerId: "gemini-mirror",
      baseUrl: "http://127.0.0.1:9001/v1beta",
      model: "gemini-3.1-flash-tts-preview",
      voice: "Leda",
      text: "Mirror voice test",
      fetchImpl: geminiMirrorFetch,
    });
    expect(mirrorTts.provider).toBe("gemini-mirror");
    expect(mirrorTts.mediaType).toBe("audio/wav");
    expect(mirrorTts.durationSec).toBeCloseTo(0.5, 5);
  });

  it("supports providerId/modelId overrides and .mp3 audio output in unified host tools", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pressmake-host-tools-mp3-"));
    try {
      const ops = createRestrictedWorkspaceOps(ws);
      const png = makeTinyPng();
      const mp3 = makeFakeMp3(2048);

      const generateImage = vi.fn(async (args) => ({
        bytesBase64: png.toString("base64"),
        mediaType: "image/png" as const,
        provider: args.providerId ?? "openai",
        model: args.modelId ?? "gpt-image-1",
        costUsd: 0,
      }));
      const generateTts = vi.fn(async (args) => ({
        bytesBase64: mp3.toString("base64"),
        mediaType: "audio/mpeg" as const,
        sampleRate: 44100,
        durationSec: 0.4,
        provider: args.providerId ?? "local-kokoro",
        model: args.model ?? "kokoro-v1",
        voice: args.voice ?? "af_bella",
        costUsd: 0,
      }));

      const ctx = { workspaceDir: ws, ops, mode: "execute" as const, callbacks: { generateImage, generateTts } };
      const imgRes = await executeUnifiedHostTool(ctx, "pressmake_generate_image", {
        prompt: "hero",
        outputPath: "assets/hero.png",
        providerId: "openrouter",
        modelId: "openai/gpt-5-image-mini",
      });
      expect(imgRes.ok).toBe(true);
      expect(generateImage).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: "openrouter",
          modelId: "openai/gpt-5-image-mini",
        }),
      );

      const ttsRes = await executeUnifiedHostTool(ctx, "pressmake_generate_tts", {
        text: "Stage clear!",
        outputPath: "assets/audio/clear.mp3",
        providerId: "local-kokoro",
        modelId: "kokoro-v1",
        voice: "af_bella",
      });
      expect(ttsRes.ok).toBe(true);
      expect(ttsRes.details).toMatchObject({
        outputPath: "assets/audio/clear.mp3",
        mediaType: "audio/mpeg",
        provider: "local-kokoro",
        model: "kokoro-v1",
      });
      expect(generateTts).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: "local-kokoro",
          model: "kokoro-v1",
          voice: "af_bella",
        }),
      );
      const written = await readFile(path.join(ws, "assets/audio/clear.mp3"));
      expect(written.equals(mp3)).toBe(true);

      // Mismatched extension (.wav for audio/mpeg) fails cleanly
      const mismatch = await executeUnifiedHostTool(ctx, "pressmake_generate_tts", {
        text: "Mismatch",
        outputPath: "assets/audio/clear.wav",
      });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.text).toContain(".mp3");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("blocks SSRF targets and unvalidated redirects during image URL downloads while allowing loopback providers and validated HTTPS redirects", async () => {
    const png = makeTinyPng();
    const secret = "sk-ssrf-test-secret-123456";

    const runWithReturnedUrl = async (
      providerBaseUrl: string,
      returnedUrl: string,
      extraFetch?: (url: string, init?: RequestInit) => Response | Promise<Response>,
    ) => {
      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/images/generations")) {
          return new Response(JSON.stringify({ data: [{ url: returnedUrl }] }), { status: 200 });
        }
        if (extraFetch) return extraFetch(url, init);
        return new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } });
      });
      const res = await generateImageWithOpenAiCompat({
        baseUrl: providerBaseUrl,
        ...(providerBaseUrl.startsWith("https://") ? { apiKey: secret } : {}),
        prompt: "ssrf check",
        fetchImpl: fetchMock,
      });
      return { res, fetchMock };
    };

    // Remote provider returning loopback, link-local metadata, private IP, IPv6-mapped IPv4, credentials, or plain HTTP must fail BEFORE fetching the URL
    for (const badUrl of [
      "http://127.0.0.1:8080/internal.png",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/secret.png",
      "https://[::ffff:169.254.169.254]/meta.png",
      "https://user:pass@cdn.example.invalid/img.png",
      "http://cdn.example.invalid/plain-http.png",
    ]) {
      await expect(runWithReturnedUrl("https://api.openai.com/v1", badUrl)).rejects.toThrow(
        /loopback|public HTTPS|embedded credentials/i,
      );
    }

    // Redirect to metadata IP must be blocked on the redirect hop
    await expect(
      runWithReturnedUrl("https://api.openai.com/v1", "https://cdn.example.invalid/start.png", (url, init) => {
        expect(init?.redirect).toBe("manual");
        if (url === "https://cdn.example.invalid/start.png") {
          return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/meta.png" } });
        }
        throw new Error(`Should never fetch ${url}`);
      }),
    ).rejects.toThrow(/public HTTPS/i);

    // Validated HTTPS redirect hop succeeds without forwarding Authorization
    const okRedirect = await runWithReturnedUrl(
      "https://api.openai.com/v1",
      "https://cdn.example.invalid/start.png",
      (url, init) => {
        expect(init?.redirect).toBe("manual");
        if (url === "https://cdn.example.invalid/start.png") {
          return new Response(null, { status: 302, headers: { location: "https://assets.example.invalid/final.png" } });
        }
        return new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } });
      },
    );
    expect(okRedirect.res.mediaType).toBe("image/png");

    // Loopback provider IS allowed to return a loopback image URL
    const okLoopback = await runWithReturnedUrl(
      "http://127.0.0.1:8188/v1",
      "http://127.0.0.1:8188/output/img.png",
    );
    expect(okLoopback.res.mediaType).toBe("image/png");
    await expect(runWithReturnedUrl(
      "http://127.0.0.1:8188/v1",
      "http://127.0.0.1:8189/output/img.png",
    )).rejects.toThrow(/configured loopback origin/);
    await expect(runWithReturnedUrl(
      "http://127.0.0.1:8188/v1",
      "https://cdn.example.invalid/start.png",
      () => new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:8188/output/img.png" },
      }),
    )).rejects.toThrow(/configured loopback origin/);
  });

  it("passes checked DNS answers to the image socket and rechecks DNS on redirects", async () => {
    const publicAddress = { address: "8.8.8.8", family: 4 };
    const localAddress = { address: "::ffff:127.0.0.1", family: 6 };
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
      host: string, options: LookupAllOptions, callback: (err: null, addresses: LookupAddress[]) => void,
    ) => {
      expect(options.all).toBe(true);
      callback(null, host === "next.example.invalid" ? [publicAddress, localAddress] : [publicAddress]);
    }) as typeof dns.lookup);
    const attemptedConnections = vi.fn();
    let imageUrl = "https://cdn.example.invalid/image.png";
    const transport = mockImageTransport((url, options, addresses) => {
      expect(options.agent).toBe(false);
      if (options.method === "POST") {
        return { body: Buffer.from(JSON.stringify({ data: [{ url: imageUrl }] })) };
      }
      expect(options.headers).toEqual({ "Accept-Encoding": "identity" });
      attemptedConnections(url.hostname, addresses);
      return url.pathname === "/start.png"
        ? { statusCode: 302, headers: { location: "https://next.example.invalid/image.png" } }
        : { body: makeTinyPng() };
    });
    const request = { baseUrl: "https://api.openai.com/v1", apiKey: "fixture-key", prompt: "test image" };
    try {
      await expect(generateImageWithOpenAiCompat(request)).resolves.toMatchObject({ mediaType: "image/png" });
      expect(attemptedConnections).toHaveBeenCalledExactlyOnceWith("cdn.example.invalid", [publicAddress]);
      expect(lookup).toHaveBeenCalledTimes(2);
      imageUrl = "https://cdn.example.invalid/start.png";
      await expect(generateImageWithOpenAiCompat(request)).rejects.toThrow(/did not resolve to an allowed address/);
      expect(attemptedConnections).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls.map(([host]) => host)).toEqual([
        "api.openai.com", "cdn.example.invalid", "api.openai.com", "cdn.example.invalid", "next.example.invalid",
      ]);
    } finally {
      transport.mockRestore();
      lookup.mockRestore();
    }
  });

  it("redacts credentials before truncating media provider diagnostics", async () => {
    const apiKey = "fixtureOpaqueTokenWithNoProviderPrefix";
    const detail = (length: number) => "x".repeat(length - 23) + " " + apiKey;
    const base = { apiKey, prompt: "test image" };
    const compat = generateImageWithOpenAiCompat({
      ...base,
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: async () => Response.json({ error: { message: detail(400) } }, { status: 401 }),
    });
    const geminiHttp = generateImageWithGemini({
      ...base,
      fetchImpl: async () => new Response(detail(400), { status: 401 }),
    });
    const geminiNoImage = generateImageWithGemini({
      ...base,
      fetchImpl: async () => Response.json({ candidates: [{ content: { parts: [{ text: detail(200) }] } }] }),
    });
    const results = await Promise.allSettled([compat, geminiHttp, geminiNoImage]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status !== "rejected") continue;
      expect(result.reason.message).toContain("[REDACTED_SECRET]");
      expect(result.reason.message).not.toContain("fixtureOpaqueToken");
    }
  });

  it("recovers Fake-IP image downloads on built-in OpenAI/Google hosts via DoH and blocks redirects to custom Fake-IP hosts and tampered DoH", async () => {
    clearProviderDnsCache();
    const pinnedConnections: Array<{ host: string; addresses: LookupAddress[]; servername: string | undefined; rejectUnauthorized: boolean | undefined }> = [];
    const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((
      host: string,
      _options: LookupAllOptions,
      callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
    ) => {
      if (host === "api.openai.com") callback(null, [{ address: "192.0.2.4", family: 4 }]);
      else if (host === "generativelanguage.googleapis.com") callback(null, [{ address: "192.0.2.96", family: 4 }]);
      else if (host === "oaidalleapiprodscus.blob.core.windows.net") callback(null, [{ address: "198.18.0.15", family: 4 }]);
      else callback(null, [{ address: "192.0.2.50", family: 4 }]); // custom host on Fake-IP -> must be blocked
    }) as typeof dns.lookup);

    let nextImageUrl = "https://api.openai.com/files/sprite.png";
    let dohAnswerIp = "104.18.6.192";
    const transport = mockImageTransport((url, options, addresses) => {
      if (options.method === "POST") {
        return { body: Buffer.from(JSON.stringify({ data: [{ url: nextImageUrl }] })) };
      }
      expect(options.headers).toEqual({ "Accept-Encoding": "identity" });
      pinnedConnections.push({
        host: url.hostname,
        addresses,
        servername: options.servername,
        rejectUnauthorized: options.rejectUnauthorized,
      });
      return url.pathname === "/redirect-to-evil.png"
        ? { statusCode: 302, headers: { location: "https://evil.example.com/payload.png" } }
        : { body: makeTinyPng() };
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const rawUrl = String(input);
      const host = new URL(rawUrl).searchParams.get("name") ?? "";
      return new Response(
        JSON.stringify({ Status: 0, Answer: [{ name: `${host}.`, type: 1, data: dohAnswerIp }] }),
        { status: 200, headers: { "content-type": "application/dns-json" } },
      );
    });

    const baseReq = { baseUrl: "https://api.openai.com/v1", apiKey: "sk-img-fakeip-canary-999", prompt: "hero" };
    try {
      // 1. Built-in api.openai.com image download on Fake-IP 192.0.2.4 -> DoH pins 104.18.6.192 with strict TLS
      await expect(generateImageWithOpenAiCompat(baseReq)).resolves.toMatchObject({ mediaType: "image/png" });
      expect(pinnedConnections[0]).toEqual({
        host: "api.openai.com",
        addresses: [{ address: "104.18.6.192", family: 4 }],
        servername: "api.openai.com",
        rejectUnauthorized: true,
      });

      // 2. Built-in generativelanguage.googleapis.com image download on Fake-IP 192.0.2.96 -> DoH pins public IP
      nextImageUrl = "https://generativelanguage.googleapis.com/files/sprite.png";
      dohAnswerIp = "142.250.190.42";
      await expect(generateImageWithOpenAiCompat(baseReq)).resolves.toMatchObject({ mediaType: "image/png" });
      expect(pinnedConnections[1]).toEqual({
        host: "generativelanguage.googleapis.com",
        addresses: [{ address: "142.250.190.42", family: 4 }],
        servername: "generativelanguage.googleapis.com",
        rejectUnauthorized: true,
      });

      // 3. Redirect from built-in Azure OpenAI Blob host to custom Fake-IP host evil.example.com -> HARD BLOCKED
      nextImageUrl = "https://oaidalleapiprodscus.blob.core.windows.net/redirect-to-evil.png";
      dohAnswerIp = "20.209.10.20";
      await expect(generateImageWithOpenAiCompat(baseReq)).rejects.toThrow(/did not resolve to an allowed address/);
      expect(pinnedConnections.map((c) => c.host)).not.toContain("evil.example.com");

      // 4. Malicious DoH returning cloud metadata 169.254.169.254 -> REJECTED without leaking API key
      clearProviderDnsCache();
      nextImageUrl = "https://api.openai.com/files/poisoned.png";
      dohAnswerIp = "169.254.169.254";
      await expect(generateImageWithOpenAiCompat(baseReq)).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).toMatch(/did not resolve to an allowed address/i);
        expect(msg).not.toContain(baseReq.apiKey);
        return true;
      });
    } finally {
      fetchSpy.mockRestore();
      transport.mockRestore();
      lookupSpy.mockRestore();
      clearProviderDnsCache();
    }
  });

  it("blocks Fake-IP on custom image API hosts, including a built-in host from another provider", async () => {
    const dohFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected DoH request");
    });
    const dnsLookup = vi.spyOn(dns, "lookup").mockImplementation(((
      _hostname: string, _options: LookupAllOptions,
      callback: (err: null, addresses: LookupAddress[]) => void,
    ) => callback(null, [{ address: "198.18.0.10", family: 4 }])) as typeof dns.lookup);
    try {
      for (const provider of [
        { baseUrl: "https://image-proxy.example/v1" },
        { baseUrl: "https://openrouter.ai/api/v1" },
        { baseUrl: "https://api.openai.com/v1", providerId: "custom-image" },
      ]) {
        await expect(generateImageWithOpenAiCompat({ ...provider, apiKey: "fixture-key", prompt: "Hero" }))
          .rejects.toThrow(/did not resolve to an allowed address/);
      }
      expect(dohFetch).not.toHaveBeenCalled();
    } finally {
      dnsLookup.mockRestore();
      dohFetch.mockRestore();
    }
  });

  it("refuses credentialed image API redirects without forwarding the request or exposing the location", async () => {
    const apiKey = "fixture-image-key";
    const location = "https://artifacts.example/image.png?token=fixture-signed-token";
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init).toMatchObject({ method: "POST", redirect: "manual" });
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key") ?? headers.get("authorization")).toContain(apiKey);
      return Response.redirect(location, 307);
    });
    const request = { apiKey, prompt: "Hero", fetchImpl };
    for (const generate of [
      () => generateImageWithGemini(request),
      () => generateImageWithOpenAiCompat({ ...request, baseUrl: "https://api.openai.com/v1" }),
      () => generateImageWithOpenRouterChat({ ...request, baseUrl: "https://openrouter.ai/api/v1" }),
      () => generateImageViaProtocol({
        ...request, protocol: "gemini-image", providerId: "custom-google", baseUrl: "https://gemini.example/v1beta",
      }),
    ]) {
      await expect(generate()).rejects.toThrow(/^Image generation refused an API redirect$/);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("keeps ambiguous speech errors unconfirmed and omits foreign diagnostics", async () => {
    const apiKey = "fixture-speech-key";
    const diagnostic = `HTTP 401 ${apiKey} raw-body-marker https://audio.example/?token=fixture-signed-token`;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError(diagnostic, { cause: Object.assign(new Error("DNS failed"), { code: "ENOTFOUND" }) });
    });
    for (const generate of [
      () => generateSpeechWithOpenAiCompat({ baseUrl: "https://api.openai.com/v1", apiKey, text: "Line", fetchImpl }),
      () => generateSpeechViaProtocol({ protocol: "gemini-tts", providerId: "google", apiKey, text: "Line", fetchImpl }),
      () => generateSpeechViaProtocol({
        protocol: "gemini-tts", providerId: "custom-google", baseUrl: "https://gemini.example/v1beta", apiKey, text: "Line", fetchImpl,
      }),
    ]) {
      await expect(generate()).rejects.toSatisfy((err: Error) => {
        expect(classifyAudioProviderError(err)).toMatchObject({ reasonCode: "network_error", confirmedNotExecuted: false });
        expect(err.message).not.toMatch(/fixture-speech-key|fixture-signed-token|raw-body-marker|HTTP 401/);
        return true;
      });
    }
  });

  it("keeps a Gemini audio response with an untrusted failure reason unconfirmed", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      promptFeedback: { blockReason: "HTTP 401 fixture-raw-body" },
    }));
    await expect(generateSpeechViaProtocol({
      protocol: "gemini-tts", providerId: "google", apiKey: "fixture-speech-key", text: "Line", fetchImpl,
    })).rejects.toSatisfy((err: Error) => {
      expect(classifyAudioProviderError(err)).toMatchObject({
        reasonCode: "invalid_payload", confirmedNotExecuted: false,
      });
      expect(err.message).not.toMatch(/HTTP 401|fixture-raw-body/);
      return true;
    });
  });
});
