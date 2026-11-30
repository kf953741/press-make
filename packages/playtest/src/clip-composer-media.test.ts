import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

it("muxes a 2s portrait trim and a trailer on time, retaining audible source audio", async () => {
  const source = await readFile(new URL("../../../apps/workbench/src/clip-composer.ts", import.meta.url), "utf8");
  const module = stripTypeScriptTypes(source) + "\nglobalThis.clipComposerTest = { composeTrailerWebm, probeClipMetadata };";
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    const page = await browser.newPage();
    await page.route("http://localhost/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/composer.js") {
        return route.fulfill({ contentType: "text/javascript", body: module });
      }
      return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'none'; media-src data: blob:" },
        body: '<!doctype html><title>Clip Composer media regression</title><script type="module" src="/composer.js"></script>',
      });
    });
    await page.goto("http://localhost/");
    await page.waitForFunction(() => "clipComposerTest" in window);
    const results = await page.evaluate(async () => {
      const { composeTrailerWebm, probeClipMetadata } = (window as unknown as {
        clipComposerTest: {
          composeTrailerWebm(options: Record<string, unknown>): Promise<{ bytes: Uint8Array<ArrayBuffer> }>;
          probeClipMetadata(blob: Blob, signal: AbortSignal): Promise<{ durationSec: number; width: number; height: number }>;
        };
      }).clipComposerTest;
      const signal = new AbortController().signal;
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 320;
      const ctx = canvas.getContext("2d")!;
      let tick = 0;
      const paint = () => {
        ctx.fillStyle = "#19dc44";
        ctx.fillRect(0, 0, 160, 320);
        ctx.fillStyle = "#244ccc";
        ctx.fillRect(tick++ % 140, 6, 20, 10);
      };
      paint();
      const sourceContext = new AudioContext();
      const oscillator = sourceContext.createOscillator();
      const gain = sourceContext.createGain();
      gain.gain.value = 0.3;
      const destination = sourceContext.createMediaStreamDestination();
      oscillator.connect(gain).connect(destination);
      oscillator.frequency.value = 440;
      await sourceContext.resume();
      const sourceStream = new MediaStream([
        ...canvas.captureStream(30).getVideoTracks(), ...destination.stream.getAudioTracks(),
      ]);
      const sourceRecorder = new MediaRecorder(sourceStream, { mimeType: "video/webm;codecs=vp8,opus" });
      const sourceChunks: Blob[] = [];
      sourceRecorder.ondataavailable = ({ data }) => sourceChunks.push(data);
      const sourceStopped = new Promise<void>((resolve) => { sourceRecorder.onstop = () => resolve(); });
      const interval = setInterval(paint, 1000 / 30);
      oscillator.start();
      sourceRecorder.start(100);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2900));
        sourceRecorder.stop();
        await sourceStopped;
      } finally {
        clearInterval(interval);
        oscillator.stop();
        for (const track of sourceStream.getTracks()) track.stop();
        await sourceContext.close();
      }
      const blob = new Blob(sourceChunks, { type: "video/webm" });
      const { durationSec } = await probeClipMetadata(blob, signal);
      const clip = { blob, mimeType: blob.type, durationSec };
      const common = {
        width: 320, height: 180, fps: 24,
        segments: [{ clip, startSec: 0.35, endSec: 2.35 }],
      };

      async function inspect(output: Uint8Array<ArrayBuffer>, sampleTime: number) {
        const resultBlob = new Blob([output], { type: "video/webm" });
        const metadata = await probeClipMetadata(resultBlob, signal);
        const video = document.createElement("video");
        const url = URL.createObjectURL(resultBlob);
        const audio = new AudioContext();
        const seek = (time: number) => new Promise<void>((resolve) => {
          video.addEventListener("seeked", () => resolve(), { once: true });
          video.currentTime = time;
        });
        try {
          await new Promise<void>((resolve, reject) => {
            video.onloadeddata = () => resolve();
            video.onerror = () => reject(new Error("The muxed clip could not be decoded"));
            video.src = url;
          });
          await seek(sampleTime);
          const outputCanvas = document.createElement("canvas");
          outputCanvas.width = metadata.width;
          outputCanvas.height = metadata.height;
          const outputCtx = outputCanvas.getContext("2d")!;
          outputCtx.drawImage(video, 0, 0);
          const pixels = [108, 122, 160, 198, 212].map((x) =>
            Array.from(outputCtx.getImageData(x, 90, 1, 1).data).slice(0, 3));

          const captured = (video as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
          const audioTrackCount = captured.getAudioTracks().length;
          for (const track of captured.getTracks()) track.stop();
          const analyzer = audio.createAnalyser();
          audio.createMediaElementSource(video).connect(analyzer);
          const silenceSpeakers = audio.createGain();
          silenceSpeakers.gain.value = 0;
          analyzer.connect(silenceSpeakers).connect(audio.destination);
          await audio.resume();
          await video.play();
          await new Promise((resolve) => setTimeout(resolve, 175));
          const samples = new Float32Array(analyzer.fftSize);
          analyzer.getFloatTimeDomainData(samples);
          const peak = samples.reduce((max, n) => Math.max(max, Math.abs(n)), 0);
          return { ...metadata, pixels, audioTrackCount, peak };
        } finally {
          video.pause();
          video.removeAttribute("src");
          video.load();
          URL.revokeObjectURL(url);
          await audio.close();
        }
      }

      const trim = await composeTrailerWebm(common);
      const trailer = await composeTrailerWebm({
        ...common,
        titleCard: { title: "Start", durationSec: 0.24 },
        endCard: { title: "Finish", durationSec: 0.24 },
      });
      return {
        trim: await inspect(trim.bytes, 0.55),
        trailer: await inspect(trailer.bytes, 0.8),
      };
    });

    for (const [result, expected] of [[results.trim, 2], [results.trailer, 2.48]] as const) {
      expect(Math.abs(result.durationSec - expected)).toBeLessThan(0.12);
      expect([result.width, result.height]).toEqual([320, 180]);
      expect(result.audioTrackCount).toBe(1);
      expect(result.peak).toBeGreaterThan(0.025);
      for (const side of [result.pixels[0]!, result.pixels[4]!]) {
        expect(Math.max(...side)).toBeLessThan(18);
      }
      for (const inside of result.pixels.slice(1, 4)) {
        expect(inside[1]).toBeGreaterThan(180);
      }
    }
    console.info("Real WebM durations (seconds)", {
      trim: results.trim.durationSec, trailer: results.trailer.durationSec,
    });
  } finally {
    await browser.close();
  }
}, 30_000);
