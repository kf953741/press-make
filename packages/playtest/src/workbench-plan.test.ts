import { readFile } from "node:fs/promises";
import { chromium, type Page } from "playwright-core";
import { expect, it } from "vitest";
import type { AiSettings, CodexDiscoveryStatus } from "@pressmake/protocol";
import { resolveChromiumBinary } from "./browser.js";

interface WorkbenchQa {
  ready: boolean;
  settings: AiSettings;
  revision: number;
  planRequests: Array<Record<string, unknown>>;
  agentRequests: Array<Record<string, unknown>>;
  syncHold?: (revision: number) => void;
  probeHold?: () => void;
}

type WorkbenchWindow = Window & {
  qa: WorkbenchQa;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    getState(): { dirtyKeys: string[] };
  };
};

async function sendPrompt(page: Page, value: string) {
  await page.locator("#composer-input").fill(value);
  await page.locator("#btn-composer-send").click();
}

it("keeps planning read-only without AI, retries questionnaires, refreshes stale plans and retains in-progress settings", async () => {
  const dir = new URL("../../../apps/workbench/dist/", import.meta.url);
  const pages = await Promise.all(["index.html", "app.js", "styles.css"].map((file) => readFile(new URL(file, dir))));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
    page.setDefaultTimeout(5000);
    const origin = "http://workbench.fixture";
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ body: pages[0]!, contentType: "text/html" });
      if (url.pathname === "/app.js") return route.fulfill({ body: pages[1]!, contentType: "application/javascript" });
      if (url.pathname === "/styles.css") return route.fulfill({ body: pages[2]!, contentType: "text/css" });
      return route.abort();
    });
    await page.addInitScript(() => {
      const qa: WorkbenchQa = {
        ready: false, revision: 2, planRequests: [], agentRequests: [],
        settings: {
          activeEngine: "pi-byok",
          byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
          codex: {
            enabled: false, imageGenerationEnabled: true, webSearchMode: "cached",
            modelId: "first-model",
            projectPermissions: {
              "project-a": { shellNetworkMode: "disabled", allowedMcpServers: ["alpha"] },
            },
          },
        },
      };
      const status: CodexDiscoveryStatus = {
        found: true, compatible: true, signedIn: true, binaryPath: "/codex", realPath: "/codex",
        source: "path", version: "0.172.0", accountEmail: null,
        imageGenerationAvailable: true, diagnostic: null, checkedAt: new Date().toISOString(),
        discoveredMcpServers: ["alpha", "beta"],
        capabilities: { apps: false, hooks: false, multiAgent: false },
        models: [
          { id: "first-model", displayName: "First", reasoningEfforts: [] },
          { id: "second-model", displayName: "Second", reasoningEfforts: [] },
        ],
      };
      let holdNextSync = false;
      const projectState = () => ({
        projectSessionId: "fixture-session",
        project: { projectId: "project-a", name: "Fixture", engineId: "phaser-2d" },
        workspaceDir: "/fixture/project-a",
        pointers: { previewRev: qa.revision, casVersion: qa.revision, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: qa.revision },
        bootstrapState: "ready", config: null, assetsManifest: null, constraints: null,
        preview: null, revisions: [], busyByOtherProcess: false, needsRepair: false, activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });
      Object.assign(window, {
        qa,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent() {},
          getDesktopInfo: async () => null,
          getAiSettings: async () => qa.settings,
          getByokPresets: async () => [{
            id: "openai", providerId: "openai", displayName: "OpenAI",
            defaultModelId: "gpt-4.1", suggestedModels: ["gpt-4.1"],
          }],
          listConfiguredProviders: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          captureStageFrame: async () => null,
          getProjectState: async () => {
            if (holdNextSync) {
              holdNextSync = false;
              await new Promise<void>((resolve) => {
                qa.syncHold = (revision) => { qa.revision = revision; resolve(); };
              });
            }
            return projectState();
          },
          startPreview: async () => ({ projectSessionId: "no-preview-for-fixture" }),
          probeCodexStatus: async (opts: { forceRefresh?: boolean }) => {
            if (!opts.forceRefresh) return status;
            await new Promise<void>((resolve) => { qa.probeHold = resolve; });
            return { ...status, discoveredMcpServers: ["alpha", "beta", "gamma"] };
          },
          saveAiSettings: async (settings: AiSettings) => {
            qa.settings = settings;
            qa.ready = true;
            return settings;
          },
          submitPlanTurn: async (req: Record<string, unknown>) => {
            qa.planRequests.push(req);
            const n = qa.planRequests.length;
            if (n === 2) throw new Error("temporary transport failure");
            const baseResult = { ok: true, baseRevision: qa.revision, baseSourceRev: "fixture-source", finalText: "" };
            if (n === 1) return {
              ...baseResult,
              questionnaire: {
                questionnaireId: "question-1",
                questions: [{ id: "difficulty", question: "选择哪种难度？", options: ["休闲", "硬核"], multiSelect: false }],
                createdAt: new Date().toISOString(),
              },
            };
            return {
              ...baseResult,
              plan: {
                planId: `plan-${n}`, title: "关卡方案", summary: "更新节奏", prompt: "规划关卡",
                baseRevision: qa.revision, baseSourceRev: "fixture-source", createdAt: new Date().toISOString(),
                steps: [{ id: "step1", title: "第一步", detail: "调整玩法" }],
              },
            };
          },
          submitAgentTurn: async (req: Record<string, unknown>) => {
            qa.agentRequests.push(req);
            holdNextSync = true;
            throw new Error("PLAN_STALE: project moved forward");
          },
        },
      });
    });
    await page.goto(origin);
    await page.evaluate(() => (window as unknown as WorkbenchWindow).__PM_WORKBENCH_TEST__.waitForInit());

    await page.locator("#btn-mode-plan").click();
    await sendPrompt(page, "让小船转向更快");
    await page.getByText("请先连接本机 Codex 或填写 API Key，再使用规划模式。").waitFor();
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).__PM_WORKBENCH_TEST__.getState().dirtyKeys)).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.planRequests)).toEqual([]);

    await page.getByRole("button", { name: "打开 AI 设置" }).click();
    const models = page.locator("#sel-codex-model");
    const alpha = page.locator('#codex-mcp-list input[value="alpha"]');
    const beta = page.locator('#codex-mcp-list input[value="beta"]');
    await beta.waitFor();
    await page.locator("#btn-codex-recheck").click();
    await page.waitForFunction(() => Boolean((window as unknown as WorkbenchWindow).qa.probeHold));
    await models.selectOption("second-model");
    await alpha.uncheck();
    await beta.check();
    await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.probeHold!());
    await page.locator('#codex-mcp-list input[value="gamma"]').waitFor();
    expect(await models.inputValue()).toBe("second-model");
    expect(await alpha.isChecked()).toBe(false);
    expect(await beta.isChecked()).toBe(true);
    await page.locator("#sel-codex-network").selectOption("project-allowed");
    await page.locator("#btn-ai-save-apply").click();
    await page.waitForFunction(() => (window as unknown as WorkbenchWindow).qa.ready);
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.settings.codex.projectPermissions)).toEqual({
      "project-a": { shellNetworkMode: "project-allowed", allowedMcpServers: ["beta"] },
    });

    await sendPrompt(page, "规划关卡");
    await page.getByRole("button", { name: "硬核" }).click();
    const questionnaireButton = page.getByRole("button", { name: "提交回答并生成方案" });
    await questionnaireButton.click();
    await page.getByText(/temporary transport failure/).waitFor();
    await questionnaireButton.click();
    await page.getByRole("button", { name: "批准并开始执行" }).click();
    await page.waitForFunction(() => Boolean((window as unknown as WorkbenchWindow).qa.syncHold));
    const replan = page.getByRole("button", { name: "基于最新版重新规划" });
    expect(await replan.count()).toBe(0);
    await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.syncHold!(3));
    await replan.waitFor();
    await page.evaluate(() => { (window as unknown as WorkbenchWindow).qa.revision = 4; });
    await replan.click();
    expect(await page.locator("#btn-mode-plan").getAttribute("class")).toContain("active");
    await page.waitForFunction(() => (window as unknown as WorkbenchWindow).qa.planRequests.length === 4);
    const qa = await page.evaluate(() => {
      const { planRequests, agentRequests } = (window as unknown as WorkbenchWindow).qa;
      return { planRequests, agentRequests };
    });
    for (const attemptedAnswers of qa.planRequests.slice(1, 3)) {
      expect(attemptedAnswers).toMatchObject({
        questionnaireAnswers: { difficulty: "硬核" },
        questionnaireQuestions: { difficulty: "选择哪种难度？" },
      });
    }
    expect(qa.agentRequests[0]).toMatchObject({ approvedPlanId: "plan-3" });
    expect(qa.planRequests[3]).toMatchObject({ expectedRevision: 4, expectedCasVersion: 4 });
  } finally {
    await browser.close();
  }
}, 40_000);

it("auto-discovers selectable BYOK models in Settings and supports 1-click quick switching from the composer", async () => {
  const dir = new URL("../../../apps/workbench/dist/", import.meta.url);
  const pages = await Promise.all(["index.html", "app.js", "styles.css"].map((file) => readFile(new URL(file, dir))));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
    page.setDefaultTimeout(5000);
    const origin = "http://workbench.fixture";
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ body: pages[0]!, contentType: "text/html" });
      if (url.pathname === "/app.js") return route.fulfill({ body: pages[1]!, contentType: "application/javascript" });
      if (url.pathname === "/styles.css") return route.fulfill({ body: pages[2]!, contentType: "text/css" });
      return route.abort();
    });
    await page.addInitScript(() => {
      const qa = {
        configuredProviders: ["google"],
        settings: {
          activeEngine: "pi-byok",
          byok: { presetId: "google", providerId: "google", modelId: "gemini-2.5-flash" },
          codex: { enabled: false, imageGenerationEnabled: true, webSearchMode: "cached", projectPermissions: {} },
        } as AiSettings,
      };
      Object.assign(window, {
        qa,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent() {},
          getDesktopInfo: async () => null,
          getAiSettings: async () => qa.settings,
          getByokPresets: async () => [
            {
              id: "google",
              providerId: "google",
              displayName: "Google Gemini",
              defaultModelId: "gemini-3.8-flash",
              suggestedModels: ["gemini-4-argon", "gemini-3.8-flash"],
              defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
              defaultApiProtocol: "google-generative-ai",
              requiresBaseUrl: false,
            },
          ],
          listConfiguredProviders: async () => qa.configuredProviders,
          listByokModels: async () => ({
            presetId: "google",
            providerId: "google",
            source: "live",
            fetchedAt: new Date().toISOString(),
            models: [
              { id: "gemini-4-argon", name: "Gemini 4 Argon", providerId: "google", contextWindow: 1_048_576, reasoning: true, supportsImages: true, source: "live", recommended: true },
              { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", providerId: "google", contextWindow: 1_048_576, reasoning: true, supportsImages: true, source: "live", recommended: true },
              { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", providerId: "google", contextWindow: 1_048_576, reasoning: true, supportsImages: true, source: "live" },
            ],
          }),
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          captureStageFrame: async () => null,
          getProjectState: async () => null,
          probeCodexStatus: async () => ({
            found: false, compatible: false, signedIn: false, binaryPath: null, realPath: null,
            source: "none", version: null, accountEmail: null, imageGenerationAvailable: false,
            diagnostic: null, checkedAt: new Date().toISOString(), discoveredMcpServers: [],
            capabilities: { apps: false, hooks: false, multiAgent: false }, models: [],
          }),
          saveAiSettings: async (settings: AiSettings) => {
            qa.settings = settings;
            return settings;
          },
        },
      });
    });
    await page.goto(origin);
    await page.evaluate(() => (window as unknown as WorkbenchWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // 1. Open Settings via left rail -> lands directly on API Key tab with live models loaded
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator("#byok-models-source").filter({ hasText: "在线同步 · 3 个模型" }).waitFor();
    await page.locator("#inp-byok-model-search").fill("3.8");
    const flashRow = page.locator('#byok-model-list button[data-model-id="gemini-3.8-flash"]');
    await flashRow.click();
    expect(await page.locator("#byok-selected-model-name").textContent()).toBe("Gemini 3.8 Flash");
    await page.locator("#sel-byok-thinking").selectOption("medium");
    await page.locator("#btn-ai-save-apply").click();
    await page.locator("#composer-mode-label").filter({ hasText: "Google Gemini · Gemini 3.8 Flash · 中" }).waitFor();

    // 2. Click bottom composer model pill -> opens quick switcher -> 1-click switch thinking level & model!
    await page.locator("#btn-composer-ai").click();
    await page.locator("#model-switcher-popover:not(.hidden)").waitFor();
    await page.locator('#model-switcher-thinking-pills button[data-thinking-value="high"]').click();
    await page.locator("#composer-mode-label").filter({ hasText: "Google Gemini · Gemini 3.8 Flash · 高" }).waitFor();
    await page.locator("#inp-switcher-search").fill("argon");
    await page.locator("#model-switcher-list button", { hasText: "Gemini 4 Argon" }).click();
    await page.locator("#composer-mode-label").filter({ hasText: "Google Gemini · Gemini 4 Argon · 高" }).waitFor();
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.settings.byok.modelId)).toBe("gemini-4-argon");
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.settings.byok.thinkingLevel)).toBe("high");
  } finally {
    await browser.close();
  }
}, 40_000);
