import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

const WORKBENCH = "http://localhost";
const GAME = "http://127.0.0.1:31923";
const FRAME = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";
const DIST = new URL("../../../apps/workbench/dist/", import.meta.url);

interface ClipFileOptions { delayedHeader?: boolean; delayedProbe?: boolean; size?: number }
interface Fixture {
  session: string;
  holdCapture: boolean;
  releaseCapture?: () => void;
  releaseHeader?: () => void;
  releaseProbe?: () => void;
  picker: Array<(path: string) => void>;
  saves: string[];
  sliceCalls: Array<[number | undefined, number | undefined]>;
  probedFiles: number;
  revokedUrls: string[];
  probeUrl?: string;
  rollback: number;
  nativeId?: string;
  nativeRects: Array<{ width: number; height: number } | null>;
  selectFile(bytes: number[], options?: ClipFileOptions): void;
}
interface GameFixture {
  requests: number;
  publish(label?: string): void;
}
interface TestWindow extends Window {
  qa: Fixture;
  game: GameFixture;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    syncFromHost(): Promise<void>;
    setStageFullscreen(enabled: boolean): void;
    setActiveTab(tab: "game" | "tuning"): void;
    getState(): { stageFullscreen: boolean; theatreMode: boolean };
    mountPreview(info: Record<string, unknown>): Promise<unknown>;
  };
}

let browser: Browser;
let assets: ReadonlyMap<string, Buffer>;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}),
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const files = await Promise.all(["index.html", "app.js", "styles.css"].map(async (name) =>
    [name, await readFile(new URL(name, DIST))] as const));
  assets = new Map(files);
});
afterAll(async () => { await browser?.close(); });

async function startFixture(page: Page) {
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === GAME) {
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
        window.addEventListener("message", ({ data, ports }) => {
          if (data.type !== "pm:bridge:connect") return;
          const port = ports[0];
          let label = "Boat", tick = 0, selected = null;
          const game = window.game = {
            requests: 0,
            publish(nextLabel) {
              if (nextLabel) label = nextLabel;
              port.postMessage({
                type: "pm:bridge:projection", protocolVersion: 1, sceneId: "main", seed: 1, phase: "menu", tick: ++tick,
                score: 0, ringsPassed: 0, totalRings: 0, hull: 1, maxHull: 1, boostCharge: 1,
                selectedObjectId: selected, viewport: { cssWidth: 640, cssHeight: 360, dpr: 1 },
                objects: [
                  { objectId: "boat", parentId: "world", label, kind: "player", worldPos: { x: tick, y: 0 } },
                  { objectId: "world", label: "World", kind: "scene", visible: true, props: { level: 1 } }
                ]
              });
            }
          };
          port.onmessage = ({ data: msg }) => {
            if (msg.type === "pm:bridge:request_projection") {
              game.requests++;
              game.publish();
            } else if (msg.type === "pm:bridge:select") {
              selected = msg.objectId;
              port.postMessage({ type: "pm:bridge:selected", reqId: msg.reqId, selectedObjectId: selected });
              game.publish();
            } else if (msg.type === "pm:bridge:teardown") {
              port.postMessage({ type: "pm:bridge:torn_down", reqId: msg.reqId });
            }
          };
          port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
          game.publish();
        });
      </script>` });
    }
    if (url.origin !== WORKBENCH) return route.abort();
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        headers: {
          "Content-Security-Policy": "default-src 'self'; connect-src 'none'; img-src 'self' data: blob:; media-src data: blob:; style-src 'self' 'unsafe-inline'; frame-src http://127.0.0.1:*",
        },
        body: assets.get("index.html")!,
      });
    }
    if (url.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: assets.get("app.js")! });
    if (url.pathname === "/styles.css") return route.fulfill({ contentType: "text/css", body: assets.get("styles.css")! });
    return route.abort();
  });
  await page.addInitScript(({ png, gameOrigin }) => {
    if (window !== window.top) return;
    let blockProbe = false;
    const originalUrl = URL.createObjectURL.bind(URL);
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")!;
    const qa: Fixture = {
      session: "A", holdCapture: false, picker: [], saves: [], sliceCalls: [], probedFiles: 0,
      revokedUrls: [], rollback: 0, nativeRects: [],
      selectFile(bytes, options = {}) {
        blockProbe = options.delayedProbe ?? false;
        const file = new File([new Uint8Array(bytes)], "test.webm", { type: "video/webm" });
        if (options.size !== undefined) Object.defineProperty(file, "size", { value: options.size });
        const slice = file.slice.bind(file);
        file.slice = (start, end, type) => {
          qa.sliceCalls.push([start, end]);
          const blob = slice(start, end, type);
          if (options.delayedHeader) {
            const read = blob.arrayBuffer.bind(blob);
            blob.arrayBuffer = () => new Promise((resolve, reject) => {
              qa.releaseHeader = () => { delete qa.releaseHeader; void read().then(resolve, reject); };
            });
          }
          return blob;
        };
        const input = document.querySelector<HTMLInputElement>("#clip-studio-file-input")!;
        Object.defineProperty(input, "files", { configurable: true, value: [file] });
        input.dispatchEvent(new Event("change"));
      },
    };
    URL.createObjectURL = (value) => {
      const url = originalUrl(value);
      if (value instanceof File) {
        qa.probedFiles++;
        if (blockProbe) {
          blockProbe = false;
          qa.probeUrl = url;
        }
      }
      return url;
    };
    URL.revokeObjectURL = (value) => {
      qa.revokedUrls.push(value);
      originalRevoke(value);
    };
    Object.defineProperty(HTMLMediaElement.prototype, "src", {
      ...srcDescriptor,
      set(value: string) {
        if (value === qa.probeUrl && this.id !== "clip-studio-video") {
          qa.releaseProbe = () => { delete qa.releaseProbe; srcDescriptor.set!.call(this, value); };
        } else {
          srcDescriptor.set!.call(this, value);
        }
      },
    });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
      configurable: true, value: async () => {},
    });
    const snapshot = () => ({
      projectSessionId: qa.session,
      project: { projectId: qa.session, name: `Project ${qa.session}`, engineId: "godot-4", skeletonId: "lantern-hopper" },
      workspaceDir: "/test-fixture",
      pointers: { previewRev: 2, casVersion: 2, updatedAt: new Date().toISOString() },
      syncState: { syncedCasVersion: 2 },
      bootstrapState: "ready", config: null, assetsManifest: null, constraints: null, preview: null,
      revisions: [{ revision: 2, parentRevision: 1, summary: "Current", sourceRev: "2".repeat(64) }],
      busyByOtherProcess: false, needsRepair: false, activeTurn: null,
      costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
    });
    Object.assign(window, {
      qa,
      pressmakeDesktop: {
        setWindowTheme: async () => ({}), onStudioEvent() {},
        getDesktopInfo: async () => null,
        getAiSettings: async () => ({
          activeEngine: "pi-byok",
          byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
          codex: { enabled: false, imageGenerationEnabled: false, projectPermissions: {} },
          claudeCode: { enabled: false },
        }),
        getByokPresets: async () => [], listConfiguredProviders: async () => [],
        listEngineCatalog: async () => [], listManagedProjects: async () => [],
        getProjectStorageStats: async () => null, listWorkspaceFiles: async () => [],
        probeGodotStatus: async () => ({ available: true, found: true, webTemplatesInstalled: true }),
        getGodotTemplateInstallStatus: async () => null,
        getProjectState: async () => snapshot(),
        getChatHistory: async () => ({ items: [], revision: 2 }),
        startPreview: async () => ({
          projectSessionId: qa.session, baseUrl: gameOrigin, origin: gameOrigin,
          bridgeNonce: "workbench-wave3", revision: 2, seed: 1, sceneId: "main",
        }),
        captureStageFrame: async () => {
          if (qa.holdCapture) {
            qa.holdCapture = false;
            await new Promise<void>((resolve) => {
              qa.releaseCapture = () => { delete qa.releaseCapture; resolve(); };
            });
          }
          return { dataUrl: png };
        },
        startStageFrameCapture: async (req: { captureId: string; projectSessionId: string }) => {
          qa.nativeId = req.captureId;
          return req;
        },
        onStageFrame: () => () => {},
        ackStageFrameCapture: async () => ({ acked: true }),
        updateStageFrameCaptureRect: async ({ rect }: { rect: { width: number; height: number } | null }) => {
          qa.nativeRects.push(rect);
          return { updated: true };
        },
        stopStageFrameCapture: async () => ({ stopped: true }),
        pickExportClipPath: () => new Promise((resolve) => {
          qa.picker.push((path) => resolve({ canceled: false, path }));
        }),
        saveStageClip: async ({ outClipPath }: { outClipPath: string }) => {
          qa.saves.push(outClipPath);
          return { bytes: 24 };
        },
        rollback: async () => { qa.rollback++; },
      },
    });
  }, { png: FRAME, gameOrigin: GAME });
  await page.goto(`${WORKBENCH}/?uiMode=developer`);
  await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.waitForInit());
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#btn-stage-annotate")?.disabled);
}

async function makeClip(page: Page) {
  return page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext("2d")!;
    const paint = () => ctx.fillRect(0, 0, 160, 120);
    paint();
    const stream = canvas.captureStream(24);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks: Blob[] = [];
    const stop = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });
    recorder.ondataavailable = ({ data }) => chunks.push(data);
    const interval = setInterval(paint, 42);
    recorder.start(125);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    recorder.stop();
    await stop;
    clearInterval(interval);
    stream.getTracks().forEach((track) => track.stop());
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
}

it("fences Clip Studio imports and exports and reopens the active clip at its retained trim range", async () => {
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
  page.setDefaultTimeout(6000);
  try {
    await startFixture(page);
    const media = await makeClip(page);
    const modal = page.locator("#clip-studio-modal");
    const status = page.locator("#clip-studio-status");
    const video = page.locator("#clip-studio-video");
    const title = page.locator("#clip-title-input");
    const endCard = page.locator("#clip-end-input");
    const exportButton = page.locator("#btn-clip-export-trimmed");
    const open = () => page.locator("#btn-clip-studio").click();
    const close = () => page.locator("#btn-close-clip-studio").click();
    const select = (bytes: number[], options: ClipFileOptions = {}) =>
      page.evaluate(({ bytes, options }) => (window as unknown as TestWindow).qa.selectFile(bytes, options), { bytes, options });

    await open();
    await title.fill("Private title A");
    await endCard.fill("Private end A");
    await select(media, { delayedHeader: true });
    await page.waitForFunction(() => Boolean((window as unknown as TestWindow).qa.releaseHeader));
    await page.evaluate(async () => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as unknown as TestWindow;
      qa.session = "B";
      await app.syncFromHost();
      qa.releaseHeader!();
    });
    await modal.waitFor({ state: "hidden" });
    await open();
    expect(await title.inputValue()).toBe("Project B");
    expect(await endCard.inputValue()).toBe("使用 Press Make 创作 · 立即试玩");
    expect(await video.isVisible()).toBe(false);
    expect(await page.evaluate(() => (window as unknown as TestWindow).qa.probedFiles)).toBe(0);

    await select(media, { size: 40 * 1024 * 1024 + 1 });
    expect(await status.textContent()).toContain("40 MiB");
    expect(await page.evaluate(() => (window as unknown as TestWindow).qa.sliceCalls)).toEqual([[0, 64]]);
    await select([0x1a, 0x45, 0xdf, 0xa3, ...Array<number>(24).fill(0)]);
    await page.waitForFunction(() => document.querySelector("#clip-studio-status")?.textContent?.includes("读取视频失败"));
    expect(await video.isVisible()).toBe(false);

    await select(media, { delayedProbe: true });
    await page.waitForFunction(() => Boolean((window as unknown as TestWindow).qa.releaseProbe));
    await select(media);
    await page.waitForFunction(() => document.querySelector("#clip-studio-status")?.textContent?.includes("已加载片段"));
    await page.evaluate(() => {
      const { qa } = window as unknown as TestWindow;
      qa.releaseProbe!();
    });
    expect(await page.evaluate(() => {
      const { qa } = window as unknown as TestWindow;
      return qa.probeUrl !== undefined && qa.revokedUrls.includes(qa.probeUrl);
    })).toBe(true);

    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("#clip-studio-video")!.readyState >= 2);
    const setSlider = (id: string, value: string) => page.locator(id).evaluate((input, next) => {
      (input as HTMLInputElement).value = next;
      input.dispatchEvent(new Event("input"));
    }, value);
    await setSlider("#clip-trim-start", "0.2");
    expect(await video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeCloseTo(0.2, 2);
    await setSlider("#clip-trim-end", "0.65");
    expect(await video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeCloseTo(0.65, 2);
    const firstUrl = await video.getAttribute("src");
    await close();
    expect(await video.getAttribute("src")).toBeNull();
    await open();
    expect(await video.getAttribute("src")).not.toBe(firstUrl);
    expect(await page.locator("#clip-trim-start").inputValue()).toBe("0.2");
    expect(await page.locator("#clip-trim-end").inputValue()).toBe("0.65");
    await page.waitForFunction(() => {
      const v = document.querySelector<HTMLVideoElement>("#clip-studio-video")!;
      return v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - 0.2) < 0.03;
    });
    await video.evaluate((v) => (v as HTMLVideoElement).play());
    await page.waitForFunction(() => {
      const v = document.querySelector<HTMLVideoElement>("#clip-studio-video")!;
      return v.paused && Math.abs(v.currentTime - 0.65) < 0.05;
    });

    await exportButton.click();
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.picker.length === 1);
    await close();
    await open();
    await exportButton.click();
    await page.evaluate(() => (window as unknown as TestWindow).qa.picker[0]!("/tmp/stale-export.webm"));
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.picker.length === 2);
    expect(await exportButton.isDisabled()).toBe(true);
    expect(await page.evaluate(() => (window as unknown as TestWindow).qa.saves)).toEqual([]);
    await page.evaluate(() => (window as unknown as TestWindow).qa.picker[1]!("/tmp/current-export.webm"));
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.saves.length === 1);
    expect(await page.evaluate(() => (window as unknown as TestWindow).qa.saves)).toEqual(["/tmp/current-export.webm"]);
  } finally {
    await page.close();
  }
});

it("preserves scene row focus, stops hidden polling and releases annotations across stage transitions", async () => {
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
  page.setDefaultTimeout(6000);
  try {
    await startFixture(page);
    await page.locator("#btn-inspector-toggle").click();
    const drawer = page.locator("#stage-inspector-drawer");
    const boat = page.locator("#inspector-node-list button").filter({ hasText: "Boat" });
    const game = page.frame({ url: /127\.0\.0\.1:31923/ })!;
    const requests = () => game.evaluate(() => (window as unknown as TestWindow).game.requests);
    await boat.click();
    expect(await page.locator("#inspector-node-list button").first().textContent()).toContain("World");
    expect(await boat.evaluate((row) => row.style.getPropertyValue("--inspector-node-depth"))).toBe("1");
    expect(await page.locator("#inspector-node-detail").textContent()).toContain("未知");
    const focused = await boat.elementHandle();
    await game.evaluate(() => (window as unknown as TestWindow).game.publish("Boat updated"));
    await page.getByText("Boat updated", { exact: true }).first().waitFor();
    expect(await focused!.evaluate((row) => document.activeElement === row)).toBe(true);
    await page.locator("#inspector-filter-input").fill("boat");

    await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.setStageFullscreen(true));
    await drawer.waitFor({ state: "hidden" });
    let hiddenAt = await requests();
    await page.waitForTimeout(730);
    expect(await requests()).toBe(hiddenAt);
    await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.setStageFullscreen(false));
    await drawer.waitFor({ state: "visible" });
    await game.waitForFunction((count) => (window as unknown as TestWindow).game.requests > count, hiddenAt);

    const annotate = page.locator("#btn-stage-annotate");
    const canvas = page.locator("#stage-annotator-canvas");
    await page.evaluate(() => { (window as unknown as TestWindow).qa.holdCapture = true; });
    await annotate.click();
    await page.waitForFunction(() => Boolean((window as unknown as TestWindow).qa.releaseCapture));
    await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.setActiveTab("tuning"));
    hiddenAt = await requests();
    await page.waitForTimeout(730);
    expect(await requests()).toBe(hiddenAt);
    await page.evaluate(() => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as unknown as TestWindow;
      app.setActiveTab("game");
      qa.releaseCapture!();
    });
    expect(await canvas.isVisible()).toBe(false);
    await annotate.click();
    await canvas.waitFor({ state: "visible" });
    // Flush the compositor's iframe hit-test regions after showing the overlay.
    await page.screenshot();
    const area = (await canvas.boundingBox())!;
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 3);
    await page.mouse.down();
    await page.mouse.move(area.x + area.width * 0.6, area.y + area.height * 0.4);
    await page.mouse.up();
    const undo = page.locator("#btn-ann-undo");
    expect(await undo.isEnabled()).toBe(true);
    await page.keyboard.press("Control+z");
    expect(await undo.isDisabled()).toBe(true);
    await page.keyboard.press("Control+Shift+z");
    expect(await undo.isEnabled()).toBe(true);
    expect(await page.evaluate(() => (window as unknown as TestWindow).qa.rollback)).toBe(0);

    await page.locator("#btn-theatre-toggle").click();
    await page.locator("#btn-clip-studio").click();
    await page.keyboard.press("Escape");
    expect(await page.locator("#clip-studio-modal").isVisible()).toBe(false);
    expect(await canvas.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await canvas.isVisible()).toBe(false);
    expect(await canvas.evaluate((element) => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height]))
      .toEqual([0, 0]);
    expect(await page.locator(".window.stage-theatre").count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await page.locator(".window.stage-theatre").count()).toBe(0);

    await page.evaluate(async (origin) => {
      const app = (window as unknown as TestWindow).__PM_WORKBENCH_TEST__;
      await app.mountPreview({ baseUrl: origin, origin, projectSessionId: "A", seed: 1, sceneId: "main", revision: 2, bridgeNonce: "workbench-wave3" });
    }, GAME);
    expect(await page.locator("#inspector-filter-input").inputValue()).toBe("");
    expect(await page.locator("#inspector-node-list .selected").count()).toBe(0);
    await page.locator("#btn-clip-studio").click();
    await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.setStageFullscreen(true));
    await page.keyboard.press("Escape");
    expect(await page.locator("#clip-studio-modal").isVisible()).toBe(false);
    expect(await page.locator(".window.stage-fullscreen").count()).toBe(1);
  } finally {
    await page.close();
  }
});

it("keeps More and active recording fully visible at 960px and updates native geometry on resize", async () => {
  const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
  page.setDefaultTimeout(6000);
  try {
    await startFixture(page);
    const withinStageHud = (selector: string) => page.locator(selector).evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const hud = document.getElementById("stage-floating-hud")!.getBoundingClientRect();
      return rect.width > 0 && rect.left >= hud.left && rect.right <= Math.min(hud.right, innerWidth) &&
        rect.top >= hud.top && rect.bottom <= hud.bottom;
    });
    expect(await withinStageHud("#btn-stage-more")).toBe(true);
    await page.locator("#btn-stage-more").click();
    await page.screenshot();
    await page.locator("#btn-record-clip").click();
    await page.locator("#stage-floating-hud #btn-record-clip.is-recording").waitFor();
    expect(await withinStageHud("#btn-stage-more")).toBe(true);
    expect(await withinStageHud("#btn-record-clip")).toBe(true);
    await page.waitForFunction(() => Boolean((window as unknown as TestWindow).qa.nativeRects[0]));
    await page.setViewportSize({ width: 1030, height: 780 });
    await page.waitForFunction(() => {
      const { nativeRects } = (window as unknown as TestWindow).qa;
      return nativeRects.at(-1)?.width !== nativeRects[0]?.width;
    });
  } finally {
    await page.close();
  }
});
