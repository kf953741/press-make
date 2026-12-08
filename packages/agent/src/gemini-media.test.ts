import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_TTS_VOICE,
  FALLBACK_GEMINI_TTS_MODEL,
  encodePngRgba,
  generateImageWithGemini,
  generateTtsWithGemini,
  parsePcmSampleRate,
  wrapPcm16LeToWav,
} from "./index.js";

function makeTinyPng(): Buffer {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 255, 255,
    ]),
  });
}

function makeFakeJpeg(): Buffer {
  // Valid JPEG magic bytes (FF D8 FF E0) + padding >= 12 bytes
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
}

function makeFakeWebp(): Buffer {
  const b = Buffer.alloc(16, 0);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(8, 4);
  b.write("WEBP", 8, "ascii");
  b.write("VP8 ", 12, "ascii");
  return b;
}

describe("gemini-media — BYOK Gemini Image Generation & Gemini TTS", () => {
  it("sends x-goog-api-key header (never query param), aspectRatio, and up to 6 reference images", async () => {
    const png = makeTinyPng();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Generated pixel knight sprite" },
                  { inlineData: { mimeType: "image/png", data: png.toString("base64") } },
                ],
              },
              finishReason: "STOP",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const apiKey = "AIzaSySecretTestKey1234567890ABCDEF";
    const refs = Array.from({ length: 8 }, () => ({
      dataBase64: png.toString("base64"),
      mediaType: "image/png" as const,
    }));

    const res = await generateImageWithGemini({
      apiKey,
      prompt: "pixel art lantern knight",
      aspectRatio: "16:9",
      referenceImages: refs,
      transparentBackground: true,
      fetchImpl: fetchMock,
    });

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_IMAGE_MODEL}:generateContent`,
    );
    expect(url).not.toContain(apiKey);
    expect(url).not.toContain("key=");

    const headers = init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(apiKey);

    const body = JSON.parse(String(init.body)) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: Record<string, unknown>;
    };
    // 6 capped reference images + 1 text prompt part
    expect(body.contents[0]!.parts).toHaveLength(7);
    expect(body.contents[0]!.parts.slice(0, 6).every((p) => "inlineData" in p)).toBe(true);
    expect(String(body.contents[0]!.parts[6]!.text)).toContain("pixel art lantern knight");
    expect(String(body.contents[0]!.parts[6]!.text)).toContain("solid uniform background");
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE", "TEXT"],
      imageConfig: { aspectRatio: "16:9" },
    });

    expect(res.provider).toBe("google");
    expect(res.model).toBe(DEFAULT_GEMINI_IMAGE_MODEL);
    expect(res.mediaType).toBe("image/png");
    expect(res.bytes.equals(png)).toBe(true);
    expect(res.bytesBase64).toBe(png.toString("base64"));
    expect(res.costUsd).toBe(0);
  });

  it("extracts JPEG and WebP images including snake_case inline_data responses", async () => {
    const jpeg = makeFakeJpeg();
    const webp = makeFakeWebp();

    const jpegRes = await generateImageWithGemini({
      apiKey: "AIzaSyJpegTestKey1234567890ABCDEF",
      prompt: "sunset sky",
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ inline_data: { mime_type: "image/jpeg", data: jpeg.toString("base64") } }],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    });
    expect(jpegRes.mediaType).toBe("image/jpeg");
    expect(jpegRes.bytes.equals(jpeg)).toBe(true);

    const webpRes = await generateImageWithGemini({
      apiKey: "AIzaSyWebpTestKey1234567890ABCDEF",
      prompt: "isometric tile",
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ inlineData: { mimeType: "image/webp", data: webp.toString("base64") } }],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    });
    expect(webpRes.mediaType).toBe("image/webp");
    expect(webpRes.bytes.equals(webp)).toBe(true);
  });

  it("redacts apiKey from Gemini image HTTP and network errors", async () => {
    const secret = "AIzaSySuperSecretKey99887766554433";

    await expect(
      generateImageWithGemini({
        apiKey: secret,
        prompt: "dragon",
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({ error: { message: `Invalid key ${secret} rejected by upstream` } }),
              { status: 403 },
            ),
        ),
      }),
    ).rejects.toThrow(/\[REDACTED_SECRET\]/);

    try {
      await generateImageWithGemini({
        apiKey: secret,
        prompt: "dragon",
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new Error(`socket failed with x-goog-api-key=${secret}`);
        }),
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).toContain("[REDACTED_SECRET]");
    }
  });

  it("parses PCM rate, builds valid 44-byte RIFF/WAVE header, prepends stylePrompt, and computes durationSec", async () => {
    expect(parsePcmSampleRate("audio/L16;codec=pcm;rate=24000")).toBe(24000);
    expect(parsePcmSampleRate("audio/L16;codec=pcm;rate=16000")).toBe(16000);
    expect(parsePcmSampleRate("audio/L16")).toBe(24000);

    // 0.5 seconds of 16-bit mono PCM at 24000 Hz = 12000 samples = 24000 bytes
    const sampleRate = 24000;
    const pcmBytes = Buffer.alloc(sampleRate); // 24000 bytes = 0.5s
    for (let i = 0; i < pcmBytes.byteLength; i += 2) {
      pcmBytes.writeInt16LE((i * 13) % 32767, i);
    }

    let capturedBody = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedUrl = "";
    const apiKey = "AIzaSyTtsSingleSpeakerKey1234567890";

    const res = await generateTtsWithGemini({
      apiKey,
      text: "Welcome to Press Make!",
      stylePrompt: "Speak with warm cinematic narration:",
      fetchImpl: vi.fn<typeof fetch>(async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/L16;codec=pcm;rate=24000",
                        data: pcmBytes.toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    });

    expect(capturedUrl).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_TTS_MODEL}:generateContent`,
    );
    expect(capturedUrl).not.toContain(apiKey);
    expect(capturedHeaders["x-goog-api-key"]).toBe(apiKey);

    const parsedBody = JSON.parse(capturedBody) as {
      contents: Array<{ parts: Array<{ text: string }> }>;
      generationConfig: Record<string, unknown>;
    };
    expect(parsedBody.contents[0]!.parts[0]!.text).toBe(
      "Speak with warm cinematic narration:\n\nWelcome to Press Make!",
    );
    expect(parsedBody.generationConfig).toEqual({
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: DEFAULT_GEMINI_TTS_VOICE,
          },
        },
      },
    });

    expect(res.mediaType).toBe("audio/wav");
    expect(res.sampleRate).toBe(24000);
    expect(res.durationSec).toBeCloseTo(0.5, 6);
    expect(res.provider).toBe("google");
    expect(res.model).toBe(DEFAULT_GEMINI_TTS_MODEL);
    expect(res.voice).toBe("Sadaltager");
    expect(res.costUsd).toBe(0);

    // Inspect exact 44-byte RIFF/WAVE header + PCM payload
    const wav = Buffer.from(res.bytesBase64, "base64");
    expect(wav.byteLength).toBe(44 + pcmBytes.byteLength);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + pcmBytes.byteLength);
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
    expect(wav.readUInt32LE(16)).toBe(16);
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt32LE(28)).toBe(48000); // byteRate = 24000 * 2
    expect(wav.readUInt16LE(32)).toBe(2); // blockAlign
    expect(wav.readUInt16LE(34)).toBe(16); // bitsPerSample
    expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(pcmBytes.byteLength);
    expect(wav.subarray(44).equals(pcmBytes)).toBe(true);
  });

  it("supports multi-speaker speechConfig and automatic 404 fallback to gemini-2.5-flash-preview-tts", async () => {
    const pcm16k = Buffer.alloc(16000 * 2); // 1.0s at 16 kHz
    const requestedUrls: string[] = [];
    let lastBody = "";

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      lastBody = String(init?.body ?? "");
      if (requestedUrls.length === 1) {
        return new Response(
          JSON.stringify({ error: { code: 404, message: "models/gemini-3.1-flash-tts-preview is not found" } }),
          { status: 404 },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/L16;codec=pcm;rate=16000",
                      data: pcm16k.toString("base64"),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const res = await generateTtsWithGemini({
      apiKey: "AIzaSyMultiSpeakerKey1234567890ABCD",
      text: "Hero: Let's go!\nGuide: Stay sharp!",
      speakers: [
        { label: "Hero", voice: "Sadaltager" },
        { label: "Guide", voice: "Leda" },
      ],
      fetchImpl: fetchMock,
    });

    expect(requestedUrls).toEqual([
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_TTS_MODEL}:generateContent`,
      `https://generativelanguage.googleapis.com/v1beta/models/${FALLBACK_GEMINI_TTS_MODEL}:generateContent`,
    ]);
    const parsedBody = JSON.parse(lastBody) as { generationConfig: Record<string, unknown> };
    expect(parsedBody.generationConfig).toEqual({
      responseModalities: ["AUDIO"],
      speechConfig: {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            { speaker: "Hero", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Sadaltager" } } },
            { speaker: "Guide", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Leda" } } },
          ],
        },
      },
    });
    expect(res.model).toBe(FALLBACK_GEMINI_TTS_MODEL);
    expect(res.sampleRate).toBe(16000);
    expect(res.durationSec).toBeCloseTo(1.0, 6);
    expect(res.voice).toBe("Sadaltager,Leda");
  });

  it("omits upstream TTS response details and preserves already-wrapped WAV buffers", async () => {
    const secret = "AIzaSySecretTtsLeakCheck0123456789";
    try {
      await generateTtsWithGemini({
        apiKey: secret,
        text: "hello",
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(`Unauthorized for key ${secret} https://audio.example/?token=raw-canary`, { status: 401 }),
        ),
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).toBe("Gemini TTS failed (HTTP 401)");
    }

    const prebuiltWav = wrapPcm16LeToWav(Buffer.alloc(4800), 24000, 1);
    const wavRes = await generateTtsWithGemini({
      apiKey: secret,
      text: "already wav",
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ inlineData: { mimeType: "audio/wav", data: prebuiltWav.toString("base64") } }],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    });
    expect(Buffer.from(wavRes.bytesBase64, "base64").equals(prebuiltWav)).toBe(true);
    expect(wavRes.sampleRate).toBe(24000);
    expect(wavRes.durationSec).toBeCloseTo(0.1, 6);
  });
});
