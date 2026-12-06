import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltArtifact, PlaytestProfile } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  assessCanvasFrameHealth,
  buildDeliveryHealthReport,
  classifyConsoleMessageForDelivery,
  classifyHttpResponseAssetFailure,
  formatCdpExceptionDetails,
  formatDeliveryRepairContext,
  formatPlaywrightPageError,
  inspectSealedArtifactBinaryAsset,
  isHarmlessAssetPath,
  isHarmlessRuntimeWarning,
  runGuardedCandidateDelivery,
  validateBinaryAssetBuffer,
  type InPageDeliveryHealthSnapshot,
} from "./delivery-health-gate.js";
import { PlaywrightPlaytestRunner } from "./runner.js";

function makeSolidFrame(width: number, height: number, r: number, g: number, b: number, a = 255) {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4] = r;
    pixels[i * 4 + 1] = g;
    pixels[i * 4 + 2] = b;
    pixels[i * 4 + 3] = a;
  }
  return { width, height, channels: 4, pixels };
}

function makeGlbFixture(): Buffer {
  const json = '{"asset":{"version":"2.0"}}';
  const paddedJson = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
  const header = Buffer.alloc(20);
  header.write("glTF", 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + paddedJson.length, 8);
  header.writeUInt32LE(paddedJson.length, 12);
  header.write("JSON", 16);
  return Buffer.concat([header, paddedJson]);
}

function fillRect(
  frame: { width: number; height: number; channels: number; pixels: Uint8Array },
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
  a = 255,
) {
  const x0 = Math.max(0, Math.floor(rx));
  const y0 = Math.max(0, Math.floor(ry));
  const x1 = Math.min(frame.width, Math.ceil(rx + rw));
  const y1 = Math.min(frame.height, Math.ceil(ry + rh));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * frame.width + x) * frame.channels;
      frame.pixels[idx] = r;
      frame.pixels[idx + 1] = g;
      frame.pixels[idx + 2] = b;
      frame.pixels[idx + 3] = a;
    }
  }
}

function makeDarkNocturnalFrame(width: number, height: number) {
  // Deep night sky (#050a18) + dark road/ground (#0b1426) + glowing cyan hero + warm streetlamp
  const frame = makeSolidFrame(width, height, 5, 10, 24, 255);
  fillRect(frame, 0, Math.floor(height * 0.68), width, height, 11, 20, 38, 255);
  // Subtle moon glow + hero silhouette + warm lamp
  fillRect(frame, Math.floor(width * 0.14), Math.floor(height * 0.12), Math.max(8, Math.floor(width * 0.03)), Math.max(8, Math.floor(height * 0.05)), 210, 228, 255, 255);
  fillRect(frame, Math.floor(width * 0.45), Math.floor(height * 0.56), Math.max(12, Math.floor(width * 0.05)), Math.max(12, Math.floor(height * 0.09)), 0, 245, 212, 255);
  fillRect(frame, Math.floor(width * 0.75), Math.floor(height * 0.42), Math.max(8, Math.floor(width * 0.025)), Math.max(8, Math.floor(height * 0.04)), 255, 183, 3, 255);
  return frame;
}

const SMOKE_PROFILE: PlaytestProfile = {
  engineId: "phaser-2d",
  viewports: [
    { id: "desktop", width: 640, height: 360, isMobile: false, hasTouch: false },
  ],
  bootTimeoutMs: 10_000,
  requiresWebGL: false,
  requiresPressMakeHook: true,
  allowSmokePromotion: false,
  mandatoryAssertions: ["boot_no_errors"],
  defaultSeed: 42,
  defaultSceneId: "arena-main",
};

interface FixtureFile {
  path: string;
  content: string | Uint8Array;
  contentType: string;
}

async function buildMultiFileArtifact(rootDir: string, files: readonly FixtureFile[]): Promise<BuiltArtifact> {
  const outDir = path.join(rootDir, "dist");
  await mkdir(outDir, { recursive: true });
  const manifestFiles: Array<{
    path: string;
    bytes: number;
    sha256Hex: string;
    contentType: string;
  }> = [];
  let totalBytes = 0;
  for (const f of files) {
    const abs = path.join(outDir, ...f.path.split("/"));
    await mkdir(path.dirname(abs), { recursive: true });
    const buf = typeof f.content === "string" ? Buffer.from(f.content, "utf8") : Buffer.from(f.content);
    await writeFile(abs, buf);
    totalBytes += buf.byteLength;
    manifestFiles.push({
      path: f.path,
      bytes: buf.byteLength,
      sha256Hex: sha256Hex(buf),
      contentType: f.contentType,
    });
  }
  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    entry: "index.html",
    servingProfile: "standard-static",
    files: manifestFiles,
    totalBytes,
  });
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir,
    durationMs: 1,
    warnings: [],
  };
}

function makeFixtureHtml(opts: {
  mode:
    | "healthy-day"
    | "dark-nocturnal"
    | "blank-black"
    | "blank-white"
    | "webgl-context-lost"
    | "missing-texture-404"
    | "corrupt-glb"
    | "audio-decode-error"
    | "unhandled-rejection"
    | "external-script-crash"
    | "harmless-warnings-and-map";
}): string {
  const drawBody = (() => {
    switch (opts.mode) {
      case "blank-black":
        return `ctx.fillStyle = "#000000"; ctx.fillRect(0, 0, canvas.width, canvas.height);`;
      case "blank-white":
        return `ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);`;
      case "dark-nocturnal":
        return `
          // Deep dark nocturnal scene (very low mean luminance, genuine glowing entities)
          ctx.fillStyle = "#040812";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "#0a1324";
          ctx.fillRect(0, canvas.height * 0.72, canvas.width, canvas.height * 0.28);
          // Neon cyan hero + warm lantern + moon
          ctx.fillStyle = "#00f5d4";
          ctx.fillRect(state.playerX, 200, 40, 48);
          ctx.fillStyle = "#ffb703";
          ctx.beginPath();
          ctx.arc(480, 150, 14, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#dbeafe";
          ctx.beginPath();
          ctx.arc(96, 68, 12, 0, Math.PI * 2);
          ctx.fill();
        `;
      default:
        return `
          const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
          grad.addColorStop(0, "#1d3557");
          grad.addColorStop(1, "#e9c46a");
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "#e76f51";
          ctx.fillRect(state.playerX, 180, 56, 40);
        `;
    }
  })();

  const extraScript = (() => {
    switch (opts.mode) {
      case "webgl-context-lost":
        return `
          const glCanvas = document.createElement("canvas");
          glCanvas.width = 640;
          glCanvas.height = 360;
          document.body.innerHTML = "";
          document.body.appendChild(glCanvas);
          const gl = glCanvas.getContext("webgl2") || glCanvas.getContext("webgl");
          if (gl) {
            gl.clearColor(0.1, 0.2, 0.4, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            const loseExt = gl.getExtension("WEBGL_lose_context");
            if (loseExt) loseExt.loseContext();
            else glCanvas.dispatchEvent(new Event("webglcontextlost"));
          }
        `;
      case "missing-texture-404":
        return `
          const img = new Image();
          img.src = "/assets/sprites/hero-missing.png";
          document.body.appendChild(img);
        `;
      case "corrupt-glb":
        return `
          void fetch("/assets/models/hero.glb").then((r) => r.arrayBuffer()).catch(() => {});
        `;
      case "audio-decode-error":
        return `
          try {
            const Ctor = window.AudioContext || window.webkitAudioContext;
            if (Ctor) {
              const ac = new Ctor();
              const corruptBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0xaa, 0xbb]).buffer;
              ac.decodeAudioData(corruptBytes).catch(() => {});
            }
          } catch {}
        `;
      case "unhandled-rejection":
        return `
          Promise.reject(new TypeError("Cannot read properties of undefined (reading 'hp')"));
        `;
      case "harmless-warnings-and-map":
        return `
          console.warn("THREE.WebGLRenderer: deprecated lighting parameter ignored");
          console.warn("The AudioContext was not allowed to start. It must be resumed after a user gesture.");
          void fetch("/favicon.ico").catch(() => {});
          void fetch("/assets/app.js.map").catch(() => {});
        `;
      default:
        return "";
    }
  })();

  const isWebglLost = opts.mode === "webgl-context-lost";
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #040812; }
    canvas { display: block; width: 100vw; height: 100vh; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  ${opts.mode === "external-script-crash" ? '<script src="/boot-crash.js"></script>' : ""}
  <script>
    const qs = new URLSearchParams(window.location.search);
    const seed = Number.parseInt(qs.get("seed") ?? "42", 10);
    const sceneId = qs.get("scene") || "arena-main";
    const state = { phase: "playing", tick: 1, seed, sceneId, playerX: 280 };
    ${
      isWebglLost
        ? extraScript
        : `
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");
    function draw() { ${drawBody} }
    window.addEventListener("keydown", (e) => {
      if (e.code === "Space") {
        state.tick += 1;
        state.playerX += 12;
        draw();
      }
    });
    draw();
    ${extraScript}
    `
    }
    window.__PRESSMAKE__ = {
      isReady: () => true,
      getSnapshot: () => ({
        schemaVersion: 1,
        phase: state.phase,
        sceneId: state.sceneId,
        tick: state.tick,
        seed: state.seed,
        metrics: { playerX: state.playerX, playerY: 200, score: 0, hull: 3, boostCharge: 1, upgradeCount: 0 },
        recentEvents: [],
        objects: [{ sceneId: state.sceneId, objectId: "hero", kind: "actor", label: "Hero" }],
      }),
    };
  </script>
</body>
</html>`;
}

describe("delivery-health-gate pure detectors", () => {
  it("detects one-pixel high-contrast or dark vector strokes between the sample grid lines", () => {
    const compactViewport = { width: 390, height: 844 };
    const canvas = { x: 0, y: 0, ...compactViewport, backingWidth: 780, backingHeight: 1688 };
    for (const [background, foreground] of [[250, 0], [3, 8]] as const) {
      const frame = makeSolidFrame(780, 1688, background, background, background);
      fillRect(frame, 127, 303, 1, 300, foreground, foreground, foreground);
      const health = assessCanvasFrameHealth(frame, canvas, compactViewport);
      expect(health.nonBlank).toBe(true);
      expect(health.stats.sparseDetailVerified).toBe(true);
      expect(health.isDarkScene).toBe(background === 3);
    }
  });

  it("accurately rejects blank black, blank white, uniform solid, 1-LSB dithering, 1px border bleed, WebGL context loss, and never-drawn frames", () => {
    const vp = { width: 320, height: 180 };
    const rect = { x: 0, y: 0, width: 320, height: 180, backingWidth: 320, backingHeight: 180 };

    const black = assessCanvasFrameHealth(makeSolidFrame(320, 180, 0, 0, 0), rect, vp);
    expect(black.nonBlank).toBe(false);
    expect(black.classification).toBe("blank_black");
    expect(black.reason).toContain("blank_black");

    const white = assessCanvasFrameHealth(makeSolidFrame(320, 180, 255, 255, 255), rect, vp);
    expect(white.nonBlank).toBe(false);
    expect(white.classification).toBe("blank_white");

    const uniform = assessCanvasFrameHealth(makeSolidFrame(320, 180, 24, 48, 72), rect, vp);
    expect(uniform.nonBlank).toBe(false);
    expect(uniform.classification).toBe("uniform_solid");

    // 1-LSB dithering across a 5-bit bin boundary (7 vs 8 near black, AND 71 vs 72 mid-gray) must STILL be rejected!
    const ditheredDark = makeSolidFrame(320, 180, 7, 7, 7);
    for (let y = 0; y < 180; y += 2) {
      for (let x = 0; x < 320; x += 2) {
        const idx = (y * 320 + x) * 4;
        ditheredDark.pixels[idx] = 8;
        ditheredDark.pixels[idx + 1] = 8;
        ditheredDark.pixels[idx + 2] = 8;
      }
    }
    const ditherDarkRes = assessCanvasFrameHealth(ditheredDark, rect, vp);
    expect(ditherDarkRes.nonBlank).toBe(false);
    expect(ditherDarkRes.classification).toBe("blank_black");

    const ditheredMid = makeSolidFrame(320, 180, 71, 71, 71);
    for (let y = 0; y < 180; y += 2) {
      for (let x = 0; x < 320; x += 2) {
        const idx = (y * 320 + x) * 4;
        ditheredMid.pixels[idx] = 72;
        ditheredMid.pixels[idx + 1] = 72;
        ditheredMid.pixels[idx + 2] = 72;
      }
    }
    const ditherMidRes = assessCanvasFrameHealth(ditheredMid, rect, vp);
    expect(ditherMidRes.nonBlank).toBe(false);
    expect(ditherMidRes.classification).toBe("uniform_solid");

    // Single stray bright pixel on a dead black 320x180 canvas must STILL be rejected!
    const onePixelNoise = makeSolidFrame(320, 180, 0, 0, 0);
    const midIdx = (90 * 320 + 160) * 4;
    onePixelNoise.pixels[midIdx] = 255;
    onePixelNoise.pixels[midIdx + 1] = 255;
    onePixelNoise.pixels[midIdx + 2] = 255;
    const noiseRes = assessCanvasFrameHealth(onePixelNoise, rect, vp);
    expect(noiseRes.nonBlank).toBe(false);

    // Fully transparent alpha=0 canvas
    const transparent = assessCanvasFrameHealth(makeSolidFrame(320, 180, 120, 200, 255, 0), rect, vp);
    expect(transparent.nonBlank).toBe(false);
    expect(transparent.classification).toBe("never_drawn");

    // WebGL context lost MUST fail even if an old buffer frame still has colors!
    const lostHealth: InPageDeliveryHealthSnapshot = {
      __pmDeliveryHealthProbe: true,
      webglContextLost: true,
      webglContextLostCount: 1,
      webglContextRestored: false,
      hasCanvasContext: true,
      webglDrawCalls: 5,
      canvas2dDrawCalls: 0,
      rafFrames: 10,
      resourceErrors: [],
      runtimeErrors: [],
      audioDecodeErrors: [],
      brokenImages: [],
      brokenMedia: [],
    };
    const lostRes = assessCanvasFrameHealth(makeDarkNocturnalFrame(320, 180), rect, vp, lostHealth);
    expect(lostRes.nonBlank).toBe(false);
    expect(lostRes.classification).toBe("context_lost");
    expect(lostRes.webglContextLost).toBe(true);

    // Never-drawn context (0 draw calls + uniform clear buffer)
    const neverDrawnHealth: InPageDeliveryHealthSnapshot = {
      ...lostHealth,
      webglContextLost: false,
      webglContextLostCount: 0,
      webglDrawCalls: 0,
      canvas2dDrawCalls: 0,
    };
    const neverDrawnRes = assessCanvasFrameHealth(
      makeSolidFrame(320, 180, 16, 24, 36),
      rect,
      vp,
      neverDrawnHealth,
    );
    expect(neverDrawnRes.nonBlank).toBe(false);
    expect(neverDrawnRes.classification).toBe("never_drawn");
  });

  it("100% passes legitimate dark-scene / nocturnal games with low average brightness and zero false positives", () => {
    const vp = { width: 1280, height: 720 };
    const rect = { x: 0, y: 0, width: 1280, height: 720, backingWidth: 1280, backingHeight: 720 };

    // 1. Night sky + dark road + neon hero + warm streetlamp
    const nocturnal = assessCanvasFrameHealth(makeDarkNocturnalFrame(1280, 720), rect, vp);
    expect(nocturnal.nonBlank).toBe(true);
    expect(nocturnal.classification).toBe("dark_scene_valid");
    expect(nocturnal.isDarkScene).toBe(true);
    expect(nocturnal.stats.meanLuma).toBeLessThan(0.12);
    expect(nocturnal.stats.brightAccentPixels).toBeGreaterThan(0);

    // 2. Ultra-dark stealth dungeon (98.5% void #020408 + 1.5% glowing hero & lantern)
    const stealthFrame = makeSolidFrame(1280, 720, 2, 4, 8);
    fillRect(stealthFrame, 600, 320, 80, 90, 34, 211, 238); // cyan glow
    fillRect(stealthFrame, 840, 290, 48, 48, 245, 158, 11); // warm torch
    const stealth = assessCanvasFrameHealth(stealthFrame, rect, vp);
    expect(stealth.nonBlank).toBe(true);
    expect(stealth.classification).toBe("dark_scene_valid");
    expect(stealth.stats.meanLuma).toBeLessThan(0.05);

    // 3. Subtle twilight gradient with no bright neon yet (#081020 -> #1a2d50)
    const twilight = makeSolidFrame(640, 360, 8, 16, 32);
    for (let y = 0; y < 360; y++) {
      const t = y / 359;
      const r = Math.round(8 + 18 * t);
      const g = Math.round(16 + 29 * t);
      const b = Math.round(32 + 48 * t);
      for (let x = 0; x < 640; x++) {
        const idx = (y * 640 + x) * 4;
        twilight.pixels[idx] = r;
        twilight.pixels[idx + 1] = g;
        twilight.pixels[idx + 2] = b;
      }
    }
    const duskRes = assessCanvasFrameHealth(
      twilight,
      { x: 0, y: 0, width: 640, height: 360, backingWidth: 640, backingHeight: 360 },
      { width: 640, height: 360 },
    );
    expect(duskRes.nonBlank).toBe(true);
    expect(duskRes.classification).toBe("dark_scene_valid");

    // 4. DPR=2 HiDPI mobile dark scene (780x1688 pixels for 390x844 CSS viewport)
    const hidpi = assessCanvasFrameHealth(
      makeDarkNocturnalFrame(780, 1688),
      { x: 0, y: 0, width: 390, height: 844, backingWidth: 780, backingHeight: 1688 },
      { width: 390, height: 844 },
    );
    expect(hidpi.nonBlank).toBe(true);
    expect(hidpi.classification).toBe("dark_scene_valid");
  });

  it("formats Playwright and CDP exceptions with exact class, file:line:col, stack, and rejected promise values", () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'position')");
    err.stack = [
      "TypeError: Cannot read properties of undefined (reading 'position')",
      "    at updateHero (http://127.0.0.1:41234/assets/main.js:142:18)",
      "    at stepWorld (http://127.0.0.1:41234/assets/main.js:210:9)",
    ].join("\n");
    const pwFormatted = formatPlaywrightPageError(err, "http://127.0.0.1:41234");
    expect(pwFormatted).toContain("TypeError: Cannot read properties of undefined");
    expect(pwFormatted).toContain("/assets/main.js:142:18");
    expect(pwFormatted).not.toContain("127.0.0.1:41234");

    const cdpRejection = formatCdpExceptionDetails(
      {
        text: "Uncaught (in promise)",
        url: "http://127.0.0.1:50001/src/arena.js",
        lineNumber: 41,
        columnNumber: 12,
        exception: { type: "string", value: "Missing hero mesh" },
        stackTrace: {
          callFrames: [
            { functionName: "spawnHero", url: "http://127.0.0.1:50001/src/arena.js", lineNumber: 41, columnNumber: 12 },
          ],
        },
      },
      "http://127.0.0.1:50001",
    );
    expect(cdpRejection).toContain("UnhandledPromiseRejection");
    expect(cdpRejection).toContain("Missing hero mesh");
    expect(cdpRejection).toContain("/src/arena.js:42:13");
  });

  it("accurately distinguishes critical asset failures (404, HTML fallback, 0-byte, corrupt GLB/PNG) from harmless requests and warnings", () => {
    const origin = "http://127.0.0.1:45555";

    // Blocking critical asset failures
    const missingTex = classifyHttpResponseAssetFailure({
      url: `${origin}/assets/hero.png`,
      statusCode: 404,
      allowedOrigin: origin,
    });
    expect(missingTex?.blocking).toBe(true);
    expect(missingTex?.kind).toBe("texture");
    expect(missingTex?.url).toBe("/assets/hero.png");

    const missingGlb = classifyHttpResponseAssetFailure({
      url: `${origin}/assets/boss.glb`,
      statusCode: 404,
      allowedOrigin: origin,
    });
    expect(missingGlb?.blocking).toBe(true);
    expect(missingGlb?.kind).toBe("model");

    const htmlFallback = classifyHttpResponseAssetFailure({
      url: `${origin}/assets/spritesheet.webp`,
      statusCode: 200,
      contentType: "text/html; charset=utf-8",
      allowedOrigin: origin,
    });
    expect(htmlFallback?.blocking).toBe(true);
    expect(htmlFallback?.reason).toContain("text/html");

    const emptyAudio = classifyHttpResponseAssetFailure({
      url: `${origin}/assets/bgm.ogg`,
      statusCode: 200,
      contentType: "audio/ogg",
      contentLength: 0,
      allowedOrigin: origin,
    });
    expect(emptyAudio?.blocking).toBe(true);
    expect(emptyAudio?.kind).toBe("audio");

    // Corrupt vs valid GLB headers
    const corruptGlb = validateBinaryAssetBuffer({
      url: `${origin}/assets/hero.glb`,
      bytes: Buffer.from("NOT_A_GLB_FILE"),
      allowedOrigin: origin,
    });
    expect(corruptGlb?.blocking).toBe(true);
    expect(corruptGlb?.reason).toContain("Corrupt GLB");

    const validGlbBytes = makeGlbFixture();
    expect(
      validateBinaryAssetBuffer({
        url: `${origin}/assets/hero.glb`,
        bytes: validGlbBytes,
        allowedOrigin: origin,
      }),
    ).toBeNull();
    expect(validateBinaryAssetBuffer({
      url: `${origin}/assets/hero.glb`, bytes: validGlbBytes.subarray(0, -4),
    })?.reason).toContain("length mismatch");

    // Harmless requests MUST be ignored!
    expect(isHarmlessAssetPath(`${origin}/favicon.ico`)).toBe(true);
    expect(isHarmlessAssetPath(`${origin}/assets/main.js.map`)).toBe(true);
    expect(isHarmlessAssetPath(`${origin}/robots.txt`)).toBe(true);
    expect(
      classifyHttpResponseAssetFailure({
        url: `${origin}/assets/main.js.map`,
        statusCode: 404,
        allowedOrigin: origin,
      }),
    ).toBeNull();
    expect(isHarmlessRuntimeWarning("The AudioContext was not allowed to start.")).toBe(true);
    expect(classifyConsoleMessageForDelivery("THREE.WebGLRenderer: deprecated option", "warning").blocking).toBe(false);
    expect(classifyConsoleMessageForDelivery("EncodingError: Unable to decode audio data", "error")).toMatchObject({
      blocking: true,
      category: "missing_asset",
      assetKind: "audio",
    });
  });

  it("formats a structured actionable self-repair bundle combining all 3 fault categories", () => {
    const blackCanvas = assessCanvasFrameHealth(
      makeSolidFrame(320, 180, 0, 0, 0),
      { x: 0, y: 0, width: 320, height: 180, backingWidth: 320, backingHeight: 180 },
      { width: 320, height: 180 },
    );
    const report = buildDeliveryHealthReport({
      viewportId: "desktop",
      canvasCheck: blackCanvas,
      pageErrors: ["[desktop] TypeError: hero is undefined [at tick (/src/main.js:88:12)]"],
      missingAssets: ["[desktop] [MISSING_ASSET:texture] HTTP 404 failed to load texture asset /assets/hero.png"],
      nonBlockingWarnings: ["[desktop] Ignored harmless HTTP 404 for /app.js.map"],
    });
    expect(report.ok).toBe(false);
    expect(report.categories).toEqual(["blank_frame", "startup_crash", "missing_asset"]);
    expect(report.nonBlockingWarnings).toHaveLength(1);
    const ctx = formatDeliveryRepairContext(report);
    expect(ctx).toContain("[DELIVERY_HEALTH_GATE_FAILED]");
    expect(ctx).toContain("blank_frame, startup_crash, missing_asset");
    expect(ctx).toContain("classification=blank_black");
    expect(ctx).toContain("/src/main.js:88:12");
    expect(ctx).toContain("/assets/hero.png");
  });
});

describe("Playwright real-browser delivery crash guard & dark-scene control", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("blocks blank black, blank white, WebGL context loss, startup crash with file:line, unhandled rejection, missing 404 texture, corrupt GLB, and audio decode error", async () => {
    const runner = new PlaywrightPlaytestRunner();

    const cases: Array<{
      name: string;
      files: FixtureFile[];
      verify: (ev: Awaited<ReturnType<PlaywrightPlaytestRunner["run"]>>) => void;
    }> = [
      {
        name: "blank black frame",
        files: [{ path: "index.html", content: makeFixtureHtml({ mode: "blank-black" }), contentType: "text/html; charset=utf-8" }],
        verify: (ev) => {
          const render = ev.assertions.find((a) => a.id === "fast_smoke_render");
          expect(render?.passed).toBe(false);
          expect(render?.message).toMatch(/BLANK_FRAME:BLANK_BLACK/i);
        },
      },
      {
        name: "blank white frame",
        files: [{ path: "index.html", content: makeFixtureHtml({ mode: "blank-white" }), contentType: "text/html; charset=utf-8" }],
        verify: (ev) => {
          const render = ev.assertions.find((a) => a.id === "fast_smoke_render");
          expect(render?.passed).toBe(false);
          expect(render?.message).toMatch(/BLANK_FRAME:BLANK_WHITE/i);
        },
      },
      {
        name: "WebGL context lost",
        files: [{ path: "index.html", content: makeFixtureHtml({ mode: "webgl-context-lost" }), contentType: "text/html; charset=utf-8" }],
        verify: (ev) => {
          const render = ev.assertions.find((a) => a.id === "fast_smoke_render");
          expect(render?.passed).toBe(false);
          expect(render?.message).toMatch(/CONTEXT_LOST|blank/i);
        },
      },
      {
        name: "startup crash with exact script file and line number",
        files: [
          { path: "index.html", content: makeFixtureHtml({ mode: "external-script-crash" }), contentType: "text/html; charset=utf-8" },
          {
            path: "boot-crash.js",
            content: "function bootWorld() {\n  const hero = undefined;\n  return hero.position.x;\n}\nbootWorld();\n",
            contentType: "text/javascript; charset=utf-8",
          },
        ],
        verify: (ev) => {
          expect(ev.pageErrors.length).toBeGreaterThan(0);
          const joined = ev.pageErrors.join("\n");
          expect(joined).toContain("TypeError");
          expect(joined).toMatch(/\/boot-crash\.js:3:/);
        },
      },
      {
        name: "unhandled promise rejection",
        files: [{ path: "index.html", content: makeFixtureHtml({ mode: "unhandled-rejection" }), contentType: "text/html; charset=utf-8" }],
        verify: (ev) => {
          expect(ev.pageErrors.length).toBeGreaterThan(0);
          expect(ev.pageErrors.join("\n")).toContain("Cannot read properties of undefined");
        },
      },
      {
        name: "missing 404 texture asset",
        files: [{ path: "index.html", content: makeFixtureHtml({ mode: "missing-texture-404" }), contentType: "text/html; charset=utf-8" }],
        verify: (ev) => {
          const allText = [...ev.consoleErrors, ...(ev.assertions.map((a) => a.message ?? ""))].join("\n");
          expect(allText).toContain("/assets/sprites/hero-missing.png");
          expect(allText).toContain("MISSING_ASSET:texture");
        },
      },
      {
        name: "corrupt GLB served with HTTP 200",
        files: [
          { path: "index.html", content: makeFixtureHtml({ mode: "corrupt-glb" }), contentType: "text/html; charset=utf-8" },
          { path: "assets/models/hero.glb", content: makeGlbFixture().subarray(0, -4), contentType: "model/gltf-binary" },
        ],
        verify: (ev) => {
          const allText = [...ev.consoleErrors, ...(ev.assertions.map((a) => a.message ?? ""))].join("\n");
          expect(allText).toContain("/assets/models/hero.glb");
          expect(allText).toContain("Corrupt GLB");
          expect(allText).toContain("length mismatch");
        },
      },
      {
        name: "audio decodeAudioData failure",
        files: [{ path: "index.html", content: makeFixtureHtml({ mode: "audio-decode-error" }), contentType: "text/html; charset=utf-8" }],
        verify: (ev) => {
          const allText = [...ev.consoleErrors, ...(ev.assertions.map((a) => a.message ?? ""))].join("\n");
          expect(allText).toContain("MISSING_ASSET:audio");
          expect(allText).toContain("decodeAudioData");
        },
      },
    ];

    for (const tc of cases) {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-dhg-fail-"));
      tempDirs.push(root);
      const artifact = await buildMultiFileArtifact(root, tc.files);
      const ev = await runner.run({
        artifact,
        profile: SMOKE_PROFILE,
        seed: 42,
        startSceneId: "arena-main",
        evidenceOutputDir: path.join(root, "evidence"),
        fastSmoke: true,
      });
      expect(ev.promotable, tc.name).toBe(false);
      expect(ev.verificationLevel, tc.name).toBe("failed");
      tc.verify(ev);
    }
  }, 90_000);

  it("passes a real nocturnal game even when an unused hidden canvas loses its WebGL context", async () => {
    const runner = new PlaywrightPlaytestRunner();

    for (const mode of ["dark-nocturnal", "harmless-warnings-and-map"] as const) {
      const root = await mkdtemp(path.join(os.tmpdir(), `pm-dhg-pass-${mode}-`));
      tempDirs.push(root);
      const content = makeFixtureHtml({ mode }).replace("</body>", `<script>
        const scratch = document.createElement("canvas");
        scratch.hidden = true;
        scratch.style.display = "none";
        document.body.appendChild(scratch);
        if (scratch.getContext("webgl")) scratch.dispatchEvent(new Event("webglcontextlost"));
      </script></body>`);
      const artifact = await buildMultiFileArtifact(root, [{ path: "index.html", content, contentType: "text/html; charset=utf-8" }]);
      // Cross-platform binary check sanity on sealed artifact with no corrupt models
      expect(await inspectSealedArtifactBinaryAsset(artifact, "http://127.0.0.1:9999/assets/none.glb")).toBeNull();

      const ev = await runner.run({
        artifact,
        profile: SMOKE_PROFILE,
        seed: 42,
        startSceneId: "arena-main",
        evidenceOutputDir: path.join(root, "evidence"),
        fastSmoke: true,
      });
      expect(ev.promotable, mode).toBe(true);
      expect(ev.verificationLevel, mode).toBe("boot_smoke_only");
      expect(ev.pageErrors, mode).toEqual([]);
      expect(ev.consoleErrors, mode).toEqual([]);
      if (mode === "dark-nocturnal") {
        const render = ev.assertions.find((a) => a.id === "fast_smoke_render");
        expect(render?.passed).toBe(true);
        expect(render?.message).toContain("valid dark scene");
      }
    }
  }, 45_000);

  it("protects the existing playable build across round-1 self-repair promotion and 2-round failure rollback", async () => {
    const runner = new PlaywrightPlaytestRunner();
    const playableV1 = { revision: 1, label: "playable-v1-dark-arena" };

    // Helper running real Playwright fastSmoke for each candidate revision
    const verifyHtml = async (tag: string, html: string) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `pm-dhg-guard-${tag}-`));
      tempDirs.push(root);
      const artifact = await buildMultiFileArtifact(root, [
        { path: "index.html", content: html, contentType: "text/html; charset=utf-8" },
      ]);
      const evidence = await runner.run({
        artifact,
        profile: SMOKE_PROFILE,
        seed: 42,
        startSceneId: "arena-main",
        evidenceOutputDir: path.join(root, "evidence"),
        fastSmoke: true,
      });
      const renderAssertion = evidence.assertions.find((a) => a.id === "fast_smoke_render");
      const healthReport = buildDeliveryHealthReport({
        viewportId: "desktop",
        pageErrors: evidence.pageErrors,
        consoleErrors: evidence.consoleErrors,
        ...(renderAssertion && !renderAssertion.passed
          ? {
              canvasCheck: {
                nonBlank: false,
                distinctColorBins: 1,
                channelSpread: 0,
                sampledPixels: 100,
                classification: "blank_black",
                isDarkScene: false,
                webglContextLost: false,
                stats: {
                  sampledPixels: 100,
                  distinctColorBins: 1,
                  channelSpread: 0,
                  maxChannelDelta: 0,
                  meanLuma: 0,
                  lumaStdDev: 0,
                  rgbStdDev: 0,
                  dominantBinRatio: 1,
                  nonDominantPixels: 0,
                  meaningfulDiffPixels: 0,
                  brightAccentPixels: 0,
                },
                reason: renderAssertion.message ?? "Blank canvas",
              },
            }
          : {}),
      });
      return { evidence, healthReport };
    };

    // Path A: Round 0 fails (missing texture), Round 1 reads repairContext and ships healthy dark-nocturnal v2!
    const receivedContexts: string[] = [];
    const repaired = await runGuardedCandidateDelivery({
      currentPlayable: playableV1,
      maxRepairRounds: 2,
      produceAndVerify: async ({ round, repairContext }) => {
        if (repairContext) receivedContexts.push(repairContext);
        const mode = round === 0 ? "missing-texture-404" : "dark-nocturnal";
        const { evidence, healthReport } = await verifyHtml(`pathA-r${round}`, makeFixtureHtml({ mode }));
        return {
          candidate: { revision: 2, label: `candidate-r${round}` },
          evidence,
          healthReport,
        };
      },
    });
    expect(repaired.promoted).toBe(true);
    expect(repaired.repairRoundsUsed).toBe(1);
    expect(repaired.totalAttempts).toBe(2);
    expect(repaired.activeVersion).toEqual({ revision: 2, label: "candidate-r1" });
    expect(receivedContexts).toHaveLength(1);
    expect(receivedContexts[0]).toContain("/assets/sprites/hero-missing.png");

    // Path B: 2 consecutive repair rounds still fail (blank-black -> unhandled-rejection -> missing-texture-404)
    // -> MUST safely abort and preserve playableV1 untouched!
    const aborted = await runGuardedCandidateDelivery({
      currentPlayable: playableV1,
      maxRepairRounds: 2,
      produceAndVerify: async ({ round }) => {
        const modes = ["blank-black", "unhandled-rejection", "missing-texture-404"] as const;
        const mode = modes[round] ?? "blank-black";
        const { evidence, healthReport } = await verifyHtml(`pathB-r${round}`, makeFixtureHtml({ mode }));
        return {
          candidate: { revision: 2, label: `broken-r${round}` },
          evidence,
          healthReport,
        };
      },
    });
    expect(aborted.promoted).toBe(false);
    expect(aborted.repairRoundsUsed).toBe(2);
    expect(aborted.totalAttempts).toBe(3);
    expect(aborted.activeVersion).toBe(playableV1);
    expect(aborted.repairHistory).toHaveLength(3);
    expect(aborted.repairHistory[0]?.categories).toContain("blank_frame");
    expect(aborted.repairHistory[1]?.categories).toContain("startup_crash");
    expect(aborted.repairHistory[2]?.categories).toContain("missing_asset");
  }, 60_000);
});
