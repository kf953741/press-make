import { readFile } from "node:fs/promises";
import { chromium, type Page } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

const FRAME = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";

interface QaState {
  session: string;
  holdFrame: boolean;
  releaseFrame?: () => void;
  recordingStarts: number;
  recordingStops: number;
  releaseStop?: () => void;
  clockOffset: number;
  pickers: number;
  releasePicker?: () => void;
  saves: string[];
  releaseCover?: () => void;
  holdListing: boolean;
  releaseListing?: () => void;
  cover: boolean;
  clipboard: string[];
}

interface TestWindow extends Window {
  qa: QaState;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    setActiveTab(tab: "game" | "code"): void;
    syncFromHost(): Promise<void>;
    openProjectsHub(): void;
    closeProjectsHub(): void;
  };
}

it("keeps recording and saves single-owner across rapid clicks, refreshes an open Hub, and copies packaged MCP setup via IPC", async () => {
  const dist = new URL("../../../apps/workbench/dist/", import.meta.url);
  const [index, js, css] = await Promise.all(["index.html", "app.js", "styles.css"].map((name) => readFile(new URL(name, dist))));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
    page.setDefaultTimeout(4500);
    const origin = "http://workbench.fixture";
    const playOrigin = "http://game.fixture";
    const png = FRAME;
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === playOrigin) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Game</title>" });
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: index! });
      if (url.pathname === "/app.js") return route.fulfill({ contentType: "application/javascript", body: js! });
      if (url.pathname === "/styles.css") return route.fulfill({ contentType: "text/css", body: css! });
      return route.abort();
    });
    await page.addInitScript(({ png, playOrigin }) => {
      const qa: QaState = {
        session: "session-a", holdFrame: false, recordingStarts: 0, recordingStops: 0,
        clockOffset: 0, pickers: 0, saves: [], holdListing: false, cover: false, clipboard: [],
      };
      const originalNow = Date.now.bind(Date);
      Date.now = () => originalNow() + qa.clockOffset;
      const snapshot = () => ({
        projectSessionId: qa.session,
        project: { projectId: qa.session, name: "Fixture Game", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        workspaceDir: "C:\\Games\\My $Game",
        pointers: { previewRev: 1, casVersion: 1, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: 1 },
        bootstrapState: "ready", config: null, assetsManifest: null, constraints: null, preview: null, revisions: [],
        busyByOtherProcess: false, needsRepair: false, activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });
      class FakeRecorder {
        static isTypeSupported() { return true; }
        state = "inactive";
        mimeType = "video/webm";
        onstop: (() => void) | null = null;
        ondataavailable: ((event: { data: Blob }) => void) | null = null;
        constructor() { qa.recordingStarts++; }
        start() { this.state = "recording"; }
        stop() {
          this.state = "inactive";
          qa.recordingStops++;
          const emitData = this.ondataavailable;
          const emitStop = this.onstop;
          qa.releaseStop = () => {
            delete qa.releaseStop;
            const data = new Blob([Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Array(20).fill(1)])]);
            emitData?.({ data });
            emitStop?.();
          };
        }
      }
      Object.defineProperty(window, "MediaRecorder", { configurable: true, value: FakeRecorder });
      Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
        configurable: true, value: () => ({ getTracks: () => [{ stop() {} }] }),
      });
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async () => { throw new DOMException("Browser clipboard denied", "NotAllowedError"); },
      } });
      Object.assign(window, {
        qa,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent() {},
          getDesktopInfo: async () => ({
            isPackaged: true, platform: "win32", arch: "arm64", electronVersion: "45.5.0", nodeVersion: "22.19.0",
          }),
          getAiSettings: async () => ({
            activeEngine: "pi-byok",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: false, imageGenerationEnabled: true, projectPermissions: {} },
            claudeCode: { enabled: false },
          }),
          getByokPresets: async () => [],
          listConfiguredProviders: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => {
            const summary = {
              ...snapshot().project, workspaceDir: snapshot().workspaceDir,
              coverDataUrl: qa.cover ? png : null, diskBytes: 0,
            };
            if (qa.holdListing) {
              qa.holdListing = false;
              await new Promise<void>((resolve) => { qa.releaseListing = resolve; });
            }
            return [summary];
          },
          getProjectStorageStats: async () => null,
          listWorkspaceFiles: async () => [],
          getProjectState: async () => snapshot(),
          getChatHistory: async () => ({ items: [], revision: 1 }),
          startPreview: async () => ({
            projectSessionId: qa.session, baseUrl: playOrigin + "/", origin: playOrigin,
            bridgeNonce: "", revision: 1, seed: 1, sceneId: "main",
          }),
          captureStageFrame: async () => {
            if (qa.holdFrame) {
              qa.holdFrame = false;
              await new Promise<void>((resolve) => {
                qa.releaseFrame = () => { delete qa.releaseFrame; resolve(); };
              });
            }
            return { dataUrl: png };
          },
          saveProjectCover: async () => {
            await new Promise<void>((resolve) => { qa.releaseCover = resolve; });
            qa.cover = true;
            return { ok: true };
          },
          pickExportClipPath: async () => {
            qa.pickers++;
            if (qa.pickers > 1) await new Promise<void>((resolve) => { qa.releasePicker = resolve; });
            return { canceled: false, path: "fixture.webm" };
          },
          saveStageClip: async ({ projectSessionId }: { projectSessionId: string }) => {
            qa.saves.push(projectSessionId);
            return { bytes: 24 };
          },
          copyTextToClipboard: async (text: string) => { qa.clipboard.push(text); return { ok: true }; },
        },
      });
    }, { png, playOrigin });
    await page.goto(origin);
    await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.waitForInit());
    const record = page.locator("#btn-record-clip");
    const showMore = async () => {
      await page.locator("#btn-stage-more").click();
      // Publish updated compositor hit-test regions over the sandboxed iframe.
      await page.screenshot();
    };
    await showMore();
    await record.click({ trial: true });
    const readQa = (page: Page) => page.evaluate(() => {
      const { recordingStarts, recordingStops, pickers, saves, clipboard } = (window as unknown as TestWindow).qa;
      return { recordingStarts, recordingStops, pickers, saves, clipboard };
    });
    const forcedDoubleClick = () => record.evaluate((btn) => {
      // Dispatch both events even if the first one disables the visible button.
      btn.dispatchEvent(new MouseEvent("click"));
      btn.dispatchEvent(new MouseEvent("click"));
    });

    await page.evaluate(() => { (window as unknown as TestWindow).qa.holdFrame = true; });
    await forcedDoubleClick();
    expect((await readQa(page)).recordingStarts).toBe(0);
    await page.evaluate(() => (window as unknown as TestWindow).qa.releaseFrame!());
    await page.waitForFunction(() => document.querySelector("#btn-record-clip")?.classList.contains("is-recording"));
    expect(await page.locator("#stage-floating-hud #btn-record-clip").isVisible()).toBe(true);
    expect((await readQa(page)).recordingStarts).toBe(1);
    await forcedDoubleClick();
    await page.evaluate(() => (window as unknown as TestWindow).qa.releaseStop!());
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.saves.length === 1);
    expect(await readQa(page)).toMatchObject({ recordingStops: 1, pickers: 1, saves: ["session-a"] });

    await showMore();
    await record.click();
    await page.waitForFunction(() => document.querySelector("#btn-record-clip")?.classList.contains("is-recording"));
    await record.click();
    await page.evaluate(() => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as unknown as TestWindow;
      app.setActiveTab("code");
      qa.releaseStop!();
      app.setActiveTab("game");
    });
    expect(await readQa(page)).toMatchObject({ recordingStarts: 2, recordingStops: 2, pickers: 1, saves: ["session-a"] });

    await showMore();
    await record.click();
    await page.waitForFunction(() => document.querySelector("#btn-record-clip")?.classList.contains("is-recording"));
    await page.evaluate(() => { (window as unknown as TestWindow).qa.clockOffset = 31000; });
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.recordingStops === 3);
    await forcedDoubleClick();
    await page.evaluate(() => (window as unknown as TestWindow).qa.releaseStop!());
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.pickers === 2);
    await page.evaluate(async () => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as unknown as TestWindow;
      qa.session = "session-b";
      await app.syncFromHost();
      qa.releasePicker!();
    });
    expect(await readQa(page)).toMatchObject({ recordingStarts: 3, recordingStops: 3, pickers: 2, saves: ["session-a"] });

    await showMore();
    await page.locator("#btn-capture-cover").click();
    await page.waitForFunction(() => Boolean((window as unknown as TestWindow).qa.releaseCover));
    await page.evaluate(() => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as unknown as TestWindow;
      qa.holdListing = true;
      app.openProjectsHub();
      qa.releaseCover!();
    });
    const cover = page.locator("#projects-hub-modal .proj-cover img");
    await cover.waitFor();
    expect(await cover.getAttribute("src")).toBe(png);
    await page.evaluate(() => (window as unknown as TestWindow).qa.releaseListing!());
    expect(await cover.getAttribute("src")).toBe(png);
    await page.evaluate(() => (window as unknown as TestWindow).__PM_WORKBENCH_TEST__.closeProjectsHub());

    await page.locator("#btn-ui-mode-toggle").click();
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="mcp"]').click();
    const prerequisite = page.locator("#mcp-cli-prerequisite");
    expect(await prerequisite.isVisible()).toBe(true);
    expect(await prerequisite.textContent()).toContain("桌面打包版需要另行准备 Press Make CLI");
    const codexCommand = await page.locator("#mcp-codex-pre").textContent();
    expect(codexCommand).toContain("'pressmake'");
    expect(codexCommand).toContain("'C:\\Games\\My $Game'");
    await page.locator("#btn-copy-mcp-codex").click();
    await page.waitForFunction(() => (window as unknown as TestWindow).qa.clipboard.length === 1);
    expect((await readQa(page)).clipboard).toEqual([codexCommand]);
  } finally {
    await browser.close();
  }
});
