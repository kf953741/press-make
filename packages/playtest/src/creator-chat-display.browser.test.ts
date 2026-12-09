import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const WORKBENCH_ORIGIN = "http://workbench.lane-f-display";
const GAME_ORIGIN = "http://game.lane-f-display";
const workbenchDist = createBuiltWorkbenchDistLoader();

const FORBIDDEN_LOCAL_PATH_RE =
  /file:|file%3a|\/Users\/|\/tmp\/|\/private\/var\/folders|\.pressmake-runtime|\.pressmake\/(?:cas\/)?staging|candidate-staging|pressmake-staging|C:\\|D:\/|\\\\fileserver|\/\/fileserver|Application Support|Alice Smith|%2FUsers|%2Ftmp|%5CUsers|C%3A%5C|%LOCALAPPDATA%/i;

interface FixtureChatItem {
  id: string;
  role: "user" | "assistant" | "compaction" | "reset";
  text: string;
  toolSummary?: string;
}

interface FixtureProjectConfig {
  projectId: string;
  sessionId: string;
  name: string;
  workspaceDir: string;
  revision: number;
  summary: string;
  chatItems: FixtureChatItem[];
  deferHistory?: boolean;
}

interface DomAuditRecord {
  phase: string;
  nonUserChatText: string;
  liveProseText: string;
}

interface FixtureQaState {
  activeProjectId: string;
  agentRequests: Array<Record<string, unknown>>;
  openedExternalUrls: string[];
  cancelRequests: Array<Record<string, unknown>>;
  auditFrames: DomAuditRecord[];
  emit(event: Record<string, unknown>, turnToken?: string, projectSessionId?: string): void;
  completeTurn?: (res: Record<string, unknown>) => void;
  resolveDeferredHistory(projectSessionId: string): void;
  snapshotDom(phase: string): DomAuditRecord;
  startDomAudit(): void;
  stopDomAudit(): void;
}

type FixtureWindow = typeof window & {
  qa: FixtureQaState;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
  };
};

let browser: Browser;
let page: Page;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
}, 60_000);

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
});

async function openWorkbenchFixture(opts: {
  hasProject?: boolean;
  projects?: FixtureProjectConfig[];
  width?: number;
  height?: number;
  historyCount?: number;
} = {}): Promise<Page> {
  const defaultProjects: FixtureProjectConfig[] = opts.projects ?? [
    {
      projectId: "proj-a",
      sessionId: "sess-a-1",
      name: "F1 Circuit A",
      workspaceDir: "/fixture/proj-a",
      revision: 1,
      summary: "初版赛道已就绪",
      chatItems: Array.from({ length: opts.historyCount ?? 0 }, (_, idx) => ({
        id: `hist-${idx}`,
        role: "assistant" as const,
        text: `History message ${idx} - ${"Earlier context. ".repeat(30)}`,
      })),
    },
  ];

  page = await browser.newPage({
    viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 },
  });
  page.setDefaultTimeout(5000);

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script>
          window.addEventListener("message", ({ data, ports }) => {
            if (data.type !== "pm:bridge:connect") return;
            const port = ports[0];
            port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
            port.onmessage = ({ data: req }) => {
              if (req.type === "pm:bridge:teardown") {
                port.postMessage({ type: "pm:bridge:torn_down", reqId: req.reqId });
              }
            };
          });
        </script>`,
      });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    return workbenchDist.fulfillRoute(route, url.pathname);
  });

  await page.addInitScript(
    ({ hasProject, projects, gameOrigin }) => {
      const now = () => new Date().toISOString();
      let emitToApp: ((ev: unknown) => void) | undefined;
      let seq = 0;
      let activeProject = hasProject ? projects[0]! : null;
      const deferredHistoryResolvers = new Map<string, () => void>();
      let observer: MutationObserver | null = null;

      const collectNonUserChatText = (): { nonUserChatText: string; liveProseText: string } => {
        const chat = document.querySelector("#chat-scroll");
        if (!chat) return { nonUserChatText: "", liveProseText: "" };
        const parts: string[] = [];
        for (const child of Array.from(chat.children)) {
          if (child.classList.contains("msg-user")) continue;
          if (child.classList.contains("interrupted-turn-card")) continue;
          parts.push(child.textContent ?? "");
        }
        const liveProse = chat.querySelector(".live-stream-card .agent-prose");
        return {
          nonUserChatText: parts.join("\n"),
          liveProseText: liveProse?.textContent ?? "",
        };
      };

      const qa: FixtureQaState = {
        activeProjectId: activeProject?.projectId ?? "",
        agentRequests: [],
        openedExternalUrls: [],
        cancelRequests: [],
        auditFrames: [],
        emit(event, turnToken, projectSessionId) {
          const targetSession = projectSessionId ?? activeProject?.sessionId ?? "sess-a-1";
          const targetProject =
            projects.find((p) => p.sessionId === targetSession)?.projectId ??
            activeProject?.projectId ??
            "proj-a";
          emitToApp?.({
            seq: ++seq,
            projectId: targetProject,
            projectSessionId: targetSession,
            event,
            turnToken,
          });
        },
        resolveDeferredHistory(projectSessionId) {
          const fn = deferredHistoryResolvers.get(projectSessionId);
          deferredHistoryResolvers.delete(projectSessionId);
          fn?.();
        },
        snapshotDom(phase) {
          const snap = collectNonUserChatText();
          const record: DomAuditRecord = { phase, ...snap };
          qa.auditFrames.push(record);
          return record;
        },
        startDomAudit() {
          qa.auditFrames = [];
          qa.snapshotDom("audit-start");
          observer?.disconnect();
          observer = new MutationObserver(() => {
            qa.snapshotDom("mutation");
          });
          observer.observe(document.body, {
            childList: true,
            characterData: true,
            subtree: true,
            attributes: true,
          });
        },
        stopDomAudit() {
          observer?.disconnect();
          observer = null;
        },
      };

      const makeSnapshot = (proj: FixtureProjectConfig) => ({
        projectSessionId: proj.sessionId,
        project: {
          projectId: proj.projectId,
          name: proj.name,
          engineId: "three-3d",
          skeletonId: "blank",
        },
        workspaceDir: proj.workspaceDir,
        pointers: { previewRev: proj.revision, casVersion: proj.revision, updatedAt: now() },
        syncState: { syncedCasVersion: proj.revision, pendingSyncSourceRev: null },
        bootstrapState: "ready",
        config: null,
        assetsManifest: null,
        constraints: null,
        preview: null,
        revisions: [
          {
            revision: proj.revision,
            parentRevision: null,
            summary: proj.summary,
            sourceRev: String(proj.revision).repeat(64),
            createdAt: now(),
          },
        ],
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });

      const aiSettings = {
        activeEngine: "codex-cli",
        byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
        codex: { enabled: true, modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
      };

      Object.assign(window, {
        qa,
        pressmakeDesktop: {
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          openExternalUrl: async ({ url }: { url: string }) => {
            qa.openedExternalUrls.push(url);
            return { ok: true };
          },
          notifyTurnFinished: async () => ({ ok: true }),
          onStudioEvent(cb: typeof emitToApp) {
            emitToApp = cb;
          },
          getDesktopInfo: async () => null,
          getAiSettings: async () => aiSettings,
          saveAiSettings: async (next: unknown) => next,
          listConfiguredProviders: async () => [],
          getByokPresets: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () =>
            hasProject
              ? projects.map((proj) => ({
                  projectId: proj.projectId,
                  name: proj.name,
                  engineId: "three-3d",
                  skeletonId: "blank",
                  workspaceDir: proj.workspaceDir,
                  updatedAt: now(),
                  previewRev: proj.revision,
                  revisionCount: proj.revision,
                  diskBytes: 1024,
                  isExternal: false,
                  missing: false,
                  coverDataUrl: null,
                }))
              : [],
          getProjectStorageStats: async () => ({
            totalBytes: 1024,
            sourceSnapshotCount: 1,
            artifactCount: 1,
            reclaimableBytes: 0,
          }),
          probeCodexStatus: async () => ({
            found: true,
            signedIn: true,
            compatible: true,
            binaryPath: "/usr/bin/fixture",
            models: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }],
            discoveredMcpServers: [],
            version: "1.0",
            imageGenerationAvailable: false,
          }),
          probeClaudeCodeStatus: async () => null,
          getProjectState: async () => (activeProject ? makeSnapshot(activeProject) : null),
          openProject: async ({ projectDir }: { projectDir: string }) => {
            const target = projects.find((p) => p.workspaceDir === projectDir) ?? projects[0]!;
            activeProject = target;
            qa.activeProjectId = target.projectId;
            return makeSnapshot(target);
          },
          getChatHistory: async ({ projectSessionId }: { projectSessionId: string }) => {
            const proj = projects.find((p) => p.sessionId === projectSessionId) ?? activeProject!;
            if (proj.deferHistory) {
              await new Promise<void>((resolve) => {
                deferredHistoryResolvers.set(projectSessionId, resolve);
              });
            }
            return {
              revision: proj.revision,
              items: proj.chatItems.map((item) => ({
                ...item,
                timestamp: now(),
                adapterKind: "mock",
              })),
            };
          },
          startPreview: async (req: { revision?: number }) => ({
            projectSessionId: activeProject?.sessionId ?? "sess-a-1",
            baseUrl: gameOrigin + "/",
            origin: gameOrigin,
            bridgeNonce: "nonce-lane-f",
            revision: req.revision ?? activeProject?.revision ?? 1,
            seed: 1,
            sceneId: "main",
          }),
          getRevisionSummary: async () => ({ configValues: {} }),
          captureStageFrame: async () => ({ dataUrl: null }),
          listWorkspaceFiles: async () => [{ path: "src/main.ts", kind: "code", bytes: 32, editable: true }],
          readWorkspaceFile: async () => ({
            path: "src/main.ts",
            content: "// fixture",
            sha256Hex: "f".repeat(64),
            kind: "code",
          }),
          cancelActiveTurn: async (req: Record<string, unknown>) => {
            qa.cancelRequests.push(req);
            qa.completeTurn?.({ committed: false, errorCode: "CANCELLED" });
            return { outcome: "cancelled" };
          },
          submitAgentTurn: async (req: Record<string, unknown>) => {
            qa.agentRequests.push(req);
            return new Promise<Record<string, unknown>>((resolve) => {
              qa.completeTurn = (result) => {
                delete qa.completeTurn;
                if (result.committed && activeProject && result.revision && typeof result.revision === "object") {
                  const revObj = result.revision as { revision: number; summary?: string };
                  activeProject.revision = revObj.revision;
                  if (revObj.summary) activeProject.summary = revObj.summary;
                }
                resolve(result);
              };
            });
          },
        },
      });
    },
    { hasProject: opts.hasProject ?? true, projects: defaultProjects, gameOrigin: GAME_ORIGIN },
  );

  await page.goto(WORKBENCH_ORIGIN);
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());
  return page;
}

describe("Lane F — Real Chromium DOM audit for Workbench chat display safety net", () => {
  it("never flashes a local path on any DOM mutation or macrotask frame while preserving HTTPS links, tool progress cards, and verbatim user input", async () => {
    await openWorkbenchFixture({ hasProject: true });

    const userPrompt =
      "请参考 /Users/me/f1-ref.png 和 C:\\Users\\me\\track.png 调整过弯，并保留 https://example.com/f1-guide";
    await page.locator("#composer-input").fill(userPrompt);
    await page.locator("#btn-composer-send").click();
    await page.waitForFunction(() => (window as FixtureWindow).qa.agentRequests.length === 1);

    const leakyStreamPayload = [
      "已优化 [赛道转向手感](file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-42/work/src/main.ts#L10-L35)，",
      "并清理 /Users/alice/Library/Application Support/Press Make/game.ts 与 ",
      ".pressmake-runtime/candidate-staging/run-42/work/src/track.ts，",
      String.raw`同步 C:\Users\Alice Smith\AppData\Local\PressMake\src\config.json 和 \\fileserver\share\PressMake\work\src\audio.ts，`,
      "以及 <file:///tmp/pressmake-staging/run-9/work/src/hud.ts> 和 file%3A%2F%2F%2FUsers%2Falice%2Fsecret.ts。",
      "清理 /tmp/Press and Make/加密目录/秘密文件，另有 file%253A%252F%252F%252Ftmp%252Fsecret.ts。",
      "更多说明见 [F1 指南](https://example.com/f1-guide)！",
    ].join("");

    const auditSummary = await page.evaluate(async (payload) => {
      const { qa } = window as FixtureWindow;
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.startDomAudit();
      const nextMacrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

      qa.emit({ type: "turn_started", attemptId: "att-stream-1" }, token);
      qa.emit(
        {
          type: "tool_started",
          callId: "tool-benign",
          toolName: "write_file",
          target: "src/main.ts",
        },
        token,
      );
      qa.emit(
        {
          type: "tool_started",
          callId: "tool-leaky",
          toolName: "read_file",
          target: "/Users/alice/Library/Application Support/Press Make/candidate-staging/run-42/work/src/main.ts",
        },
        token,
      );
      qa.emit(
        {
          type: "tool_finished",
          callId: "tool-leaky",
          toolName: "read_file",
          ok: true,
          summary: "读取 file:///Users/alice/candidate-staging/run-42/work/src/main.ts 完成",
        },
        token,
      );
      qa.emit(
        {
          type: "thinking_pulse",
          thinkingChars: 120,
          thinkingSnippet: "检查 .pressmake-runtime/candidate-staging/run-42/work/src/main.ts 转向参数",
        },
        token,
      );
      await nextMacrotask();
      qa.snapshotDom("after-tools");

      // Stream in tiny 2-char chunks and audit DOM on EVERY macrotask frame!
      for (let i = 0; i < payload.length; i += 2) {
        const chunk = payload.slice(i, i + 2);
        qa.emit({ type: "assistant_delta", text: chunk }, token);
        await nextMacrotask();
        qa.snapshotDom(`delta-${i}`);
      }

      const timelineCardText = document.querySelector(".live-stream-card .timeline-card")?.textContent ?? "";

      // Complete the turn with leaky assistantMessage + safe HTTPS link
      qa.completeTurn?.({
        committed: true,
        revision: {
          revision: 2,
          parentRevision: 1,
          summary: "赛道物理升级（忽略 file:///Users/alice/candidate-staging/run-42/work/src/main.ts）",
          sourceRev: "2".repeat(64),
          createdAt: new Date().toISOString(),
        },
        assistantMessage:
          '已完成过弯手感调优，详见 [F1 设计指南](https://example.com/f1-guide) 与 [本地文档](<http://[::1]:4173/docs> "文档")，移除 C:\\Users\\Alice Smith\\AppData\\Local\\PressMake\\src\\main.ts 与 /Users/alice/Library/Application Support/Press Make/candidate-st...',
      });
      await nextMacrotask();
      await nextMacrotask();
      qa.snapshotDom("after-complete");
      qa.stopDomAudit();

      return {
        frameCount: qa.auditFrames.length,
        frames: qa.auditFrames,
        timelineCardText,
      };
    }, leakyStreamPayload);

    expect(auditSummary.frameCount).toBeGreaterThan(80);
    for (const frame of auditSummary.frames) {
      const cleanedNonUser = frame.nonUserChatText.replace(/https?:\/\/\S+/gi, "");
      const cleanedLive = frame.liveProseText.replace(/https?:\/\/\S+/gi, "");
      expect(cleanedNonUser, `DOM leaked local path at ${frame.phase}`).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      expect(cleanedLive, `live prose leaked local path at ${frame.phase}`).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      expect(cleanedLive, `live prose leaked a path fragment at ${frame.phase}`).not.toMatch(/\band\b|加密|秘密|file%25/i);
    }

    // Tool progress card preserved benign relative target `src/main.ts`
    expect(auditSummary.timelineCardText).toContain("src/main.ts");

    // Final assistant card renders clickable HTTPS button & preserves user input verbatim
    const chat = page.locator("#chat-scroll");
    expect(await chat.locator(".msg-user .msg-user-body").first().textContent()).toBe(userPrompt);
    const httpsBtn = chat.locator("button.md-link", { hasText: "F1 设计指南" });
    await expect.poll(() => httpsBtn.count()).toBe(1);
    await httpsBtn.click();
    await expect
      .poll(() => page.evaluate(() => (window as FixtureWindow).qa.openedExternalUrls))
      .toEqual(["https://example.com/f1-guide"]);
    await chat.locator("button.md-link", { hasText: "本地文档" }).click();
    await expect
      .poll(() => page.evaluate(() => (window as FixtureWindow).qa.openedExternalUrls))
      .toEqual(["https://example.com/f1-guide", "http://[::1]:4173/docs"]);
    expect(await chat.locator("a").count()).toBe(0);
  });

  it("prevents stale chat splicing across cancel and project switch while sanitizing legacy restored history", async () => {
    const projectAUserText = "Project A 用户输入 /Users/me/project-a-ref.png 原样保留";
    const projectBUserText = "Project B 用户输入 C:\\Users\\me\\project-b-ref.png 原样保留";

    await openWorkbenchFixture({
      hasProject: true,
      projects: [
        {
          projectId: "proj-a",
          sessionId: "sess-a-1",
          name: "Project Alpha",
          workspaceDir: "/fixture/proj-a",
          revision: 1,
          summary: "Alpha v1 摘要（忽略 /Users/alice/tmp/alpha.ts）",
          deferHistory: true,
          chatItems: [
            { id: "a-u1", role: "user", text: projectAUserText },
            {
              id: "a-a1",
              role: "assistant",
              text: "STALE_ALPHA_HISTORY [文档](https://example.com/alpha) 忽略 file:///Users/alice/alpha.ts 和 .pressmake-runtime/candidate-staging/run-1/work/src/main.ts",
              toolSummary: "读取 /tmp/pressmake-staging/run-1/work/src/main.ts 完成",
            },
          ],
        },
        {
          projectId: "proj-b",
          sessionId: "sess-b-1",
          name: "Project Beta",
          workspaceDir: "/fixture/proj-b",
          revision: 1,
          summary: "Beta v1 干净摘要",
          chatItems: [
            { id: "b-u1", role: "user", text: projectBUserText },
            {
              id: "b-a1",
              role: "assistant",
              text: "BETA_CLEAN_HISTORY 查看 [Beta 指南](https://example.com/beta) 忽略 \\\\fileserver\\share\\beta.ts",
            },
          ],
        },
      ],
    });

    // 1. Project A starts a turn, streams an incomplete local path, then cancels mid-stream
    await page.locator("#composer-input").fill("调整 Project A 视角");
    await page.locator("#btn-composer-send").click();
    await page.waitForFunction(() => (window as FixtureWindow).qa.agentRequests.length === 1);

    const cancelAudit = await page.evaluate(async () => {
      const { qa } = window as FixtureWindow;
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.startDomAudit();
      qa.emit({ type: "turn_started", attemptId: "att-cancel-1" }, token);
      qa.emit(
        {
          type: "assistant_delta",
          text: "正在修改 [主视角](file:///Users/alice/Library/Application Support/Press Make/candidate-st",
        },
        token,
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      qa.snapshotDom("pre-cancel");
      return { frames: [...qa.auditFrames] };
    });
    for (const frame of cancelAudit.frames) {
      expect(frame.nonUserChatText).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      expect(frame.liveProseText).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
    }

    await page.locator("#btn-cancel-turn").click();
    await expect.poll(() => page.locator(".live-stream-card").count()).toBe(0);
    const postCancelNonUser = await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      const snap = qa.snapshotDom("post-cancel");
      qa.stopDomAudit();
      return snap.nonUserChatText;
    });
    expect(postCancelNonUser).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);

    // 2. Switch from Project A -> Project B via Projects Hub while Project A's getChatHistory is STILL pending!
    await page.locator("#btn-open-project-top").click();
    await expect.poll(() => page.locator("#projects-hub-modal.open").count()).toBe(1);
    const betaCard = page.locator("#hub-project-grid .proj-card", { hasText: "Project Beta" });
    await betaCard.getByRole("button", { name: "打开" }).click();

    await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("BETA_CLEAN_HISTORY");

    // Now resolve Project A's slow in-flight getChatHistory AFTER Project B is already active -> MUST NOT splice!
    await page.evaluate(async () => {
      const { qa } = window as FixtureWindow;
      qa.resolveDeferredHistory("sess-a-1");
      qa.emit({ type: "assistant_delta", text: "STALE_ALPHA_DELTA" }, String(qa.agentRequests[0]?.turnToken), "sess-a-1");
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    });

    const betaDom = await page.evaluate(() => {
      const chat = document.querySelector("#chat-scroll")!;
      const userTexts = Array.from(chat.querySelectorAll(".msg-user .msg-user-body")).map((el) => el.textContent ?? "");
      const nonUserText = Array.from(chat.children)
        .filter((el) => !el.classList.contains("msg-user"))
        .map((el) => el.textContent ?? "")
        .join("\n");
      return { full: chat.textContent ?? "", userTexts, nonUserText };
    });

    expect(betaDom.full).not.toContain("STALE_ALPHA_HISTORY");
    expect(betaDom.full).not.toContain("STALE_ALPHA_DELTA");
    expect(betaDom.full).not.toContain("Alpha v1 摘要");
    expect(betaDom.full).not.toContain("调整 Project A 视角");
    expect(betaDom.userTexts).toContain(projectBUserText);
    expect(betaDom.nonUserText.replace(/https?:\/\/\S+/gi, "")).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
    await page.locator("#chat-scroll button.md-link", { hasText: "Beta 指南" }).click();
    await expect
      .poll(() => page.evaluate(() => (window as FixtureWindow).qa.openedExternalUrls))
      .toEqual(["https://example.com/beta"]);
  });

  it("preserves Plan A Home lobby layout/focus and Workspace scroll-follow + composer keyboard focus during streaming", async () => {
    // 1. Plan A Home lobby at compact 960x620: zero horizontal overflow, top visible, hero textarea focusable & editable
    await openWorkbenchFixture({ hasProject: false, width: 960, height: 620 });
    const homeMetrics = await page.evaluate(() => {
      const overlay = document.querySelector<HTMLElement>("#welcome-overlay")!;
      overlay.scrollTop = 0;
      const input = document.querySelector<HTMLTextAreaElement>("#inp-welcome-hero-idea")!;
      input.focus();
      return {
        visible: !overlay.classList.contains("hidden"),
        overflowX: overlay.scrollWidth - overlay.clientWidth,
        scrollTop: overlay.scrollTop,
        focusedId: document.activeElement?.id ?? "",
      };
    });
    expect(homeMetrics.visible).toBe(true);
    expect(homeMetrics.overflowX).toBeLessThanOrEqual(2);
    expect(homeMetrics.scrollTop).toBe(0);
    expect(homeMetrics.focusedId).toBe("inp-welcome-hero-idea");
    await page.keyboard.type("做一个写实 F1 赛车游戏");
    expect(await page.locator("#inp-welcome-hero-idea").inputValue()).toBe("做一个写实 F1 赛车游戏");

    await page.close();

    // 2. Workspace scroll-follow & composer keyboard focus stay intact across sanitized live streaming
    await openWorkbenchFixture({ hasProject: true, historyCount: 18 });
    await page.locator("#composer-input").fill("验证滚动与焦点");
    await page.locator("#btn-composer-send").click();
    await page.waitForFunction(() => (window as FixtureWindow).qa.agentRequests.length === 1);

    const streamCheck = await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.emit({ type: "turn_started" }, token);
      const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
      const composer = document.querySelector<HTMLTextAreaElement>("#composer-input")!;
      composer.focus();
      chat.scrollTop = 90;
      const historyNode = chat.querySelector(".proof-line");
      const liveNode = chat.querySelector(".live-stream-card .agent-prose");

      qa.emit({ type: "assistant_delta", text: "First safe delta " }, token);
      qa.emit({ type: "assistant_delta", text: "[赛道](file:///Users/alice/candidate-staging/run-1/work/src/main.ts)" }, token);
      qa.emit({ type: "assistant_delta", text: " ready" }, token);

      const pinnedResult = {
        scrollTop: chat.scrollTop,
        sameHistory: historyNode === chat.querySelector(".proof-line"),
        sameLiveNode: liveNode === chat.querySelector(".live-stream-card .agent-prose"),
        liveText: liveNode?.textContent ?? "",
        focusedId: document.activeElement?.id ?? "",
      };

      // Scroll near bottom -> subsequent stream deltas MUST auto-follow bottom while keeping composer focus!
      chat.scrollTop = chat.scrollHeight - chat.clientHeight - 20;
      qa.emit({ type: "assistant_delta", text: "\nSafe streamed line".repeat(20) }, token);
      const followDistance = chat.scrollHeight - chat.clientHeight - chat.scrollTop;
      const focusedAfterFollow = document.activeElement?.id ?? "";
      return { pinnedResult, followDistance, focusedAfterFollow };
    });

    expect(streamCheck.pinnedResult).toEqual({
      scrollTop: 90,
      sameHistory: true,
      sameLiveNode: true,
      liveText: "First safe delta 赛道 ready",
      focusedId: "composer-input",
    });
    expect(streamCheck.followDistance).toBeLessThan(2);
    expect(streamCheck.focusedAfterFollow).toBe("composer-input");
  });
});
