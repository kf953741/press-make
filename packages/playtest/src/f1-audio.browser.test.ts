import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { resolveChromiumBinary } from "./browser.js";
import {
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
} from "./representative-audio.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const THREE_RUNTIME_DIST = path.join(REPO_ROOT, "packages/three-runtime/dist");
const THREE_BUILD_DIR = path.join(REPO_ROOT, "packages/three-runtime/node_modules/three/build");

function encodePcm16MonoWav(samples: Float32Array, sampleRate = 44100): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

function synthToneWav(freqHz: number, durationSec: number, amp = 0.45, sampleRate = 44100): Buffer {
  const len = Math.floor(durationSec * sampleRate);
  const samples = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.008) * Math.min(1, (durationSec - t) / 0.02);
    samples[i] = amp * env * Math.sin(2 * Math.PI * freqHz * t);
  }
  return encodePcm16MonoWav(samples, sampleRate);
}

/** Realistic high-crest mechanical cue (~ -29.8 dB active body with -0.5 dBFS spike). */
function synthHighCrestCueWav(bodyAmp: number, peakAmp: number, durationSec: number, freqHz: number, sampleRate = 44100): Buffer {
  const len = Math.floor(durationSec * sampleRate);
  const samples = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    samples[i] = bodyAmp * Math.sin(2 * Math.PI * freqHz * t);
  }
  if (len > 300) {
    samples[220] = peakAmp;
    samples[221] = -peakAmp;
  }
  return encodePcm16MonoWav(samples, sampleRate);
}

/** Deliberately non-integer cycle engine waveform so naive loop wraps would pop without crossfade. */
function synthEngineLoopWav(baseHz: number, durationSec: number, amp = 0.3, sampleRate = 44100): Buffer {
  const len = Math.floor(durationSec * sampleRate);
  const samples = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    samples[i] =
      amp *
      (0.55 * Math.cos(2 * Math.PI * (baseHz + 0.37) * t) +
        0.3 * Math.sin(2 * Math.PI * (baseHz * 2 + 0.19) * t) +
        0.15 * Math.sin(2 * Math.PI * (baseHz * 3) * t));
  }
  return encodePcm16MonoWav(samples, sampleRate);
}

interface HarnessServer {
  readonly baseUrl: string;
  readonly assetDigests: Readonly<Record<string, string>>;
  readonly fetchCounts: Map<string, number>;
  readonly getMaxConcurrentFetches: () => number;
  readonly getMissingPaths: () => string[];
  close(): Promise<void>;
}

async function startF1AudioHarnessServer(opts?: {
  slowStartLightDelayMs?: number;
}): Promise<HarnessServer> {
  const [audioBridgeJs, combatJuiceJs, threeModuleJs, threeCoreJs] = await Promise.all([
    readFile(path.join(THREE_RUNTIME_DIST, "audio-bridge.js"), "utf8"),
    readFile(path.join(THREE_RUNTIME_DIST, "combat-juice.js"), "utf8"),
    readFile(path.join(THREE_BUILD_DIR, "three.module.js"), "utf8"),
    readFile(path.join(THREE_BUILD_DIR, "three.core.js"), "utf8"),
  ]);

  const assets: Record<string, Buffer> = {
    "start-light.wav": synthToneWav(587.33, 0.22, 0.45),
    "lights-out.wav": synthToneWav(880, 0.28, 0.5),
    "drs.wav": synthHighCrestCueWav(0.045, 0.94, 0.32, 1380),
    "gear-shift.wav": synthHighCrestCueWav(0.088, 0.91, 0.24, 340),
    "finish.wav": synthToneWav(1046.5, 0.42, 0.48),
    "engine-low.wav": synthEngineLoopWav(110, 0.55, 0.32),
    "engine-high.wav": synthEngineLoopWav(240, 0.55, 0.28),
    "bgm-race.wav": synthToneWav(220, 0.8, 0.22),
  };

  const assetDigests: Record<string, string> = {};
  for (const [name, buf] of Object.entries(assets)) {
    assetDigests[name] = sha256Hex(buf);
  }

  const fetchCounts = new Map<string, number>();
  const missingPaths: string[] = [];
  let activeFetches = 0;
  let maxConcurrentFetches = 0;

  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <title>F1 Audio Browser Gate</title>
  <script type="importmap">
    {
      "imports": {
        "three": "/vendor/three.module.js"
      }
    }
  </script>
</head>
<body style="margin:0;background:#111;color:#fff;font-family:sans-serif;">
  <button id="btn-start" style="width:180px;height:64px;font-size:18px;">START RACE</button>
  <button id="btn-restart" style="width:180px;height:64px;font-size:18px;">RESTART</button>
  <button id="btn-mute" style="width:140px;height:64px;font-size:18px;">MUTE</button>
  <script type="module">
    import { createThreeAudioBridge, buildSeamlessLoopBuffer } from "/runtime/audio-bridge.js";

    const params = new URLSearchParams(window.location.search);
    const waitWindowMs = Number(params.get("waitWindowMs") || "120");
    const preloadOnInit = params.get("preload") !== "0";

    const audio = createThreeAudioBridge({
      bgmUrl: "assets/audio/bgm-race.wav",
      bgmVolume: 0.26,
      engineVolume: 0.42,
      tireVolume: 0.26,
      windVolume: 0.22,
      preloadBytes: preloadOnInit,
      maxPreloadConcurrency: 3,
      criticalSfxCues: ["start_light", "lights_out", "finish"],
      criticalWaitWindowMs: waitWindowMs,
      sfxUrls: {
        start_light: "assets/audio/start-light.wav",
        lights_out: "assets/audio/lights-out.wav",
        drs: "assets/audio/drs.wav",
        gear_shift: "assets/audio/gear-shift.wav",
        finish: "assets/audio/finish.wav",
      },
      cueRoles: {
        start_light: "sfx_ui",
        lights_out: "sfx_ui",
        drs: "sfx_telemetry",
        gear_shift: "sfx_telemetry",
        finish: "sfx_celebration",
      },
      engineLayers: [
        { id: "low", url: "assets/audio/engine-low.wav", referenceRpm: 4800, minRpm: 1200, maxRpm: 8200, loopCrossfadeSec: 0.04 },
        { id: "high", url: "assets/audio/engine-high.wav", referenceRpm: 11000, minRpm: 6800, maxRpm: 15500, loopCrossfadeSec: 0.04 },
      ],
      autoUnlockOnGesture: false,
    });

    window.__f1Audio = {
      bridge: audio,
      startPromise: null,
      restartDone: false,
      verifySeamlessLoopInBrowser: async () => {
        const res = await fetch("assets/audio/engine-low.wav");
        const bytes = await res.arrayBuffer();
        const offline = new OfflineAudioContext(1, 44100, 44100);
        const decoded = await offline.decodeAudioData(bytes);
        const raw = decoded.getChannelData(0);
        const rawJump = Math.abs(raw[0] - raw[raw.length - 1]);
        const seamless = buildSeamlessLoopBuffer(offline, decoded, { crossfadeSec: 0.04 });
        const out = seamless.getChannelData(0);
        const seamJump = Math.abs(out[0] - out[out.length - 1]);
        return { rawJump, seamJump, length: out.length };
      },
      verifyMixOutputInBrowser: async () => {
        const sampleRate = 44100;
        const offline = new OfflineAudioContext(1, sampleRate / 2, sampleRate);
        const audioContext = new Proxy(offline, {
          get(target, key) {
            // Allow the bridge to schedule sources before startRendering() runs the graph.
            if (key === "state") return "running";
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const bytes = await fetch("assets/audio/start-light.wav").then((res) => res.arrayBuffer());
        const mix = createThreeAudioBridge({
          audioContext,
          autoUnlockOnGesture: false,
          preloadBytes: false,
          maxVoices: 16,
          masterVolume: 1.5,
          sfxVolume: 1.5,
          sfxUrls: { start_light: "assets/audio/start-light.wav" },
          fetcher: async () => bytes,
        });
        await mix.preload();
        for (let i = 0; i < 16; i++) mix.playSfx("start_light", { volume: 2, pitchJitter: 0 });
        const scheduledMute = offline.suspend(0.08).then(() => {
          const muteFrame = Math.round(offline.currentTime * sampleRate);
          mix.setMuted(true);
          void offline.resume();
          return muteFrame;
        });
        const [rendered, muteFrame] = await Promise.all([offline.startRendering(), scheduledMute]);
        const samples = rendered.getChannelData(0);
        const peak = (range) => range.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
        mix.dispose();
        return { maxBeforeMute: peak(samples.subarray(0, muteFrame)), maxAfterMute: peak(samples.subarray(muteFrame)) };
      },
    };

    document.getElementById("btn-start").addEventListener("click", (event) => {
      window.__f1Audio.startPromise = (async () => {
        await audio.unlock();
        if (params.get("skipReadyWait") === "1") {
          audio.playSfx("start_light", { critical: true, maxWaitMs: waitWindowMs });
          return { skippedWait: true };
        }
        const ready = await audio.whenReady(
          ["start_light", "lights_out", "drs", "gear_shift", "finish", "bgm", "engine:low", "engine:high"],
          { timeoutMs: 4000 },
        );
        const firstOk = audio.playSfx("start_light", { critical: true });
        return { ready, firstOk, trusted: event.isTrusted };
      })();
    });

    document.getElementById("btn-restart").addEventListener("click", () => {
      audio.reset();
      window.__f1Audio.restartDone = true;
    });

    document.getElementById("btn-mute").addEventListener("click", () => {
      audio.setMuted(!audio.isMuted());
    });
  </script>
</body>
</html>`;

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (reqUrl.pathname === "/runtime/audio-bridge.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(audioBridgeJs);
      return;
    }
    if (reqUrl.pathname === "/runtime/combat-juice.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(combatJuiceJs);
      return;
    }
    if (reqUrl.pathname === "/vendor/three.module.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(threeModuleJs);
      return;
    }
    if (reqUrl.pathname === "/vendor/three.core.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(threeCoreJs);
      return;
    }
    if (reqUrl.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (reqUrl.pathname.startsWith("/assets/audio/")) {
      const name = reqUrl.pathname.slice("/assets/audio/".length);
      const buf = assets[name];
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      fetchCounts.set(name, (fetchCounts.get(name) ?? 0) + 1);
      activeFetches += 1;
      if (activeFetches > maxConcurrentFetches) maxConcurrentFetches = activeFetches;
      const delayMs =
        name === "start-light.wav" && opts?.slowStartLightDelayMs
          ? opts.slowStartLightDelayMs
          : 15;
      setTimeout(() => {
        activeFetches = Math.max(0, activeFetches - 1);
        res.writeHead(200, { "content-type": "audio/wav", "content-length": String(buf.byteLength) });
        res.end(buf);
      }, delayMs);
      return;
    }
    missingPaths.push(reqUrl.pathname);
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    assetDigests,
    fetchCounts,
    getMaxConcurrentFetches: () => maxConcurrentFetches,
    getMissingPaths: () => [...missingPaths],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("Item 99 · F1 Audio Browser Verification (Real Chromium Trusted Gesture, Loudness, Engine Loop & Provenance)", () => {
  const servers: HarnessServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close().catch(() => {});
    }
  });

  it.each([
    { label: "desktop 1280x720", viewport: { width: 1280, height: 720 }, hasTouch: false },
    { label: "mobile 390x844 touch", viewport: { width: 390, height: 844 }, hasTouch: true },
  ])(
    "verifies pre-unlock byte preload, real trusted-gesture first cue, DRS/shift loudness & engine ducking, RPM loop + BGM coexistence, finish cue, mute, restart, and unmount on $label",
    async ({ viewport, hasTouch }) => {
      const harness = await startF1AudioHarnessServer();
      servers.push(harness);

      const { executablePath } = await resolveChromiumBinary();
      // Deliberately omit --autoplay-policy=no-user-gesture-required to prove real trusted-gesture unlock!
      const browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];

      try {
        const context = await browser.newContext({ viewport, hasTouch, isMobile: hasTouch });
        const page = await context.newPage();
        page.on("pageerror", (err) => pageErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        await page.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
        await page.goto(`${harness.baseUrl}/`, { waitUntil: "load" });

        // 1. Pre-unlock same-origin byte preload runs BEFORE user gesture with bounded concurrency (<= 3)
        await page.waitForFunction(
          () => (window as unknown as { __f1Audio?: { bridge: { getStats: () => { preloadedByteAssets: string[] } } } }).__f1Audio?.bridge.getStats().preloadedByteAssets.length === 8,
          undefined,
          { timeout: 5_000 },
        );
        expect(harness.getMaxConcurrentFetches()).toBeLessThanOrEqual(3);
        const beforeGesture = await page.evaluate(() => {
          const bridge = (window as unknown as { __f1Audio: { bridge: {
            playSfx: (id: string) => boolean;
            getAudioTelemetry: () => Record<string, unknown>;
          } } }).__f1Audio.bridge;
          const playedBeforeUnlock = bridge.playSfx("start_light");
          return { playedBeforeUnlock, telemetry: bridge.getAudioTelemetry() };
        });
        expect(beforeGesture.playedBeforeUnlock).toBe(false);
        expect(beforeGesture.telemetry.audioUnlocked).toBe(false);

        // 2. Real trusted user gesture unlocks WebAudio, decodes cached bytes (zero re-fetch), and plays real start_light asset!
        if (hasTouch) {
          await page.tap("#btn-start");
        } else {
          await page.click("#btn-start");
        }
        const startResult = await page.evaluate(async () => {
          const f1 = (window as unknown as { __f1Audio: {
            startPromise: Promise<{ ready: { ready: boolean }; firstOk: boolean; trusted: boolean }>;
            bridge: {
              getStats: () => Record<string, unknown>;
              getAudioProvenanceSnapshot: () => {
                unlocked: boolean;
                hasActualAsset: boolean;
                anyFallbackTriggered: boolean;
                cues: Record<string, Record<string, unknown>>;
              };
            };
          } }).__f1Audio;
          const out = await f1.startPromise;
          return { out, stats: f1.bridge.getStats(), provenance: f1.bridge.getAudioProvenanceSnapshot() };
        });
        expect(startResult.out.ready.ready).toBe(true);
        expect(startResult.out.firstOk).toBe(true);
        expect(startResult.out.trusted).toBe(true);
        expect(startResult.provenance.unlocked).toBe(true);
        expect(startResult.provenance.hasActualAsset).toBe(true);
        expect(startResult.provenance.anyFallbackTriggered).toBe(false);
        expect(startResult.provenance.cues.start_light).toMatchObject({
          source: "asset",
          loaded: true,
          assetSha256: harness.assetDigests["start-light.wav"],
          assetPlayCount: 1,
          fallbackPlayCount: 0,
        });
        // Every asset fetched EXACTLY once (preloaded bytes reused on decode!)
        for (const [assetName, count] of harness.fetchCounts.entries()) {
          expect(count, `unexpected duplicate fetch for ${assetName}`).toBe(1);
        }

        // 3. Drive straightaway -> DRS -> gear shift -> cornering tire slip -> finish cue while BGM + RPM engine coexist!
        await page.waitForTimeout(120);
        const raceSnapshot = await page.evaluate(async () => {
          const f1 = (window as unknown as { __f1Audio: {
            bridge: {
              playSfx: (id: string, opts?: Record<string, unknown>) => boolean;
              updateEngine: (s: Record<string, unknown>) => void;
              getCueLoudnessProfile: (id: string) => Record<string, unknown> | undefined;
              getStats: () => Record<string, unknown>;
              getAudioTelemetry: () => Record<string, unknown>;
              getAudioProvenanceSnapshot: () => { cues: Record<string, Record<string, unknown>> };
            };
          } }).__f1Audio;
          const b = f1.bridge;
          b.playSfx("lights_out", { critical: true });
          // Straightaway acceleration + DRS + upshift + cornering tire slip
          b.updateEngine({ rpm: 5200, throttle: 0.9, gear: 2, speedNormalized: 0.45, tireSlip: 0.05, grounded: true });
          await new Promise((r) => setTimeout(r, 60));
          b.updateEngine({ rpm: 11800, throttle: 1.0, gear: 5, speedNormalized: 0.92, tireSlip: 0.1, grounded: true, drsActive: true });
          const drsOk = b.playSfx("drs");
          const shiftOk = b.playSfx("gear_shift");
          await new Promise((r) => setTimeout(r, 90));
          // Braking & high-G cornering with tire slip
          b.updateEngine({ rpm: 7600, throttle: 0.35, gear: 3, speedNormalized: 0.55, tireSlip: 0.72, grounded: true, drsActive: false });
          await new Promise((r) => setTimeout(r, 90));
          const finishOk = b.playSfx("finish", { critical: true });
          await new Promise((r) => setTimeout(r, 80));
          return {
            drsOk,
            shiftOk,
            finishOk,
            drsProfile: b.getCueLoudnessProfile("drs"),
            shiftProfile: b.getCueLoudnessProfile("gear_shift"),
            stats: b.getStats(),
            telemetry: b.getAudioTelemetry(),
            provenance: b.getAudioProvenanceSnapshot(),
          };
        });

        expect(raceSnapshot.drsOk).toBe(true);
        expect(raceSnapshot.shiftOk).toBe(true);
        expect(raceSnapshot.finishOk).toBe(true);
        expect(raceSnapshot.drsProfile).toMatchObject({ peakLimited: true });
        expect(Number(raceSnapshot.drsProfile?.predictedTruePeakDbfs)).toBeLessThanOrEqual(-1.4);
        expect(Number(raceSnapshot.shiftProfile?.predictedTruePeakDbfs)).toBeLessThanOrEqual(-1.4);
        expect(raceSnapshot.stats).toMatchObject({
          bgmPlaying: true,
          enginePlaying: true,
          engineUsingAsset: true,
          fallbackPlayedCount: 0,
        });
        expect(Number(raceSnapshot.stats.engineDuckCount)).toBeGreaterThanOrEqual(1);
        expect(raceSnapshot.provenance.cues.finish).toMatchObject({
          source: "asset",
          assetPlayCount: 1,
        });
        expect(raceSnapshot.provenance.cues["engine:low"]).toMatchObject({ kind: "engine", source: "asset" });
        expect(raceSnapshot.provenance.cues["engine:high"]).toMatchObject({ kind: "engine", source: "asset" });

        // Host AnalyserNode observed real audible waveform without clipping!
        const hostAudioRaw = await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN);
        const hostAudio = parseHostAudioObservation(hostAudioRaw);
        expect(hostAudio).toBeDefined();
        expect(hostAudio!.contextStates).toContain("running");
        expect(hostAudio!.peak).toBeGreaterThan(0.01);
        expect(hostAudio!.peak).toBeLessThanOrEqual(1.0);

        // 4. Mute immediately zeroes output & persists across Restart; unmute + Restart reuses decoded cache (zero re-fetch!)
        await page.click("#btn-mute");
        await page.waitForTimeout(80);
        const mutedCheck = await page.evaluate(() => {
          const b = (window as unknown as { __f1Audio: { bridge: {
            isMuted: () => boolean;
            getStats: () => Record<string, unknown>;
            getAudioTelemetry: () => Record<string, unknown>;
          } } }).__f1Audio.bridge;
          return { muted: b.isMuted(), stats: b.getStats(), tel: b.getAudioTelemetry() };
        });
        expect(mutedCheck.muted).toBe(true);
        expect(mutedCheck.stats.enginePlaying).toBe(false);
        expect(mutedCheck.tel.audioMuted).toBe(true);
        expect(mutedCheck.tel.audioOutputPeak).toBe(0);

        await page.click("#btn-restart");
        const afterReset = await page.evaluate(() => {
          const b = (window as unknown as { __f1Audio: { bridge: {
            isMuted: () => boolean;
            setMuted: (m: boolean) => void;
            playSfx: (id: string) => boolean;
            getStats: () => Record<string, unknown>;
          } } }).__f1Audio.bridge;
          const stillMutedAfterReset = b.isMuted();
          b.setMuted(false);
          const replayOk = b.playSfx("start_light");
          return { stillMutedAfterReset, replayOk, stats: b.getStats() };
        });
        expect(afterReset.stillMutedAfterReset).toBe(true);
        expect(afterReset.replayOk).toBe(true);
        expect(afterReset.stats.bufferPlayedCount).toBe(1);
        for (const [assetName, count] of harness.fetchCounts.entries()) {
          expect(count, `restart triggered re-fetch for ${assetName}`).toBe(1);
        }

        // 5. Seamless loop crossfade check inside real Chromium OfflineAudioContext
        const loopCheck = await page.evaluate(() =>
          (window as unknown as { __f1Audio: { verifySeamlessLoopInBrowser: () => Promise<{ rawJump: number; seamJump: number; length: number }> } }).__f1Audio.verifySeamlessLoopInBrowser(),
        );
        expect(loopCheck.rawJump).toBeGreaterThan(0.05);
        expect(loopCheck.seamJump).toBeLessThan(0.03);

        const renderedMix = await page.evaluate(() =>
          (window as unknown as { __f1Audio: { verifyMixOutputInBrowser: () => Promise<{
            maxBeforeMute: number; maxAfterMute: number;
          }> } }).__f1Audio.verifyMixOutputInBrowser(),
        );
        expect(renderedMix.maxBeforeMute).toBeGreaterThan(0.7);
        expect(renderedMix.maxBeforeMute).toBeLessThan(0.95);
        expect(renderedMix.maxAfterMute).toBe(0);

        // 6. Unmount / dispose closes owned AudioContext cleanly with zero errors
        const disposedState = await page.evaluate(() => {
          const b = (window as unknown as { __f1Audio: { bridge: {
            dispose: () => void;
            getStats: () => Record<string, unknown>;
          } } }).__f1Audio.bridge;
          b.dispose();
          return b.getStats();
        });
        expect(disposedState.enginePlaying).toBe(false);
        expect(disposedState.activeVoiceCount).toBe(0);
        expect(harness.getMissingPaths()).toEqual([]);
        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );

  it("uses type-matched countdown fallback (not combat hit) and reports asset_not_loaded when a critical start cue exceeds its rhythm window in Chromium", async () => {
    const harness = await startF1AudioHarnessServer({ slowStartLightDelayMs: 320 });
    servers.push(harness);

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await page.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
      await page.goto(`${harness.baseUrl}/?preload=0&skipReadyWait=1&waitWindowMs=55`, { waitUntil: "load" });
      await page.click("#btn-start");
      await page.waitForTimeout(160);

      const snapshot = await page.evaluate(() => {
        const b = (window as unknown as { __f1Audio: { bridge: {
          getStats: () => Record<string, unknown>;
          getAudioProvenanceSnapshot: () => {
            anyFallbackTriggered: boolean;
            cues: Record<string, Record<string, unknown>>;
          };
          dispose: () => void;
        } } }).__f1Audio.bridge;
        const result = { stats: b.getStats(), provenance: b.getAudioProvenanceSnapshot() };
        b.dispose();
        return result;
      });

      expect(snapshot.provenance.anyFallbackTriggered).toBe(true);
      expect(snapshot.provenance.cues.start_light).toMatchObject({
        source: "fallback",
        fallbackReason: "asset_not_loaded",
        fallbackPlayCount: 1,
      });
      const hostAudio = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
      expect(hostAudio?.peak ?? 0).toBeGreaterThan(0.01);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
