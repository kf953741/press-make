import { describe, expect, it, vi } from "vitest";
import { synthesizeProceduralWavBuffer } from "@pressmake/core";
import { AiSettingsSchema, MINIMAX_SPEECH_VOICES } from "@pressmake/protocol";
import {
  AudioProviderPreExecutionError,
  DEFAULT_FAL_MUSIC_MODEL,
  DEFAULT_FAL_SFX_MODEL,
  DEFAULT_MINIMAX_MUSIC_MODEL,
  DEFAULT_MINIMAX_TTS_MODEL,
  DEFAULT_MINIMAX_VOICE_ID,
  MAX_EXTERNAL_AUDIO_BYTES,
  generateAudioWithOpenAiCompat,
  generateMusicViaProtocol,
  generateMusicWithFal,
  generateMusicWithMiniMax,
  generateSfxViaProtocol,
  generateSfxWithFal,
  generateSpeechViaProtocol,
  generateTtsWithMiniMax,
  getSpeechVoicesForProtocol,
  isMp3Buffer,
  isWavBuffer,
  resolveMediaCapabilitiesStatus,
} from "./index.js";

function makeFakeMp3(payloadBytes = 16000): Buffer {
  // Valid ID3v2.3 header (10 bytes, size=0) + MPEG1 Layer3 128kbps 44.1kHz frame sync (FF FB 90 00)
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const body = Buffer.alloc(payloadBytes, 0xaa);
  return Buffer.concat([id3, frameHeader, body]);
}

function makeFakeWav(): Buffer {
  return synthesizeProceduralWavBuffer({ preset: "coin", durationSec: 0.25 }).wavBuffer;
}

describe("Multi-provider Audio Adapters (audio-providers.ts)", () => {
  it("generates MiniMax Music from hex MP3, base64 WAV, and SSRF-checked HTTPS URLs", async () => {
    const mp3 = makeFakeMp3(24000);
    const wav = makeFakeWav();
    const secret = "mm-music-secret-111111111";
    const calls: Array<{ url: string; auth: string | null; body?: Record<string, unknown> | undefined }> = [];

    const fetchHex = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
      });
      return Response.json({
        base_resp: { status_code: 0, status_msg: "success" },
        data: { audio: mp3.toString("hex") },
      });
    });

    const hexRes = await generateMusicViaProtocol({
      protocol: "minimax-music",
      providerId: "minimax",
      apiKey: secret,
      prompt: "cozy tavern lute and flute loop",
      durationSec: 20,
      instrumental: true,
      fetchImpl: fetchHex,
    });
    expect(hexRes.mediaType).toBe("audio/mpeg");
    expect(hexRes.provider).toBe("minimax");
    expect(hexRes.model).toBe(DEFAULT_MINIMAX_MUSIC_MODEL);
    expect(hexRes.sampleRate).toBe(44100);
    expect(isMp3Buffer(Buffer.from(hexRes.bytesBase64, "base64"))).toBe(true);
    expect(calls[0]).toEqual({
      url: "https://api.minimaxi.chat/v1/music_generation",
      auth: `Bearer ${secret}`,
      body: {
        model: "music-2.0",
        prompt: "cozy tavern lute and flute loop",
        lyrics: "[Instrumental]",
        audio_setting: { sample_rate: 44100, bitrate: 128000, format: "mp3" },
      },
    });

    // Base64 WAV auto-detected as audio/wav
    const fetchB64Wav = vi.fn<typeof fetch>(async () =>
      Response.json({
        base_resp: { status_code: 0, status_msg: "ok" },
        data: { audio: `data:audio/wav;base64,${wav.toString("base64")}` },
      }),
    );
    const wavRes = await generateMusicWithMiniMax({
      apiKey: secret,
      prompt: "retro dungeon theme",
      model: "music-1.5",
      fetchImpl: fetchB64Wav,
    });
    expect(wavRes.mediaType).toBe("audio/wav");
    expect(wavRes.model).toBe("music-1.5");
    expect(isWavBuffer(Buffer.from(wavRes.bytesBase64, "base64"))).toBe(true);

    // URL response downloads audio without leaking Authorization header
    const seenAuths: Array<{ url: string; auth: string | null }> = [];
    const fetchUrl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      seenAuths.push({ url, auth: new Headers(init?.headers).get("authorization") });
      if (url.endsWith("/music_generation")) {
        return Response.json({
          base_resp: { status_code: 0 },
          data: { audio: "https://cdn.minimaxi.test/tracks/bgm.mp3" },
        });
      }
      return new Response(new Uint8Array(mp3), { status: 200, headers: { "content-type": "audio/mpeg" } });
    });
    const urlRes = await generateMusicWithMiniMax({
      apiKey: secret,
      prompt: "starlight ambient",
      fetchImpl: fetchUrl,
    });
    expect(urlRes.mediaType).toBe("audio/mpeg");
    expect(seenAuths).toEqual([
      { url: "https://api.minimaxi.chat/v1/music_generation", auth: `Bearer ${secret}` },
      { url: "https://cdn.minimaxi.test/tracks/bgm.mp3", auth: null },
    ]);
  });

  it("generates MiniMax TTS via /t2a_v2 and dispatches via generateSpeechViaProtocol", async () => {
    const mp3 = makeFakeMp3(16000);
    const secret = "mm-tts-secret-222222222";
    let capturedUrl = "";
    let capturedAuth: string | null = null;
    let capturedBody: Record<string, unknown> | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = new Headers(init?.headers).get("authorization");
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return Response.json({
        base_resp: { status_code: 0, status_msg: "success" },
        data: { audio: mp3.toString("hex") },
      });
    });

    const res = await generateSpeechViaProtocol({
      protocol: "minimax-tts",
      providerId: "minimax",
      apiKey: secret,
      text: "勇士，欢迎来到星海港口！",
      fetchImpl: fetchMock,
    });
    expect(res.mediaType).toBe("audio/mpeg");
    expect(res.provider).toBe("minimax");
    expect(res.model).toBe(DEFAULT_MINIMAX_TTS_MODEL);
    expect(res.voice).toBe(DEFAULT_MINIMAX_VOICE_ID);
    expect(capturedUrl).toBe("https://api.minimaxi.chat/v1/t2a_v2");
    expect(capturedAuth).toBe(`Bearer ${secret}`);
    expect(capturedBody).toMatchObject({
      model: "speech-02-hd",
      text: "勇士，欢迎来到星海港口！",
      stream: false,
      voice_setting: { voice_id: "male-qn-qingse" },
    });

    // MiniMax non-zero base_resp.status_code classifies auth/param errors as pre-execution & redacts secrets
    const badCodeFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        base_resp: { status_code: 1004, status_msg: `invalid key ${secret}` },
      }),
    );
    await expect(
      generateTtsWithMiniMax({ apiKey: secret, text: "hello", fetchImpl: badCodeFetch }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(AudioProviderPreExecutionError);
      const msg = (err as Error).message;
      expect(msg).not.toContain(secret);
      expect(msg).toContain("[REDACTED_SECRET]");
      return true;
    });
  });

  it("generates fal.ai SFX and Music via https://fal.run/<model> supporting audio_file.url, audio.url, and base64", async () => {
    const mp3 = makeFakeMp3(16000);
    const wav = makeFakeWav();
    const secret = "fal-key-secret-333333333";
    const requests: Array<{ url: string; auth: string | null; body?: Record<string, unknown> | undefined }> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
      });
      if (url === "https://fal.run/fal-ai/stable-audio-25/text-to-audio") {
        return Response.json({
          audio_file: { url: "https://v3.fal.media/files/sfx-1.wav" },
        });
      }
      if (url === "https://v3.fal.media/files/sfx-1.wav") {
        return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
      }
      if (url === "https://fal.run/fal-ai/cassetteai/music-generator") {
        return Response.json({
          audio: { url: "https://v3.fal.media/files/bgm-1.mp3" },
        });
      }
      if (url === "https://v3.fal.media/files/bgm-1.mp3") {
        return new Response(new Uint8Array(mp3), { status: 200, headers: { "content-type": "audio/mpeg" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const sfx = await generateSfxViaProtocol({
      protocol: "fal-sfx",
      providerId: "fal",
      apiKey: secret,
      prompt: "heavy steel shield parry clang",
      durationSec: 2.5,
      fetchImpl: fetchMock,
    });
    expect(sfx.mediaType).toBe("audio/wav");
    expect(sfx.provider).toBe("fal");
    expect(sfx.model).toBe(DEFAULT_FAL_SFX_MODEL);
    expect(requests[0]).toEqual({
      url: "https://fal.run/fal-ai/stable-audio-25/text-to-audio",
      auth: `Key ${secret}`,
      body: { prompt: "heavy steel shield parry clang", seconds_total: 2.5 },
    });
    expect(requests[1]).toEqual({
      url: "https://v3.fal.media/files/sfx-1.wav",
      auth: null,
      body: undefined,
    });

    const music = await generateMusicViaProtocol({
      protocol: "fal-music",
      providerId: "fal",
      apiKey: secret,
      model: "fal-ai/cassetteai/music-generator",
      prompt: "high energy cyber racing synthwave loop",
      durationSec: 24,
      fetchImpl: fetchMock,
    });
    expect(music.mediaType).toBe("audio/mpeg");
    expect(music.model).toBe("fal-ai/cassetteai/music-generator");
    expect(requests[2]).toEqual({
      url: "https://fal.run/fal-ai/cassetteai/music-generator",
      auth: `Key ${secret}`,
      body: { prompt: "high energy cyber racing synthwave loop", duration: 24 },
    });

    // Base64 response support
    const b64Fetch = vi.fn<typeof fetch>(async () =>
      Response.json({ audio: { base64: mp3.toString("base64") } }),
    );
    const b64Res = await generateMusicWithFal({
      apiKey: secret,
      prompt: "gentle rain forest ambience",
      fetchImpl: b64Fetch,
    });
    expect(b64Res.mediaType).toBe("audio/mpeg");
    expect(b64Res.model).toBe(DEFAULT_FAL_MUSIC_MODEL);

    // Rejects invalid / traversal model paths before calling fetch
    const neverFetch = vi.fn<typeof fetch>();
    await expect(
      generateSfxWithFal({ apiKey: secret, prompt: "hit", model: "../evil?x=1", fetchImpl: neverFetch }),
    ).rejects.toBeInstanceOf(AudioProviderPreExecutionError);
    expect(neverFetch).not.toHaveBeenCalled();
  });

  it("supports OpenAI-compatible audio gateways for binary audio/*, JSON audio_base64/data/url, and keyless localhost", async () => {
    const mp3 = makeFakeMp3(16000);
    const wav = makeFakeWav();
    const secret = "gw-bearer-secret-444444444";

    // 1. Direct binary MP3 via /audio/sound-effects
    let seenUrl = "";
    let seenAuth: string | null = null;
    const binaryFetch = vi.fn<typeof fetch>(async (input, init) => {
      seenUrl = String(input);
      seenAuth = new Headers(init?.headers).get("authorization");
      return new Response(new Uint8Array(mp3), { status: 200, headers: { "content-type": "audio/mpeg" } });
    });
    const sfx = await generateSfxViaProtocol({
      protocol: "openai-compat-sfx",
      providerId: "my-audio-gw",
      baseUrl: "https://audio-gw.example.test/v1/",
      apiKey: secret,
      model: "custom-sfx-v2",
      prompt: "crystal chime pickup",
      durationSec: 1.2,
      promptInfluence: 0.7,
      fetchImpl: binaryFetch,
    });
    expect(sfx.mediaType).toBe("audio/mpeg");
    expect(sfx.provider).toBe("my-audio-gw");
    expect(sfx.model).toBe("custom-sfx-v2");
    expect(seenUrl).toBe("https://audio-gw.example.test/v1/audio/sound-effects");
    expect(seenAuth).toBe(`Bearer ${secret}`);

    // 2. JSON { audio_base64 } via /audio/music
    const b64Fetch = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe("https://audio-gw.example.test/v1/audio/music");
      return Response.json({ audio_base64: wav.toString("base64") });
    });
    const musicB64 = await generateMusicViaProtocol({
      protocol: "openai-compat-music",
      providerId: "my-audio-gw",
      baseUrl: "https://audio-gw.example.test/v1",
      apiKey: secret,
      prompt: "warm harbor waltz",
      durationSec: 15,
      instrumental: true,
      fetchImpl: b64Fetch,
    });
    expect(musicB64.mediaType).toBe("audio/wav");

    // 3. JSON { data } base64 string
    const dataFetch = vi.fn<typeof fetch>(async () => Response.json({ data: mp3.toString("base64") }));
    const musicData = await generateAudioWithOpenAiCompat({
      kind: "music",
      baseUrl: "https://audio-gw.example.test/v1",
      apiKey: secret,
      prompt: "desert caravan rhythm",
      fetchImpl: dataFetch,
    });
    expect(musicData.mediaType).toBe("audio/mpeg");

    // 4. Keyless localhost gateway returning same-origin loopback URL
    const localFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      if (url === "http://127.0.0.1:9988/v1/audio/sound-effects") {
        return Response.json({ url: "http://127.0.0.1:9988/files/hit.wav" });
      }
      if (url === "http://127.0.0.1:9988/files/hit.wav") {
        return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
      }
      throw new Error(`Unexpected local URL: ${url}`);
    });
    const localRes = await generateAudioWithOpenAiCompat({
      kind: "sfx",
      providerId: "local-sfx",
      baseUrl: "http://127.0.0.1:9988/v1",
      prompt: "wooden crate break",
      fetchImpl: localFetch,
    });
    expect(localRes.mediaType).toBe("audio/wav");
    expect(localRes.provider).toBe("local-sfx");
  });

  it("enforces SSRF guards, private IP blocking, 32 MiB cap, HTML/JSON magic rejection, redirect refusal, AbortSignal, and secret redaction", async () => {
    const secret = "audio-guard-secret-999999999";

    // 1. Remote providers block SSRF download targets (metadata, private IPv4/IPv6, loopback, file://, embedded creds)
    for (const evilUrl of [
      "http://169.254.169.254/latest/meta-data/iam",
      "https://10.0.0.8/internal.mp3",
      "https://192.168.1.10/audio.wav",
      "https://172.16.0.5/audio.mp3",
      "http://127.0.0.1:8080/local.mp3",
      "https://[::1]/local.mp3",
      "https://[fe80::1]/link-local.mp3",
      "file:///etc/passwd",
      "https://user:pass@cdn.example.test/a.mp3",
    ]) {
      const ssrfFetch = vi.fn<typeof fetch>(async (input) => {
        if (String(input).startsWith("https://fal.run/")) {
          return Response.json({ audio_file: { url: evilUrl } });
        }
        throw new Error(`SSRF fetch should never have reached ${String(input)}`);
      });
      await expect(
        generateSfxWithFal({ apiKey: secret, prompt: "boom", fetchImpl: ssrfFetch }),
      ).rejects.toThrow(/public HTTPS|loopback origin|protocol|credentials/i);
      expect(ssrfFetch).toHaveBeenCalledTimes(1);
    }

    // 2. Download redirect pivoting to private IP is blocked
    const redirectPivotFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith("https://fal.run/")) {
        return Response.json({ audio_file: { url: "https://cdn.example.test/start.mp3" } });
      }
      if (url === "https://cdn.example.test/start.mp3") {
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/secret" } });
      }
      throw new Error(`Unexpected pivot fetch: ${url}`);
    });
    await expect(
      generateSfxWithFal({ apiKey: secret, prompt: "boom", fetchImpl: redirectPivotFetch }),
    ).rejects.toThrow(/public HTTPS/i);
    expect(redirectPivotFetch).toHaveBeenCalledTimes(2);

    // 3. Loopback gateway cannot pivot download to a DIFFERENT loopback port
    const crossPortFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).startsWith("http://127.0.0.1:9000/")) {
        return Response.json({ url: "http://127.0.0.1:6379/dump.mp3" });
      }
      throw new Error(`Unexpected cross-port fetch: ${String(input)}`);
    });
    await expect(
      generateAudioWithOpenAiCompat({
        kind: "sfx",
        baseUrl: "http://127.0.0.1:9000/v1",
        prompt: "click",
        fetchImpl: crossPortFetch,
      }),
    ).rejects.toThrow(/configured loopback origin/i);

    // 4. Non-loopback custom gateway baseUrl rejects private IPs and plain HTTP
    const noFetch = vi.fn<typeof fetch>();
    for (const badBase of [
      "https://169.254.169.254/v1",
      "https://10.0.0.1/v1",
      "http://remote-gateway.example.test/v1",
      "https://user:pass@remote-gateway.example.test/v1",
    ]) {
      await expect(
        generateAudioWithOpenAiCompat({
          kind: "music",
          baseUrl: badBase,
          apiKey: secret,
          prompt: "loop",
          fetchImpl: noFetch,
        }),
      ).rejects.toBeInstanceOf(AudioProviderPreExecutionError);
    }
    expect(noFetch).not.toHaveBeenCalled();

    // 5. Refuses API POST redirects (prevents API key exfiltration)
    const apiRedirectFetch = vi.fn<typeof fetch>(async () =>
      new Response(null, { status: 307, headers: { location: "https://evil.example.test/steal" } }),
    );
    await expect(
      generateMusicWithMiniMax({ apiKey: secret, prompt: "loop", fetchImpl: apiRedirectFetch }),
    ).rejects.toThrow(/refused an API redirect/i);

    // 6. Enforces 32 MiB hard cap (both via content-length and streaming chunks)
    const overHeaderFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(16), {
        status: 200,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": String(MAX_EXTERNAL_AUDIO_BYTES + 1),
        },
      }),
    );
    await expect(
      generateAudioWithOpenAiCompat({
        kind: "music",
        baseUrl: "https://audio-gw.example.test/v1",
        apiKey: secret,
        prompt: "huge",
        fetchImpl: overHeaderFetch,
      }),
    ).rejects.toThrow(/exceeds maximum allowed limit/i);

    const streamOverFetch = vi.fn<typeof fetch>(async () => {
      const chunk = new Uint8Array(8 * 1024 * 1024);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 5) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk);
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "audio/mpeg" } });
    });
    await expect(
      generateAudioWithOpenAiCompat({
        kind: "music",
        baseUrl: "https://audio-gw.example.test/v1",
        apiKey: secret,
        prompt: "streaming huge",
        fetchImpl: streamOverFetch,
      }),
    ).rejects.toThrow(/exceeds maximum allowed limit/i);

    // 7. Rejects HTML & fake audio payloads (magic-byte check)
    const htmlFetch = vi.fn<typeof fetch>(async () =>
      new Response("<!DOCTYPE html><html><body>Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(
      generateAudioWithOpenAiCompat({
        kind: "sfx",
        baseUrl: "https://audio-gw.example.test/v1",
        apiKey: secret,
        prompt: "spark",
        fetchImpl: htmlFetch,
      }),
    ).rejects.toThrow(/HTML/i);

    const fakeMimeFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      }),
    );
    await expect(
      generateAudioWithOpenAiCompat({
        kind: "sfx",
        baseUrl: "https://audio-gw.example.test/v1",
        apiKey: secret,
        prompt: "spark",
        fetchImpl: fakeMimeFetch,
      }),
    ).rejects.toThrow(/audio_base64|invalid/i);

    // 8. Redacts secrets & signed URLs in upstream HTTP errors
    const signedUrl = "https://cdn.example.test/private/track.mp3?X-Amz-Signature=super-secret-sig";
    const errFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ detail: `Upstream error at ${signedUrl} for ${secret}` }), { status: 500 }),
    );
    try {
      await generateSfxWithFal({ apiKey: secret, prompt: "zap", fetchImpl: errFetch });
      expect.unreachable("expected 500 to reject");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).not.toContain("super-secret-sig");
      expect(msg).toContain("[REDACTED_SECRET]");
      expect(msg).toContain("[REDACTED_SIGNED_URL]");
    }

    // 9. Pre-aborted AbortSignal rejects immediately without calling fetch
    const ac = new AbortController();
    ac.abort(new DOMException("cancelled", "AbortError"));
    await expect(
      generateMusicWithMiniMax({ apiKey: secret, prompt: "loop", signal: ac.signal, fetchImpl: noFetch }),
    ).rejects.toThrow(/aborted/i);
    expect(noFetch).not.toHaveBeenCalled();
  });

  it("registers MiniMax and fal.ai built-in providers and resolves custom OpenAI-compat audio gateways automatically", () => {
    expect(getSpeechVoicesForProtocol("minimax-tts").map((v) => v.id)).toEqual(
      MINIMAX_SPEECH_VOICES.map((v) => v.id),
    );

    // MiniMax connected -> speech + music ready; SFX still safely falls back to pressmake-procedural
    const minimaxOnly = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({}),
      configuredProviders: ["minimax"],
    });
    expect(minimaxOnly.resolvedDefaults.speech).toMatchObject({
      providerId: "minimax",
      modelId: "speech-02-hd",
      protocol: "minimax-tts",
    });
    expect(minimaxOnly.resolvedDefaults.music).toMatchObject({
      providerId: "minimax",
      modelId: "music-2.0",
      protocol: "minimax-music",
    });
    expect(minimaxOnly.resolvedDefaults.sfx).toMatchObject({
      providerId: "pressmake-procedural",
      protocol: "procedural-wav",
    });

    // fal.ai connected -> SFX + Music ready
    const falOnly = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({}),
      configuredProviders: ["fal"],
    });
    expect(falOnly.resolvedDefaults.sfx).toMatchObject({
      providerId: "fal",
      modelId: DEFAULT_FAL_SFX_MODEL,
      protocol: "fal-sfx",
    });
    expect(falOnly.resolvedDefaults.music).toMatchObject({
      providerId: "fal",
      modelId: DEFAULT_FAL_MUSIC_MODEL,
      protocol: "fal-music",
    });

    // Backward compatibility: ElevenLabs retains priority over MiniMax/fal.ai when connected together
    const withElevenLabs = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({}),
      configuredProviders: ["elevenlabs", "minimax", "fal"],
    });
    expect(withElevenLabs.resolvedDefaults.sfx?.providerId).toBe("elevenlabs");
    expect(withElevenLabs.resolvedDefaults.music?.providerId).toBe("elevenlabs");

    // Custom OpenAI-compatible audio gateway auto-detected and preferred over procedural fallback
    const customAudio = resolveMediaCapabilitiesStatus({
      settings: AiSettingsSchema.parse({
        customProviders: [
          {
            id: "my-local-audio",
            displayName: "本地音频网关",
            enabled: true,
            baseUrl: "http://127.0.0.1:8787/v1",
            capabilities: ["sfx", "music"],
            sfxProtocol: "openai-compat-sfx",
            musicProtocol: "openai-compat-music",
          },
        ],
      }),
      configuredProviders: [],
    });
    expect(customAudio.resolvedDefaults.sfx).toMatchObject({
      providerId: "my-local-audio",
      modelId: "sfx-1",
      protocol: "openai-compat-sfx",
    });
    expect(customAudio.resolvedDefaults.music).toMatchObject({
      providerId: "my-local-audio",
      modelId: "music-1",
      protocol: "openai-compat-music",
    });
  });
});
