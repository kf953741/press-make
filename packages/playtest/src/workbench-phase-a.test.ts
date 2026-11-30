import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";
const WORKBENCH_ORIGIN = "http://workbench.fixture";
const GAME_ORIGIN = "http://game.fixture";
const SESSION = "fixture-session";
const DIST = new URL("../../../apps/workbench/dist/", import.meta.url);

type Request = Record<string, unknown>;
interface FixtureState {
  aiReady: boolean;
  busy: boolean;
  syncPending: boolean;
  hasProject: boolean;
  revision: number;
  casVersion: number;
  engine: "phaser-2d" | "three-3d" | "godot-4";
  hasGlb: boolean;
  rejectBeforeStart: boolean;
  agentRequests: Request[];
  planRequests: Request[];
  exports: Array<{ format: string; revision: number }>;
  emit(event: Request, turnToken?: string): void;
  complete?: (res: Request) => void;
  historyNode?: Element | null;
  liveNode?: Element | null;
}

type FixtureWindow = typeof window & {
  qa: FixtureState;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    syncFromHost(): Promise<unknown>;
    openAiSettings(): Promise<void>;
    closeAiSettings(): void;
    getState(): { activeTab: string; currentPreview: { revision: number } | null };
    startAbCompare(a: number, b: number): Promise<void>;
    switchAbSide(side: "A" | "B"): Promise<void>;
    setActiveTab(tab: "assets"): void;
    pickAtNormalized(x: number, y: number): Promise<unknown>;
    getCodeEditorValue(): string;
  };
};

let browser: Browser;
let page: Page;
let assets: Buffer[];

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  [browser, assets] = await Promise.all([
    chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) }),
    Promise.all(["index.html", "app.js", "styles.css"].map((file) => readFile(new URL(file, DIST)))),
  ]);
});

afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); });

async function openWorkbench(opts: {
  aiReady?: boolean;
  history?: number;
  hasProject?: boolean;
  revision?: number;
  width?: number;
  height?: number;
} = {}): Promise<Page> {
  page = await browser.newPage({ viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 } });
  page.setDefaultTimeout(4500);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
        window.addEventListener("message", ({ data, ports }) => {
          if (data.type !== "pm:bridge:connect") return;
          const port = ports[0];
          port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
          port.onmessage = ({ data: request }) => {
            const { type, reqId, normX, normY, objectId } = request;
            if (type === "pm:bridge:pick") {
              port.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: {
                sceneId: "main", objectId: "boat", label: "Boat", kind: "player", screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }
              } });
            } else if (type === "pm:bridge:select") {
              port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
            } else if (type === "pm:bridge:teardown") {
              port.postMessage({ type: "pm:bridge:torn_down", reqId });
            }
          };
        });
      </script>` });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: assets[0]! });
    if (url.pathname === "/app.js") return route.fulfill({ contentType: "application/javascript", body: assets[1]! });
    if (url.pathname === "/styles.css") return route.fulfill({ contentType: "text/css", body: assets[2]! });
    return route.abort();
  });
  await page.addInitScript(({ opts, gameOrigin, session }) => {
    let emitToApp: ((ev: unknown) => void) | undefined;
    let seq = 0;
    const qa: FixtureState = {
      aiReady: opts.aiReady ?? false,
      hasProject: opts.hasProject ?? true,
      busy: false, syncPending: false, hasGlb: false,
      revision: opts.revision ?? 1, casVersion: opts.revision ?? 1,
      engine: "phaser-2d", rejectBeforeStart: false,
      agentRequests: [], planRequests: [], exports: [],
      emit(event, turnToken) {
        emitToApp?.({ seq: ++seq, projectId: "fixture-project", projectSessionId: session, event, turnToken });
      },
    };
    const now = () => new Date().toISOString();
    const makeSnapshot = () => ({
      projectSessionId: session,
      project: { projectId: "fixture-project", name: "Fixture", engineId: qa.engine, skeletonId: "sunlit-cove" },
      workspaceDir: "/fixture",
      pointers: { previewRev: qa.revision, casVersion: qa.casVersion, updatedAt: now() },
      syncState: { syncedCasVersion: qa.casVersion, pendingSyncSourceRev: qa.syncPending ? "1".repeat(64) : null },
      bootstrapState: "ready", config: null, assetsManifest: null, constraints: null, preview: null,
      revisions: Array.from({ length: qa.revision }, (_, i) => ({
        revision: i + 1, parentRevision: i || null, summary: "Saved revision " + (i + 1),
        sourceRev: String(i + 1).repeat(64), createdAt: now(),
      })),
      busyByOtherProcess: qa.busy, needsRepair: false, activeTurn: null,
      costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
    });
    const exportResult = (format: string, req: { revision: number }) => {
      qa.exports.push({ format, revision: req.revision });
      return {
        fileCount: 1, zipBytes: 1024, outZipPath: "/test.zip", htmlBytes: 1024, gzipBytes: 256,
        budgetTier: "fits-2mib", embeddedAssetCount: 1, outHtmlPath: "/test.html", playableAdMode: format,
      };
    };
    Object.assign(window, {
      qa,
      pressmakeDesktop: {
        setWindowTheme: async () => ({}),
        onStudioEvent(cb: typeof emitToApp) { emitToApp = cb; },
        getDesktopInfo: async () => null,
        getAiSettings: async () => ({
          activeEngine: "codex-cli",
          byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
          codex: { enabled: qa.aiReady, imageGenerationEnabled: false, projectPermissions: {} },
        }),
        listConfiguredProviders: async () => [],
        getByokPresets: async () => [],
        listEngineCatalog: async () => [],
        listManagedProjects: async () => [],
        getProjectStorageStats: async () => null,
        probeCodexStatus: async () => null,
        getProjectState: async () => qa.hasProject ? makeSnapshot() : null,
        getChatHistory: async () => ({
          revision: qa.revision,
          items: Array.from({ length: opts.history ?? 0 }, (_, i) => ({
            id: String(i), role: "assistant", text: `Message ${i} - ${"Earlier context. ".repeat(35)}`,
            timestamp: now(), adapterKind: "mock",
          })),
        }),
        startPreview: async ({ revision }: { revision?: number }) => ({
          projectSessionId: session, baseUrl: gameOrigin + "/", origin: gameOrigin,
          bridgeNonce: "test-nonce", revision: revision ?? qa.revision, seed: 1, sceneId: "main",
        }),
        getRevisionSummary: async () => ({ configValues: {} }),
        captureStageFrame: async () => ({ dataUrl: null }),
        listWorkspaceFiles: async () => [
          { path: "src/main.ts", kind: "code", bytes: 32, editable: true },
          ...(qa.hasGlb ? [{ path: "assets/test.GLB", kind: "model3d", bytes: 100, editable: false }] : []),
        ],
        readWorkspaceFile: async () => ({ path: "src/main.ts", content: "// external edit", sha256Hex: "f".repeat(64), kind: "code" }),
        async submitPlanTurn(req: Request) {
          qa.planRequests.push(req);
          return { ok: true, finalText: "Planned", baseRevision: qa.revision };
        },
        async submitAgentTurn(req: Request) {
          qa.agentRequests.push(req);
          if (qa.rejectBeforeStart) throw new Error("未配置 AI 引擎");
          return new Promise<Request>((resolve) => {
            qa.complete = (result) => { delete qa.complete; resolve(result); };
          });
        },
        pickExportZipPath: async () => ({ canceled: false, path: "/test.zip" }),
        pickExportHtmlPath: async () => ({ canceled: false, path: "/test.html" }),
        exportRevisionZip: async (req: { revision: number }) => exportResult("web", req),
        exportSourceZip: async (req: { revision: number }) => exportResult("source", req),
        exportSingleFileHtml: async (req: { revision: number; playableAdMode: string }) => exportResult(req.playableAdMode, req),
      },
    });
  }, { opts, gameOrigin: GAME_ORIGIN, session: SESSION });
  await page.goto(WORKBENCH_ORIGIN);
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());
  return page;
}

async function send(text: string): Promise<void> {
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
}

it("keeps composer text, image and object selection through blocked sends until the host starts the turn", async () => {
  await openWorkbench();
  const composer = page.locator("#composer-input");
  const attachment = page.locator("#composer-attachments-row img");
  const chip = page.locator("#composer-selection-chip");
  const draft = "  Give the boat a wake  ";
  await composer.fill(draft);
  await page.locator("#inp-composer-file").setInputFiles({
    name: "wake.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64"),
  });
  await expect.poll(() => attachment.count()).toBe(1);
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
  const expectDraft = async () => {
    expect(await composer.inputValue()).toBe(draft);
    expect(await attachment.count()).toBe(1);
    expect(await chip.getAttribute("class")).toContain("open");
  };
  await expectDraft();
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("尚未连接 AI 引擎");
  await expectDraft();

  await page.locator("#btn-mode-plan").click();
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("再使用规划模式");
  await expectDraft();
  expect(await page.evaluate(() => (window as FixtureWindow).qa.planRequests)).toHaveLength(0);
  await page.locator("#btn-mode-execute").click();

  await page.evaluate(async () => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.aiReady = true;
    qa.syncPending = true;
    await app.openAiSettings();
    app.closeAiSettings();
    await app.syncFromHost();
  });
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#toast").textContent()).toContain("等待同步");
  await expectDraft();

  await page.evaluate(() => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.syncPending = false;
    qa.busy = true;
    return app.syncFromHost();
  });
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#toast").textContent()).toContain("其他任务");
  await expectDraft();
  expect(await page.evaluate(() => (window as FixtureWindow).qa.agentRequests)).toHaveLength(0);

  await page.evaluate(() => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.busy = false;
    qa.rejectBeforeStart = true;
    return app.syncFromHost();
  });
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.agentRequests.length)).toBe(1);
  await expect.poll(() => page.locator(".live-stream-card").count()).toBe(0);
  await expectDraft();

  await page.evaluate(() => { (window as FixtureWindow).qa.rejectBeforeStart = false; });
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
  await expectDraft();
  const request = await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    const req = qa.agentRequests.at(-1)!;
    qa.emit({ type: "turn_started" }, String(req.turnToken));
    return req;
  });
  expect(request).toMatchObject({
    prompt: draft.trim(), selectedObject: { objectId: "boat" },
    userAttachments: [{ name: "wake.png", dataUrl: `data:image/png;base64,${PNG}` }],
  });
  expect(await composer.inputValue()).toBe("");
  expect(await attachment.count()).toBe(0);
  expect(await chip.getAttribute("class")).not.toContain("open");
});

it("patches only the live assistant during streaming and follows the bottom only when already nearby", async () => {
  await openWorkbench({ aiReady: true, history: 18 });
  await send("Test streaming");
  const baseline = await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    qa.emit({ type: "turn_started" }, String(qa.agentRequests[0]?.turnToken));
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    chat.scrollTop = 90;
    qa.historyNode = chat.querySelector(".proof-line");
    qa.liveNode = chat.querySelector(".live-stream-card .agent-prose");
    qa.emit({ type: "assistant_delta", text: "First delta " });
    qa.emit({ type: "thinking_pulse", thinkingChars: 8 });
    qa.emit({ type: "assistant_delta", text: "second delta" });
    return { top: 90, liveTimer: chat.querySelector(".live-stream-card .timeline-head-right span")?.textContent };
  });
  const conversation = page.locator("#chat-scroll");
  await expect.poll(() => conversation.locator(".live-stream-card .timeline-head-right span").first().textContent())
    .not.toBe(baseline.liveTimer);
  expect(await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    return {
      top: chat.scrollTop,
      sameHistory: qa.historyNode === chat.querySelector(".proof-line"),
      sameAssistant: qa.liveNode === chat.querySelector(".live-stream-card .agent-prose"),
      text: qa.liveNode?.textContent,
    };
  })).toEqual({ top: baseline.top, sameHistory: true, sameAssistant: true, text: "First delta second delta" });
  const distance = await page.evaluate(() => {
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    chat.scrollTop = chat.scrollHeight - chat.clientHeight - 20;
    (window as FixtureWindow).qa.emit({ type: "assistant_delta", text: "\nAnother line".repeat(20) });
    return chat.scrollHeight - chat.clientHeight - chat.scrollTop;
  });
  expect(distance).toBeLessThan(2);
});

const diagnosis = {
  stage: "playtest", headlineZh: "移动测试未通过", summaryZh: "修复移动输入",
  itemsZh: ["触屏输入不响应"], rawReasons: ["input failed"],
  failedAssertions: [], consoleErrors: [], pageErrors: [], frames: [],
  candidateSourceRev: "a".repeat(64),
  baseline: { attemptId: "failed-v1", baseRevision: 1, baseCasVersion: 1, baseSourceRev: "1".repeat(64) },
};

it.each(["known newer version", "host rejection"])("offers a current-version repair with the old diagnosis after %s", async (scenario) => {
  await openWorkbench({ aiReady: true });
  await send("Add a touch control");
  await page.evaluate((failure) => {
    (window as FixtureWindow).qa.complete!({ committed: false, failedDiagnosis: failure, errorCode: "PLAYTEST_REJECTED" });
  }, diagnosis);
  const button = page.locator(".failure-repair-btn");
  await expect.poll(() => button.textContent()).toContain("定向续修");
  if (scenario === "host rejection") {
    await button.click();
    await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
    expect(await page.evaluate(() => (window as FixtureWindow).qa.agentRequests.at(-1))).toMatchObject({
      resumeFromCandidateSourceRev: diagnosis.candidateSourceRev, resumeCandidateBaseline: diagnosis.baseline,
    });
  }
  await page.evaluate(async (scenario) => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.revision = 2;
    qa.casVersion = 2;
    if (scenario === "host rejection") qa.complete!({ committed: false, errorCode: "STALE_FAILURE_CANDIDATE" });
    else await app.syncFromHost();
  }, scenario);
  await expect.poll(() => button.textContent()).toBe("基于当前 v2 重新修改");
  expect(await page.locator(".failure-diagnosis-card").textContent()).toContain("触屏输入不响应");
  await button.click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
  const retry = await page.evaluate(() => (window as FixtureWindow).qa.agentRequests.at(-1));
  expect(retry).toMatchObject({
    expectedRevision: 2, expectedCasVersion: 2, prompt: expect.stringContaining("基于当前项目代码"),
    resumeFailureContext: { stage: "playtest", summary: diagnosis.summaryZh },
  });
  expect(retry?.prompt).toContain("Add a touch control");
  expect(retry).not.toHaveProperty("resumeFromCandidateSourceRev");
  expect(retry).not.toHaveProperty("resumeCandidateBaseline");
});

it("opens the externally changed source from the conflict card", async () => {
  await openWorkbench();
  await page.evaluate(() => (window as FixtureWindow).qa.emit({
    type: "turn_failed", code: "MANUAL_EDIT_CONFLICT",
    workspaceConflict: { reason: "changed", changedFiles: ["src/main.ts"], changedFileCount: 1 },
  }));
  expect(await page.locator("#chat-scroll").textContent()).toContain("src/main.ts");
  await page.getByRole("button", { name: "在代码中查看" }).click();
  expect(await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().activeTab)).toBe("code");
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getCodeEditorValue()))
    .toBe("// external edit");
});

it("keeps 3D controls available only on 3D-capable projects or when a GLB is present", async () => {
  await openWorkbench();
  const pill = page.locator('[data-assets-cat="model3d"]');
  const workshop = page.locator("#assets-3d-section");
  const scan = () => page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.setActiveTab("assets"));
  await scan();
  expect(await pill.isVisible()).toBe(false);
  expect(await workshop.isVisible()).toBe(false);
  await page.evaluate(() => { (window as FixtureWindow).qa.hasGlb = true; });
  await scan();
  await expect.poll(() => workshop.isVisible()).toBe(true);
  await pill.click();
  expect(await pill.getAttribute("aria-selected")).toBe("true");
  await page.evaluate(() => { (window as FixtureWindow).qa.hasGlb = false; });
  await scan();
  await expect.poll(() => pill.isVisible()).toBe(false);
  expect(await page.locator('[data-assets-cat="all"]').getAttribute("aria-selected")).toBe("true");
  for (const engine of ["three-3d", "godot-4"] as const) {
    await page.evaluate((engine) => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
      qa.engine = engine;
      return app.syncFromHost();
    }, engine);
    expect(await pill.isVisible()).toBe(true);
    expect(await workshop.isVisible()).toBe(true);
  }
});

it("keeps the welcome card top visible at 960×620 and centers it at taller sizes", async () => {
  await openWorkbench({ hasProject: false, width: 960, height: 620 });
  const measure = () => page.locator("#welcome-overlay").evaluate((overlay) => {
    overlay.scrollTop = 0;
    const port = overlay.getBoundingClientRect();
    const card = overlay.querySelector(".welcome-card")!.getBoundingClientRect();
    const padding = Number.parseFloat(getComputedStyle(overlay).paddingTop);
    return {
      padding, gapAbove: card.top - port.top, gapBelow: port.bottom - card.bottom,
      scrollHeight: overlay.scrollHeight, clientHeight: overlay.clientHeight, scrollTop: overlay.scrollTop,
    };
  });
  const short = await measure();
  expect(short.scrollHeight).toBeGreaterThan(short.clientHeight);
  expect(short.scrollTop).toBe(0);
  expect(short.gapAbove).toBeGreaterThanOrEqual(short.padding - 1);
  await page.setViewportSize({ width: 1440, height: 1100 });
  const tall = await measure();
  expect(tall.gapAbove).toBeGreaterThan(tall.padding);
  expect(tall.gapAbove).toBeCloseTo(tall.gapBelow, 0);
});

it("exports the same revision in all four formats on each A/B side", async () => {
  await openWorkbench({ revision: 2 });
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.startAbCompare(1, 2));
  const exportMenu = page.locator("#exportPopover");
  const formatButtons = ["itch-zip", "single-html", "mraid-html", "menu-source-zip"];
  let completed = 0;
  for (const [side, revision] of [["A", 1], ["B", 2]] as const) {
    if (side === "B") await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.switchAbSide("B"));
    expect(await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision))
      .toBe(revision);
    for (const suffix of formatButtons) {
      await exportMenu.waitFor({ state: "hidden" });
      await page.locator("#btn-export-zip").evaluate((button: HTMLButtonElement) => button.click());
      await exportMenu.waitFor({ state: "visible" });
      expect(await page.locator("#export-target-label").textContent()).toBe(`导出目标：${side} 侧 · v${revision}`);
      const formatButton = page.locator(`#btn-export-${suffix}`);
      expect(await formatButton.isEnabled(), `export ${suffix} on side ${side}`).toBe(true);
      await formatButton.evaluate((button: HTMLButtonElement) => button.click());
      completed++;
      await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.exports.length), {
        message: `export ${suffix} on side ${side}`,
      }).toBe(completed);
    }
  }
  const exported = await page.evaluate(() => (window as FixtureWindow).qa.exports);
  expect(exported).toEqual([1, 2].flatMap((revision) =>
    ["web", "standard", "mraid", "source"].map((format) => ({ format, revision })),
  ));
});
