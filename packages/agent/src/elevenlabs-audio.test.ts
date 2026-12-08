import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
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

it("classifies pre-connect lookup/DNS/connect-refused errors as confirmedNotExecuted=true while keeping post-connect timeout/reset as unknown_outcome and redacting canaries", async () => {
  const secret = "xi-canary-preconnect-secret-777777";

  // 1. Pre-connect errors via fetchImpl (ProviderDnsError, AudioNetworkPreConnectError, ENOTFOUND, EAI_AGAIN, ECONNREFUSED)
  for (const preErr of [
    new ProviderDnsError(`Audio host did not resolve to an allowed address (${secret})`, "host_blocked"),
    new AudioNetworkPreConnectError(`Audio host blocked ${secret}`),
    Object.assign(new Error(`getaddrinfo ENOTFOUND api.elevenlabs.io ${secret}`), { code: "ENOTFOUND" }),
    new TypeError(`fetch failed ${secret}`, {
      cause: Object.assign(new Error("getaddrinfo EAI_AGAIN api.elevenlabs.io"), { code: "EAI_AGAIN" }),
    }),
    new TypeError(`fetch failed ${secret}`, {
      cause: Object.assign(new Error("connect ECONNREFUSED 34.8.184.191:443"), { code: "ECONNREFUSED" }),
    }),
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

  // 2. Native requestAudioHttp pre-connect DNS block (loopback returned for api.elevenlabs.io) -> confirmedNotExecuted=true
  const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((
    _host: string,
    _options: LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
  ) => {
    callback(null, [{ address: "127.0.0.1", family: 4 }]);
  }) as typeof dns.lookup);
  try {
    await expect(
      generateSfxWithElevenLabs({ apiKey: secret, prompt: "shield clang" }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ElevenLabsPreExecutionError);
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.confirmedNotExecuted).toBe(true);
      expect(classified.reasonCode).toBe("network_error");
      expect((err as Error).message).not.toContain(secret);
      return true;
    });
  } finally {
    lookupSpy.mockRestore();
  }

  // 3. Post-connect / ambiguous transport failures (TimeoutError, ECONNRESET, mid-stream drop) -> confirmedNotExecuted=false
  for (const postErr of [
    Object.assign(new Error(`Request timed out ${secret}`), { name: "TimeoutError" }),
    Object.assign(new Error(`socket hang up ${secret}`), { code: "ECONNRESET" }),
    new TypeError(`fetch failed: ECONNRESET ${secret}`),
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
