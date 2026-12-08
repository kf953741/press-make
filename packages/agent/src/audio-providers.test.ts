import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { EventEmitter, once } from "node:events";
import { createServer, type ClientRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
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
  ProviderDnsError,
  classifyAudioProviderError,
  clearProviderDnsCache,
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
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frameBytes = 417; // MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding.
  const bytes = Buffer.alloc(id3.length + Math.max(1, Math.round(payloadBytes / frameBytes)) * frameBytes);
  bytes.set(id3);
  for (let offset = id3.length; offset < bytes.length; offset += frameBytes) bytes.set(frameHeader, offset);
  return bytes;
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
      url: "https://api.minimax.io/v1/music_generation",
      auth: `Bearer ${secret}`,
      body: {
        model: "music-3.0",
        prompt: "cozy tavern lute and flute loop Target length: 20 seconds.",
        is_instrumental: true,
        output_format: "url",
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
      { url: "https://api.minimax.io/v1/music_generation", auth: `Bearer ${secret}` },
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
    expect(capturedUrl).toBe("https://api.minimax.io/v1/t2a_v2");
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
        base_resp: { status_code: "1004", status_msg: `invalid key ${secret}` },
      }),
    );
    await expect(
      generateTtsWithMiniMax({ apiKey: secret, text: "hello", fetchImpl: badCodeFetch }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(AudioProviderPreExecutionError);
      const msg = (err as Error).message;
      expect(msg).not.toContain(secret);
      expect(msg).toBe("MiniMax TTS failed (code 1004)");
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
      if (url === "https://fal.run/cassetteai/music-generator") {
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
      baseUrl: "https://fal.run",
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
      body: { prompt: "heavy steel shield parry clang", seconds_total: 3 },
    });
    expect(requests[1]).toEqual({
      url: "https://v3.fal.media/files/sfx-1.wav",
      auth: null,
      body: undefined,
    });

    const music = await generateMusicViaProtocol({
      protocol: "fal-music",
      baseUrl: "https://fal.run",
      providerId: "fal",
      apiKey: secret,
      model: "cassetteai/music-generator",
      prompt: "high energy cyber racing synthwave loop",
      durationSec: 24,
      fetchImpl: fetchMock,
    });
    expect(music.mediaType).toBe("audio/mpeg");
    expect(music.model).toBe("cassetteai/music-generator");
    expect(requests[2]).toEqual({
      url: "https://fal.run/cassetteai/music-generator",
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

  it("polls one fal.ai queue submission through completion and fetches the artifact without provider credentials", async () => {
    const wav = makeFakeWav();
    const endpoint = "https://queue.fal.run/fal-ai/stable-audio-25";
    const responseUrl = endpoint + "/requests/queued-audio";
    const statusUrl = responseUrl + "/status";
    const audioUrl = "https://download.example.test/song.wav";
    const key = "fake-fal-provider-key";
    let statuses = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe(url === audioUrl ? null : "Key " + key);
      if (url === endpoint + "/text-to-audio") {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toMatchObject({ seconds_total: 30 });
        return Response.json({ status: "IN_QUEUE", status_url: statusUrl, response_url: responseUrl }, { status: 202 });
      }
      if (url === statusUrl) {
        expect(init?.method).toBe("GET");
        return Response.json({ status: ++statuses === 1 ? "IN_PROGRESS" : "COMPLETED" });
      }
      if (url === responseUrl) return Response.json({ data: { audio: { url: audioUrl } } });
      if (url === audioUrl) return new Response(new Uint8Array(wav));
      throw new Error("Unexpected mock URL");
    });

    await expect(generateMusicWithFal({ apiKey: key, prompt: "Menu music", fetchImpl }))
      .resolves.toMatchObject({ mediaType: "audio/wav", bytesBase64: wav.toString("base64") });
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      endpoint + "/text-to-audio", statusUrl, statusUrl, responseUrl, audioUrl,
    ]);
  });

  it("bounds fal.ai queue wait and aborts a stalled stream", async () => {
    let entered!: () => void;
    const polling = new Promise<void>((resolve) => { entered = resolve; });
    const abort = new AbortController();
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === "POST") {
        return Response.json({ status: "IN_QUEUE", status_url: "/fal-ai/stable-audio-25/requests/audio/status" });
      }
      entered();
      return new Response(new ReadableStream<Uint8Array>({ cancel }));
    });
    const request = generateSfxWithFal({ apiKey: "fake-fal-key", prompt: "Click", fetchImpl, signal: abort.signal });
    const failure = expect(request).rejects.toThrow(/aborted or timed out/i);
    await polling;
    await Promise.resolve();
    abort.abort();
    await failure;
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps queue failures distinct from submission rejections and confines queue credentials to the API origin", async () => {
    const key = "fal-fake-account-key";
    for (const status of [{ status: "FAILED" }, { status: "COMPLETED", error: "Generation failed " + key }]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(status));
      await expect(generateSfxWithFal({ apiKey: key, prompt: "Click", fetchImpl })).rejects.toSatisfy((error) => {
        expect(error).not.toBeInstanceOf(AudioProviderPreExecutionError);
        expect(error.message).toMatch(/queue job failed/);
        expect(error.message).not.toContain(key);
        return true;
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      status: "IN_QUEUE", status_url: "https://download.example.test/status",
    }));
    await expect(generateSfxWithFal({ apiKey: key, prompt: "Click", fetchImpl })).rejects.toThrow(/configured provider origin/);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("allows the encoded MiniMax envelope overhead while checking decoded bytes before allocation", async () => {
    const mp3 = makeFakeMp3(17 * 1024 * 1024);
    const fetchHex = vi.fn<typeof fetch>(async () => Response.json({ data: { audio: mp3.toString("hex") } }));
    const audio = await generateMusicWithMiniMax({ apiKey: "test-key", prompt: "Loop", fetchImpl: fetchHex });
    expect(Buffer.byteLength(audio.bytesBase64, "base64")).toBe(mp3.byteLength);

    const fetchBase64 = vi.fn<typeof fetch>(async () => Response.json({
      data: [{ b64_json: Buffer.alloc(MAX_EXTERNAL_AUDIO_BYTES + 1).toString("base64") }],
    }));
    await expect(generateAudioWithOpenAiCompat({
      kind: "music", baseUrl: "https://gateway.example.test/v1", apiKey: "test-key", prompt: "Loop", fetchImpl: fetchBase64,
    })).rejects.toThrow(/decoded audio size.*32 MiB/);
  });

  it("uses the guarded native transport for a configured loopback gateway and keeps download headers separate", async () => {
    const wav = makeFakeWav();
    const calls: Array<[string | undefined, string | undefined, string | undefined]> = [];
    const server = createServer((req, res) => {
      calls.push([req.method, req.url, req.headers.authorization]);
      if (req.url === "/v1/audio/sound-effects") {
        req.resume();
        const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: [{ url: origin + "/asset" }] }));
      } else if (req.url === "/asset") {
        res.writeHead(302, { location: "/asset.wav" });
        res.end();
      } else {
        res.writeHead(200, { "Content-Type": "audio/wav" });
        res.end(wav);
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1";
      await expect(generateAudioWithOpenAiCompat({
        kind: "sfx", baseUrl, prompt: "Start cue", apiKey: "test-key",
      })).resolves.toMatchObject({ mediaType: "audio/wav", bytesBase64: wav.toString("base64") });
      expect(calls).toEqual([
        ["POST", "/v1/audio/sound-effects", "Bearer test-key"],
        ["GET", "/asset", undefined],
        ["GET", "/asset.wav", undefined],
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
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
        if (String(input).startsWith("https://queue.fal.run/")) {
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
      if (url.startsWith("https://queue.fal.run/")) {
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
      expect(msg).toBe("fal.ai SFX: upstream server error (HTTP 500)");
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
      modelId: "music-3.0",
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

  it("classifies pre-connect errors as confirmedNotExecuted=true for MiniMax, fal, and OpenAI-compat POSTs while keeping post-submission poll and ECONNRESET unknown_outcome", async () => {
    const secret = "audio-preconnect-canary-555555";
    const dnsLookup = vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string, _options: LookupAllOptions,
      callback: (err: NodeJS.ErrnoException, addresses: LookupAddress[]) => void,
    ) => {
      callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${secret}`), { code: "ENOTFOUND" }), []);
    }) as typeof dns.lookup);
    try {
      for (const run of [
        () => generateMusicWithMiniMax({ apiKey: secret, prompt: "tavern" }),
        () => generateSfxWithFal({ apiKey: secret, prompt: "click" }),
        () => generateAudioWithOpenAiCompat({
          kind: "sfx",
          baseUrl: "https://audio-gw.example.test/v1",
          apiKey: secret,
          prompt: "click",
        }),
      ]) {
        await expect(run()).rejects.toSatisfy((err: unknown) => {
          expect(err).toBeInstanceOf(AudioProviderPreExecutionError);
          expect(classifyAudioProviderError(err, [secret])).toMatchObject({
            confirmedNotExecuted: true, reasonCode: "network_error",
          });
          expect((err as Error).message).not.toContain(secret);
          return true;
        });
      }
    } finally {
      dnsLookup.mockRestore();
    }

    // Post-write ECONNRESET / TimeoutError -> confirmedNotExecuted: false (unknown_outcome)
    const resetFetch = vi.fn<typeof fetch>(async () => {
      throw Object.assign(new Error(`ECONNRESET ${secret}`), { code: "ECONNRESET" });
    });
    await expect(
      generateMusicWithMiniMax({ apiKey: secret, prompt: "tavern", fetchImpl: resetFetch }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).not.toBeInstanceOf(AudioProviderPreExecutionError);
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.confirmedNotExecuted).toBe(false);
      expect((err as Error).message).not.toContain(secret);
      return true;
    });

    // fal.ai queue poll GET failing with ENOTFOUND AFTER initial POST succeeded MUST stay confirmedNotExecuted=false
    const pollDnsFailFetch = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === "POST") {
        return Response.json(
          {
            status: "IN_QUEUE",
            status_url: "https://queue.fal.run/fal-ai/stable-audio-25/requests/req-1/status",
            response_url: "https://queue.fal.run/fal-ai/stable-audio-25/requests/req-1",
          },
          { status: 202 },
        );
      }
      throw new ProviderDnsError("Audio host did not resolve to an allowed address", "host_blocked");
    });
    await expect(
      generateSfxWithFal({ apiKey: secret, prompt: "slash", fetchImpl: pollDnsFailFetch }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).not.toBeInstanceOf(AudioProviderPreExecutionError);
      const classified = classifyAudioProviderError(err, [secret]);
      expect(classified.confirmedNotExecuted).toBe(false);
      return true;
    });
  });

  it("keeps audio artifact authorization failures separate from the paid generation request", async () => {
    const apiKey = "fixture-provider-key";
    const signedUrl = "https://artifacts.example/sfx.wav?token=fixture-signed-token";
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === "POST") return Response.json({ audio_url: signedUrl });
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return new Response(`fixture-response-body ${apiKey} ${signedUrl}`, { status: 401 });
    });
    await expect(generateAudioWithOpenAiCompat({
      kind: "sfx", baseUrl: "https://audio.example/v1", apiKey, prompt: "Click", fetchImpl,
    })).rejects.toSatisfy((err: Error) => {
      expect(classifyAudioProviderError(err)).toMatchObject({
        reasonCode: "network_error", httpStatus: 401, confirmedNotExecuted: false,
      });
      expect(err.message).not.toMatch(/fixture-response-body|fixture-provider-key|fixture-signed-token/);
      return true;
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("blocks audio download redirect from built-in Fal host to custom Fake-IP host on native transport", async () => {
    clearProviderDnsCache();
    const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((
      host: string,
      _options: LookupAllOptions,
      callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
    ) => {
      if (host === "queue.fal.run" || host === "v3.fal.media") {
        callback(null, [{ address: "192.0.2.253", family: 4 }]);
      } else {
        // Custom redirect target resolving to Fake-IP MUST be hard-blocked!
        callback(null, [{ address: "192.0.2.99", family: 4 }]);
      }
    }) as typeof dns.lookup);
    const dohSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const host = new URL(String(input)).searchParams.get("name") ?? "";
      return new Response(
        JSON.stringify({ Status: 0, Answer: [{ name: `${host}.`, type: 1, data: "34.120.10.20" }] }),
        { status: 200, headers: { "content-type": "application/dns-json" } },
      );
    });
    const reqSpy = vi.spyOn(https, "request").mockImplementation(((
      url: URL,
      options: https.RequestOptions,
      onResponse: (incoming: IncomingMessage) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), { end: vi.fn() });
      queueMicrotask(() => {
        options.lookup!(url.hostname, { all: true }, (err) => {
          if (err) {
            req.emit("error", err);
            return;
          }
          if (url.hostname === "queue.fal.run") {
            const payload = Buffer.from(JSON.stringify({ audio_file: { url: "https://v3.fal.media/files/sfx.wav" } }));
            const incoming = Object.assign(Readable.from([payload]), {
              statusCode: 200,
              headers: { "content-type": "application/json" },
            });
            onResponse(incoming as unknown as IncomingMessage);
            return;
          }
          if (url.hostname === "v3.fal.media") {
            const incoming = Object.assign(Readable.from([]), {
              statusCode: 302,
              headers: { location: "https://evil.example.com/steal.wav" },
            });
            onResponse(incoming as unknown as IncomingMessage);
            return;
          }
          req.emit("error", new Error("Should never connect to custom redirect host"));
        });
      });
      return req as unknown as ClientRequest;
    }) as typeof https.request);

    try {
      await expect(
        generateSfxWithFal({ apiKey: "fal-canary-secret-888", prompt: "boom" }),
      ).rejects.toThrow(/failed to download audio/i);
      // DoH must ONLY have been queried for built-in hosts, NEVER for evil.example.com!
      expect(dohSpy.mock.calls.map(([u]) => String(u))).not.toContainEqual(expect.stringContaining("evil.example.com"));
    } finally {
      reqSpy.mockRestore();
      dohSpy.mockRestore();
      lookupSpy.mockRestore();
      clearProviderDnsCache();
    }
  });
});
