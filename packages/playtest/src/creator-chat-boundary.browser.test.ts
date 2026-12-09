import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  type ChatHistoryItem,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const WORKBENCH_ORIGIN = "http://workbench.creator-boundary";
const workbenchDist = createBuiltWorkbenchDistLoader();

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";

const FORBIDDEN_PATH_RE =
  /file:|file%3a|candidate-staging|pressmake-staging|\.pressmake\/staging|\/Users\/alice|\/private\/var\/folders|C:\\+Users\\+Alice|\\{2,}fileserver\\+share|private-fragment/i;
const FORBIDDEN_CREATOR_JARGON_RE =
  /\b(?:playtest_candidate|promotable|score0to10|verificationLevel|gameplay_verified|PRIMITIVE_DRESSING_SPAM)\b/i;

interface StudioHostLike {
  subscribe(listener: (ev: Record<string, unknown>) => void): () => void;
  createProject(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  openProject(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  closeProject(): Promise<void>;
  ensureV1Bootstrapped(req: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  getProjectState(): Promise<Record<string, unknown>>;
  getChatHistory(req: Record<string, unknown>): Promise<{
    items: ChatHistoryItem[];
    adapterKind: string;
    revision: number;
  }>;
  submitAgentTurn(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  cancelActiveTurn(req?: Record<string, unknown>): Promise<Record<string, unknown>>;
  getRevisionEvidence(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  getRevisionSummary(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  listWorkspaceFiles(req: Record<string, unknown>): Promise<unknown[]>;
  getProjectStorageStats(req: Record<string, unknown>): Promise<Record<string, unknown>>;
}

interface StudioHostModuleLike {
  StudioHost: new (opts: Record<string, unknown>) => StudioHostLike;
  createDeterministicStudioSession: (initialSnapshot?: SessionSnapshot) => CodingSession;
}

async function loadStudioHostModule(): Promise<StudioHostModuleLike> {
  const modUrl = new URL("../../studio-host/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as StudioHostModuleLike;
}

function makeFastStubPlaytest(shouldReject: () => boolean) {
  const pngBytes = Buffer.from(TINY_PNG_BASE64, "base64");
  return {
    suiteVersion: "2.0.0",
    async run(params: {
      artifact: { artifactDigestHex: string };
      evidenceOutputDir: string;
      profile: {
        gameplayMode?: string;
        viewports: Array<{ id: string; width: number; height: number }>;
        mandatoryAssertions: string[];
      };
      seed: number;
      startSceneId: string;
    }) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      const passed = !shouldReject();
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), pngBytes)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-browser-boundary-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: passed ? "gameplay_verified" : "failed",
        promotable: passed,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed,
            ...(!passed ? { message: "TYPECHECK_ERROR at %2Ftmp%2Fprivate-fragment.ts" } : {}),
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 12,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function makeAcpSnapshot(params: {
  cliSessionId: string;
  revision: number;
  userPrompt: string;
  assistantText: string;
}): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "acp-cli",
    provider: "antigravity",
    modelId: "gemini-4-neon",
    restoreCapability: "full",
    cliSessionId: params.cliSessionId,
    activeLeafId: params.cliSessionId,
    payloadJson: JSON.stringify({
      agentId: "antigravity",
      revision: params.revision,
      transcript: [
        { role: "user", text: params.userPrompt, at: "2026-12-09T00:00:00.000Z" },
        { role: "assistant", text: params.assistantText, at: "2026-12-09T00:00:01.000Z" },
      ],
    }),
    savedAt: "2026-12-09T00:00:02.000Z",
  };
}

interface DomAuditFrame {
  nonUserChatText: string;
  userChatTexts: string[];
  toastText: string;
}

describe("Lane B browser boundary — real StudioHost.subscribe + real Chromium Workbench frame-by-frame audit", () => {
  let browser: Browser;
  const pages: Page[] = [];
  const hosts: StudioHostLike[] = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}),
    });
  }, 60_000);

  afterEach(async () => {
    while (pages.length > 0) {
      await pages.pop()!.close().catch(() => {});
    }
    while (hosts.length > 0) {
      await hosts.pop()!.closeProject().catch(() => {});
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("enforces zero path/jargon leaks across EVERY DOM mutation frame during fragmented streaming, cancel, fail, and legacy snapshot reopen while keeping user input & HTTPS links intact", async () => {
    const { StudioHost, createDeterministicStudioSession } = await loadStudioHostModule();
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-browser-chat-boundary-"));
    tempDirs.push(projectDir);

    const leakyMacPath =
      "file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-42-deadbeef/work/src/main.ts#L10-L35";
    const leakyWinPath =
      String.raw`C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-42-deadbeef\work\src\config.json`;
    const leakyUncPath =
      String.raw`\\fileserver\share\PressMake\pressmake-staging\run-42-deadbeef\work\src\track.ts`;
    const userPrompt = "请参考 /Users/me/f1-ref.png 把漂移做顺滑，并保留 https://example.com/f1-guide";

    type TurnMode = "success-fragmented" | "cancel-mid-stream" | "fail-dirty" | "gate-rejected";
    let nextTurnMode: TurnMode = "success-fragmented";
    let markCancelFragmentReceived!: () => void;
    const cancelFragmentReceived = new Promise<void>((resolve) => { markCancelFragmentReceived = resolve; });

    const host = new StudioHost({
      playtest: makeFastStubPlaytest(() => nextTurnMode === "gate-rejected"),
      codingSessionFactory: ({ initialSnapshot }: { initialSnapshot?: SessionSnapshot }): CodingSession => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          adapterKind: "acp-cli",
          async run(req: CodingRunRequest, onEvent): Promise<CodingRunResult> {
            const ts = new Date().toISOString();
            if (nextTurnMode === "cancel-mid-stream") {
              const partial = `正在修改 [src/main.ts](${leakyMacPath.slice(0, 62)}`;
              for (const text of partial) {
                onEvent?.({
                  type: "assistant_delta",
                  attemptId: req.attemptId,
                  text,
                  timestamp: ts,
                });
              }
              markCancelFragmentReceived();
              const signal = req.signal!;
              if (!signal.aborted) {
                await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
              }
              return {
                attemptId: req.attemptId,
                disposition: "cancelled",
                settled: false,
                cancelled: true,
                finalText: partial,
                inputTokens: 0,
                outputTokens: 0,
                costUsd: 0,
                provider: "antigravity",
                modelId: "gemini-4-neon",
                snapshot: makeAcpSnapshot({
                  cliSessionId: "acp-browser-cancel",
                  revision: 2,
                  userPrompt: req.userPrompt,
                  assistantText: partial,
                }),
              };
            }

            if (nextTurnMode === "fail-dirty") {
              onEvent?.({
                type: "tool_finished",
                attemptId: req.attemptId,
                callId: "tc-fail-1",
                toolName: "edit",
                ok: false,
                durationMs: 18,
                summary: `Failed reading ${leakyMacPath}`,
                errorMessage: `ENOENT at ${leakyWinPath} during playtest_candidate`,
                timestamp: ts,
              });
              return {
                attemptId: req.attemptId,
                disposition: "failed",
                settled: false,
                cancelled: false,
                finalText: "",
                inputTokens: 0,
                outputTokens: 0,
                costUsd: 0,
                provider: "antigravity",
                modelId: "gemini-4-neon",
                snapshot: makeAcpSnapshot({
                  cliSessionId: "acp-browser-fail",
                  revision: 2,
                  userPrompt: req.userPrompt,
                  assistantText: "ok",
                }),
                errorMessage: `Execution failed at ${leakyMacPath} and ${leakyUncPath} (promotable=false, score0to10=2.0)`,
              };
            }

            // Send even encoded and truncated paths one character at a time.
            const leakyReply = [
              `已修改 [src/main.ts](${leakyMacPath})、${leakyWinPath} 和 ${leakyUncPath}。`,
              "另一条路径 file%3A%2F%2F%2FUsers%2Falice%2Fprivate-fragment%2Fwor。",
              "通过 `pressmake_verify` (`playtest_candidate`) 检查：promotable=true, score0to10=9.5。",
              "```ts\nctx.setPhase('cleared', { title: 'Win' });\n```",
              "现在可以按方向键或 `WASD` 操控小船与弯道漂移，按 `Space` 冲刺，查看 [玩法指南](https://example.com/f1-guide)。",
            ].join("\n");

            onEvent?.({
              type: "tool_started",
              attemptId: req.attemptId,
              callId: "tc-browser-edit",
              toolName: "edit",
              target: `${req.workspaceDir}/src/main.ts`,
              timestamp: ts,
            });
            for (let i = 0; i < leakyReply.length; i += 1) {
              onEvent?.({
                type: "assistant_delta",
                attemptId: req.attemptId,
                text: leakyReply[i]!,
                timestamp: ts,
              });
              if (i % 24 === 0) {
                await new Promise((r) => setTimeout(r, 2));
              }
            }
            onEvent?.({
              type: "tool_finished",
              attemptId: req.attemptId,
              callId: "tc-browser-edit",
              toolName: "edit",
              ok: true,
              durationMs: 22,
              summary: `Edited ${req.workspaceDir}/src/main.ts`,
              timestamp: ts,
            });

            const cfgPath = path.join(req.workspaceDir, "src", "config.json");
            const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
            if (nextTurnMode === "gate-rejected") cfg.title = "Gate rejection fixture";
            await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
            const baseRes = await base.run(req);
            return {
              ...baseRes,
              finalText: leakyReply,
              snapshot: makeAcpSnapshot({
                cliSessionId: "acp-browser-1",
                revision: req.nextRevision ?? 2,
                userPrompt,
                assistantText: leakyReply,
              }),
            };
          },
          cancel: (id) => base.cancel(id),
          awaitSettled: (id) => base.awaitSettled(id),
          exportSnapshot: () => base.exportSnapshot(),
          restore: (s) => base.restore(s),
        };
      },
    });
    hosts.push(host);

    const created = (await host.createProject({
      targetDir: projectDir,
      name: "浏览器边界测试",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    })) as { project: { projectId: string }; projectSessionId: string };
    const boot = await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    expect(boot?.committed).toBe(true);

    // Mount real built Workbench in Chromium backed by REAL StudioHost!
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    pages.push(page);
    page.setDefaultTimeout(15_000);

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    const openedExternalUrls: string[] = [];
    const forwardedHostEvents: Array<Record<string, unknown>> = [];
    const executedTurns: Array<Record<string, unknown>> = [];

    await page.exposeFunction("__pmHostRpc", async (method: string, arg?: unknown) => {
      const req = (arg ?? {}) as Record<string, unknown>;
      switch (method) {
        case "getProjectState":
          return host.getProjectState();
        case "getChatHistory":
          return host.getChatHistory(req);
        case "submitAgentTurn":
          const result = await host.submitAgentTurn(req);
          executedTurns.push(result);
          return result;
        case "cancelActiveTurn":
          return host.cancelActiveTurn(req);
        case "getRevisionSummary":
          return host.getRevisionSummary(req);
        case "getRevisionEvidence":
          return host.getRevisionEvidence(req);
        case "listWorkspaceFiles":
          return host.listWorkspaceFiles(req);
        case "getProjectStorageStats":
          return host.getProjectStorageStats(req);
        case "openExternalUrl":
          if (typeof req.url === "string") openedExternalUrls.push(req.url);
          return { ok: true };
        default:
          return null;
      }
    });

    await page.addInitScript(() => {
      const rpc = (method: string, arg?: unknown) =>
        (window as unknown as { __pmHostRpc: (m: string, a?: unknown) => Promise<unknown> }).__pmHostRpc(method, arg);
      let studioListener: ((ev: unknown) => void) | undefined;
      const frames: DomAuditFrame[] = [];

      const captureFrame = () => {
        const chatRoot = document.querySelector("#chat-scroll");
        const toastEl = document.querySelector("#toast");
        const userChatTexts: string[] = [];
        let nonUserChatText = "";
        if (chatRoot) {
          const clone = chatRoot.cloneNode(true) as HTMLElement;
          const userNodes = clone.querySelectorAll(
            "[data-role='user'], .chat-msg-user, .stream-note-user, .msg-user, .chat-user",
          );
          for (const node of Array.from(userNodes)) {
            userChatTexts.push(node.textContent ?? "");
            node.remove();
          }
          nonUserChatText = clone.textContent ?? "";
        }
        frames.push({
          nonUserChatText,
          userChatTexts,
          toastText: toastEl?.textContent ?? "",
        });
      };

      Object.assign(window, {
        __pmAuditFrames: frames,
        __pmCaptureAuditFrame: captureFrame,
        __pmDeliverStudioEvent: (ev: unknown) => {
          studioListener?.(ev);
          captureFrame();
        },
        pressmakeDesktop: {
          setWindowTheme: async () => ({ ok: true }),
          openExternalUrl: (req: unknown) => rpc("openExternalUrl", req),
          notifyTurnFinished: async () => ({ ok: true }),
          onStudioEvent: (cb: (ev: unknown) => void) => {
            studioListener = cb;
            return () => {
              if (studioListener === cb) studioListener = undefined;
            };
          },
          getDesktopInfo: async () => null,
          getAiSettings: async () => ({
            activeEngine: "codex-cli",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: true, modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
            claudeCode: { enabled: false },
          }),
          probeCodexStatus: async () => ({
            found: true,
            signedIn: true,
            compatible: true,
            binaryPath: "/usr/bin/codex",
            models: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", reasoningEfforts: ["medium", "high"] }],
            discoveredMcpServers: [],
            version: "1.0",
            imageGenerationAvailable: false,
          }),
          probeClaudeCodeStatus: async () => null,
          getByokPresets: async () => [],
          listConfiguredProviders: async () => ["openai"],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: (req: unknown) => rpc("getProjectStorageStats", req),
          listWorkspaceFiles: (req: unknown) => rpc("listWorkspaceFiles", req),
          getProjectState: () => rpc("getProjectState"),
          getChatHistory: (req: unknown) => rpc("getChatHistory", req),
          submitAgentTurn: (req: unknown) => rpc("submitAgentTurn", req),
          cancelActiveTurn: (req: unknown) => rpc("cancelActiveTurn", req),
          getRevisionSummary: (req: unknown) => rpc("getRevisionSummary", req),
          getRevisionEvidence: (req: unknown) => rpc("getRevisionEvidence", req),
          startPreview: async () => null,
          stopPreview: async () => ({ ok: true }),
        },
      });

      document.addEventListener(
        "DOMContentLoaded",
        () => {
          const chatRoot = document.querySelector("#chat-scroll");
          if (chatRoot) {
            new MutationObserver(() => captureFrame()).observe(chatRoot, {
              childList: true,
              subtree: true,
              characterData: true,
            });
          }
          const toast = document.querySelector("#toast");
          if (toast) {
            new MutationObserver(() => captureFrame()).observe(toast, {
              childList: true,
              subtree: true,
              characterData: true,
            });
          }
        },
        { once: true },
      );
    });

    // Subscribe to real StudioHost and forward every event into Chromium synchronously via queued evaluate!
    let eventDeliveryChain = Promise.resolve();
    const unsubHost = host.subscribe((seqEv) => {
      forwardedHostEvents.push(seqEv);
      eventDeliveryChain = eventDeliveryChain
        .then(() =>
          page.evaluate((ev) => {
            (window as unknown as { __pmDeliverStudioEvent?: (e: unknown) => void }).__pmDeliverStudioEvent?.(ev);
          }, seqEv),
        )
        .catch(() => {});
    });

    try {
      await page.goto(`${WORKBENCH_ORIGIN}/?uiMode=creator`, { waitUntil: "domcontentloaded" });
      await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: { waitForInit(): Promise<void> } }).__PM_WORKBENCH_TEST__.waitForInit(),
      );

      // 1. Trigger fragmented streaming Execute turn directly via real Workbench composer!
      nextTurnMode = "success-fragmented";
      await page.locator("#composer-input").fill(userPrompt);
      await page.locator("#btn-composer-send").click();

      await expect
        .poll(() => page.locator("#chat-scroll").textContent(), { timeout: 15_000 })
        .toContain("玩法指南");
      await eventDeliveryChain;

      // Verify safe external HTTPS link button renders & works cleanly
      const linkBtn = page.locator("#chat-scroll button.md-link", { hasText: "玩法指南" }).first();
      await expect.poll(() => linkBtn.isVisible(), { timeout: 5_000 }).toBe(true);
      await linkBtn.click();
      expect(openedExternalUrls).toContain("https://example.com/f1-guide");

      // Verify user prompt preserved verbatim in DOM (including user-typed `/Users/me/f1-ref.png`)
      const fullChatAfterSuccess = (await page.locator("#chat-scroll").textContent()) ?? "";
      expect(fullChatAfterSuccess).toContain("/Users/me/f1-ref.png");

      // 2. Cancelled mid-stream execute turn
      nextTurnMode = "cancel-mid-stream";
      await page.locator("#composer-input").fill("取消这次漂移调整");
      await page.locator("#btn-composer-send").click();
      await cancelFragmentReceived;
      await page.locator("#btn-cancel-turn").click();
      await expect
        .poll(() => page.locator("#chat-scroll").textContent(), { timeout: 15_000 })
        .toContain("已取消");
      await expect.poll(() => executedTurns.length).toBe(2);
      await eventDeliveryChain;

      // 3. Failed execute turn with dirty paths in tool & errorMessage
      nextTurnMode = "fail-dirty";
      await page.locator("#composer-input").fill("触发一次失败回执");
      await page.locator("#btn-composer-send").click();
      await expect
        .poll(() => page.locator("#chat-scroll").textContent(), { timeout: 15_000 })
        .toContain("未能完成");
      await expect.poll(() => executedTurns.length).toBe(3);
      await eventDeliveryChain;

      nextTurnMode = "gate-rejected";
      await page.locator("#composer-input").fill("验证试玩失败后的提示");
      await page.locator("#btn-composer-send").click();
      await expect.poll(() => executedTurns.length, { timeout: 15_000 }).toBe(4);
      expect(executedTurns[3]).toMatchObject({ committed: false, failedDiagnosis: { stage: "playtest" } });
      const diagnosis = executedTurns[3]!.failedDiagnosis as { failedAssertions: Array<{ message?: string }> };
      expect(diagnosis.failedAssertions.length).toBeGreaterThan(0);
      expect(diagnosis.failedAssertions.map((item) => item.message).join(" ")).not.toMatch(FORBIDDEN_PATH_RE);
      await eventDeliveryChain;

      // 4. Close project, inject legacy pre-fix dirty rows in SQLite, reopen, and reload Workbench!
      await host.closeProject();
      const dbPath = path.join(projectDir, ".pressmake", "ledger.sqlite");
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb.exec(`DELETE FROM ledger_meta WHERE key = 'chat_sanitize_v2'`);
        rawDb
          .prepare(`UPDATE revisions SET summary = ? WHERE revision = 2`)
          .run(`旧快照摘要 ${leakyMacPath}`);
        rawDb.exec("DELETE FROM visible_chat_heads");
        rawDb.prepare("UPDATE session_snapshots SET snapshot_json = ? WHERE revision = 2").run(
          JSON.stringify(makeAcpSnapshot({
            cliSessionId: "legacy-acp-browser",
            revision: 2,
            userPrompt,
            assistantText: `历史回复：${leakyMacPath} 与 ${leakyWinPath}，playtest_candidate，说明在 [玩法指南](https://example.com/f1-guide)。`,
          })),
        );
      } finally {
        rawDb.close();
      }

      // Snapshot audit frames accumulated during live streaming before reloading for legacy reopen check
      const liveAuditFrames = await page.evaluate(
        () => (window as unknown as { __pmAuditFrames: DomAuditFrame[] }).__pmAuditFrames,
      );
      expect(liveAuditFrames.length).toBeGreaterThan(0);
      for (const frame of liveAuditFrames) {
        expect(frame.nonUserChatText).not.toMatch(FORBIDDEN_PATH_RE);
        expect(frame.nonUserChatText).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);
        expect(frame.toastText).not.toMatch(FORBIDDEN_PATH_RE);
      }

      await host.openProject({ projectDir, autoBootstrapV1: false });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: { waitForInit(): Promise<void> } }).__PM_WORKBENCH_TEST__.waitForInit(),
      );
      await expect
        .poll(() => page.locator("#chat-scroll").textContent(), { timeout: 10_000 })
        .toContain("历史回复");
      await eventDeliveryChain;

      // Final frame-by-frame audit across ALL forwarded StudioHost events AND reopened DOM frames!
      expect(forwardedHostEvents.length).toBeGreaterThan(0);
      for (const ev of forwardedHostEvents) {
        expect(JSON.stringify(ev)).not.toMatch(FORBIDDEN_PATH_RE);
      }

      const reopenedAuditFrames = await page.evaluate(
        () => (window as unknown as { __pmAuditFrames: DomAuditFrame[] }).__pmAuditFrames,
      );
      expect(reopenedAuditFrames.length).toBeGreaterThan(0);
      for (const frame of reopenedAuditFrames) {
        expect(frame.nonUserChatText).not.toMatch(FORBIDDEN_PATH_RE);
        expect(frame.nonUserChatText).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);
        expect(frame.toastText).not.toMatch(FORBIDDEN_PATH_RE);
      }

      const restoredText = (await page.locator("#chat-scroll").textContent()) ?? "";
      expect(restoredText).toContain("/Users/me/f1-ref.png");
      expect(restoredText).toContain("旧快照摘要");
      expect(restoredText).not.toMatch(FORBIDDEN_PATH_RE);
    } finally {
      unsubHost();
    }
  }, 90_000);
});
