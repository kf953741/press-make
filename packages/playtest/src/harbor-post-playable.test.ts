import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluatePromotionGate,
  StagePatchAckSchema,
  type CreatorCheckpointResult,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type EditCommandResult,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type StagePatchAck,
} from "@pressmake/protocol";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
} from "./representative-audio.js";
import { PlaywrightPlaytestRunner } from "./runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARBOR_TEMPLATE_DIR = path.resolve(__dirname, "../../engines/three-3d/templates/harbor-post-pilot");
const MAX_HARBOR_TEMPLATE_BYTES = 192 * 1024;
const HARBOR_SIM_URL = new URL("../../engines/three-3d/templates/harbor-post-pilot/src/harbor-run.ts", import.meta.url).href;

interface HarborSimulation {
  createHarborRunState(seed: number): { buoysPassed: number };
  readonly HARBOR_TARGET_DOCK: { x: number; z: number };
  stepHarborRun(
    state: { buoysPassed: number },
    input: { throttle: boolean; reverse: boolean; left: boolean; right: boolean },
    tuning: { boatTopSpeed: number; rudderTurnRate: number },
  ): Array<{ kind: string }>;
}

const FORBIDDEN_BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".ico",
  ".glb",
  ".gltf",
  ".bin",
  ".obj",
  ".fbx",
  ".ktx2",
  ".hdr",
  ".exr",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".mp4",
  ".webm",
]);

interface StudioHostLike {
  planFastFirstPlayable(req: { prompt: string }): {
    localPlayable?: {
      eligible: boolean;
      engineId: string;
      skeletonId: string;
      presetId: string;
      artRecipeFamily: string;
      title: string;
    };
  };
  createProject(req: {
    targetDir: string;
    name: string;
    engineId: string;
    skeletonId: string;
    initialPrompt?: string;
    autoBootstrapV1?: boolean;
  }): Promise<{
    project: ProjectMeta;
    projectSessionId: string;
    pointers: { previewRev: number | null };
    constraints?: { creatorRequest?: string };
  }>;
  ensureV1Bootstrapped(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{
    committed: boolean;
    revision?: { revision: number; artifactDigestHex: string };
    evidence?: PlaytestEvidence;
    errorMessage?: string;
  } | null>;
  startPreview(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    frameAncestorsOrigin: string;
  }): Promise<{
    baseUrl: string;
    origin: string;
    revision: number | null;
    isPrebuiltSample: boolean;
    artifactDigestHex: string;
    bridgeNonce: string;
    seed: number;
    sceneId: string;
  }>;
  getCreatorSessionState(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<CreatorSessionSnapshot>;
  resolveDeclaredNaturalLanguageEdit(req: {
    projectId: string;
    projectSessionId: string;
    selectedEntityId?: string;
    text: string;
  }): Promise<{ kind: string; command?: EditCommand }>;
  dispatchEditCommand(req: {
    projectId: string;
    projectSessionId: string;
    command: EditCommand;
  }): Promise<DispatchEditCommandResponse>;
  ackStageRevision(req: StagePatchAck & {
    projectId: string;
    projectSessionId: string;
    projectSessionEpoch: number;
  }): Promise<{ accepted: boolean; snapshot: CreatorSessionSnapshot; reason?: string }>;
  undoEditCommand(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<DispatchEditCommandResponse>;
  redoEditCommand(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<DispatchEditCommandResponse>;
  createCreatorCheckpoint(req: {
    projectId: string;
    projectSessionId: string;
    projectSessionEpoch: number;
    promoteToRevision: boolean;
  }): Promise<CreatorCheckpointResult>;
  closeProject(): Promise<void>;
  openProject(req: {
    projectDir: string;
    autoBootstrapV1?: boolean;
  }): Promise<{
    project: ProjectMeta;
    projectSessionId: string;
    pointers: { previewRev: number | null };
    constraints?: { creatorRequest?: string };
  }>;
}

interface StudioHostModuleLike {
  StudioHost: new (opts?: { playtest?: PlaywrightPlaytestRunner }) => StudioHostLike;
}

interface ThreeEngineModuleLike {
  Three3DEngineAdapter: new () => {
    playtestProfile(project: ProjectMeta): PlaytestProfile;
  };
}

interface HarborSnap {
  seed: number;
  sceneId: string;
  phase: "menu" | "playing" | "cleared";
  tick: number;
  metrics: {
    presetId: string;
    boatX: number;
    boatZ: number;
    boatHeading: number;
    speed: number;
    speedKnots: number;
    departedBerth: boolean;
    gate1Cleared: boolean;
    gate2Cleared: boolean;
    buoysPassed: number;
    buoysTotal: number;
    gateMissedCount: number;
    gateRecoveryCount: number;
    bumpCount: number;
    inDockZone: boolean;
    delivered: boolean;
    elapsedSec: number;
    starsEarned: number;
    score: number;
    chaseDistance: number;
    boatColor: string;
    rendererBackend: string;
    waterBackend: string;
    waterTier: string;
    degraded: boolean;
    audioContextState: string;
    audioUnlocked: boolean;
    audioMuted: boolean;
    audioCueCount: number;
    audioOutputPeak: number;
  };
  objects: Array<{
    objectId: string;
    screenBounds?: { x: number; y: number; w: number; h: number };
    props?: Record<string, unknown>;
  }>;
}

const tempDirs: string[] = [];

async function loadStudioHostModule(): Promise<StudioHostModuleLike> {
  const modUrl = new URL("../../studio-host/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as StudioHostModuleLike;
}

async function loadThreeEngineModule(): Promise<ThreeEngineModuleLike> {
  const modUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as ThreeEngineModuleLike;
}

async function collectFilesRecursively(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFilesRecursively(abs)));
    } else if (entry.isFile()) {
      files.push(abs);
    }
  }
  return files;
}

function measureNonBlankPng(png: Buffer): { uniqueBuckets: number; nonBackgroundRatio: number } {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const buckets = new Set<number>();
  const bgR = pixels[0] ?? 0;
  const bgG = pixels[1] ?? 0;
  const bgB = pixels[2] ?? 0;
  let diff = 0;
  let total = 0;
  const stepY = Math.max(1, Math.floor(height / 64));
  const stepX = Math.max(1, Math.floor(width / 64));
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 24) {
        diff += 1;
      }
      total += 1;
    }
  }
  return { uniqueBuckets: buckets.size, nonBackgroundRatio: total > 0 ? diff / total : 0 };
}

function computePngDiffRatio(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  expect(a.width).toBe(b.width);
  expect(a.height).toBe(b.height);
  let changed = 0;
  const total = a.width * a.height;
  for (let i = 0; i < total; i += 1) {
    const ia = i * a.channels;
    const ib = i * b.channels;
    const delta =
      Math.abs((a.pixels[ia] ?? 0) - (b.pixels[ib] ?? 0)) +
      Math.abs((a.pixels[ia + 1] ?? 0) - (b.pixels[ib + 1] ?? 0)) +
      Math.abs((a.pixels[ia + 2] ?? 0) - (b.pixels[ib + 2] ?? 0));
    if (delta > 18) changed += 1;
  }
  return total > 0 ? changed / total : 0;
}

function readSnap(page: Page | Frame): Promise<HarborSnap> {
  return page.evaluate(() =>
    (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } }).__PRESSMAKE__.getSnapshot(),
  );
}

async function measureHudContrastRatios(page: Page, selectors: readonly string[]): Promise<Array<{ selector: string; ratio: number }>> {
  return page.evaluate((sels) => {
    const parseColor = (css: string): [number, number, number, number] | null => {
      const m = css.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const compositeOver = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => {
      const a = fg[3];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
      ];
    };
    const resolveBg = (el: Element): [number, number, number] => {
      const layers: Array<[number, number, number, number]> = [];
      let cur: Element | null = el;
      while (cur) {
        const style = getComputedStyle(cur);
        const bgColor = parseColor(style.backgroundColor);
        if (bgColor && bgColor[3] > 0) {
          layers.push(bgColor);
          if (bgColor[3] >= 0.999) break;
        } else if (style.backgroundImage && style.backgroundImage !== "none") {
          const matches = [...style.backgroundImage.matchAll(/rgba?\([^)]+\)/gi)];
          if (matches.length > 0) {
            const first = parseColor(matches[0]![0]);
            if (first && first[3] > 0) {
              layers.push(first);
              if (first[3] >= 0.999) break;
            }
          }
        }
        cur = cur.parentElement;
      }
      let base: [number, number, number] = [248, 250, 252];
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        base = compositeOver(layers[i]!, base);
      }
      return base;
    };
    const relLum = ([r, g, b]: [number, number, number]): number => {
      const toLinear = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };
    const results: Array<{ selector: string; ratio: number }> = [];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const fgRaw = parseColor(getComputedStyle(el).color);
      if (!fgRaw) continue;
      const bg = resolveBg(el);
      const fg = compositeOver(fgRaw, bg);
      const l1 = relLum(fg);
      const l2 = relLum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      results.push({ selector: sel, ratio: Number(ratio.toFixed(2)) });
    }
    return results;
  }, [...selectors]);
}

async function driveTowardsWaypoint(
  page: Page,
  targetX: number,
  targetZ: number,
  opts: {
    arriveRadius: number;
    maxMs: number;
    brakeNear?: boolean;
    stopWhen?: (snap: HarborSnap) => boolean;
    touchControls?: (keys: ReadonlySet<string>) => Promise<void>;
  },
): Promise<HarborSnap> {
  const held = new Set<string>();
  const syncKeys = opts.touchControls ?? (async (next: ReadonlySet<string>) => {
    for (const k of held) {
      if (!next.has(k)) {
        await page.keyboard.up(k);
        held.delete(k);
      }
    }
    for (const k of next) {
      if (!held.has(k)) {
        await page.keyboard.down(k);
        held.add(k);
      }
    }
  });

  const deadline = performance.now() + opts.maxMs;
  let snap = await readSnap(page);
  try {
    while (performance.now() < deadline) {
      snap = await readSnap(page);
      if (opts.stopWhen?.(snap)) break;
      const dx = targetX - snap.metrics.boatX;
      const dz = targetZ - snap.metrics.boatZ;
      const dist = Math.hypot(dx, dz);
      if (dist <= opts.arriveRadius && (!opts.brakeNear || snap.metrics.delivered)) {
        break;
      }

      // Boat forward is (sin(heading), -cos(heading)), so desired heading = atan2(dx, -dz)
      const desiredHeading = Math.atan2(dx, -dz);
      let diff = desiredHeading - snap.metrics.boatHeading;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;

      const nextKeys = new Set<string>();
      if (diff > 0.1) nextKeys.add("ArrowRight");
      else if (diff < -0.1) nextKeys.add("ArrowLeft");

      if (opts.brakeNear && dist < 5.2) {
        if (snap.metrics.speed > 2.0) nextKeys.add("ArrowDown");
        else if (dist > 2.2 && Math.abs(diff) < 0.7 && snap.metrics.speed < 1.3) nextKeys.add("ArrowUp");
      } else if (Math.abs(diff) < 1.05) {
        nextKeys.add("ArrowUp");
      } else if (snap.metrics.speed > 2.2) {
        nextKeys.add("ArrowDown");
      }

      await syncKeys(nextKeys);
      await page.waitForTimeout(45);
    }
  } finally {
    await syncKeys(new Set());
  }
  return readSnap(page);
}

type SendStagePatch = (objectId: string, result: EditCommandResult) => Promise<StagePatchAck>;

async function verifyStageBridgeAndMute(
  browser: Browser,
  startPreview: (parentOrigin: string) => ReturnType<StudioHostLike["startPreview"]>,
  exerciseLiveEdits: (frame: Frame, sendPatch: SendStagePatch) => Promise<void>,
): Promise<{ preview: Awaited<ReturnType<StudioHostLike["startPreview"]>>; mountPreviewMs: number }> {
  let stageUrl = "";
  const parent = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><iframe title="Stage" src="${stageUrl}" width="1100" height="620" sandbox="allow-scripts allow-same-origin"></iframe>`);
  });
  await new Promise<void>((resolve, reject) => {
    parent.once("error", reject);
    parent.listen(0, "127.0.0.1", () => resolve());
  });

  let page: Page | undefined;
  try {
    const address = parent.address();
    if (!address || typeof address === "string") throw new Error("Missing Stage fixture address");
    const parentOrigin = `http://127.0.0.1:${address.port}`;
    const started = performance.now();
    const preview = await startPreview(parentOrigin);
    const mountPreviewMs = performance.now() - started;
    expect(preview).toMatchObject({ revision: 1, isPrebuiltSample: false });
    stageUrl = `${preview.baseUrl}/?pm_bridge=1&amp;pm_muted=1`;
    page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
    await page.route(`${preview.origin}/__pm_bridge_nonce`, (route) =>
      route.fulfill({
        json: { protocolVersion: 1, nonce: preview.bridgeNonce, parentOrigin: "pressmake://workbench" },
      }),
    );
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await page.goto(parentOrigin, { waitUntil: "load" });
    const frame = page.frames().find((candidate) => candidate.url().startsWith(preview.origin));
    expect(frame, JSON.stringify({ frames: page.frames().map((c) => c.url()), consoleErrors })).toBeDefined();
    await frame!.locator("#btn-start:enabled").waitFor();

    const digest = await page.evaluate(
      ({ origin, nonce }) =>
        new Promise<string>((resolve, reject) => {
          const target = document.querySelector("iframe")!.contentWindow!;
          const timeout = window.setTimeout(() => {
            window.removeEventListener("message", onMessage);
            reject(new Error("Stage did not draw a verified Harbor frame"));
          }, 9_000);
          function onMessage(event: MessageEvent) {
            if (
              event.source !== target ||
              event.origin !== origin ||
              event.data?.type !== "pm:preview:frameReady" ||
              event.data?.nonce !== nonce
            ) {
              return;
            }
            window.clearTimeout(timeout);
            window.removeEventListener("message", onMessage);
            resolve(event.data.artifactDigestHex);
          }
          window.addEventListener("message", onMessage);
          target.postMessage({ type: "pm:preview:checkFrame", protocolVersion: 1, nonce }, origin);
        }),
      { origin: preview.origin, nonce: preview.bridgeNonce },
    );
    expect(digest).toBe(preview.artifactDigestHex);

    const projection = await frame!.evaluate(
      (nonce) =>
        new Promise<{
          phase: string;
          sceneId: string;
          seed: number;
          objects: Array<{ objectId: string; pickable?: boolean; screenBounds?: unknown; editableProps?: unknown[] }>;
        }>((resolve, reject) => {
          let port: MessagePort | undefined;
          const connect = () => {
            port?.close();
            const channel = new MessageChannel();
            port = channel.port1;
            port.onmessage = ({ data }) => {
              if (data?.type === "pm:bridge:ready" && data.nonce === nonce && data.pointEditFrame) {
                port?.postMessage({ type: "pm:bridge:point_edit_frame", reqId: "harbor-edit-frame" });
              } else if (data?.type === "pm:bridge:point_edit_frame" && data.reqId === "harbor-edit-frame") {
                cleanup(false);
                (window as Window & { harborStagePort?: MessagePort }).harborStagePort = channel.port1;
                resolve(data);
              }
            };
            window.dispatchEvent(
              new MessageEvent("message", {
                data: { type: "pm:bridge:connect", protocolVersion: 1, nonce },
                origin: "pressmake://workbench",
                source: window.parent,
                ports: [channel.port2],
              }),
            );
          };
          const cleanup = (closePort: boolean) => {
            window.clearInterval(retry);
            window.clearTimeout(timeout);
            if (closePort) port?.close();
          };
          const retry = window.setInterval(connect, 250);
          const timeout = window.setTimeout(() => {
            cleanup(true);
            reject(new Error("No Stage point-edit frame for Harbor Post"));
          }, 10_000);
          connect();
        }),
      preview.bridgeNonce,
    );
    expect(projection).toMatchObject({ phase: "menu", sceneId: "main", seed: 42 });
    expect(projection.objects.find((o) => o.objectId === "boat-hull")).toMatchObject({
      pickable: true,
      screenBounds: { w: expect.any(Number), h: expect.any(Number) },
      editableProps: expect.arrayContaining(
        ["color", "roughness", "scale"].map((key) => expect.objectContaining({ key, applyPolicy: "live" })),
      ),
    });
    expect(projection.objects.find((o) => o.objectId === "main-camera")).toMatchObject({
      editableProps: [expect.objectContaining({ key: "chaseDistance", applyPolicy: "live" })],
    });

    const sendPatch: SendStagePatch = async (objectId, result) => StagePatchAckSchema.parse(
      await frame!.evaluate(({ objectId, revision, operationId, applyPolicy, patch }) => {
        const port = (window as Window & { harborStagePort?: MessagePort }).harborStagePort!;
        return new Promise<unknown>((resolve, reject) => {
          const timeout = window.setTimeout(() => {
            port.removeEventListener("message", receive);
            reject(new Error(`No Stage ACK for ${operationId}`));
          }, 5_000);
          function receive({ data }: MessageEvent) {
            if (data?.type !== "pm:bridge:object_patched" || data.reqId !== operationId) return;
            window.clearTimeout(timeout);
            port.removeEventListener("message", receive);
            resolve(data.ack);
          }
          port.addEventListener("message", receive);
          port.postMessage({
            type: "pm:bridge:patch_object", reqId: operationId, documentRevision: revision,
            operationId, applyPolicy, objectId, patch,
          });
        });
      }, {
        objectId, revision: result.documentRevision, operationId: result.operationId,
        applyPolicy: result.applyPolicy, patch: result.normalizedPatch,
      }),
    );
    await exerciseLiveEdits(frame!, sendPatch);

    // Muted launch with trusted input must keep in-game telemetry and destination PCM at zero.
    await frame!.locator("#btn-start").click();
    await page.keyboard.down("ArrowUp");
    try {
      await frame!.waitForFunction(
        () => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } })
          .__PRESSMAKE__.getSnapshot().metrics.departedBerth,
        undefined,
        { timeout: 6_000, polling: 25 },
      );
    } finally {
      await page.keyboard.up("ArrowUp");
    }
    expect((await readSnap(frame!)).metrics.audioOutputPeak).toBe(0);
    expect(parseHostAudioObservation(await frame!.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN))?.peak).toBe(0);

    // Unmute via pm:preview:setMuted -> ACK + measurable non-clipping audio peak on restart & launch
    await page.evaluate(
      ({ origin, nonce }) =>
        new Promise<void>((resolve, reject) => {
          const target = document.querySelector("iframe")!.contentWindow!;
          const timeout = window.setTimeout(() => {
            window.removeEventListener("message", onMessage);
            reject(new Error("Stage did not acknowledge Harbor unmute"));
          }, 5_000);
          function onMessage(event: MessageEvent) {
            if (
              event.source !== target ||
              event.origin !== origin ||
              event.data?.type !== "pm:preview:muteAck" ||
              event.data?.nonce !== nonce ||
              event.data?.requestSeq !== 1 ||
              event.data?.muted !== false
            ) {
              return;
            }
            window.clearTimeout(timeout);
            window.removeEventListener("message", onMessage);
            resolve();
          }
          window.addEventListener("message", onMessage);
          target.postMessage({ type: "pm:preview:setMuted", protocolVersion: 1, nonce, requestSeq: 1, muted: false }, origin);
        }),
      { origin: preview.origin, nonce: preview.bridgeNonce },
    );
    await frame!.locator("#btn-hud-restart").click();
    await frame!.waitForFunction(
      () => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } })
        .__PRESSMAKE__.getSnapshot().metrics.audioContextState === "running",
      undefined,
      { polling: 15, timeout: 5_000 },
    );
    await page.keyboard.down("ArrowUp");
    try {
      // The host probe retains peaks across slow render frames and samples the output PCM.
      await expect.poll(async () => parseHostAudioObservation(
        await frame!.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN),
      )?.peak, { timeout: 5_000 }).toBeGreaterThan(0.001);
      expect(parseHostAudioObservation(await frame!.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN))?.peak)
        .toBeLessThan(1);
    } finally {
      await page.keyboard.up("ArrowUp");
    }

    return { preview, mountPreviewMs };
  } finally {
    await page?.close().catch(() => {});
    await new Promise<void>((resolve) => {
      parent.close(() => resolve());
      parent.closeAllConnections();
    });
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Harbor Post Pilot — Zero-Key StudioHost v1 Promotion, Budget Audit & Dual-Viewport Chromium E2E", () => {
  it("requires a crossing between the posts and accepts a turn back through a missed gate", async () => {
    const { createHarborRunState, stepHarborRun } = (await import(HARBOR_SIM_URL)) as HarborSimulation;
    const idle = { throttle: false, reverse: false, left: false, right: false };
    const tuning = { boatTopSpeed: 8.5, rudderTurnRate: 2.2 };
    const state = createHarborRunState(42);
    // A sideways approach inside the old proximity band cannot clear the gate.
    Object.assign(state, { x: -13, z: 3.6, heading: Math.PI / 2, speed: 4, vx: 4, vz: 0 });
    expect(stepHarborRun(state, idle, tuning).some((event) => event.kind === "buoy_cleared")).toBe(false);
    expect(state.buoysPassed).toBe(0);
    // Crossing outside the posts keeps the current gate active.
    Object.assign(state, { x: -17, z: 3.02, heading: 0, speed: 4, vx: 0, vz: -4 });
    expect(stepHarborRun(state, idle, tuning)).toContainEqual(expect.objectContaining({ kind: "buoy_missed" }));
    expect(state.buoysPassed).toBe(0);
    Object.assign(state, { x: -12, z: 2.98, heading: Math.PI, speed: 4, vx: 0, vz: 4 });
    expect(stepHarborRun(state, idle, tuning)).toContainEqual(expect.objectContaining({ kind: "buoy_cleared" }));
    expect(state).toMatchObject({ buoysPassed: 1, gateRecoveryCount: 1, missedCurrentGate: false });
  });

  it("requires low actual water speed in the berth even when the throttle has slowed", async () => {
    const { createHarborRunState, HARBOR_TARGET_DOCK, stepHarborRun } = (await import(HARBOR_SIM_URL)) as HarborSimulation;
    const state = createHarborRunState(42);
    Object.assign(state, { x: HARBOR_TARGET_DOCK.x, z: HARBOR_TARGET_DOCK.z, buoysPassed: 2, speed: 2.5, vx: 5 });
    stepHarborRun(
      state,
      { throttle: false, reverse: false, left: false, right: false },
      { boatTopSpeed: 8.5, rudderTurnRate: 2.2 },
    );
    expect(state).toMatchObject({ inDockZone: true, dockTooFast: true, delivered: false });
  });

  it("matches every physics tick and event over three runs from the same seed", async () => {
    const { createHarborRunState, stepHarborRun } = (await import(HARBOR_SIM_URL)) as HarborSimulation;
    const tuning = { boatTopSpeed: 8.5, rudderTurnRate: 2.2 };
    const replay = () => {
      const state = createHarborRunState(42);
      return Array.from({ length: 360 }, (_, tick) => {
        const events = stepHarborRun(state, {
          throttle: tick < 275,
          reverse: tick >= 275 && tick < 315,
          left: tick >= 225 && tick < 275,
          right: tick >= 142 && tick < 195,
        }, tuning);
        return { state: { ...state }, events };
      });
    };
    const trace = replay();
    expect(trace.some(({ state }) => state.buoysPassed === 1)).toBe(true);
    expect(replay()).toEqual(trace);
    expect(replay()).toEqual(trace);
  });

  it("keeps template strictly at 0 B binary assets and <= 192 KiB uncompressed source payload", async () => {
    const files = await collectFilesRecursively(HARBOR_TEMPLATE_DIR);
    expect(files.length).toBeGreaterThanOrEqual(9);

    let totalBytes = 0;
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      expect(FORBIDDEN_BINARY_EXTENSIONS.has(ext), `Forbidden binary asset in harbor-post-pilot: ${file}`).toBe(false);
      const st = await stat(file);
      totalBytes += st.size;
      const buf = await readFile(file);
      expect(buf.includes(0), `Null byte detected in template file: ${file}`).toBe(false);
    }

    expect(totalBytes).toBeGreaterThan(10_000);
    expect(totalBytes).toBeLessThanOrEqual(MAX_HARBOR_TEMPLATE_BYTES);
    console.info(`[R6-A harbor-post-pilot] templateFiles=${files.length} uncompressedBytes=${totalBytes} (budget <= ${MAX_HARBOR_TEMPLATE_BYTES})`);
  });

  it("promotes harbor-post-pilot offline to sealed v1, passes dual-viewport real play, determinism, WCAG/touch, audio/mute, live point-edits, undo/redo, and reopen", async () => {
    const { StudioHost } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const runner = new PlaywrightPlaytestRunner();
    const adapter = new Three3DEngineAdapter();

    // 1. Warm-up once then measure Harbor planning p95 <= 25ms across 25 calls
    const planHost = new StudioHost({ playtest: runner });
    const harborPrompts = [
      "做个开小艇穿过浮标把信送到码头的游戏",
      "make a game where you steer a boat through buoys and deliver a letter to the dock",
    ];
    for (const prompt of harborPrompts) planHost.planFastFirstPlayable({ prompt });
    const planLatenciesMs: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const prompt = harborPrompts[i % harborPrompts.length]!;
      const t0 = performance.now();
      const res = planHost.planFastFirstPlayable({ prompt });
      planLatenciesMs.push(performance.now() - t0);
      expect(res.localPlayable?.eligible).toBe(true);
      expect(res.localPlayable?.skeletonId).toBe("harbor-post-pilot");
    }
    const sortedPlan = [...planLatenciesMs].sort((a, b) => a - b);
    const planP50 = sortedPlan[Math.floor(sortedPlan.length * 0.5)]!;
    const planP95 = sortedPlan[Math.min(sortedPlan.length - 1, Math.ceil(sortedPlan.length * 0.95) - 1)]!;
    expect(planP95).toBeLessThanOrEqual(25);

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-r6a-harbor-e2e-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "harbor-post");
    const host = new StudioHost({ playtest: runner });

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        ...chromiumPlatformArgs(),
        ...chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1"),
      ],
    });

    try {
      const prompt = "做个开小艇穿过浮标把信送到码头的游戏";
      const plan = host.planFastFirstPlayable({ prompt });
      expect(plan.localPlayable).toMatchObject({
        eligible: true,
        engineId: "three-3d",
        skeletonId: "harbor-post-pilot",
        presetId: "harbor-delivery",
        artRecipeFamily: "kinetic-arcade-coastal",
        title: "港湾送信",
      });

      const created = await host.createProject({
        targetDir: projectDir,
        name: plan.localPlayable!.title,
        engineId: "three-3d",
        skeletonId: "harbor-post-pilot",
        initialPrompt: prompt,
        autoBootstrapV1: false,
      });
      expect(created.pointers.previewRev).toBeNull();
      expect(created.constraints?.creatorRequest).toBe(prompt);

      // 2. Real zero-key build + real dual-viewport Chromium playtest + CAS/ledger seal to v1
      const tBootstrap = performance.now();
      const v1Res = await host.ensureV1Bootstrapped({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      const bootstrapV1Ms = performance.now() - tBootstrap;

      const diag = JSON.stringify(
        {
          committed: v1Res?.committed,
          errorMessage: v1Res?.errorMessage,
          revision: v1Res?.revision,
          promotable: v1Res?.evidence?.promotable,
          verificationLevel: v1Res?.evidence?.verificationLevel,
          pageErrors: v1Res?.evidence?.pageErrors,
          consoleErrors: v1Res?.evidence?.consoleErrors,
          failedAssertions: v1Res?.evidence?.assertions.filter((a) => !a.passed),
          quality: v1Res?.evidence?.qualityAssessment,
        },
        null,
        2,
      );

      expect(v1Res?.committed, diag).toBe(true);
      expect(v1Res?.revision?.revision, diag).toBe(1);
      expect(v1Res?.evidence, diag).toBeDefined();
      const evidence = v1Res!.evidence!;

      const baseProfile = adapter.playtestProfile(created.project);
      expect(baseProfile.requiresWebGL, diag).toBe(true);
      const effectiveProfile: PlaytestProfile = {
        ...baseProfile,
        ...(evidence.experienceProbe ? { experienceProbe: evidence.experienceProbe } : {}),
        ...(evidence.regressionProbes ? { regressionProbes: evidence.regressionProbes } : {}),
      };
      const gate = evaluatePromotionGate(evidence, effectiveProfile, {
        artifactDigestHex: v1Res!.revision!.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: baseProfile.defaultSeed,
        startSceneId: baseProfile.defaultSceneId,
      });
      expect(gate, diag).toEqual({ promotable: true, reasons: [] });
      expect(evidence.promotable, diag).toBe(true);
      expect(evidence.verificationLevel, diag).toBe("gameplay_verified");
      expect(evidence.qualityAssessment?.tier, diag).toBe("deliverable");
      expect(evidence.pageErrors, diag).toEqual([]);
      expect(evidence.consoleErrors, diag).toEqual([]);
      expect(evidence.environments.map((e) => e.viewportId), diag).toEqual(["desktop", "mobile"]);
      expect(
        evidence.assertions.filter((a) => a.id === "representative_action_replayed" && a.passed),
        diag,
      ).toHaveLength(2);
      expect(
        evidence.assertions.filter((a) => a.id === "regression_probes_replayed" && a.passed),
        diag,
      ).toHaveLength(2);

      // 3. Stage iframe bridge, point-edit frame, and pm_muted=1 -> unmute audio verification
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const { preview, mountPreviewMs } = await verifyStageBridgeAndMute(
        browser,
        (frameAncestorsOrigin) => host.startPreview({ ...ids, revision: 1, frameAncestorsOrigin }),
        async (frame, sendPatch) => {
          const { projectSessionEpoch } = await host.getCreatorSessionState(ids);
          const confirmEdit = async (entityId: string, result: EditCommandResult) => {
            expect(result.status, result.reason).toBe("accepted");
            expect(result.requiresBuild).toBe(false);
            const ack = await sendPatch(entityId, result);
            expect(ack).toMatchObject({
              ok: true,
              operationId: result.operationId,
              appliedRevision: result.documentRevision,
              entityId,
              appliedProps: result.normalizedPatch,
              applyPolicy: "live",
            });
            const hostAck = await host.ackStageRevision({ ...ids, projectSessionEpoch, ...ack });
            expect(hostAck.accepted, hostAck.reason).toBe(true);
            expect(hostAck.snapshot.lastStageAckRevision).toBe(ack.appliedRevision);
          };

          const color = await host.resolveDeclaredNaturalLanguageEdit({ ...ids, selectedEntityId: "boat-hull", text: "改成蓝色" });
          expect(color.kind).toBe("edit_command");
          expect((await host.resolveDeclaredNaturalLanguageEdit({ ...ids, text: "把小艇改成蓝色" })).kind)
            .toBe("edit_command");
          const colorResult = (await host.dispatchEditCommand({ ...ids, command: color.command! })).result;
          await confirmEdit("boat-hull", colorResult);
          expect((await readSnap(frame)).metrics.boatColor).toBe("#3b82f6");

          const camera = await host.resolveDeclaredNaturalLanguageEdit({ ...ids, text: "把镜头拉远一点" });
          expect(camera.kind).toBe("edit_command");
          const cameraResult = (await host.dispatchEditCommand({ ...ids, command: camera.command! })).result;
          await confirmEdit("main-camera", cameraResult);
          expect((await readSnap(frame)).metrics.chaseDistance).toBe(11);

          const stale = await sendPatch("boat-hull", { ...colorResult, normalizedPatch: { color: "#00ff00" } });
          expect(stale).toMatchObject({ ok: false, appliedRevision: cameraResult.documentRevision, appliedProps: {} });
          const wrongPolicy = await sendPatch("boat-hull", {
            ...cameraResult,
            applyPolicy: "next_restart",
            normalizedPatch: { color: "#00ff00" },
          });
          expect(wrongPolicy).toMatchObject({ ok: false, appliedProps: {} });
          expect((await readSnap(frame)).metrics.boatColor).toBe("#3b82f6");

          await confirmEdit("main-camera", (await host.undoEditCommand(ids)).result);
          expect((await readSnap(frame)).metrics.chaseDistance).toBe(9.5);
          await confirmEdit("boat-hull", (await host.undoEditCommand(ids)).result);
          expect((await readSnap(frame)).metrics.boatColor).toBe("#e0533c");
          await confirmEdit("boat-hull", (await host.redoEditCommand(ids)).result);
          expect((await readSnap(frame)).metrics.boatColor).toBe("#3b82f6");
          await confirmEdit("main-camera", (await host.redoEditCommand(ids)).result);
          expect((await readSnap(frame)).metrics.chaseDistance).toBe(11);
        },
      );

      // 4. Desktop (1280x720) E2E: determinism (3 runs), WCAG contrast, stationary & mid-run live point-edit,
      //    real miss -> graze -> recovery -> Gate 1 -> Gate 2 -> dock delivery -> audio/mute -> blur release -> restart
      const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      const desktopBlockedExternal: string[] = [];
      await desktopCtx.route("**/*", (route) => {
        const u = route.request().url();
        if (u.startsWith(preview.origin) || u.startsWith("data:") || u.startsWith("blob:")) return route.continue();
        desktopBlockedExternal.push(u);
        return route.abort();
      });
      await desktopCtx.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
      const desktopPage = await desktopCtx.newPage();
      const desktopPageErrors: string[] = [];
      const desktopConsoleErrors: string[] = [];
      desktopPage.on("pageerror", (e) => desktopPageErrors.push(e.message));
      desktopPage.on("console", (m) => {
        if (m.type() === "error") desktopConsoleErrors.push(m.text());
      });

      let desktopFirstFrameMs = 0;
      let desktopFirstInputMs = 0;
      try {
        const tNav = performance.now();
        await desktopPage.goto(`${preview.baseUrl}/?seed=42&scene=main`, { waitUntil: "domcontentloaded" });
        await desktopPage.waitForFunction(
          () => Boolean((window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__?.isReady?.()),
          undefined,
          { timeout: 30_000 },
        );
        desktopFirstFrameMs = performance.now() - tNav;

        // Menu WCAG contrast >= 4.5:1 & 0 horizontal overflow
        const menuContrast = await measureHudContrastRatios(desktopPage, ["#hud-title", "#menu-title", "#btn-start"]);
        expect(menuContrast.length).toBeGreaterThanOrEqual(3);
        for (const item of menuContrast) {
          expect(item.ratio, `Menu HUD contrast ${item.selector}`).toBeGreaterThanOrEqual(4.5);
        }

        // Fixed-seed 60Hz determinism: 3 identical replays on seed=42 MUST produce strictly identical physics state!
        const deterministicRuns = await desktopPage.evaluate(() => {
          const hook = (window as unknown as {
            __PRESSMAKE__: {
              setAutomaticStep: (v: boolean) => void;
              restart: (seed: number, autoPlay: boolean) => HarborSnap;
              step: (ticks: number, input?: Record<string, boolean>) => HarborSnap;
            };
          }).__PRESSMAKE__;
          hook.setAutomaticStep(false);
          const traces: Array<Record<string, unknown>> = [];
          for (let run = 0; run < 3; run += 1) {
            hook.restart(42, true);
            hook.step(60, { throttle: true });
            hook.step(40, { throttle: true, right: true });
            hook.step(30, { throttle: true, left: true });
            const end = hook.step(20, { reverse: true });
            traces.push({
              tick: end.tick,
              boatX: end.metrics.boatX,
              boatZ: end.metrics.boatZ,
              boatHeading: end.metrics.boatHeading,
              speed: end.metrics.speed,
              departedBerth: end.metrics.departedBerth,
              buoysPassed: end.metrics.buoysPassed,
              score: end.metrics.score,
            });
          }
          hook.setAutomaticStep(true);
          hook.restart(42, false);
          return traces;
        });
        expect(deterministicRuns[0]).toEqual(deterministicRuns[1]);
        expect(deterministicRuns[1]).toEqual(deterministicRuns[2]);
        expect(deterministicRuns[0]!.departedBerth).toBe(true);

        // Start game via trusted click on #btn-start
        const tInput = performance.now();
        await desktopPage.locator("#btn-start").click();
        await desktopPage.waitForFunction(
          () => {
            const s = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } }).__PRESSMAKE__.getSnapshot();
            return s.phase === "playing" && s.metrics.audioUnlocked && s.metrics.audioContextState === "running";
          },
          undefined,
          { timeout: 10_000, polling: 20 },
        );
        desktopFirstInputMs = performance.now() - tInput;

        // Visual non-blank check + Playing HUD WCAG contrast >= 4.5:1 + Touch button geometry >= 44px
        const startPng = await desktopPage.screenshot({ type: "png" });
        const startVisual = measureNonBlankPng(startPng);
        expect(startVisual.uniqueBuckets).toBeGreaterThanOrEqual(20);
        expect(startVisual.nonBackgroundRatio).toBeGreaterThan(0.2);

        const hudContrast = await measureHudContrastRatios(desktopPage, [
          "#hud-title",
          "#hud-buoys",
          "#btn-left",
          "#btn-right",
          "#btn-brake",
          "#btn-throttle",
        ]);
        expect(hudContrast.length).toBe(6);
        for (const item of hudContrast) {
          expect(item.ratio, `Playing HUD contrast ${item.selector}`).toBeGreaterThanOrEqual(4.5);
        }

        // Verify stationary start-berth point-to-edit (hull color -> blue & camera chaseDistance -> 11) + revert before sailing
        const beforeStationaryPng = await desktopPage.screenshot({ type: "png" });
        const beforeBuoy1 = await desktopPage.evaluate(() =>
          (window as unknown as {
            __PRESSMAKE__: { getProjectionObjects: () => Array<{ objectId: string; props?: Record<string, unknown> }> };
          }).__PRESSMAKE__
            .getProjectionObjects()
            .find((o) => o.objectId === "buoy-gate-1"),
        );
        const berthColorRes = await desktopPage.evaluate(() =>
          (window as unknown as {
            __PRESSMAKE__: {
              applyObjectPatch: (
                id: string,
                patch: Record<string, unknown>,
                meta: Record<string, unknown>,
              ) => {
                ok: boolean;
                appliedRevision: number;
                applyPolicy: string;
                ack?: { ok: boolean; operationId?: string; entityId: string; appliedProps: Record<string, unknown>; applyPolicy: string };
              };
            };
          }).__PRESSMAKE__.applyObjectPatch(
            "boat-hull",
            { color: "#3b82f6" },
            { documentRevision: 1, operationId: "op-berth-blue", applyPolicy: "live" },
          ),
        );
        expect(berthColorRes.ok).toBe(true);
        expect(berthColorRes.ack).toMatchObject({
          ok: true,
          operationId: "op-berth-blue",
          entityId: "boat-hull",
          appliedProps: { color: "#3b82f6" },
          applyPolicy: "live",
        });
        await desktopPage.waitForTimeout(50);
        const afterBerthColorPng = await desktopPage.screenshot({ type: "png" });
        expect(computePngDiffRatio(beforeStationaryPng, afterBerthColorPng)).toBeGreaterThan(0.0015);

        const afterBuoy1 = await desktopPage.evaluate(() =>
          (window as unknown as {
            __PRESSMAKE__: { getProjectionObjects: () => Array<{ objectId: string; props?: Record<string, unknown> }> };
          }).__PRESSMAKE__
            .getProjectionObjects()
            .find((o) => o.objectId === "buoy-gate-1"),
        );
        expect(afterBuoy1?.props?.color).toBe(beforeBuoy1?.props?.color);

        const berthCamRes = await desktopPage.evaluate(() =>
          (window as unknown as {
            __PRESSMAKE__: {
              applyObjectPatch: (
                id: string,
                patch: Record<string, unknown>,
                meta: Record<string, unknown>,
              ) => { ok: boolean; ack?: { ok: boolean; appliedProps: Record<string, unknown> } };
            };
          }).__PRESSMAKE__.applyObjectPatch(
            "main-camera",
            { chaseDistance: 11 },
            { documentRevision: 2, operationId: "op-berth-cam", applyPolicy: "live" },
          ),
        );
        expect(berthCamRes.ok).toBe(true);
        expect(berthCamRes.ack?.appliedProps).toEqual({ chaseDistance: 11 });
        await desktopPage.waitForTimeout(50);
        const afterBerthCamPng = await desktopPage.screenshot({ type: "png" });
        expect(computePngDiffRatio(afterBerthColorPng, afterBerthCamPng)).toBeGreaterThan(0.015);

        // Revert back to default vermilion + 9.5 before sailing so mid-run edit shows another fresh delta
        await desktopPage.evaluate(() => {
          const hook = (window as unknown as {
            __PRESSMAKE__: { applyObjectPatch: (id: string, patch: Record<string, unknown>, meta: Record<string, unknown>) => unknown };
          }).__PRESSMAKE__;
          hook.applyObjectPatch("boat-hull", { color: "#e0533c" }, { documentRevision: 3, operationId: "op-revert-color", applyPolicy: "live" });
          hook.applyObjectPatch("main-camera", { chaseDistance: 9.5 }, { documentRevision: 4, operationId: "op-revert-cam", applyPolicy: "live" });
        });

        // Verify blur releases held keyboard input cleanly
        await desktopPage.keyboard.down("ArrowUp");
        await desktopPage.waitForTimeout(80);
        expect(await desktopPage.locator("#btn-throttle").evaluate((el) => el.classList.contains("is-active"))).toBe(true);
        await desktopPage.evaluate(() => window.dispatchEvent(new Event("blur")));
        expect(await desktopPage.locator("#btn-throttle").evaluate((el) => el.classList.contains("is-active"))).toBe(false);
        await desktopPage.keyboard.up("ArrowUp");

        // Real keyboard loop: clear start pier -> steer west past Gate 1 (triggers buoy_missed) -> graze west breakwater -> loop back & recover Gate 1!
        await driveTowardsWaypoint(desktopPage, -12.0, 10.0, {
          arriveRadius: 1.5,
          maxMs: 4_000,
          stopWhen: (s) => s.metrics.boatZ <= 11.2,
        });
        await driveTowardsWaypoint(desktopPage, -20.5, 9.2, { arriveRadius: 2.0, maxMs: 6_000 });
        await driveTowardsWaypoint(desktopPage, -21.0, -1.5, {
          arriveRadius: 2.0,
          maxMs: 8_000,
          stopWhen: (s) => s.metrics.gateMissedCount >= 1,
        });
        // Nudge briefly into west breakwater to verify non-trapping fender bounce & zero world escape
        let postMiss = await readSnap(desktopPage);
        if (postMiss.metrics.bumpCount < 1) {
          postMiss = await driveTowardsWaypoint(desktopPage, -24.5, postMiss.metrics.boatZ, {
            arriveRadius: 0.5,
            maxMs: 5_000,
            stopWhen: (s) => s.metrics.bumpCount >= 1,
          });
        }
        expect(postMiss.metrics.gateMissedCount, JSON.stringify(postMiss.metrics)).toBeGreaterThanOrEqual(1);
        expect(postMiss.metrics.bumpCount, JSON.stringify(postMiss.metrics)).toBeGreaterThanOrEqual(1);
        expect(postMiss.metrics.boatX).toBeGreaterThanOrEqual(-23.0);
        expect(postMiss.metrics.boatX).toBeLessThanOrEqual(23.0);

        // Loop back south-east of Gate 1 then sail straight north through Gate 1 (recovery!)
        await driveTowardsWaypoint(desktopPage, -12, 8.2, { arriveRadius: 2.6, maxMs: 9_000 });
        const afterGate1 = await driveTowardsWaypoint(desktopPage, -12, 0, {
          arriveRadius: 1.6,
          maxMs: 7_000,
          stopWhen: (s) => s.metrics.gate1Cleared,
        });
        expect(afterGate1.metrics.gate1Cleared).toBe(true);
        expect(afterGate1.metrics.buoysPassed).toBe(1);
        expect(afterGate1.metrics.gateRecoveryCount).toBeGreaterThanOrEqual(1);

        // Mid-run live point-to-edit (hull -> blue, chaseDistance -> 11) MUST keep seed/phase/buoysPassed/gate1Cleared continuous!
        await desktopPage.waitForTimeout(80);
        const midBeforePng = await desktopPage.screenshot({ type: "png" });
        const midBeforeSnap = await readSnap(desktopPage);
        const midEdits = await desktopPage.evaluate(() => {
          const hook = (window as unknown as {
            __PRESSMAKE__: { applyObjectPatch: (id: string, patch: Record<string, unknown>, meta: Record<string, unknown>) => { ok: boolean; ack?: { ok: boolean } } };
          }).__PRESSMAKE__;
          const c = hook.applyObjectPatch("boat-hull", { color: "#3b82f6" }, { documentRevision: 5, operationId: "op-mid-blue", applyPolicy: "live" });
          const cam = hook.applyObjectPatch("main-camera", { chaseDistance: 11 }, { documentRevision: 6, operationId: "op-mid-cam", applyPolicy: "live" });
          return { c, cam };
        });
        expect(midEdits.c.ok && midEdits.c.ack?.ok).toBe(true);
        expect(midEdits.cam.ok && midEdits.cam.ack?.ok).toBe(true);
        await desktopPage.waitForTimeout(50);
        const midAfterPng = await desktopPage.screenshot({ type: "png" });
        const midAfterSnap = await readSnap(desktopPage);
        expect(computePngDiffRatio(midBeforePng, midAfterPng)).toBeGreaterThan(0.01);
        expect(midAfterSnap.seed).toBe(midBeforeSnap.seed);
        expect(midAfterSnap.phase).toBe("playing");
        expect(midAfterSnap.metrics.gate1Cleared).toBe(true);
        expect(midAfterSnap.metrics.buoysPassed).toBe(1);
        expect(midAfterSnap.metrics.boatColor).toBe("#3b82f6");
        expect(midAfterSnap.metrics.chaseDistance).toBe(11);

        // Continue SAME live run around lighthouse headland bend -> Gate 2 -> decelerate into Target Dock -> Delivery!
        await driveTowardsWaypoint(desktopPage, -10.5, -13.0, { arriveRadius: 2.8, maxMs: 9_000 });
        const afterGate2 = await driveTowardsWaypoint(desktopPage, 5.2, -13.0, {
          arriveRadius: 2.2,
          maxMs: 9_000,
          stopWhen: (s) => s.metrics.gate2Cleared,
        });
        expect(afterGate2.metrics.gate2Cleared).toBe(true);
        expect(afterGate2.metrics.buoysPassed).toBe(2);

        const deliveredSnap = await driveTowardsWaypoint(desktopPage, 14.5, -4.0, {
          arriveRadius: 2.0,
          maxMs: 14_000,
          brakeNear: true,
          stopWhen: (s) => s.metrics.delivered,
        });
        expect(deliveredSnap.phase).toBe("cleared");
        expect(deliveredSnap.metrics.delivered).toBe(true);
        expect(deliveredSnap.metrics.buoysPassed).toBe(2);
        expect(deliveredSnap.metrics.starsEarned).toBeGreaterThanOrEqual(1);
        expect(await desktopPage.locator("#result").isVisible()).toBe(true);
        expect(await desktopPage.locator("#result-title").textContent()).toBe("信件已送达码头");

        // Result card WCAG contrast >= 4.5:1
        const resultContrast = await measureHudContrastRatios(desktopPage, ["#result-title", "#btn-restart"]);
        expect(resultContrast.length).toBe(2);
        for (const item of resultContrast) {
          expect(item.ratio, `Result contrast ${item.selector}`).toBeGreaterThanOrEqual(4.5);
        }

        // Verify real Web Audio Host Probe observed non-silent, non-clipping waveform
        await desktopPage.waitForTimeout(120);
        const hostAudio = parseHostAudioObservation(await desktopPage.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
        expect(hostAudio).toBeDefined();
        expect(hostAudio!.contextsCreated).toBeGreaterThanOrEqual(1);
        expect(hostAudio!.peak).toBeGreaterThanOrEqual(HOST_AUDIO_SILENCE_PEAK);
        expect(hostAudio!.peak).toBeLessThanOrEqual(1.0);
        expect(hostAudio!.activeTriggers).toBeGreaterThanOrEqual(1);

        // One-click restart resets run progress while preserving live-edited hull color & chaseDistance!
        await desktopPage.locator("#btn-restart").click();
        await desktopPage.waitForFunction(
          () => {
            const s = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } }).__PRESSMAKE__.getSnapshot();
            return s.phase === "playing" && s.metrics.buoysPassed === 0 && !s.metrics.delivered;
          },
          undefined,
          { timeout: 6_000, polling: 20 },
        );
        const restartedSnap = await readSnap(desktopPage);
        expect(restartedSnap.seed).toBe(42);
        expect(restartedSnap.metrics.boatColor).toBe("#3b82f6");
        expect(restartedSnap.metrics.chaseDistance).toBe(11);

        // Mute button silences audio peak strictly to 0
        await desktopPage.locator("#btn-mute").click();
        expect((await readSnap(desktopPage)).metrics.audioMuted).toBe(true);
        await desktopPage.keyboard.down("ArrowUp");
        await desktopPage.waitForTimeout(250);
        await desktopPage.keyboard.up("ArrowUp");
        expect((await readSnap(desktopPage)).metrics.audioOutputPeak).toBe(0);

        expect(desktopBlockedExternal).toEqual([]);
        expect(desktopPageErrors).toEqual([]);
        expect(desktopConsoleErrors).toEqual([]);
      } finally {
        await desktopCtx.close().catch(() => {});
      }

      // 5. Mobile Portrait (390x844) Real Touch E2E: >= 44px non-overlapping touch controls, 0 overflow,
      //    WCAG contrast >= 4.5:1 and real touch delivery through both gates.
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
      });
      const mobileBlockedExternal: string[] = [];
      await mobileCtx.route("**/*", (route) => {
        const u = route.request().url();
        if (u.startsWith(preview.origin) || u.startsWith("data:") || u.startsWith("blob:")) return route.continue();
        mobileBlockedExternal.push(u);
        return route.abort();
      });
      const mobilePage = await mobileCtx.newPage();
      const mobilePageErrors: string[] = [];
      const mobileConsoleErrors: string[] = [];
      mobilePage.on("pageerror", (e) => mobilePageErrors.push(e.message));
      mobilePage.on("console", (m) => {
        if (m.type() === "error") mobileConsoleErrors.push(m.text());
      });

      let mobileFirstFrameMs = 0;
      try {
        const tNavM = performance.now();
        await mobilePage.goto(`${preview.baseUrl}/?seed=42&scene=main`, { waitUntil: "domcontentloaded" });
        await mobilePage.waitForFunction(
          () => Boolean((window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__?.isReady?.()),
          undefined,
          { timeout: 30_000 },
        );
        mobileFirstFrameMs = performance.now() - tNavM;

        await mobilePage.locator("#btn-start").tap();
        await mobilePage.waitForFunction(
          () => {
            const s = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } }).__PRESSMAKE__.getSnapshot();
            return s.phase === "playing" && s.metrics.audioUnlocked && s.metrics.audioContextState === "running";
          },
          undefined,
          { timeout: 10_000, polling: 20 },
        );

        const mobileLayout = await mobilePage.evaluate(() => {
          const ids = ["btn-left", "btn-right", "btn-brake", "btn-throttle"];
          const rects = ids.map((id) => {
            const r = document.getElementById(id)!.getBoundingClientRect();
            return { id, x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
          });
          return {
            vw: window.innerWidth,
            vh: window.innerHeight,
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            rects,
          };
        });
        expect(mobileLayout.scrollWidth).toBeLessThanOrEqual(mobileLayout.clientWidth);
        for (const r of mobileLayout.rects) {
          expect(r.w, `mobile ${r.id} width >= 44px`).toBeGreaterThanOrEqual(44);
          expect(r.h, `mobile ${r.id} height >= 44px`).toBeGreaterThanOrEqual(44);
          expect(r.x, `mobile ${r.id} left`).toBeGreaterThanOrEqual(0);
          expect(r.right, `mobile ${r.id} right`).toBeLessThanOrEqual(mobileLayout.vw + 1);
          expect(r.bottom, `mobile ${r.id} bottom`).toBeLessThanOrEqual(mobileLayout.vh + 1);
        }
        for (let i = 0; i < mobileLayout.rects.length; i += 1) {
          for (let j = i + 1; j < mobileLayout.rects.length; j += 1) {
            const a = mobileLayout.rects[i]!;
            const b = mobileLayout.rects[j]!;
            const overlaps = a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y;
            expect(overlaps, `mobile ${a.id} vs ${b.id} overlap`).toBe(false);
          }
        }

        const mobileContrast = await measureHudContrastRatios(mobilePage, [
          "#hud-buoys",
          "#btn-left",
          "#btn-right",
          "#btn-brake",
          "#btn-throttle",
        ]);
        for (const item of mobileContrast) {
          expect(item.ratio, `Mobile HUD contrast ${item.selector}`).toBeGreaterThanOrEqual(4.5);
        }

        // Hold real CDP touch on #btn-throttle until boat departs berth and clears Gate 1
        const cdp = await mobileCtx.newCDPSession(mobilePage);
        const throttleBox = await mobilePage.locator("#btn-throttle").boundingBox();
        expect(throttleBox).not.toBeNull();
        const tx = Math.round(throttleBox!.x + throttleBox!.width * 0.5);
        const ty = Math.round(throttleBox!.y + throttleBox!.height * 0.5);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: tx, y: ty, id: 1 }],
        });
        try {
          await mobilePage.waitForFunction(
            () => {
              const s = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } }).__PRESSMAKE__.getSnapshot();
              return s.metrics.departedBerth && s.metrics.gate1Cleared;
            },
            undefined,
            { timeout: 6_000, polling: 30 },
          );
        } finally {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        }
        expect((await readSnap(mobilePage)).metrics.buoysPassed).toBe(1);
        expect(await mobilePage.locator("#btn-throttle").evaluate((el) => el.classList.contains("is-active"))).toBe(false);

        const keyButtons: Readonly<Record<string, string>> = {
          ArrowUp: "btn-throttle", ArrowDown: "btn-brake", ArrowLeft: "btn-left", ArrowRight: "btn-right",
        };
        let touchSignature = "";
        const touchControls = async (keys: ReadonlySet<string>) => {
          const next = [...keys].sort().join(",");
          if (next === touchSignature) return;
          if (touchSignature) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          touchSignature = next;
          if (!next) return;
          const touchPoints = [...keys].sort().map((key, id) => {
            const rect = mobileLayout.rects.find((item) => item.id === keyButtons[key])!;
            return { id: id + 1, x: Math.round(rect.x + rect.w / 2), y: Math.round(rect.y + rect.h / 2) };
          });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
        };
        try {
          await driveTowardsWaypoint(mobilePage, -11, -13, { arriveRadius: 2.4, maxMs: 9_000, touchControls });
          const gate2 = await driveTowardsWaypoint(mobilePage, 5.2, -13, {
            arriveRadius: 2.2, maxMs: 9_000, stopWhen: (s) => s.metrics.gate2Cleared, touchControls,
          });
          expect(gate2.metrics.buoysPassed, JSON.stringify(gate2.metrics)).toBe(2);
          const delivered = await driveTowardsWaypoint(mobilePage, 14.8, -4, {
            arriveRadius: 2, maxMs: 14_000, brakeNear: true, stopWhen: (s) => s.metrics.delivered, touchControls,
          });
          expect(delivered, JSON.stringify(delivered.metrics)).toMatchObject({ phase: "cleared", metrics: { delivered: true } });
        } finally {
          await cdp.detach();
        }

        // One-tap restart on mobile
        await mobilePage.locator("#btn-restart").tap();
        await mobilePage.waitForFunction(
          () => {
            const s = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => HarborSnap } }).__PRESSMAKE__.getSnapshot();
            return s.phase === "playing" && s.metrics.buoysPassed === 0 && !s.metrics.departedBerth;
          },
          undefined,
          { timeout: 6_000, polling: 20 },
        );

        expect(mobileBlockedExternal).toEqual([]);
        expect(mobilePageErrors).toEqual([]);
        expect(mobileConsoleErrors).toEqual([]);
      } finally {
        await mobileCtx.close().catch(() => {});
      }

      // A new Host instance must read back the draft after the live commands and their ACKs.
      await host.closeProject();
      const reopenedHost = new StudioHost({ playtest: runner });
      try {
        const reopened = await reopenedHost.openProject({ projectDir, autoBootstrapV1: false });
        expect(reopened.pointers.previewRev).toBe(1);
        expect(reopened.constraints?.creatorRequest).toBe(prompt);
        const reopenIds = { projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId };
        const creatorAfter = await reopenedHost.getCreatorSessionState(reopenIds);
        expect(creatorAfter.documentView.entities.find((e) => e.entityId === "boat-hull")?.props.color).toBe("#3b82f6");
        expect(creatorAfter.documentView.entities.find((e) => e.entityId === "main-camera")?.props.chaseDistance).toBe(11);

        const saved = await reopenedHost.createCreatorCheckpoint({
          ...reopenIds, projectSessionEpoch: creatorAfter.projectSessionEpoch, promoteToRevision: true,
        });
        expect(saved.ok, saved.reason).toBe(true);
        expect(saved.committedRevision).toBe(2);
        const savedPreview = await reopenedHost.startPreview({
          ...reopenIds, revision: 2, frameAncestorsOrigin: "pressmake://workbench",
        });
        expect(savedPreview.artifactDigestHex).not.toBe(preview.artifactDigestHex);
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
        try {
          await page.goto(savedPreview.baseUrl);
          await page.locator("#btn-start:enabled").waitFor();
          expect((await readSnap(page)).metrics).toMatchObject({ boatColor: "#3b82f6", chaseDistance: 11, buoysPassed: 0 });
        } finally {
          await page.close();
        }
      } finally {
        await reopenedHost.closeProject();
      }

      console.info(
        `[R6-A harbor-delivery] planP50=${planP50.toFixed(2)}ms planP95=${planP95.toFixed(2)}ms v1Bootstrap=${Math.round(bootstrapV1Ms)}ms mount=${Math.round(mountPreviewMs)}ms desktopFirstFrame=${Math.round(desktopFirstFrameMs)}ms desktopFirstInput=${Math.round(desktopFirstInputMs)}ms mobileFirstFrame=${Math.round(mobileFirstFrameMs)}ms quality=${evidence.qualityAssessment?.tier ?? "n/a"}(${evidence.qualityAssessment?.score0to10 ?? "n/a"}/10)`,
      );
    } finally {
      await host.closeProject().catch(() => {});
      await browser.close().catch(() => {});
    }
  }, 300_000);
});
