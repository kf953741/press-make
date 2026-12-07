import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  sanitizeVfxRecipe,
  type VfxRecipeBudgetSummary,
  type VfxRecipeDocument,
  type VfxSurfaceMode,
} from "@pressmake/protocol";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";

const DEFAULT_SAMPLE_FRACTIONS: readonly number[] = [0.22, 0.5, 0.78];
const DEFAULT_FRAME_SIZE = 320;
const MIN_VISIBLE_PIXELS = 120;
const MAX_CLIPPED_WHITE_RATIO = 0.25;
const MAX_SHOWCASE_RECIPES = 26;
const MAX_SHOWCASE_PIXELS = 16_000_000;
const ALLOWED_VFX_LAB_FILES = new Set([
  "index.js",
  "layers.js",
  "manager.js",
  "math.js",
  "path-data.js",
  "presets.js",
  "recipe.js",
  "shaders.js",
  "types.js",
]);

export interface RenderVfxRecipePreviewOptions {
  readonly surfaceMode?: VfxSurfaceMode;
  readonly sampleFractions?: readonly number[];
  readonly outputPngPath?: string;
  readonly frameSize?: number;
  readonly executablePath?: string;
  readonly headless?: boolean;
  readonly signal?: AbortSignal;
}

export interface VfxPreviewFrameMetric {
  readonly fraction: number;
  readonly simTime: number;
  readonly nonBgPixels: number;
  readonly clippedWhitePixels: number;
  readonly clippedWhiteRatio: number;
}

export interface VfxRecipePreviewResult {
  readonly ok: boolean;
  readonly recipeId: string;
  readonly recipeName: string;
  readonly surfaceMode: VfxSurfaceMode;
  readonly hasVisibleVfx: boolean;
  readonly clippedWhiteRatio: number;
  readonly nonBgPixels: number;
  readonly totalNonBgPixels: number;
  readonly perFrameMetrics: readonly VfxPreviewFrameMetric[];
  readonly consoleErrors: readonly string[];
  readonly glErrors: readonly string[];
  readonly disposedResources: number;
  readonly warnings: readonly string[];
  readonly budgetSummary: VfxRecipeBudgetSummary;
  readonly rendererInfo: string;
  readonly isWebGL2: boolean;
  readonly pngBuffer: Buffer;
  readonly pngDataUrl: string;
  readonly outputPngPath?: string;
}

export interface RenderVfxRecipeShowcaseOptions {
  readonly surfaceMode?: VfxSurfaceMode;
  readonly sampleFractions?: readonly number[];
  readonly outputPngPath: string;
  readonly title?: string;
  readonly frameSize?: number;
  readonly executablePath?: string;
  readonly headless?: boolean;
  readonly signal?: AbortSignal;
}

export interface VfxRecipeShowcaseResult {
  readonly ok: boolean;
  readonly surfaceMode: VfxSurfaceMode;
  readonly outputPngPath: string;
  readonly pngBuffer: Buffer;
  readonly pngDataUrl: string;
  readonly results: readonly VfxRecipePreviewResult[];
}

const ALLOWED_THREE_FILES = new Set(["three.module.js", "three.core.js"]);

interface ResolvedPreviewVendorPaths {
  readonly threeBuildDir: string;
  readonly vfxLabDistDir: string;
}

function resolvePreviewVendorPaths(): ResolvedPreviewVendorPaths {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const localReq = createRequire(import.meta.url);
  let threeRuntimePkgPath: string;
  try {
    threeRuntimePkgPath = localReq.resolve("@pressmake/three-runtime/package.json");
  } catch {
    threeRuntimePkgPath = path.resolve(here, "../../three-runtime/package.json");
  }
  const threeRuntimeRoot = path.dirname(threeRuntimePkgPath);
  const vfxLabDistDir = path.join(threeRuntimeRoot, "dist", "vfx-lab");
  const threeRuntimeReq = createRequire(threeRuntimePkgPath);
  const threeBuildDir = path.dirname(threeRuntimeReq.resolve("three"));
  return { threeBuildDir, vfxLabDistDir };
}

function buildHarnessHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <title>PressMake VFX Recipe Preview</title>
  <style>
    html, body { margin: 0; padding: 0; background: #111827; overflow: hidden; }
    canvas { display: block; }
  </style>
  <script type="importmap">
    { "imports": { "three": "/vendor/three/three.module.js" } }
  </script>
</head>
<body>
  <canvas id="gl"></canvas>
  <canvas id="strip"></canvas>
  <script type="module" src="/harness.js"></script>
</body>
</html>`;
}

function buildHarnessScript(): string {
  return `import * as THREE from "three";
import { createVfxLabManager } from "/vendor/vfx-lab/index.js";

function createStoneTileTexture(surfaceMode) {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  const isDay = surfaceMode !== "dark";

  // Calibrated ~84.5% sunlit ashlar limestone tiles in daylight mode, deep slate tiles in dark mode.
  ctx.fillStyle = isDay ? "#d6dbe0" : "#121a2b";
  ctx.fillRect(0, 0, size, size);

  const tiles = 4;
  const step = size / tiles;
  const dayTones = ["#d9dde1", "#d4d8dd", "#dce0e4", "#d1d6db"];
  const darkTones = ["#11192a", "#151f33", "#0f1726", "#18233a"];
  const tones = isDay ? dayTones : darkTones;

  for (let row = 0; row < tiles; row++) {
    const offset = (row % 2) * (step * 0.5);
    for (let col = -1; col <= tiles; col++) {
      const x = col * step + offset;
      const y = row * step;
      const tone = tones[(row * 3 + col + 8) % tones.length];
      ctx.fillStyle = tone;
      ctx.fillRect(x + 2, y + 2, step - 4, step - 4);
      // Subtle mineral speckle
      ctx.fillStyle = isDay ? "rgba(255,255,255,0.16)" : "rgba(148,163,184,0.04)";
      ctx.fillRect(x + 4, y + 4, step - 8, 2);
      ctx.strokeStyle = isDay ? "#bcc4cc" : "#22304a";
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, step - 2, step - 2);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 6);
  tex.needsUpdate = true;
  return tex;
}

function readFlippedRgba(gl, width, height) {
  const raw = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
  const flipped = new Uint8Array(width * height * 4);
  const rowBytes = width * 4;
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * rowBytes;
    const dst = y * rowBytes;
    flipped.set(raw.subarray(src, src + rowBytes), dst);
  }
  return flipped;
}

function drainGlErrors(gl) {
  const errs = [];
  for (let i = 0; i < 16; i++) {
    const code = gl.getError();
    if (code === gl.NO_ERROR) break;
    errs.push("GL_ERROR_0x" + code.toString(16));
  }
  return errs;
}

function renderSingleRecipeToFrames(recipe, surfaceMode, sampleFractions, frameSize) {
  const glCanvas = document.getElementById("gl");
  glCanvas.width = frameSize;
  glCanvas.height = frameSize;

  const renderer = new THREE.WebGLRenderer({
    canvas: glCanvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(1);
  renderer.setSize(frameSize, frameSize, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const resources = [];
  const track = (resource) => {
    resources.push(resource);
    return resource;
  };
  let result;
  let disposedResources;
  try {
    result = renderRecipeFrames(renderer, track, recipe, surfaceMode, sampleFractions, frameSize);
  } finally {
    try {
      for (const resource of resources.reverse()) resource.dispose();
      disposedResources =
        renderer.info.memory.geometries + renderer.info.memory.textures + renderer.info.programs.length;
    } finally {
      renderer.dispose();
    }
  }
  return { ...result, metrics: { ...result.metrics, disposedResources } };
}

function renderRecipeFrames(renderer, track, recipe, surfaceMode, sampleFractions, frameSize) {
  const gl = renderer.getContext();
  const isWebGL2 = renderer.capabilities.isWebGL2 === true;
  let rendererInfo = "WebGL2";
  try {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    if (dbg) {
      rendererInfo = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "WebGL2");
    }
  } catch {}

  const scene = new THREE.Scene();
  const isDay = surfaceMode !== "dark";
  scene.background = new THREE.Color(isDay ? "#d9dee3" : "#0b101c");

  const tileTex = track(createStoneTileTexture(surfaceMode));
  const groundGeo = track(new THREE.PlaneGeometry(24, 24));
  const groundMat = track(new THREE.MeshBasicMaterial({ map: tileTex }));
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = 0;
  scene.add(ground);

  const ringGeo = track(new THREE.RingGeometry(1.48, 1.52, 64));
  const ringMat = track(new THREE.MeshBasicMaterial({
    color: isDay ? "#aeb8c2" : "#24324c",
    side: THREE.DoubleSide,
    transparent: true,
    opacity: isDay ? 0.55 : 0.45,
  }));
  const refRing = new THREE.Mesh(ringGeo, ringMat);
  refRing.rotation.x = -Math.PI / 2;
  refRing.position.y = 0.005;
  scene.add(refRing);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
  camera.position.set(0, 3.25, 6.35);
  camera.lookAt(0, 1.15, 0);

  // Clean background baseline frame
  renderer.render(scene, camera);
  const bgRgba = readFlippedRgba(gl, frameSize, frameSize);
  const glErrors = drainGlErrors(gl);

  const vfx = track(createVfxLabManager(scene, {
    surfaceMode,
    maxActiveInstances: 8,
  }));
  vfx.registerRecipe(recipe);
  const handle = vfx.spawn(recipe.id, {
    position: [0, 0, 0],
    startTime: 0,
    surfaceMode,
  });

  const frameImages = [];
  const perFrameMetrics = [];
  let maxNonBg = 0;
  let totalNonBg = 0;
  let totalClippedWhite = 0;

  for (const rawFrac of sampleFractions) {
    const fraction = Math.max(0.02, Math.min(0.98, Number(rawFrac) || 0.5));
    const simTime = Math.max(0.01, Math.min(handle.duration - 0.01, handle.duration * fraction));
    vfx.update(simTime);
    renderer.render(scene, camera);
    glErrors.push(...drainGlErrors(gl));

    const rgba = readFlippedRgba(gl, frameSize, frameSize);
    let nonBg = 0;
    let clippedWhite = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const diff =
        Math.abs(r - bgRgba[i]) +
        Math.abs(g - bgRgba[i + 1]) +
        Math.abs(b - bgRgba[i + 2]);
      if (diff > 24) {
        nonBg += 1;
        if (r >= 250 && g >= 250 && b >= 250) {
          clippedWhite += 1;
        }
      }
    }
    maxNonBg = Math.max(maxNonBg, nonBg);
    totalNonBg += nonBg;
    totalClippedWhite += clippedWhite;
    perFrameMetrics.push({
      fraction,
      simTime: Math.round(simTime * 1000) / 1000,
      nonBgPixels: nonBg,
      clippedWhitePixels: clippedWhite,
      clippedWhiteRatio: nonBg > 0 ? Math.round((clippedWhite / nonBg) * 10000) / 10000 : 0,
    });

    const tileCanvas = document.createElement("canvas");
    tileCanvas.width = frameSize;
    tileCanvas.height = frameSize;
    const tCtx = tileCanvas.getContext("2d");
    const imgData = new ImageData(new Uint8ClampedArray(rgba), frameSize, frameSize);
    tCtx.putImageData(imgData, 0, 0);
    frameImages.push({ fraction, simTime, canvas: tileCanvas });
  }

  const clippedWhiteRatio =
    totalNonBg > 0 ? Math.round((totalClippedWhite / totalNonBg) * 10000) / 10000 : 0;
  const hasVisibleVfx = maxNonBg >= ${MIN_VISIBLE_PIXELS};

  return {
    frameImages,
    metrics: {
      hasVisibleVfx,
      clippedWhiteRatio,
      nonBgPixels: maxNonBg,
      totalNonBgPixels: totalNonBg,
      perFrameMetrics,
      glErrors,
      rendererInfo,
      isWebGL2,
    },
  };
}

function drawRecipeRow(ctx, yOffset, recipe, surfaceMode, frameSize, gap, pad, headerH, frameImages, metrics) {
  const isDay = surfaceMode !== "dark";
  const count = frameImages.length;
  const rowWidth = pad * 2 + count * frameSize + (count - 1) * gap;

  // Row header
  ctx.fillStyle = isDay ? "#1e293b" : "#0f172a";
  ctx.fillRect(0, yOffset, rowWidth, headerH);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "600 15px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  const subtitle = recipe.basePreset
    ? recipe.name + "  [" + recipe.id + "]  ·  remix(" + recipe.basePreset + ")  ·  " + surfaceMode
    : recipe.name + "  [" + recipe.id + "]  ·  original  ·  " + surfaceMode;
  ctx.fillText(subtitle, pad, yOffset + 24);

  const badge =
    (metrics.hasVisibleVfx ? "VISIBLE" : "INVISIBLE") +
    "  |  white=" +
    (metrics.clippedWhiteRatio * 100).toFixed(1) +
    "%  |  px=" +
    metrics.nonBgPixels +
    "  |  leak=" +
    metrics.disposedResources;
  ctx.font = "500 12px ui-monospace, SFMono-Regular, Menlo, monospace";
  const clipped = metrics.perFrameMetrics.some((frame) =>
    frame.nonBgPixels >= ${MIN_VISIBLE_PIXELS} && frame.clippedWhiteRatio >= ${MAX_CLIPPED_WHITE_RATIO});
  ctx.fillStyle = metrics.hasVisibleVfx && !clipped && metrics.disposedResources === 0
    ? "#4ade80"
    : "#facc15";
  const badgeW = ctx.measureText(badge).width;
  ctx.fillText(badge, rowWidth - pad - badgeW, yOffset + 23);

  const tileY = yOffset + headerH + 8;
  for (let i = 0; i < count; i++) {
    const f = frameImages[i];
    const x = pad + i * (frameSize + gap);
    ctx.drawImage(f.canvas, x, tileY, frameSize, frameSize);
    ctx.strokeStyle = isDay ? "#94a3b8" : "#334155";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 0.5, tileY + 0.5, frameSize - 1, frameSize - 1);

    // Frame timestamp pill
    const label = "t=" + f.simTime.toFixed(2) + "s (" + Math.round(f.fraction * 100) + "%)";
    ctx.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
    const lw = ctx.measureText(label).width;
    ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
    ctx.fillRect(x + 8, tileY + 8, lw + 14, 22);
    ctx.fillStyle = "#f8fafc";
    ctx.fillText(label, x + 15, tileY + 23);
  }
}

window.__pmRenderVfxPreview = ({ recipe, surfaceMode, sampleFractions, frameSize }) => {
  const { frameImages, metrics } = renderSingleRecipeToFrames(recipe, surfaceMode, sampleFractions, frameSize);
  const pad = 14;
  const gap = 12;
  const headerH = 36;
  const count = frameImages.length;
  const width = pad * 2 + count * frameSize + (count - 1) * gap;
  const height = headerH + 8 + frameSize + pad;

  const strip = document.getElementById("strip");
  strip.width = width;
  strip.height = height;
  const ctx = strip.getContext("2d");
  ctx.fillStyle = surfaceMode !== "dark" ? "#e2e8f0" : "#090d16";
  ctx.fillRect(0, 0, width, height);
  drawRecipeRow(ctx, 0, recipe, surfaceMode, frameSize, gap, pad, headerH, frameImages, metrics);

  return {
    ...metrics,
    pngDataUrl: strip.toDataURL("image/png"),
  };
};

window.__pmRenderVfxShowcase = ({ recipes, surfaceMode, sampleFractions, frameSize, title }) => {
  const pad = 16;
  const gap = 12;
  const bannerH = 44;
  const headerH = 36;
  const rowPitch = headerH + 8 + frameSize + 14;
  const count = sampleFractions.length;
  const width = pad * 2 + count * frameSize + (count - 1) * gap;
  const height = bannerH + recipes.length * rowPitch + 6;

  const strip = document.getElementById("strip");
  strip.width = width;
  strip.height = height;
  const ctx = strip.getContext("2d");
  ctx.fillStyle = surfaceMode !== "dark" ? "#e2e8f0" : "#090d16";
  ctx.fillRect(0, 0, width, height);

  // Top showcase banner
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, width, bannerH);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "700 17px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  ctx.fillText(
    title || ("PressMake Custom AI VFX Recipes Showcase (" + surfaceMode + " · WebGL2)"),
    pad,
    28,
  );

  const perRecipe = [];
  for (let r = 0; r < recipes.length; r++) {
    const recipe = recipes[r];
    const { frameImages, metrics } = renderSingleRecipeToFrames(recipe, surfaceMode, sampleFractions, frameSize);
    const yOffset = bannerH + r * rowPitch;
    drawRecipeRow(ctx, yOffset, recipe, surfaceMode, frameSize, gap, pad, headerH, frameImages, metrics);

    // Also render single-recipe data URL
    const singleCanvas = document.createElement("canvas");
    singleCanvas.width = width;
    singleCanvas.height = headerH + 8 + frameSize + pad;
    const sCtx = singleCanvas.getContext("2d");
    sCtx.fillStyle = surfaceMode !== "dark" ? "#e2e8f0" : "#090d16";
    sCtx.fillRect(0, 0, singleCanvas.width, singleCanvas.height);
    drawRecipeRow(sCtx, 0, recipe, surfaceMode, frameSize, gap, pad, headerH, frameImages, metrics);

    perRecipe.push({
      ...metrics,
      pngDataUrl: singleCanvas.toDataURL("image/png"),
    });
  }

  return {
    pngDataUrl: strip.toDataURL("image/png"),
    perRecipe,
  };
};
`;
}

async function startPreviewServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const vendor = resolvePreviewVendorPaths();
  const html = buildHarnessHtml();
  const harnessJs = buildHarnessScript();

  const server = createServer(async (req, res) => {
    try {
      const p = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (p === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (p === "/" || p === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }
      if (p === "/harness.js") {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(harnessJs);
        return;
      }
      if (p.startsWith("/vendor/three/")) {
        const name = p.slice("/vendor/three/".length);
        if (!ALLOWED_THREE_FILES.has(name)) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const js = await readFile(path.join(vendor.threeBuildDir, name), "utf8");
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(js);
        return;
      }
      if (p.startsWith("/vendor/vfx-lab/")) {
        const name = p.slice("/vendor/vfx-lab/".length);
        if (!ALLOWED_VFX_LAB_FILES.has(name)) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const js = await readFile(path.join(vendor.vfxLabDistDir, name), "utf8");
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(js);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    } catch {
      res.writeHead(500);
      res.end("Preview resource unavailable");
    }
  });

  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind local VFX preview server");
    return { url: `http://127.0.0.1:${addr.port}/`, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function decodePngDataUrl(dataUrl: string): Buffer {
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) {
    throw new Error("Preview harness did not return a PNG data URL");
  }
  return Buffer.from(dataUrl.slice(prefix.length), "base64");
}

async function withPreviewPage<T>(
  options: { executablePath?: string; headless?: boolean; signal?: AbortSignal },
  run: (page: Page, consoleErrors: string[]) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  const { url, close } = await startPreviewServer();
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let closingBrowser: Promise<void> | undefined;
  const closeBrowser = () => browser && (closingBrowser ??= browser.close());
  const onAbort = () => {
    void closeBrowser()?.catch(() => {});
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    options.signal?.throwIfAborted();
    const resolvedBin = await resolveChromiumBinary(options.executablePath);
    options.signal?.throwIfAborted();
    browser = await chromium.launch({
      headless: options.headless ?? true,
      chromiumSandbox: true,
      ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--no-pings",
        "--mute-audio",
        "--disable-extensions",
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
        ...chromiumPlatformArgs(),
        ...chromiumRenderingArgs(true, false),
      ],
    });
    options.signal?.throwIfAborted();
    context = await browser.newContext({
      viewport: { width: 1280, height: 960 },
      serviceWorkers: "block",
    });
    page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      consoleErrors.push(err instanceof Error ? err.message : String(err));
    });

    await page.goto(url, { waitUntil: "load", timeout: 30_000 });
    await page.waitForFunction(
      () => typeof (window as unknown as { __pmRenderVfxPreview?: unknown }).__pmRenderVfxPreview === "function",
      undefined,
      { timeout: 15_000 },
    );
    const result = await run(page, consoleErrors);
    options.signal?.throwIfAborted();
    return result;
  } catch (error) {
    options.signal?.throwIfAborted();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    const serverClosed = close();
    try {
      await page?.close().catch(() => {});
      await context?.close().catch(() => {});
      await closeBrowser();
    } finally {
      await serverClosed;
    }
  }
}

interface RawBrowserPreviewOutput {
  hasVisibleVfx: boolean;
  clippedWhiteRatio: number;
  nonBgPixels: number;
  totalNonBgPixels: number;
  perFrameMetrics: VfxPreviewFrameMetric[];
  glErrors: string[];
  disposedResources: number;
  rendererInfo: string;
  isWebGL2: boolean;
  pngDataUrl: string;
}

function isHealthyVfx(rendered: RawBrowserPreviewOutput, consoleErrors: readonly string[]): boolean {
  return rendered.isWebGL2 && rendered.hasVisibleVfx &&
    consoleErrors.length === 0 && rendered.glErrors.length === 0 && rendered.disposedResources === 0 &&
    rendered.perFrameMetrics.every((frame) =>
      frame.nonBgPixels < MIN_VISIBLE_PIXELS || frame.clippedWhiteRatio < MAX_CLIPPED_WHITE_RATIO);
}

function normalizeFrameSize(input: number | undefined): number {
  return input !== undefined && Number.isFinite(input)
    ? Math.max(128, Math.min(512, Math.round(input)))
    : DEFAULT_FRAME_SIZE;
}

/**
 * Renders a declarative custom 3D VFX recipe in headless Chromium WebGL2 (Three.js r174)
 * against a calibrated 84.5% bright sunlit stone-tile stage (`daylight`) or deep night stage (`dark`),
 * measures pixel visibility / clipped-white ratio / GL errors / VRAM disposal, and optionally writes a PNG strip.
 */
export async function renderVfxRecipePreview(
  recipeInput: unknown,
  options: RenderVfxRecipePreviewOptions = {},
): Promise<VfxRecipePreviewResult> {
  options.signal?.throwIfAborted();
  const sanitized = sanitizeVfxRecipe(recipeInput, options.surfaceMode ? { surfaceMode: options.surfaceMode } : undefined);
  if (!sanitized.ok) {
    throw new Error(`Invalid VFX recipe for preview: ${sanitized.errors.join("; ")}`);
  }
  const surfaceMode = sanitized.budget.effectiveSurfaceMode;

  const sampleFractions =
    options.sampleFractions && options.sampleFractions.length > 0
      ? options.sampleFractions.slice(0, 6)
      : DEFAULT_SAMPLE_FRACTIONS;
  const frameSize = normalizeFrameSize(options.frameSize);

  const raw = await withPreviewPage(options, async (page, consoleErrors) => {
    const rendered = (await page.evaluate(
      (payload) =>
        (
          window as unknown as {
            __pmRenderVfxPreview: (p: typeof payload) => RawBrowserPreviewOutput;
          }
        ).__pmRenderVfxPreview(payload),
      {
        recipe: sanitized.recipe,
        surfaceMode,
        sampleFractions: [...sampleFractions],
        frameSize,
      },
    )) as RawBrowserPreviewOutput;
    return { rendered, consoleErrors };
  });

  const pngBuffer = decodePngDataUrl(raw.rendered.pngDataUrl);
  let writtenPath: string | undefined;
  if (options.outputPngPath) {
    writtenPath = path.resolve(options.outputPngPath);
    await mkdir(path.dirname(writtenPath), { recursive: true });
    await writeFile(writtenPath, pngBuffer, { signal: options.signal });
  }

  return {
    ok: isHealthyVfx(raw.rendered, raw.consoleErrors),
    recipeId: sanitized.recipe.id,
    recipeName: sanitized.recipe.name,
    surfaceMode,
    hasVisibleVfx: raw.rendered.hasVisibleVfx,
    clippedWhiteRatio: raw.rendered.clippedWhiteRatio,
    nonBgPixels: raw.rendered.nonBgPixels,
    totalNonBgPixels: raw.rendered.totalNonBgPixels,
    perFrameMetrics: raw.rendered.perFrameMetrics,
    consoleErrors: raw.consoleErrors,
    glErrors: raw.rendered.glErrors,
    disposedResources: raw.rendered.disposedResources,
    warnings: sanitized.warnings,
    budgetSummary: sanitized.budget,
    rendererInfo: raw.rendered.rendererInfo,
    isWebGL2: raw.rendered.isWebGL2,
    pngBuffer,
    pngDataUrl: raw.rendered.pngDataUrl,
    ...(writtenPath ? { outputPngPath: writtenPath } : {}),
  };
}

/**
 * Renders multiple custom VFX recipes into a single stacked multi-row WebGL2 showcase board PNG
 * using one shared headless Chromium session.
 */
export async function renderVfxRecipeShowcase(
  recipeInputs: readonly unknown[],
  options: RenderVfxRecipeShowcaseOptions,
): Promise<VfxRecipeShowcaseResult> {
  options.signal?.throwIfAborted();
  if (recipeInputs.length === 0) {
    throw new Error("renderVfxRecipeShowcase requires at least 1 recipe");
  }
  const sampleFractions =
    options.sampleFractions && options.sampleFractions.length > 0
      ? options.sampleFractions.slice(0, 6)
      : DEFAULT_SAMPLE_FRACTIONS;
  const frameSize = normalizeFrameSize(options.frameSize);
  const showcaseWidth = 32 + sampleFractions.length * frameSize + (sampleFractions.length - 1) * 12;
  const showcaseHeight = 50 + recipeInputs.length * (frameSize + 58);
  if (recipeInputs.length > MAX_SHOWCASE_RECIPES || showcaseWidth * showcaseHeight > MAX_SHOWCASE_PIXELS) {
    throw new Error("VFX showcase exceeds the recipe or canvas size budget");
  }
  const surfaceMode: VfxSurfaceMode = options.surfaceMode === "dark" ? "dark" : "daylight";
  const sanitizedList: Array<{
    recipe: VfxRecipeDocument;
    warnings: readonly string[];
    budget: VfxRecipeBudgetSummary;
  }> = [];
  for (let i = 0; i < recipeInputs.length; i += 1) {
    const s = sanitizeVfxRecipe(recipeInputs[i], { surfaceMode });
    if (!s.ok) {
      throw new Error(`Invalid VFX recipe at index ${i}: ${s.errors.join("; ")}`);
    }
    sanitizedList.push({ recipe: s.recipe, warnings: s.warnings, budget: s.budget });
  }

  const raw = await withPreviewPage(options, async (page, consoleErrors) => {
    const rendered = (await page.evaluate(
      (payload) =>
        (
          window as unknown as {
            __pmRenderVfxShowcase: (p: typeof payload) => {
              pngDataUrl: string;
              perRecipe: RawBrowserPreviewOutput[];
            };
          }
        ).__pmRenderVfxShowcase(payload),
      {
        recipes: sanitizedList.map((entry) => entry.recipe),
        surfaceMode,
        sampleFractions: [...sampleFractions],
        frameSize,
        title: options.title,
      },
    )) as { pngDataUrl: string; perRecipe: RawBrowserPreviewOutput[] };
    return { rendered, consoleErrors };
  });

  const pngBuffer = decodePngDataUrl(raw.rendered.pngDataUrl);
  const resolvedOut = path.resolve(options.outputPngPath);
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await writeFile(resolvedOut, pngBuffer, { signal: options.signal });

  const results: VfxRecipePreviewResult[] = sanitizedList.map((entry, idx) => {
    const item = raw.rendered.perRecipe[idx]!;
    const itemBuf = decodePngDataUrl(item.pngDataUrl);
    return {
      ok: isHealthyVfx(item, raw.consoleErrors),
      recipeId: entry.recipe.id,
      recipeName: entry.recipe.name,
      surfaceMode,
      hasVisibleVfx: item.hasVisibleVfx,
      clippedWhiteRatio: item.clippedWhiteRatio,
      nonBgPixels: item.nonBgPixels,
      totalNonBgPixels: item.totalNonBgPixels,
      perFrameMetrics: item.perFrameMetrics,
      consoleErrors: raw.consoleErrors,
      glErrors: item.glErrors,
      disposedResources: item.disposedResources,
      warnings: entry.warnings,
      budgetSummary: entry.budget,
      rendererInfo: item.rendererInfo,
      isWebGL2: item.isWebGL2,
      pngBuffer: itemBuf,
      pngDataUrl: item.pngDataUrl,
    };
  });

  return {
    ok: results.every((r) => r.ok),
    surfaceMode,
    outputPngPath: resolvedOut,
    pngBuffer,
    pngDataUrl: raw.rendered.pngDataUrl,
    results,
  };
}
