import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  AiSettingsSchema,
  ELEVENLABS_SPEECH_VOICES,
} from "@pressmake/protocol";
import {
  AudioNetworkPreConnectError,
  BUILTIN_PROVIDER_DEFINITIONS,
  DEFAULT_ELEVENLABS_MUSIC_MODEL,
  DEFAULT_ELEVENLABS_SFX_MODEL,
  DEFAULT_ELEVENLABS_TTS_MODEL,
  DEFAULT_ELEVENLABS_VOICE_ID,
  ElevenLabsPreExecutionError,
  MAX_ELEVENLABS_ERROR_BODY_BYTES,
  ProviderDnsError,
  classifyAudioProviderError,
  estimateAudioBudgetSummary,
  generateMusicViaProtocol,
  generateMusicWithElevenLabs,
  generateSfxViaProtocol,
  generateSfxWithElevenLabs,
  generateSpeechViaProtocol,
  generateTtsWithElevenLabs,
  getSpeechVoicesForProtocol,
  isMp3Buffer,
  isWavBuffer,
  parseElevenLabsErrorResponse,
  resolveMediaCapabilitiesStatus,
} from "./index.js";

function makeFakeMp3(payloadBytes = 16000): Buffer {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frameBytes = 417; // MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding.
  const bytes = Buffer.alloc(id3.length + Math.max(1, Math.round(payloadBytes / frameBytes)) * frameBytes);
  bytes.set(id3);
  for (let offset = id3.length; offset < bytes.length; offset += frameBytes) bytes.set(frameHeader, offset);
  return bytes;
}

describe("ElevenLabs Audio Adapters (elevenlabs-audio.ts)", () => {
  it("generates TTS via /text-to-speech/{voice}?output_format=mp3_44100_128 with xi-api-key and dispatches via generateSpeechViaProtocol", async () => {
    const mp3 = makeFakeMp3(16000);
    const secret = "xi-el-tts-secret-111111111";
    const seen: Array<{ url: string; xiKey: string | null; auth: string | null; body: Record<string, unknown> }> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        xiKey: headers.get("xi-api-key"),
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(new Uint8Array(mp3), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    });

    const res = await generateTtsWithElevenLabs({
      apiKey: secret,
      text: "Welcome to the dungeon!",
      fetchImpl: fetchMock,
    });
    expect(res.mediaType).toBe("audio/mpeg");
    expect(res.sampleRate).toBe(44100);
    expect(res.durationSec).toBeCloseTo(1.0, 1);
    expect(res.provider).toBe("elevenlabs");
    expect(res.model).toBe(DEFAULT_ELEVENLABS_TTS_MODEL);
    expect(res.voice).toBe(DEFAULT_ELEVENLABS_VOICE_ID);
    expect(isMp3Buffer(Buffer.from(res.bytesBase64, "base64"))).toBe(true);
    expect(seen[0]).toEqual({
      url: `https://api.elevenlabs.io/v1/text-to-speech/${DEFAULT_ELEVENLABS_VOICE_ID}?output_format=mp3_44100_128`,
      xiKey: secret,
      auth: null,
      body: {
        text: "Welcome to the dungeon!",
        model_id: "eleven_flash_v2_5",
      },
    });

    // Dispatch via generateSpeechViaProtocol with custom voice & keyless loopback
    const dispatched = await generateSpeechViaProtocol({
      protocol: "elevenlabs-tts",
      providerId: "local-elevenlabs",
      baseUrl: "http://127.0.0.1:9911/v1",
      voice: "EXAVITQu4vr4xnSDxMaL",
      model: "eleven_v4",
      text: "Quest complete!",
      fetchImpl: fetchMock,
    });
    expect(dispatched.provider).toBe("local-elevenlabs");
    expect(dispatched.model).toBe("eleven_v4");
    expect(dispatched.voice).toBe("EXAVITQu4vr4xnSDxMaL");
    expect(seen[1]).toEqual({
      url: "http://127.0.0.1:9911/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL?output_format=mp3_44100_128",
      xiKey: null,
      auth: null,
      body: {
        text: "Quest complete!",
        model_id: "eleven_v4",
      },
    });
  });

  it("generates SFX via /sound-generation using eleven_text_to_sound_v3 and supports duration_seconds, prompt_influence, and loop", async () => {
    const mp3 = makeFakeMp3(32000);
    const secret = "xi-el-sfx-secret-222222222";
    let capturedUrl = "";
    let capturedKey: string | null = null;
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedKey = new Headers(init?.headers).get("xi-api-key");
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(new Uint8Array(mp3), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    });

    const res = await generateSfxViaProtocol({
      protocol: "elevenlabs-sfx",
      providerId: "elevenlabs",
      apiKey: secret,
      prompt: "metallic sword parry sparks",
      durationSec: 2.0,
      promptInfluence: 0.65,
      loop: true,
      fetchImpl: fetchMock,
    });
    expect(res.mediaType).toBe("audio/mpeg");
    expect(res.provider).toBe("elevenlabs");
    expect(res.model).toBe(DEFAULT_ELEVENLABS_SFX_MODEL);
    expect(res.sampleRate).toBe(44100);
    expect(res.durationSec).toBeCloseTo(2.0, 1);
    expect(capturedUrl).toBe("https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128");
    expect(capturedKey).toBe(secret);
    expect(capturedBody).toEqual({
      text: "metallic sword parry sparks",
      model_id: "eleven_text_to_sound_v3",
      duration_seconds: 2.0,
      prompt_influence: 0.65,
      loop: true,
    });
  });

  it("generates Music via /music using music_v2_5 with force_instrumental and music_length_ms", async () => {
    const mp3 = makeFakeMp3(48000);
    const secret = "xi-el-music-secret-333333333";
    let capturedUrl = "";
    let capturedKey: string | null = null;
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedKey = new Headers(init?.headers).get("xi-api-key");
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(new Uint8Array(mp3), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    });

    const res = await generateMusicViaProtocol({
      protocol: "elevenlabs-music",
      providerId: "elevenlabs",
      apiKey: secret,
      prompt: "upbeat cozy harbor acoustic guitar loop",
      durationSec: 15.5,
      instrumental: true,
      fetchImpl: fetchMock,
    });
    expect(res.mediaType).toBe("audio/mpeg");
    expect(res.provider).toBe("elevenlabs");
    expect(res.model).toBe(DEFAULT_ELEVENLABS_MUSIC_MODEL);
    expect(res.sampleRate).toBe(44100);
    expect(capturedUrl).toBe("https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128");
    expect(capturedKey).toBe(secret);
    expect(capturedBody).toEqual({
      prompt: "upbeat cozy harbor acoustic guitar loop",
      model_id: "music_v2_5",
      force_instrumental: true,
      music_length_ms: 15500,
    });
  });

  it("enforces API key on non-loopback endpoints, rejects invalid binary payloads and >16 MiB audio, and redacts secrets on 401/429/500", async () => {
    const secret = "xi-secret-do-not-leak-987654321";

    // Missing key on remote URL
    await expect(
      generateSfxWithElevenLabs({ prompt: "click" }),
    ).rejects.toThrow(/xi-api-key/i);

    // Rejects non-audio JSON body returned with HTTP 200
    const badPayloadFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      generateTtsWithElevenLabs({
        apiKey: secret,
        text: "hello",
        fetchImpl: badPayloadFetch,
      }),
    ).rejects.toThrow(/invalid binary audio payload/i);

    // Rejects oversized audio (>16 MiB via content-length)
    const oversizedFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(16), {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": String(17 * 1024 * 1024) },
      }),
    );
    await expect(
      generateMusicWithElevenLabs({
        apiKey: secret,
        prompt: "huge track",
        fetchImpl: oversizedFetch,
      }),
    ).rejects.toThrow(/exceeds maximum allowed limit/i);

    // Accepts raw MPEG sync MP3 (without ID3 header) and WAV binary audio
    const rawMp3 = makeFakeMp3(8000).subarray(10);
    const rawMp3Fetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(rawMp3), { status: 200, headers: { "content-type": "audio/mpeg" } }),
    );
    const rawMp3Res = await generateSfxWithElevenLabs({
      apiKey: secret,
      prompt: "short click",
      fetchImpl: rawMp3Fetch,
    });
    expect(rawMp3Res.mediaType).toBe("audio/mpeg");
    expect(rawMp3Res.sampleRate).toBe(44100);

    // Rejects out-of-range durationSec / promptInfluence
    await expect(
      generateSfxWithElevenLabs({ apiKey: secret, prompt: "zap", durationSec: 0.1 }),
    ).rejects.toThrow(/0\.5 and 30/);
    await expect(
      generateSfxWithElevenLabs({ apiKey: secret, prompt: "zap", promptInfluence: 1.5 }),
    ).rejects.toThrow(/0 and 1/);
    await expect(
      generateMusicWithElevenLabs({ apiKey: secret, prompt: "bgm", durationSec: 1 }),
    ).rejects.toThrow(/3 and 600/);

    // Redacts secrets across 401, 422 (detail array), 429, and 500 responses
    for (const [status, body] of [
      [401, JSON.stringify({ detail: { message: `Invalid key ${secret}` } })],
      [422, JSON.stringify({ detail: [{ msg: `Bad input with ${secret}` }] })],
      [429, JSON.stringify({ detail: `Rate limit hit for ${secret}` })],
      [500, `Upstream crash with token ${secret}`],
    ] as const) {
      const errFetch = vi.fn<typeof fetch>(async () => new Response(body, { status }));
      try {
        await generateSfxWithElevenLabs({
          apiKey: secret,
          prompt: "laser zap",
          fetchImpl: errFetch,
        });
        expect.unreachable(`expected HTTP ${status} to throw`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).toContain(`HTTP ${status}`);
        expect(msg).not.toContain(secret);
        expect(msg).not.toMatch(/Invalid key|Bad input|Rate limit hit|Upstream crash/);
      }
    }
  });

  it("dispatches procedural-wav fallback for both SFX and Music using @pressmake/core synth", async () => {
    const sfx = await generateSfxViaProtocol({
      protocol: "procedural-wav",
      providerId: "pressmake-procedural",
      prompt: "retro arcade laser blast",
      durationSec: 0.3,
    });
    expect(sfx.mediaType).toBe("audio/wav");
    expect(sfx.provider).toBe("pressmake-procedural");
    expect(sfx.model).toBe("procedural-sfx");
    expect(sfx.sampleRate).toBe(44100);
    expect(sfx.durationSec).toBeCloseTo(0.3, 2);
    expect(isWavBuffer(Buffer.from(sfx.bytesBase64, "base64"))).toBe(true);

    const bgm = await generateMusicViaProtocol({
      protocol: "procedural-wav",
      providerId: "pressmake-procedural",
      prompt: "8-bit pixel adventure chiptune loop",
      durationSec: 2.0,
    });
    expect(bgm.mediaType).toBe("audio/wav");
    expect(bgm.provider).toBe("pressmake-procedural");
    expect(bgm.model).toBe("procedural-bgm");
    expect(bgm.sampleRate).toBe(44100);
    expect(bgm.durationSec).toBeCloseTo(2.0, 2);
    expect(isWavBuffer(Buffer.from(bgm.bytesBase64, "base64"))).toBe(true);
  });

  it("computes estimateAudioBudgetSummary accurately across ok, warn, and heavy budgets", () => {
    const smallMp3 = estimateAudioBudgetSummary(new Uint8Array(32 * 1024), "audio/mpeg", 2.0);
    expect(smallMp3).toEqual({
      bytes: 32 * 1024,
      kb: 32,
      mediaType: "audio/mpeg",
      bitrateKbps: 131.1,
      budgetStatus: "ok",
    });
    expect(smallMp3.recommendation).toBeUndefined();

    const mediumWav = estimateAudioBudgetSummary(new Uint8Array(256 * 1024), "audio/wav", 3.0);
    expect(mediumWav.budgetStatus).toBe("warn");
    expect(mediumWav.recommendation).toMatch(/MP3/i);

    const heavyWav = estimateAudioBudgetSummary(new Uint8Array(600 * 1024), "audio/wav", 6.8);
    expect(heavyWav.budgetStatus).toBe("heavy");
    expect(heavyWav.recommendation).toMatch(/MP3/i);

    const heavyMp3 = estimateAudioBudgetSummary(new Uint8Array(2 * 1024 * 1024), "audio/mpeg", 120);
    expect(heavyMp3.budgetStatus).toBe("heavy");
    expect(heavyMp3.recommendation).toMatch(/1\.5 MiB/i);
  });
});

describe("Provider Registry Extensions (elevenlabs, tripo, meshy)", () => {
  it("registers elevenlabs, tripo, and meshy built-in providers and ElevenLabs voices", () => {
    const ids = BUILTIN_PROVIDER_DEFINITIONS.map((d) => d.id);
    expect(ids).toContain("elevenlabs");
    expect(ids).toContain("tripo");
    expect(ids).toContain("meshy");
    expect(ids).toContain("pressmake-procedural");

    const voices = getSpeechVoicesForProtocol("elevenlabs-tts");
    expect(voices.map((v) => v.id)).toEqual(ELEVENLABS_SPEECH_VOICES.map((v) => v.id));
  });

  it("resolves elevenlabs, tripo, and meshy capabilities when connected/disconnected while keeping pressmake-procedural fallback", () => {
    // Disconnected -> procedural SFX/Music fallback active, 3D unavailable
    const disconnected = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({}),
      configuredProviders: [],
    });
    expect(disconnected.sfxAvailable).toBe(true);
    expect(disconnected.musicAvailable).toBe(true);
    expect(disconnected.model3dAvailable).toBe(false);
    expect(disconnected.resolvedDefaults.sfx?.providerId).toBe("pressmake-procedural");
    expect(disconnected.resolvedDefaults.music?.providerId).toBe("pressmake-procedural");
    expect(disconnected.resolvedDefaults.model3d).toBeNull();

    // ElevenLabs + Tripo + Meshy connected
    const connected = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({}),
      configuredProviders: ["elevenlabs", "tripo", "meshy"],
    });
    expect(connected.speechAvailable).toBe(true);
    expect(connected.sfxAvailable).toBe(true);
    expect(connected.musicAvailable).toBe(true);
    expect(connected.model3dAvailable).toBe(true);

    expect(connected.resolvedDefaults.speech).toMatchObject({
      providerId: "elevenlabs",
      modelId: "eleven_flash_v2_5",
      protocol: "elevenlabs-tts",
    });
    expect(connected.resolvedDefaults.speech?.voices?.map((v) => v.id)).toEqual(
      ELEVENLABS_SPEECH_VOICES.map((v) => v.id),
    );
    expect(connected.resolvedDefaults.sfx).toMatchObject({
      providerId: "elevenlabs",
      modelId: "eleven_text_to_sound_v3",
      protocol: "elevenlabs-sfx",
    });
    expect(connected.resolvedDefaults.music).toMatchObject({
      providerId: "elevenlabs",
      modelId: "music_v2_5",
      protocol: "elevenlabs-music",
    });
    // Procedural fallback remains selectable alongside ElevenLabs
    expect(connected.availableModels.sfx.map((m) => `${m.providerId}:${m.modelId}`)).toEqual([
      "elevenlabs:eleven_text_to_sound_v3",
      "elevenlabs:eleven_text_to_sound_v2",
      "pressmake-procedural:procedural-sfx",
    ]);
    expect(connected.availableModels.music.map((m) => `${m.providerId}:${m.modelId}`)).toEqual([
      "elevenlabs:music_v2_5",
      "elevenlabs:music_v1",
      "pressmake-procedural:procedural-bgm",
    ]);

    // Tripo + Meshy 3D models populated
    expect(connected.availableModels.model3d.map((m) => `${m.providerId}:${m.modelId}`)).toEqual([
      "tripo:v3.0-20250812",
      "tripo:v3.1-20260211",
      "tripo:P2-20260801",
      "meshy:meshy-6",
      "meshy:meshy-7",
      "meshy:meshy-t2.5",
    ]);
    expect(connected.resolvedDefaults.model3d).toMatchObject({
      providerId: "tripo",
      modelId: "v3.0-20250812",
      protocol: "tripo-3d",
    });

    // Disabling Tripo falls back to Meshy; custom mediaDefaults model IDs honored
    const meshyOnly = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        providers: {
          tripo: { enabled: false },
          elevenlabs: { enabled: false },
        },
        mediaDefaults: {
          model3d: { providerId: "meshy", modelId: "meshy-7-custom" },
        },
      }),
      configuredProviders: ["elevenlabs", "tripo", "meshy"],
    });
    expect(meshyOnly.resolvedDefaults.model3d).toMatchObject({
      providerId: "meshy",
      modelId: "meshy-7-custom",
      protocol: "meshy-3d",
    });
    expect(meshyOnly.resolvedDefaults.sfx?.providerId).toBe("pressmake-procedural");
    expect(meshyOnly.resolvedDefaults.music?.providerId).toBe("pressmake-procedural");
  });

  it("populates sfx, music, and model3d capabilities for keyless loopback custom providers", () => {
    const customStatus = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        providers: {
          "pressmake-procedural": { enabled: false },
        },
        customProviders: [
          {
            id: "local-media-gw",
            displayName: "Local Audio & 3D Gateway",
            enabled: true,
            baseUrl: "http://127.0.0.1:9450/v1",
            capabilities: ["speech", "sfx", "music", "model3d"],
            speechProtocol: "elevenlabs-tts",
            sfxProtocol: "elevenlabs-sfx",
            musicProtocol: "elevenlabs-music",
            model3dProtocol: "meshy-3d",
            llmModels: [],
            imageModels: [],
            speechModels: [],
            sfxModels: [],
            musicModels: [],
            model3dModels: [],
          },
        ],
      }),
      configuredProviders: [],
    });
    expect(customStatus.speechAvailable).toBe(true);
    expect(customStatus.sfxAvailable).toBe(true);
    expect(customStatus.musicAvailable).toBe(true);
    expect(customStatus.model3dAvailable).toBe(true);
    expect(customStatus.resolvedDefaults.speech).toMatchObject({
      providerId: "local-media-gw",
      modelId: "eleven_flash_v2_5",
      protocol: "elevenlabs-tts",
    });
    expect(customStatus.resolvedDefaults.sfx).toMatchObject({
      providerId: "local-media-gw",
      modelId: "eleven_text_to_sound_v3",
      protocol: "elevenlabs-sfx",
    });
    expect(customStatus.resolvedDefaults.music).toMatchObject({
      providerId: "local-media-gw",
      modelId: "music_v2_5",
      protocol: "elevenlabs-music",
    });
    expect(customStatus.resolvedDefaults.model3d).toMatchObject({
      providerId: "local-media-gw",
      modelId: "meshy-6",
      protocol: "meshy-3d",
    });
  });
});

it("requires HTTPS for ElevenLabs, refuses API redirects, and strips signed diagnostic URLs", async () => {
  const apiKey = "fixture-unprefixed-secret";
  const url = "https://cdn.example.test/private-path/audio.mp3?signature=private-query";
  const fetchImpl = vi.fn<typeof fetch>();
  await expect(generateSfxWithElevenLabs({ apiKey, prompt: "coin", baseUrl: "http://audio.example.test/v1", fetchImpl }))
    .rejects.toThrow(/HTTPS/);
  expect(fetchImpl).not.toHaveBeenCalled();
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: url } }));
  await expect(generateMusicWithElevenLabs({ apiKey, prompt: "ambient", fetchImpl })).rejects.toThrow(/refused an API redirect/);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: "manual", headers: { "xi-api-key": apiKey } });
  fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ detail: `OPAQUE_BODY_CANARY ${url} with ${apiKey}` }), { status: 500 }));
  await expect(generateSfxWithElevenLabs({ apiKey, prompt: "coin", fetchImpl })).rejects.toThrow(
    /^ElevenLabs SFX: upstream server error \(HTTP 500\)$/,
  );
  fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(makeFakeMp3()), {
    headers: { "content-type": "audio/wav; private=OPAQUE_HEADER_CANARY" },
  }));
  await expect(generateSfxWithElevenLabs({ apiKey, prompt: "coin", fetchImpl })).rejects.toThrow(
    /^ElevenLabs SFX returned invalid binary audio payload \(expected MP3, WAV, Ogg, FLAC, or M4A with matching MIME and positive duration\)$/,
  );
  fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(makeFakeMp3())));
  await expect(generateSfxWithElevenLabs({ prompt: "coin", baseUrl: "http://[::1]:9900", fetchImpl }))
    .resolves.toMatchObject({ mediaType: "audio/mpeg" });
});

it("trusts explicit pre-connect markers and leaves ambiguous socket failures unconfirmed", async () => {
  const secret = "xi-canary-preconnect-secret-777777";

  for (const preErr of [
    new ProviderDnsError(`Audio host did not resolve to an allowed address (${secret})`, "host_blocked"),
    new AudioNetworkPreConnectError(`Audio host blocked ${secret}`),
  ]) {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw preErr;
    });
    await expect(
      generateSfxWithElevenLabs({ apiKey: secret, prompt: "laser", fetchImpl }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ElevenLabsPreExecutionError);
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.confirmedNotExecuted).toBe(true);
      expect(classified.reasonCode).toBe("network_error");
      expect((err as Error).message).not.toContain(secret);
      return true;
    });
  }

  let lookupFailure: NodeJS.ErrnoException | null = null;
  const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((
    _host: string,
    _options: LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
  ) => {
    callback(lookupFailure, lookupFailure ? [] : [{ address: "127.0.0.1", family: 4 }]);
  }) as typeof dns.lookup);
  try {
    for (const code of [null, "ENOTFOUND", "EAI_AGAIN"]) {
      lookupFailure = code ? Object.assign(new Error(`DNS ${secret}`), { code }) : null;
      await expect(generateSfxWithElevenLabs({ apiKey: secret, prompt: "shield clang" }))
        .rejects.toSatisfy((err: Error) => {
          expect(err).toBeInstanceOf(ElevenLabsPreExecutionError);
          expect(classifyAudioProviderError(err)).toMatchObject({
            confirmedNotExecuted: true, reasonCode: "network_error",
          });
          expect(err.message).not.toContain(secret);
          return true;
        });
    }
  } finally {
    lookupSpy.mockRestore();
  }

  for (const postErr of [
    Object.assign(new Error(`Request timed out ${secret}`), { name: "TimeoutError" }),
    Object.assign(new Error(`socket hang up ${secret}`), { code: "ECONNRESET" }),
    new TypeError(`fetch failed: ECONNRESET ${secret}`),
    new TypeError(`fetch failed ${secret}`, {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  ]) {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw postErr;
    });
    await expect(
      generateMusicWithElevenLabs({ apiKey: secret, prompt: "ambient loop", fetchImpl }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).not.toBeInstanceOf(ElevenLabsPreExecutionError);
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.confirmedNotExecuted).toBe(false);
      expect((err as Error).message).not.toContain(secret);
      return true;
    });
  }
});

it("confirms a refused loopback connection before sending an ElevenLabs POST", async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await expect(generateSfxWithElevenLabs({
    baseUrl: `http://127.0.0.1:${port}/v1`, prompt: "Clang", timeoutMs: 2_000,
  })).rejects.toSatisfy((err: Error) => {
    expect(classifyAudioProviderError(err)).toMatchObject({ reasonCode: "network_error", confirmedNotExecuted: true });
    return true;
  });
});

it.each(["reset", "mid-response", "abort", "timeout"])(
  "keeps a native %s after receiving an ElevenLabs POST unconfirmed",
  async (failure) => {
    const apiKey = "fixture-elevenlabs-api-key";
    const abort = new AbortController();
    const received: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.once("end", () => {
        received.push(body);
        if (failure === "reset") request.socket.destroy();
        if (failure === "mid-response") {
          response.writeHead(200, { "content-type": "audio/mpeg", "content-length": 100 });
          response.write("fixture-response-canary", () => setImmediate(() => response.destroy()));
        }
        if (failure === "abort") abort.abort(new Error(`fixture abort ${apiKey}`));
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      await expect(generateSfxWithElevenLabs({
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey, prompt: "Clang", signal: abort.signal,
        timeoutMs: failure === "timeout" ? 300 : 2_000,
      })).rejects.toSatisfy((err: Error) => {
        expect(classifyAudioProviderError(err)).toMatchObject({
          reasonCode: failure === "abort" || failure === "timeout" ? "timeout" : "network_error",
          confirmedNotExecuted: false,
        });
        expect(err.message).not.toMatch(/fixture-elevenlabs-api-key|fixture-response-canary/);
        return true;
      });
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0]!)).toMatchObject({ text: "Clang" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

describe("Item 99 · ElevenLabs bounded safe error parsing & stream cancellation", () => {
  it.each([
    {
      label: "current detail.type/code subscription_required",
      status: 402,
      body: { detail: { type: "payment_required", code: "subscription_required", message: "Upgrade plan for user@corp.test /Users/alice/key.txt" } },
      expectedCode: "subscription_required",
      expectedCategory: "auth_or_plan",
      expectedReason: "auth_failed",
    },
    {
      label: "current detail.code feature_not_available",
      status: 402,
      body: { detail: { type: "payment_required", code: "feature_not_available", message: "Music API disabled for account_id=acct_9912" } },
      expectedCode: "feature_not_available",
      expectedCategory: "auth_or_plan",
      expectedReason: "capability_unsupported",
    },
    {
      label: "current detail.code model_access_denied",
      status: 402,
      body: { detail: { type: "payment_required", code: "model_access_denied", message: "music_v2_5 unavailable for org_id=org_77" } },
      expectedCode: "model_access_denied",
      expectedCategory: "model_unavailable",
      expectedReason: "model_invalid",
    },
    {
      label: "legacy detail.status insufficient_credits",
      status: 402,
      body: { detail: { status: "insufficient_credits", message: "Balance 0 for alice@example.com with xi-secret-canary-402" } },
      expectedCode: "insufficient_credits",
      expectedCategory: "credits_or_quota",
      expectedReason: "quota_or_rate_limited",
    },
    {
      label: "legacy detail.status quota_exceeded",
      status: 402,
      body: { detail: { status: "quota_exceeded", message: "Monthly quota exceeded at C:\\Users\\dev\\secret.env" } },
      expectedCode: "quota_exceeded",
      expectedCategory: "credits_or_quota",
      expectedReason: "quota_or_rate_limited",
    },
    {
      label: "429 rate_limit_exceeded with Retry-After",
      status: 429,
      headers: { "retry-after": "2", "request-id": "3c807fc4c3a1705f9638ecc764a91c01" },
      body: { detail: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Too fast for xi-secret-canary-402" } },
      expectedCode: "rate_limit_exceeded",
      expectedCategory: "rate_or_concurrency",
      expectedReason: "quota_or_rate_limited",
      expectedRetryAfterMs: 2000,
      expectedRequestId: "3c807fc4c3a1705f9638ecc764a91c01",
    },
    {
      label: "429 concurrent_limit_exceeded",
      status: 429,
      headers: { "x-request-id": "359d14ac-67b4-4716-ab03-76719a2f85aa" },
      body: { detail: { status: "concurrent_limit_exceeded", message: "Too many parallel jobs" } },
      expectedCode: "concurrent_limit_exceeded",
      expectedCategory: "rate_or_concurrency",
      expectedReason: "quota_or_rate_limited",
      expectedRequestId: "359d14ac-67b4-4716-ab03-76719a2f85aa",
    },
  ])("parses $label cleanly without leaking secrets, accounts, or paths", async ({
    status,
    headers,
    body,
    expectedCode,
    expectedCategory,
    expectedReason,
    expectedRetryAfterMs,
    expectedRequestId,
  }) => {
    const secret = "xi-secret-canary-402";
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...(headers ?? {}) },
      }),
    );

    await expect(
      generateMusicWithElevenLabs({ apiKey: secret, prompt: "f1 qualifying tension loop", fetchImpl }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ElevenLabsPreExecutionError);
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.reasonCode).toBe(expectedReason);
      expect(classified.httpStatus).toBe(status);
      expect(classified.confirmedNotExecuted).toBe(true);
      expect(classified.providerErrorCode).toBe(expectedCode);
      expect(classified.providerErrorCategory).toBe(expectedCategory);
      if (expectedRetryAfterMs !== undefined) {
        expect(classified.retryAfterMs).toBe(expectedRetryAfterMs);
      }
      if (expectedRequestId !== undefined) {
        expect(classified.providerRequestId).toBe(expectedRequestId);
      }
      const msg = (err as Error).message;
      expect(msg).toContain(expectedCode);
      expect(msg).toContain(`HTTP ${status}`);
      expect(msg).not.toMatch(/xi-secret-canary-402|user@corp\.test|alice@example\.com|acct_9912|org_77|\/Users\/alice|C:\\Users/i);
      return true;
    });
  });

  it("never fabricates account status on unknown 402 (HTML, malformed JSON, empty, or unknown code) and drops poisoned request IDs", async () => {
    const secret = "xi-secret-unknown-402";
    const cases = [
      { body: "<html><body>402 Payment Required for admin@corp.test</body></html>", contentType: "text/html" },
      { body: "{malformed json detail: xi-secret-unknown-402", contentType: "application/json" },
      { body: "", contentType: "application/json" },
      { body: JSON.stringify({ detail: { code: "unknown_future_billing_code", message: `secret ${secret}` } }), contentType: "application/json" },
    ];

    for (const c of cases) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        new Response(c.body, {
          status: 402,
          headers: {
            "content-type": c.contentType,
            "request-id": `sk_poisoned_${secret}`,
          },
        }),
      );
      await expect(
        generateMusicWithElevenLabs({ apiKey: secret, prompt: "ambient race loop", fetchImpl }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ElevenLabsPreExecutionError);
        const classified = classifyAudioProviderError(err, [secret]);
        expect(classified.httpStatus).toBe(402);
        expect(classified.providerErrorCode).toBeUndefined();
        expect(classified.providerErrorCategory).toBe("payment_unknown");
        expect(classified.providerRequestId).toBeUndefined();
        expect(classified.confirmedNotExecuted).toBe(true);
        const msg = (err as Error).message;
        expect(msg).toContain("HTTP 402");
        expect(msg).not.toMatch(/insufficient_credits|subscription_required|model_access_denied|admin@corp\.test|xi-secret-unknown-402|<html>/i);
        return true;
      });
    }
  });

  it("caps error stream reads at 8 KiB, cancels remaining tail immediately, and handles heartbeat stalls cleanly", async () => {
    const secret = "xi-secret-stream-8kib";

    // 1. Cap the parsed prefix at 8 KiB and cancel without trusting unclosed JSON.
    let chunksPulled = 0;
    let bytesPulled = 0;
    const cancelOversized = vi.fn();
    const prefix = Buffer.from(
      `{"detail":{"type":"payment_required","code":"insufficient_credits","request_id":"req_trunc_ok_1","message":"`,
      "utf8",
    );
    const filler = Buffer.alloc(4096, 0x41); // 4 KiB chunks of 'A'
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          bytesPulled += prefix.byteLength;
          controller.enqueue(prefix);
          return;
        }
        if (chunksPulled <= 16) {
          bytesPulled += filler.byteLength;
          controller.enqueue(filler);
          return;
        }
        controller.enqueue(Buffer.from(`${secret}"}}`, "utf8"));
        controller.close();
      },
      cancel() {
        cancelOversized();
      },
    }, new CountQueuingStrategy({ highWaterMark: 0 }));
    const oversizedFetch = vi.fn<typeof fetch>(async () =>
      new Response(oversizedStream, {
        status: 402,
        headers: { "content-type": "application/json", "content-length": String(64 * 1024) },
      }),
    );
    await expect(
      generateMusicWithElevenLabs({ apiKey: secret, prompt: "race bgm", fetchImpl: oversizedFetch }),
    ).rejects.toSatisfy((err: unknown) => {
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.providerErrorCategory).toBe("payment_unknown");
      expect(classified.providerErrorCode).toBeUndefined();
      expect(classified.providerRequestId).toBeUndefined();
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).message.length).toBeLessThan(200);
      return true;
    });
    expect(cancelOversized).toHaveBeenCalledOnce();
    expect(bytesPulled).toBeLessThanOrEqual(MAX_ELEVENLABS_ERROR_BODY_BYTES + 4096);
    expect(chunksPulled).toBeLessThan(6); // Never drained all 16 chunks!

    // 2. Slow heartbeat stream on HTTP 402 -> bounded by errorReadTimeoutMs, cancels cleanly, still classifies HTTP 402!
    const cancelHeartbeat = vi.fn();
    let timer: ReturnType<typeof setInterval> | undefined;
    const heartbeatStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("   ", "utf8"));
        timer = setInterval(() => {
          try {
            controller.enqueue(Buffer.from(" ", "utf8"));
          } catch {
            if (timer) clearInterval(timer);
          }
        }, 15);
      },
      cancel() {
        if (timer) clearInterval(timer);
        cancelHeartbeat();
      },
    });
    const heartbeatFetch = vi.fn<typeof fetch>(async () =>
      new Response(heartbeatStream, { status: 402, headers: { "content-type": "application/json" } }),
    );
    const started = Date.now();
    await expect(
      generateMusicWithElevenLabs({
        apiKey: secret,
        prompt: "race bgm",
        fetchImpl: heartbeatFetch,
        errorReadTimeoutMs: 80,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.httpStatus).toBe(402);
      expect(classified.providerErrorCategory).toBe("payment_unknown");
      return true;
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(cancelHeartbeat).toHaveBeenCalledOnce();

    // 3. Caller AbortSignal aborts while reading slow error stream -> cancels stream immediately and rejects aborted
    const cancelAbort = vi.fn();
    const callerAbort = new AbortController();
    let streamStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => { streamStarted = resolve; });
    const abortableStream = new ReadableStream<Uint8Array>({
      start() {
        streamStarted();
      },
      cancel() {
        cancelAbort();
      },
    });
    const abortFetch = vi.fn<typeof fetch>(async () =>
      new Response(abortableStream, { status: 402, headers: { "content-type": "application/json" } }),
    );
    const pending = generateMusicWithElevenLabs({
      apiKey: secret,
      prompt: "race bgm",
      signal: callerAbort.signal,
      fetchImpl: abortFetch,
      errorReadTimeoutMs: 5_000,
    });
    const rejection = expect(pending).rejects.toThrow(/aborted/i);
    await waitStarted;
    await Promise.resolve();
    callerAbort.abort(new DOMException("user cancelled", "AbortError"));
    await rejection;
    expect(cancelAbort).toHaveBeenCalledOnce();
  });

  it("verifies 402, 403, 429, oversized body, and redirect non-forwarding over a real loopback HTTP stub", async () => {
    const secret = "xi-loopback-stub-secret-999";
    let mode: "402-sub" | "402-model" | "403" | "429" | "oversized" | "307" = "402-sub";
    const seenHeaders: Array<{ url: string; xiKey: string | undefined }> = [];

    const server = createServer((req, res) => {
      seenHeaders.push({ url: req.url ?? "", xiKey: req.headers["xi-api-key"] as string | undefined });
      req.resume();
      if (mode === "307") {
        res.writeHead(307, { location: "/redirected-target" });
        res.end();
        return;
      }
      if (mode === "402-sub") {
        res.writeHead(402, { "content-type": "application/json", "request-id": "a3beb1c4c3a1705f9638ecc764a94952" });
        res.end(JSON.stringify({ detail: { type: "payment_required", code: "subscription_required", message: `Need Pro for ${secret}` } }));
        return;
      }
      if (mode === "402-model") {
        res.writeHead(402, { "content-type": "application/json", "request-id": "a3beb1c4c3a1705f9638ecc764a94953" });
        res.end(JSON.stringify({ detail: { code: "model_access_denied", message: "music_v2_5 denied" } }));
        return;
      }
      if (mode === "403") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: { status: "feature_not_available", message: "forbidden" } }));
        return;
      }
      if (mode === "429") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1.5" });
        res.end(JSON.stringify({ detail: { code: "concurrent_limit_exceeded", message: "busy" } }));
        return;
      }
      res.writeHead(402, { "content-type": "application/json" });
      res.write(`{"detail":{"code":"quota_exceeded","message":"`);
      res.end(`${"X".repeat(32 * 1024)}${secret}"}}`);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    try {
      mode = "402-sub";
      await expect(generateMusicWithElevenLabs({ baseUrl, apiKey: secret, prompt: "f1 theme" }))
        .rejects.toSatisfy((e: unknown) => {
          const c = classifyAudioProviderError(e, [secret]);
          expect(c).toMatchObject({
            httpStatus: 402,
            providerErrorCode: "subscription_required",
            providerErrorCategory: "auth_or_plan",
            providerRequestId: "a3beb1c4c3a1705f9638ecc764a94952",
            confirmedNotExecuted: true,
          });
          expect((e as Error).message).not.toContain(secret);
          return true;
        });

      mode = "402-model";
      await expect(generateMusicWithElevenLabs({ baseUrl, apiKey: secret, prompt: "f1 theme" }))
        .rejects.toSatisfy((e: unknown) => {
          expect(classifyAudioProviderError(e, [secret])).toMatchObject({
            httpStatus: 402,
            providerErrorCode: "model_access_denied",
            providerErrorCategory: "model_unavailable",
            providerRequestId: "a3beb1c4c3a1705f9638ecc764a94953",
          });
          return true;
        });

      mode = "403";
      await expect(generateMusicWithElevenLabs({ baseUrl, apiKey: secret, prompt: "f1 theme" }))
        .rejects.toSatisfy((e: unknown) => {
          expect(classifyAudioProviderError(e, [secret])).toMatchObject({
            httpStatus: 403,
            providerErrorCode: "feature_not_available",
            reasonCode: "capability_unsupported",
          });
          return true;
        });

      mode = "429";
      await expect(generateMusicWithElevenLabs({ baseUrl, apiKey: secret, prompt: "f1 theme" }))
        .rejects.toSatisfy((e: unknown) => {
          expect(classifyAudioProviderError(e, [secret])).toMatchObject({
            httpStatus: 429,
            providerErrorCode: "concurrent_limit_exceeded",
            retryAfterMs: 1500,
          });
          return true;
        });

      mode = "oversized";
      await expect(generateMusicWithElevenLabs({ baseUrl, apiKey: secret, prompt: "f1 theme" }))
        .rejects.toSatisfy((e: unknown) => {
          expect(classifyAudioProviderError(e, [secret])).toMatchObject({
            httpStatus: 402,
            providerErrorCategory: "payment_unknown",
          });
          expect(classifyAudioProviderError(e).providerErrorCode).toBeUndefined();
          expect((e as Error).message).not.toContain(secret);
          return true;
        });

      mode = "307";
      await expect(generateMusicWithElevenLabs({ baseUrl, apiKey: secret, prompt: "f1 theme" }))
        .rejects.toThrow(/refused an API redirect/);
      expect(seenHeaders.some((h) => h.url === "/redirected-target")).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("parses direct error response unit cases safely via parseElevenLabsErrorResponse", () => {
    const parsed = parseElevenLabsErrorResponse({
      operation: "ElevenLabs Music",
      status: 402,
      bodyText: JSON.stringify({ detail: { status: "only_for_creator+", message: "secret" } }),
      headers: new Headers({ "request-id": "account_handle", "x-request-id": "a3beb1c4c3a1705f9638ecc764a94955" }),
    });
    expect(parsed).toMatchObject({
      httpStatus: 402,
      providerErrorCode: "subscription_required",
      providerErrorCategory: "auth_or_plan",
      providerRequestId: "a3beb1c4c3a1705f9638ecc764a94955",
      confirmedNotExecuted: true,
    });
  });

  it.each([409, 429, 503])("does not turn an incompatible HTTP %s into a confirmed model rejection", (status) => {
    const parsed = parseElevenLabsErrorResponse({
      operation: "ElevenLabs Music",
      status,
      bodyText: JSON.stringify({ detail: { code: "model_access_denied", message: "opaque" } }),
    });
    expect(parsed.providerErrorCode).toBeUndefined();
    expect(parsed.confirmedNotExecuted).toBe(status === 429);
  });

  it("does not infer denial from conflicting current and legacy fields", () => {
    const parsed = parseElevenLabsErrorResponse({
      operation: "ElevenLabs Music",
      status: 402,
      bodyText: JSON.stringify({ detail: { code: "model_access_denied", status: "insufficient_credits" } }),
    });
    expect(parsed.providerErrorCategory).toBe("payment_unknown");
    expect(parsed.providerErrorCode).toBeUndefined();
  });

  it("reads an error byte stream up to exactly 8 KiB and does not wait for pending cancellation", async () => {
    let bytesRead = 0;
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream({
      type: "bytes",
      pull(controller) {
        const request = controller.byobRequest!;
        const view = request.view!;
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x20);
        bytesRead += view.byteLength;
        request.respond(view.byteLength);
      },
      cancel,
    });
    await expect(generateMusicWithElevenLabs({
      apiKey: "fixture",
      prompt: "race ambience",
      fetchImpl: async () => new Response(stream, { status: 402 }),
    })).rejects.toThrow(/provider reason unspecified/);
    expect(bytesRead).toBe(MAX_ELEVENLABS_ERROR_BODY_BYTES);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
