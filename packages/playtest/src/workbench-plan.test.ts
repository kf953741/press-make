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
  copiedDiagnostic?: string;
}

type WorkbenchWindow = Window & {
  qa: WorkbenchQa;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    getState(): { dirtyKeys: string[] };
  };
};

interface WorkshopQa {
  session: string;
  revision: number;
  casVersion: number;
  pendingImageSync: boolean;
  auditions: { session: string; resolve: (base64: string) => void }[];
  inspections: { session: string; resolve: (width: number) => void }[];
}

type WorkshopWindow = Window & {
  workshopQa: WorkshopQa;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    syncFromHost(): Promise<unknown>;
    setActiveTab(tab: "assets"): void;
    getState(): { workspaceSyncPending: boolean };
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
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { qa.copiedDiagnostic = text; },
      } });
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
            if (qa.agentRequests.length === 1) {
              throw new Error("HTTP 401 authentication failed via http://user:s3cr3t@proxy.local:8080/?api_key=short-key");
            }
            holdNextSync = true;
            throw new Error("PLAN_STALE: project moved forward");
          },
        },
      });
    });
    await page.goto(`${origin}/?uiMode=developer`);
    await page.evaluate(() => (window as unknown as WorkbenchWindow).__PM_WORKBENCH_TEST__.waitForInit());

    await page.locator("#btn-mode-plan").click();
    await sendPrompt(page, "让小船转向更快");
    await page.getByText("请先在 Agent 设置中连接一个对话引擎，再使用规划模式。").waitFor();
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).__PM_WORKBENCH_TEST__.getState().dirtyKeys)).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.planRequests)).toEqual([]);

    await page.getByRole("button", { name: "打开 AI 设置" }).click();
    await page.locator('[data-overview-engine="codex-cli"]').click();
    await page.locator("#codex-mcp-box summary").click();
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
    await page.locator("#chk-codex-enabled").check();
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
    const errorCard = page.locator(".ai-error-card").filter({ hasText: "HTTP 401" });
    await errorCard.getByRole("button", { name: "打开「对话大脑」设置" }).waitFor();
    await errorCard.getByRole("button", { name: "复制脱敏诊断" }).click();
    const copied = await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.copiedDiagnostic);
    expect(copied).toContain("http://[REDACTED_SECRET]@proxy.local:8080/?api_key=[REDACTED_SECRET]");
    expect(copied).not.toMatch(/s3cr3t|short-key/);
    expect(await errorCard.innerText()).not.toMatch(/s3cr3t|short-key/);
    await errorCard.getByRole("button", { name: "重试本轮" }).click();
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
    expect(qa.agentRequests[1]).toMatchObject({ approvedPlanId: "plan-3", expectedRevision: 2 });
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

    // 1. Open Settings via left rail -> click API Key row -> live models loaded
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-overview-engine="pi-byok"]').click();
    await page.locator("#byok-models-source").filter({ hasText: "在线同步 · 3 个模型" }).waitFor();
    await page.locator("#inp-byok-model-search").fill("3.8");
    const flashRow = page.locator('#byok-model-list button[data-model-id="gemini-3.8-flash"]');
    await flashRow.click();
    expect(await page.locator("#byok-selected-model-name").textContent()).toBe("Gemini 3.8 Flash");
    await page.locator("#sel-byok-thinking").selectOption("medium");
    await page.locator("#btn-ai-save-apply").click();
    await page.locator("#composer-mode-label").filter({ hasText: "Google Gemini · Gemini 3.8 Flash · 均衡" }).waitFor();

    // 2. Click bottom composer model pill -> opens quick switcher -> 1-click switch thinking level & model!
    await page.locator("#btn-composer-ai").click();
    await page.locator("#model-switcher-popover:not(.hidden)").waitFor();
    await page.locator('#model-switcher-thinking-pills button[data-thinking-value="high"]').click();
    await page.locator("#composer-mode-label").filter({ hasText: "Google Gemini · Gemini 3.8 Flash · 深度" }).waitFor();
    await page.locator("#inp-switcher-search").fill("argon");
    await page.locator("#model-switcher-list button", { hasText: "Gemini 4 Argon" }).click();
    await page.locator("#composer-mode-label").filter({ hasText: "Google Gemini · Gemini 4 Argon · 深度" }).waitFor();
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.settings.byok.modelId)).toBe("gemini-4-argon");
    expect(await page.evaluate(() => (window as unknown as WorkbenchWindow).qa.settings.byok.thinkingLevel)).toBe("high");
  } finally {
    await browser.close();
  }
}, 40_000);

interface M6Fixture {
  opens: string[];
  historyReads: Array<{ projectSessionId: string; revision: number }>;
  diffReads: Array<{ revision: number; includeFileDiff?: boolean; compareToRevision?: number }>;
  evidenceReads: Array<{ projectSessionId: string; revision: number }>;
  evidenceEnabled?: boolean;
  holdEvidenceRevision?: number;
  releaseEvidence?: () => void;
  holdDiffComparison?: { revision: number; compareToRevision: number };
  releaseDiff?: () => void;
  codeReads: Array<{ projectSessionId: string; relPath: string }>;
  rulesWrites: Array<Record<string, unknown>>;
  compactHold?: (reduce: boolean) => void;
  resetHold?: () => void;
  rollbackMountHold?: () => void;
  holdFileList: boolean;
  fileListHold?: () => void;
  filePresent: boolean;
}

type M6Window = Window & {
  m6: M6Fixture;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    startAbCompare(a: number, b: number): Promise<void>;
  };
};

async function withM6Workbench(revisionCount: number, test: (page: Page) => Promise<void>): Promise<void> {
  const dir = new URL("../../../apps/workbench/dist/", import.meta.url);
  const assets = await Promise.all(["index.html", "app.js", "styles.css"].map((file) => readFile(new URL(file, dir))));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
    page.setDefaultTimeout(5000);
    const origin = "http://workbench.fixture";
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ body: assets[0]!, contentType: "text/html" });
      if (url.pathname === "/app.js") return route.fulfill({ body: assets[1]!, contentType: "application/javascript" });
      if (url.pathname === "/styles.css") return route.fulfill({ body: assets[2]!, contentType: "text/css" });
      return route.abort();
    });
    await page.addInitScript((revisionCount) => {
      const m6: M6Fixture = {
        opens: [], historyReads: [], diffReads: [], evidenceReads: [], codeReads: [],
        rulesWrites: [], holdFileList: false, filePresent: true,
      };
      let id = "a";
      let revision: number | null = revisionCount;
      let casVersion = revisionCount;
      let didReset = false;
      let didCompact = false;
      let onStudioEvent: ((message: unknown) => void) | undefined;
      let holdRollbackMount = false;
      let instructions = "";
      const nameFor = (id: string) => `Project ${id.toUpperCase()}`;
      const revisionRecord = (revision: number) => ({
        revision, parentRevision: revision > 1 ? revision - 1 : null,
        artifactDigestLabel: `fixture-${revision}`, summary: `Verified revision ${revision}`, createdAt: new Date().toISOString(),
      });
      const snapshot = () => ({
        projectSessionId: `session-${id}`,
        project: { projectId: id, name: nameFor(id), engineId: "phaser-2d", skeletonId: id === "b" ? "blank" : "sunlit-cove" },
        workspaceDir: `/fixture/${id}`,
        pointers: { previewRev: revision, casVersion, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: casVersion }, bootstrapState: revision === null ? "uninitialized" : "ready",
        config: null, assetsManifest: null, constraints: { lockedRules: [], customInstructions: instructions },
        preview: null, revisions: id === "a" ? Array.from({ length: revisionCount }, (_, i) => revisionRecord(revisionCount - i)) : [],
        busyByOtherProcess: false, needsRepair: false, activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });
      Object.assign(window, {
        m6,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent: (listener: typeof onStudioEvent) => { onStudioEvent = listener; },
          getDesktopInfo: async () => null,
          getAiSettings: async () => ({
            activeEngine: "codex-cli",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: true, imageGenerationEnabled: true, webSearchMode: "cached" },
          }),
          getByokPresets: async () => [], listConfiguredProviders: async () => [], listEngineCatalog: async () => [],
          listManagedProjects: async () => ["a", "b"].map((id) => ({
            projectId: id, name: nameFor(id), workspaceDir: `/fixture/${id}`, engineId: "phaser-2d", diskBytes: 0,
          })),
          getProjectStorageStats: async () => null,
          openProject: async ({ projectDir }: { projectDir: string }) => {
            m6.opens.push(projectDir);
            id = projectDir.endsWith("/b") ? "b" : "a";
            revision = id === "b" ? null : revisionCount;
            casVersion = revision ?? 0;
            return snapshot();
          },
          captureStageFrame: async () => null,
          getProjectState: async () => snapshot(),
          submitAgentTurn: async ({ turnToken }: { turnToken: string }) => {
            onStudioEvent?.({ projectSessionId: `session-${id}`, turnToken, event: { type: "turn_started" } });
            return { committed: false, errorCode: "TURN_CANCELLED" };
          },
          startPreview: async () => {
            if (holdRollbackMount) {
              holdRollbackMount = false;
              await new Promise<void>((resolve) => { m6.rollbackMountHold = resolve; });
            }
            return { projectSessionId: "no-camera-fixture" };
          },
          getChatHistory: async ({ projectSessionId }: { projectSessionId: string }) => {
            m6.historyReads.push({ projectSessionId, revision: revision ?? 0 });
            const items = id === "b" ? [{ role: "assistant", text: "B saved planning turn" }] :
              revision === 1 ? [{ role: "assistant", text: "A restored checkpoint v1" }] :
              didReset ? [{ role: "reset", text: "已开启新对话，当前游戏版本已保留" }] : [
                { role: "assistant", text: "A saved turn" },
                ...(didCompact ? [{ role: "compaction", text: "Fixture compaction summary" }] : []),
              ];
            return { items, revision: revision ?? 0 };
          },
          compactChatSession: async () => {
            const reduce = await new Promise<boolean>((resolve) => { m6.compactHold = resolve; });
            delete m6.compactHold;
            didCompact ||= reduce;
            return { ok: true, beforeEntries: 8, afterEntries: reduce ? 1 : 8, summary: reduce ? "Fixture compaction summary" : "Already concise" };
          },
          resetChatSession: async () => {
            await new Promise<void>((resolve) => { m6.resetHold = resolve; });
            didReset = true;
            return { ok: true };
          },
          submitRollback: async ({ targetRevision }: { targetRevision: number }) => {
            revision = targetRevision;
            casVersion++;
            holdRollbackMount = true;
            return { committed: true, revision: revisionRecord(revision) };
          },
          updateLockedRules: async (req: Record<string, unknown>) => {
            m6.rulesWrites.push(req);
            instructions = String(req.customInstructions);
            casVersion++;
            return { committed: true, keptRevision: null };
          },
          getRevisionSummary: async (req: M6Fixture["diffReads"][number]) => {
            m6.diffReads.push(req);
            if (m6.holdDiffComparison?.revision === req.revision &&
                m6.holdDiffComparison.compareToRevision === req.compareToRevision) {
              delete m6.holdDiffComparison;
              await new Promise<void>((resolve) => { m6.releaseDiff = resolve; });
            }
            return {
              revision: revisionRecord(req.revision),
              previousRevision: req.compareToRevision === undefined ? null : revisionRecord(req.compareToRevision),
              configValues: {}, previousConfigValues: null, assetSlots: [], previousAssetSlots: null,
              ...(req.includeFileDiff === false ? {} : { fileDiff: {
                filesChanged: 1, totalAdded: 1, totalRemoved: 1, truncatedFiles: false,
                files: [{ path: "src/main.ts", status: "modified", addedLines: 1, removedLines: 1,
                  isBinary: false, truncated: true, approximate: true, oldBytes: 9, newBytes: 9,
                  lines: [{ kind: "add", text: "const x=1", newLine: 1, noNewlineAtEnd: true }] }],
              } }),
            };
          },
          getRevisionEvidence: async (req: M6Fixture["evidenceReads"][number]) => {
            m6.evidenceReads.push(req);
            if (m6.holdEvidenceRevision === req.revision) {
              delete m6.holdEvidenceRevision;
              await new Promise<void>((resolve) => { m6.releaseEvidence = resolve; });
            }
            const names = ["04-desktop-restarted.png", "02-desktop-playing.png", "03-desktop-action.png", "01-mobile-menu.png"];
            const pixel = document.createElement("canvas").toDataURL();
            const frames = m6.evidenceEnabled ? names.map((name) => ({ name, dataUrl: pixel })) : [];
            if (m6.evidenceEnabled && req.revision >= 2) {
              // Extra frames count toward retained bytes even though the UI
              // picks the four named proof frames above for display.
              const largeFrame = "data:image/png;base64," + "A".repeat(5 * 1024 * 1024);
              frames.push({ name: "extra-1.png", dataUrl: largeFrame }, { name: "extra-2.png", dataUrl: largeFrame });
            }
            return {
              revision: revisionRecord(req.revision),
              evidence: { promotable: true, assertions: [{ mandatory: true, passed: true }, { mandatory: false, passed: false }] },
              frames,
            };
          },
          listWorkspaceFiles: async () => {
            if (m6.holdFileList) {
              m6.holdFileList = false;
              await new Promise<void>((resolve) => { m6.fileListHold = resolve; });
            }
            return m6.filePresent ? [{ path: "src/main.ts", editable: true, kind: "code", bytes: 9 }] : [];
          },
          readWorkspaceFile: async (req: { projectSessionId: string; relPath: string }) => {
            m6.codeReads.push(req);
            return { content: "const x=1", sha256Hex: "fixture" };
          },
        },
      });
    }, revisionCount);
    await page.goto(`${origin}/?uiMode=developer`);
    await page.evaluate(() => (window as unknown as M6Window).__PM_WORKBENCH_TEST__.waitForInit());
    await test(page);
  } finally {
    await browser.close();
  }
}

it("settles chat actions against the original project, preserves live compaction notes, and saves blank-project instructions", async () => {
  await withM6Workbench(2, async (page) => {
    const switchProject = page.locator('#rail-projects button[title^="Project B"]');
    const compaction = page.locator("#btn-chat-compact");
    const reset = page.locator("#btn-chat-new");
    await page.getByText("A saved turn", { exact: true }).waitFor();
    await sendPrompt(page, "A live note");
    await page.getByText("A live note", { exact: true }).waitFor();
    for (const reduce of [false, true]) {
      await compaction.click();
      await page.waitForFunction(() => Boolean((window as unknown as M6Window).m6.compactHold));
      await switchProject.click();
      expect(await page.evaluate(() => (window as unknown as M6Window).m6.opens)).toEqual([]);
      await page.evaluate((reduce) => (window as unknown as M6Window).m6.compactHold!(reduce), reduce);
      await expect.poll(() => compaction.isEnabled()).toBe(true);
      expect(await page.getByText("A live note", { exact: true }).count()).toBe(1);
      expect(await page.getByText("Fixture compaction summary", { exact: true }).count()).toBe(reduce ? 1 : 0);
    }
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.historyReads)).toEqual([{ projectSessionId: "session-a", revision: 2 }]);

    await reset.click();
    await page.waitForFunction(() => Boolean((window as unknown as M6Window).m6.resetHold));
    await switchProject.click();
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.opens)).toEqual([]);
    await page.evaluate(() => (window as unknown as M6Window).m6.resetHold!());
    await page.getByText("已开启新对话，当前游戏版本已保留", { exact: true }).waitFor();
    expect(await page.getByText("A live note", { exact: true }).count()).toBe(0);
    expect(await page.getByText("A saved turn", { exact: true }).count()).toBe(0);

    await page.getByRole("button", { name: "撤销回 v1", exact: true }).click();
    await page.waitForFunction(() => Boolean((window as unknown as M6Window).m6.rollbackMountHold));
    await switchProject.click();
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.opens)).toEqual([]);
    await page.evaluate(() => (window as unknown as M6Window).m6.rollbackMountHold!());
    await page.getByText("A restored checkpoint v1", { exact: true }).waitFor();
    await expect.poll(() => reset.isEnabled()).toBe(true);
    await switchProject.click();
    await page.getByText("B saved planning turn", { exact: true }).waitFor();
    expect(await page.getByText("A restored checkpoint v1", { exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.historyReads)).toEqual([
      { projectSessionId: "session-a", revision: 2 }, { projectSessionId: "session-a", revision: 1 },
      { projectSessionId: "session-b", revision: 0 },
    ]);
    await page.locator('[data-tab="tuning"]').click();
    const tuningAdv = page.locator("#tuning-adv-details");
    if ((await tuningAdv.getAttribute("open")) === null) {
      await tuningAdv.locator("summary").click();
    }
    await page.locator("#inp-project-custom-instructions").fill("Keep a fixed color palette");
    await page.locator("#btn-save-project-instructions").click();
    await page.getByText("已保存项目级 AI 指令", { exact: true }).waitFor();
    const writes = await page.evaluate(() => (window as unknown as M6Window).m6.rulesWrites);
    expect(writes).toEqual([expect.objectContaining({
      projectSessionId: "session-b", expectedRevision: 0, expectedCasVersion: 0, customInstructions: "Keep a fixed color palette",
    })]);
  });
}, 40_000);

it("caps cached diffs, requests lightweight A/B metadata, and binds opening a historical file to the active project", async () => {
  await withM6Workbench(15, async (page) => {
    await page.locator('[data-tab="game"]').click();
    await page.evaluate(() => (window as unknown as M6Window).__PM_WORKBENCH_TEST__.startAbCompare(1, 2));
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.diffReads[0])).toMatchObject({ revision: 1, includeFileDiff: false });
    const diffTab = page.locator('[data-tab="diff"]');
    const target = page.locator("#diff-to-select");
    const diffMeta = page.locator("#diff-meta");
    await diffTab.click();
    await diffMeta.filter({ hasText: "初始版本 v15" }).waitFor();
    for (let revision = 1; revision <= 12; revision++) {
      await target.selectOption(String(revision));
      await diffMeta.filter({ hasText: `初始版本 v${revision} ·` }).waitFor();
    }
    await target.selectOption("15");
    await diffMeta.filter({ hasText: "初始版本 v15" }).waitFor();
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.diffReads.filter((r) => r.revision === 15))).toHaveLength(2);
    await page.getByRole("button", { name: "在代码页打开" }).click();
    await page.waitForFunction(() => (window as unknown as M6Window).m6.codeReads.length === 1);

    await diffTab.click();
    await target.selectOption("1");
    const openFile = page.getByRole("button", { name: "打开当前工作区副本" });
    await openFile.waitFor();
    expect(await page.getByText("近似差异 · 已截断", { exact: true }).count()).toBe(1);
    expect(await page.getByText("文件末尾无换行", { exact: false }).count()).toBe(1);
    await page.evaluate(() => { (window as unknown as M6Window).m6.filePresent = false; });
    await openFile.click();
    await page.getByText("当前工作区没有可打开的文件：src/main.ts", { exact: true }).waitFor();

    await diffTab.click();
    await page.evaluate(() => {
      const m6 = (window as unknown as M6Window).m6;
      m6.filePresent = true;
      m6.holdFileList = true;
    });
    await openFile.click();
    await page.waitForFunction(() => Boolean((window as unknown as M6Window).m6.fileListHold));
    await page.locator('#rail-projects button[title^="Project B"]').click();
    await page.getByText("B saved planning turn", { exact: true }).waitFor();
    await page.evaluate(async () => {
      (window as unknown as M6Window).m6.fileListHold!();
      await new Promise(requestAnimationFrame);
    });
    expect(await page.evaluate(() => (window as unknown as M6Window).m6.codeReads)).toEqual([
      expect.objectContaining({ projectSessionId: "session-a", relPath: "src/main.ts" }),
    ]);

    await page.locator("#inp-composer-file").setInputFiles({ name: "reference.png", mimeType: "image/png", buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1kAAAAASUVORK5CYII=", "base64",
    ) });
    const checkLightbox = async () => {
      await page.locator("#lightbox-title").filter({ hasText: "reference.png" }).waitFor();
      expect(await page.locator("#lightbox-meta").textContent()).toMatch(/^image\//);
      expect(await page.locator("#lightbox-img").getAttribute("src")).toMatch(/^data:image\//);
      await page.locator("#btn-close-lightbox").click();
    };
    await page.locator(".composer-att-thumb").click();
    await checkLightbox();
    await sendPrompt(page, "Use the attached image");
    await page.locator('.msg-user button[title="reference.png"]').click();
    await checkLightbox();
  });
}, 40_000);

it("keeps the Diff filmstrip in sync and closes an evicted proof drawer", async () => {
  await withM6Workbench(3, async (page) => {
    const filmstrip = page.locator("#diff-filmstrip-section");
    const filmstripMeta = page.locator("#diff-filmstrip-meta");
    const target = page.locator("#diff-to-select");
    const from = page.locator("#diff-from-select");
    const proof = page.locator(".proof-line").filter({ has: page.locator(".vtag", { hasText: /^v2$/ }) });
    const readsOfV2 = () => page.evaluate(() =>
      (window as unknown as M6Window).m6.evidenceReads.filter((req) => req.revision === 2).length,
    );
    await page.evaluate(() => {
      const { m6 } = window as unknown as M6Window;
      m6.evidenceEnabled = true;
      m6.holdEvidenceRevision = 2;
    });
    await page.locator('[data-tab="diff"]').click();
    await filmstripMeta.filter({ hasText: "v3 自动试玩帧" }).waitFor();
    await target.selectOption("2");
    await from.selectOption("1");
    await page.waitForFunction(() => Boolean((window as unknown as M6Window).m6.releaseEvidence));
    await proof.click();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      (window as unknown as M6Window).m6.releaseEvidence!();
    });
    await filmstripMeta.filter({ hasText: "v1 ↔ v2" }).waitFor();
    await page.locator(".proof-thumbs").waitFor();
    expect(await readsOfV2()).toBe(1);
    const proofFrame = page.locator("button.pthumb").first();
    expect(await proofFrame.locator("img").evaluate((img) => getComputedStyle(img).objectFit)).toBe("contain");
    await proofFrame.focus();
    await page.keyboard.press("Enter");
    const lightbox = page.locator("#asset-lightbox-modal");
    expect(await lightbox.getAttribute("aria-hidden")).toBe("false");
    expect(await page.locator("#lightbox-mode-row").isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    expect(await lightbox.getAttribute("aria-hidden")).toBe("true");
    expect(await proofFrame.evaluate((frame) => document.activeElement === frame)).toBe(true);

    const targetColumn = filmstrip.locator(".diff-filmstrip-col").filter({ hasText: "目标 v2" });
    expect(await targetColumn.locator("button span").allTextContents())
      .toEqual(["桌面 · 重开", "桌面 · 游戏中", "桌面 · 动作", "模拟触屏 · 菜单"]);
    const pill = targetColumn.locator(".diff-filmstrip-pill");
    expect(await pill.getAttribute("class")).toBe("diff-filmstrip-pill ok");
    expect(await pill.textContent()).toBe("验收通过 1/2");
    expect(await pill.getAttribute("title")).toContain("可选检查");

    await page.evaluate(() => {
      (window as unknown as M6Window).m6.holdDiffComparison = { revision: 3, compareToRevision: 1 };
    });
    await target.selectOption("3");
    await page.waitForFunction(() => Boolean((window as unknown as M6Window).m6.releaseDiff));
    expect(await page.locator("#diff-heading").textContent()).toContain("v1 → v3");
    expect(await filmstrip.isVisible()).toBe(false);
    expect(await filmstrip.locator("button").count()).toBe(0);
    await page.evaluate(() => (window as unknown as M6Window).m6.releaseDiff!());
    await filmstripMeta.filter({ hasText: "v1 ↔ v3" }).waitFor();
    expect(await proof.textContent()).toContain("›");
    expect(await page.getByText("正在加载试玩截图…").count()).toBe(0);
    await proof.click();
    await page.locator(".proof-thumbs").waitFor();
    expect(await readsOfV2()).toBe(2);
  });
}, 40_000);

it("keeps Workshop results scoped to the current project and revision and cleans up Lightbox loads", async () => {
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
    const nodeCount = 2_100;
    const json = Buffer.from(JSON.stringify({
      asset: { version: "2.0" }, scene: 0,
      scenes: [{ nodes: Array.from({ length: nodeCount }, (_, i) => i) }],
      nodes: Array.from({ length: nodeCount }, (_, i) => i === 0 ? { mesh: 0 } : {}),
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      buffers: [{ byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    }));
    const paddedJsonLength = Math.ceil(json.length / 4) * 4;
    const binStart = 20 + paddedJsonLength;
    const glb = Buffer.alloc(binStart + 8 + 36);
    glb.writeUInt32LE(0x46546c67, 0);
    glb.writeUInt32LE(2, 4);
    glb.writeUInt32LE(glb.length, 8);
    glb.writeUInt32LE(paddedJsonLength, 12);
    glb.writeUInt32LE(0x4e4f534a, 16);
    json.copy(glb, 20);
    glb.fill(0x20, 20 + json.length, binStart);
    glb.writeUInt32LE(36, binStart);
    glb.writeUInt32LE(0x004e4942, binStart + 4);
    glb.writeFloatLE(1, binStart + 8 + 12);
    glb.writeFloatLE(1, binStart + 8 + 28);
    const model = {
      path: "assets/models/big.glb", kind: "model3d", bytes: glb.length,
      dataUrl: `data:model/gltf-binary;base64,${glb.toString("base64")}`,
      glb: { version: 2, meshCount: 1, triangleCount: 1, materialCount: 0, animationCount: 0,
        bounds: { size: [1, 1, 0] }, selfContained: true },
    };
    await page.addInitScript((model) => {
      const qa: WorkshopQa = {
        session: "project-a", revision: 1, casVersion: 1, pendingImageSync: false, auditions: [], inspections: [],
      };
      const projectState = () => ({
        projectSessionId: qa.session,
        project: { projectId: qa.session, name: qa.session, engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        workspaceDir: "/fixture/" + qa.session,
        pointers: { previewRev: qa.revision, casVersion: qa.casVersion, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: qa.casVersion },
        bootstrapState: "ready", config: null, constraints: null,
        assetsManifest: { slots: [
          { slotId: "hero", kind: "sprite", label: "Hero sprite", adoptedPath: "assets/hero.png", expectedWidth: 10, expectedHeight: 6 },
          { slotId: "second", kind: "sprite", label: "Second sprite", adoptedPath: "assets/second.png", expectedWidth: 12, expectedHeight: 6 },
        ] },
        preview: null, revisions: [], busyByOtherProcess: false, needsRepair: false, activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });
      const commit = (workspaceSyncPending: boolean) => {
        qa.casVersion++;
        return { committed: true, workspaceSyncPending, revision: { revision: ++qa.revision } };
      };
      const audioResult = (base64: string) => ({
        wavDataUrl: "data:audio/wav;base64," + base64, preset: "jump", durationSec: 0.22, sampleRate: 44100, bytes: 48,
      });
      Object.assign(window, {
        workshopQa: qa,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent() {},
          getDesktopInfo: async () => null,
          getAiSettings: async () => ({
            activeEngine: "pi-byok",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: false, imageGenerationEnabled: true, webSearchMode: "cached" },
          }),
          getByokPresets: async () => [],
          listConfiguredProviders: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          getChatHistory: async () => ({ items: [] }),
          captureStageFrame: async () => ({ dataUrl: null }),
          getProjectState: async () => projectState(),
          startPreview: async () => ({ projectSessionId: "no-preview-for-fixture" }),
          listWorkspaceFiles: async () => [{ path: model.path, kind: model.kind, bytes: model.bytes }],
          readWorkspaceMediaAsset: async ({ relPath }: { relPath: string }) => {
            if (relPath === model.path) return model;
            const img = document.createElement("canvas");
            img.width = relPath.endsWith("hero.png") ? 10 : 12;
            img.height = 6;
            img.getContext("2d")!.fillRect(0, 0, img.width, img.height);
            return { kind: "image", dataUrl: img.toDataURL(), bytes: 100, width: img.width, height: img.height };
          },
          checkWorkspacePixelArt: ({ projectSessionId }: { projectSessionId: string }) => new Promise((resolve) => {
            qa.inspections.push({
              session: projectSessionId,
              resolve: (width) => resolve({ passed: true, logicalWidth: width, logicalHeight: 6, scale: 1, paletteSize: 1, items: [] }),
            });
          }),
          processWorkspaceImage: async () => commit(qa.pendingImageSync),
          synthesizeProceduralAudio: (req: { projectSessionId: string; adoptIntoProject: boolean; outputPath?: string }) =>
            req.adoptIntoProject
              ? Promise.resolve({ ...audioResult("Qw=="), ...commit(true), outputPath: req.outputPath })
              : new Promise((resolve) => {
                qa.auditions.push({ session: req.projectSessionId, resolve: (base64) => resolve(audioResult(base64)) });
              }),
        },
      });
      HTMLMediaElement.prototype.play = async () => {};
    }, model);
    await page.goto(`${origin}/?uiMode=developer`);
    await page.evaluate(async () => {
      const hook = (window as unknown as WorkshopWindow).__PM_WORKBENCH_TEST__;
      await hook.waitForInit();
      hook.setActiveTab("assets");
    });
    const hero = page.locator(".slot-row").filter({ hasText: "Hero sprite" });
    const second = page.locator(".slot-row").filter({ hasText: "Second sprite" });
    const switchProject = (session: string) => page.evaluate(async (session) => {
      const app = window as unknown as WorkshopWindow;
      Object.assign(app.workshopQa, { session, revision: 1, casVersion: 1 });
      await app.__PM_WORKBENCH_TEST__.syncFromHost();
    }, session);
    const audition = page.locator("#btn-sfx-preview");
    const auditionAudio = page.locator("#sfx-preview-audio");
    await hero.getByRole("button", { name: "工坊处理" }).click();
    await hero.getByRole("button", { name: "像素画体检" }).click();
    await page.locator('[data-assets-cat="audio"]').click();
    await audition.click();
    expect(await audition.isDisabled()).toBe(true);
    await switchProject("project-b");
    await page.locator('[data-assets-cat="audio"]').click();
    expect(await audition.isEnabled()).toBe(true);
    await audition.click();
    const sessions = await page.evaluate(async () => {
      const { auditions, inspections } = (window as unknown as WorkshopWindow).workshopQa;
      auditions[0]!.resolve("QQ==");
      inspections[0]!.resolve(97);
      await new Promise(requestAnimationFrame);
      return auditions.map((item) => item.session);
    });
    expect(sessions).toEqual(["project-a", "project-b"]);
    expect(await audition.isDisabled()).toBe(true);
    expect(await auditionAudio.getAttribute("src")).toBeNull();
    expect(await page.locator("#toast").textContent()).not.toContain("97×6");
    await page.evaluate(() => (window as unknown as WorkshopWindow).workshopQa.auditions[1]!.resolve("Qg=="));
    await page.locator('#sfx-preview-audio[src$="Qg=="]').waitFor();
    expect(await audition.isEnabled()).toBe(true);

    await page.locator('[data-assets-cat="visual"]').click();
    await hero.getByRole("button", { name: "工坊处理" }).click();
    await hero.getByRole("button", { name: "像素画体检" }).click();
    await hero.getByRole("button", { name: "应用缩放" }).click();
    await page.locator("#toast").filter({ hasText: "提交新版本（v2）" }).waitFor();
    await hero.getByRole("button", { name: "像素画体检" }).click();
    await page.evaluate(async () => {
      (window as unknown as WorkshopWindow).workshopQa.inspections[1]!.resolve(99);
      await new Promise(requestAnimationFrame);
    });
    expect(await hero.getByRole("button", { name: "体检中…" }).isDisabled()).toBe(true);
    expect(await hero.locator(".pixel-check-report").count()).toBe(0);
    await page.evaluate(async () => {
      const app = window as unknown as WorkshopWindow;
      app.workshopQa.casVersion++;
      await app.__PM_WORKBENCH_TEST__.syncFromHost();
    });
    await hero.getByRole("button", { name: "像素画体检" }).click();
    await page.evaluate(async () => {
      const { inspections } = (window as unknown as WorkshopWindow).workshopQa;
      inspections[3]!.resolve(20);
      await new Promise(requestAnimationFrame);
      inspections[2]!.resolve(98);
      await new Promise(requestAnimationFrame);
    });
    expect(await hero.locator(".pixel-check-report").innerText()).toContain("20×6");
    expect(await hero.locator(".pixel-check-report").innerText()).not.toContain("98×6");

    await hero.locator(".slot-swatch").click();
    await page.waitForFunction(() => (document.getElementById("lightbox-img") as HTMLImageElement).naturalWidth === 10);
    const anim = page.locator("#btn-lightbox-mode-anim");
    const still = page.locator("#btn-lightbox-mode-static");
    const status = page.locator("#lightbox-frame-status");
    const play = page.locator("#btn-lightbox-play-toggle");
    await anim.click();
    const setGrid = (id: string, value: string) => page.locator(id).evaluate((el, value) => {
      (el as HTMLInputElement).value = value;
      el.dispatchEvent(new Event("change"));
    }, value);
    await setGrid("#lightbox-cols-input", "3");
    await status.filter({ hasText: "图片 10×6 无法按 3×1 等分" }).waitFor();
    expect(await play.isDisabled()).toBe(true);
    await setGrid("#lightbox-cols-input", "2");
    await setGrid("#lightbox-rows-input", "3");
    await status.filter({ hasText: "帧 1 / 6 (5×2)" }).waitFor();
    expect(await play.isEnabled()).toBe(true);

    // Hold image completion and ask Chromium for the listeners actually attached to the element.
    await page.locator("#lightbox-img").evaluate((img) => { Object.defineProperty(img, "complete", { value: false }); });
    const cdp = await page.context().newCDPSession(page);
    const img = await cdp.send("Runtime.evaluate", { expression: 'document.getElementById("lightbox-img")' });
    const listeners = async () => (await cdp.send("DOMDebugger.getEventListeners", { objectId: img.result.objectId! }))
      .listeners.map((listener) => listener.type).filter((type) => type === "load" || type === "error").sort();
    await still.click();
    await anim.click();
    expect(await listeners()).toEqual(["error", "load"]);
    await still.click();
    expect(await listeners()).toEqual([]);
    await anim.click();
    await second.locator(".slot-swatch").evaluate((button) => (button as HTMLButtonElement).click());
    expect(await listeners()).toEqual([]);
    await page.waitForFunction(() => (document.getElementById("lightbox-img") as HTMLImageElement).naturalWidth === 12);
    await anim.click();
    await page.locator("#lightbox-img").dispatchEvent("error");
    await status.filter({ hasText: "无法加载雪碧图" }).waitFor();
    expect(await listeners()).toEqual([]);
    await anim.click();
    expect(await listeners()).toEqual(["error", "load"]);
    await page.locator("#btn-close-lightbox").click();
    expect(await listeners()).toEqual([]);

    await page.locator('[data-assets-cat="all"]').click();
    const modelCard = page.locator(".media-asset-card").filter({ hasText: "big.glb" });
    await modelCard.getByRole("button", { name: /体检并 3D 预览/ }).click();
    await modelCard.getByRole("button", { name: /3D 旋转预览/ }).click();
    await page.locator("#lightbox-glb-stats").filter({ hasText: "模型超出交互预览预算" }).waitFor();
    expect(await page.locator("#lightbox-meta").textContent()).toContain("网格 1 · 三角面 1");
    expect(await page.locator("#lightbox-glb-canvas").isVisible()).toBe(false);
    expect(await page.locator("#lightbox-glb-buttons").isVisible()).toBe(false);
    await page.locator("#btn-close-lightbox").click();

    await page.locator("#btn-sfx-adopt").click();
    await page.locator("#toast").filter({ hasText: "音效版本已保存，工作区待恢复同步" }).waitFor();
    expect(await page.locator("#sfx-preview-meta").innerText()).toContain("仅内存试听");
    expect(await page.locator("#sfx-preview-meta").innerText()).not.toContain("assets/audio");
    expect(await audition.isEnabled()).toBe(true);
    expect(await page.locator("#btn-sfx-adopt").isDisabled()).toBe(true);
    await switchProject("project-c");
    await page.evaluate(() => { (window as unknown as WorkshopWindow).workshopQa.pendingImageSync = true; });
    await page.locator('[data-assets-cat="visual"]').click();
    await hero.getByRole("button", { name: "工坊处理" }).click();
    await hero.getByRole("button", { name: "自动裁边" }).click();
    await page.locator("#toast").filter({ hasText: "图片版本已保存，工作区待恢复同步" }).waitFor();
    expect(await page.evaluate(() => (window as unknown as WorkshopWindow).__PM_WORKBENCH_TEST__.getState().workspaceSyncPending)).toBe(true);
    expect(await hero.getByRole("button", { name: "自动裁边" }).isDisabled()).toBe(true);
  } finally {
    await browser.close();
  }
}, 40_000);
