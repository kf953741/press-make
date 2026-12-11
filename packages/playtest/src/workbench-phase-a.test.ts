import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG, type TuningParamSpec } from "@pressmake/protocol";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";
const WORKBENCH_ORIGIN = "http://workbench.fixture";
const GAME_ORIGIN = "http://game.fixture";
const SESSION = "fixture-session";
const workbenchDist = createBuiltWorkbenchDistLoader();

type Request = Record<string, unknown>;
type TestTuning = { specs: TuningParamSpec[]; values: Record<string, number | boolean> };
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
  previewRequests: Request[];
  tuning: TestTuning | null;
  rollbackRequests: Request[];
  resolveExternalRequests: Request[];
  imageRequests: Request[];
  savedAiSettings: Request[];
  openedExternalUrls: string[];
  exports: Array<{ format: string; revision: number }>;
  checkpointRequests: Request[];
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
    getState(): { activeTab: string; currentPreview: { revision: number } | null; dirtyKeys: string[]; abState: Request | null };
    getLastProjection(): { phase: string } | null;
    startAbCompare(a: number, b: number): Promise<void>;
    switchAbSide(side: "A" | "B"): Promise<void>;
    setActiveTab(tab: "assets" | "game" | "tuning"): void;
    pickAtNormalized(x: number, y: number): Promise<unknown>;
    getCodeEditorValue(): string;
  };
};

let browser: Browser;
let page: Page;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
});

afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); });

async function openWorkbench(opts: {
  aiReady?: boolean;
  uiMode?: "creator" | "developer";
  godotEnabled?: boolean;
  history?: number;
  hasProject?: boolean;
  revision?: number;
  width?: number;
  height?: number;
  tuning?: TestTuning;
  assets?: boolean;
  imageReady?: boolean;
  creatorSession?: boolean;
  readyCli?: "codex" | "claude";
  chatItems?: Array<{ id: string; role: "user" | "assistant"; text: string }>;
  interruptedTurn?: {
    attemptId: string;
    kind: "create" | "edit";
    status: "cancelled" | "failed" | "rejected";
    baseRevision: number;
    prompt: string;
    startedAt: string;
    finishedAt?: string;
  };
} = {}): Promise<Page> {
  page = await browser.newPage({ viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 } });
  page.setDefaultTimeout(4500);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
        const qaGame = window.qaGame = { tuning: {}, tuneRequests: [], ackTune: true, pendingTune: null };
        window.addEventListener("message", ({ data, ports }) => {
          if (data.type !== "pm:bridge:connect") return;
          const port = ports[0];
          port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
          qaGame.phase = (phase) => port.postMessage({
            type: "pm:bridge:projection", phase, protocolVersion: 1, sceneId: "main", seed: 1, tick: 200,
            ringsPassed: 0, totalRings: 0, score: 0, hull: 1, maxHull: 1, boostCharge: 0,
            objects: [], viewport: { cssWidth: 640, cssHeight: 400, dpr: 1 }
          });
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
            } else if (type === "pm:bridge:tune") {
              qaGame.tuneRequests.push(request.patch);
              qaGame.pendingTune = () => {
                Object.assign(qaGame.tuning, request.patch);
                port.postMessage({ type: "pm:bridge:tuned", reqId, appliedKeys: Object.keys(request.patch), tuning: qaGame.tuning });
              };
              if (qaGame.ackTune) qaGame.pendingTune();
            } else if (type === "pm:bridge:patch_object") {
              port.postMessage({ type: "pm:bridge:object_patched", reqId, ok: true, objectId,
                appliedKeys: Object.keys(request.patch), rejectedKeys: [], props: request.patch,
                appliedRevision: request.documentRevision, applyPolicy: request.applyPolicy,
                ack: { ok: true, entityId: objectId, operationId: request.operationId,
                  appliedRevision: request.documentRevision, appliedProps: request.patch, applyPolicy: request.applyPolicy } });
            }
          };
        });
      </script>` });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    return workbenchDist.fulfillRoute(route, url.pathname);
  });
  await page.addInitScript(({ opts, gameOrigin, session, png }) => {
    let emitToApp: ((ev: unknown) => void) | undefined;
    let seq = 0;
    const qa: FixtureState = {
      aiReady: opts.aiReady ?? false,
      hasProject: opts.hasProject ?? true,
      busy: false, syncPending: false, hasGlb: false,
      revision: opts.revision ?? 1, casVersion: opts.revision ?? 1,
      engine: "phaser-2d", rejectBeforeStart: false,
      agentRequests: [], planRequests: [], previewRequests: [], rollbackRequests: [], resolveExternalRequests: [], imageRequests: [], savedAiSettings: [], openedExternalUrls: [], exports: [],
      checkpointRequests: [],
      tuning: opts.tuning ?? null,
      emit(event, turnToken) {
        emitToApp?.({ seq: ++seq, projectId: "fixture-project", projectSessionId: session, event, turnToken });
      },
    };
    const now = () => new Date().toISOString();
    let nextRevision = opts.revision ?? 1;
    const cliStatus = (ready: boolean) => ready ? {
      found: true, signedIn: true, compatible: true, binaryPath: "/usr/bin/fixture",
      models: [{
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        reasoningEfforts: ["medium", "high"],
        serviceTiers: [
          { id: "priority", name: "Fast", description: "2x speed" },
          { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
        ],
      }],
      discoveredMcpServers: [], version: "1.0", imageGenerationAvailable: false,
    } : null;
    const makeSnapshot = () => ({
      projectSessionId: session,
      project: { projectId: "fixture-project", name: "Fixture", engineId: qa.engine, skeletonId: "sunlit-cove" },
      workspaceDir: "/fixture",
      pointers: { previewRev: qa.revision, casVersion: qa.casVersion, updatedAt: now() },
      syncState: { syncedCasVersion: qa.casVersion, pendingSyncSourceRev: qa.syncPending ? "1".repeat(64) : null },
      bootstrapState: "ready", config: qa.tuning ? { schemaVersion: 1, ...qa.tuning } : null,
      assetsManifest: opts.assets ? { schemaVersion: 1, slots: [
        { slotId: "title-poster", label: "Poster", kind: "poster", adoptedPath: "assets/poster.png" },
        { slotId: "hero-boat", label: "Boat", kind: "sprite", adoptedPath: "assets/boat.png" },
      ] } : null,
      constraints: null, preview: null,
      revisions: Array.from({ length: nextRevision = Math.max(nextRevision, qa.revision) }, (_, i) => ({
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
    let creatorDirty = true;
    const makeCreatorSnapshot = () => ({
      projectId: "fixture-project", projectSessionId: session, projectSessionEpoch: creatorDirty ? 3 : 4,
      documentRevision: creatorDirty ? 2 : 0, activeRuntimeRevision: 0, lastStageAckRevision: 0,
      dirty: creatorDirty, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0, lastCheckpointId: null,
      documentView: { schemaVersion: 1, projectId: "fixture-project", engineId: qa.engine,
        documentRevision: creatorDirty ? 2 : 0, specs: qa.tuning?.specs ?? [], values: qa.tuning?.values ?? {},
        entities: [{ entityId: "boat", sceneId: "main", label: "Boat", kind: "player", tuningKeys: [], assetSlotId: null,
          editableProps: [{ key: "scale", label: "Scale", type: "number", group: "transform", min: 0.5, max: 3, step: 0.1, applyPolicy: "live" }], props: { scale: 1.5 } }], assetSlots: [] },
      ...(creatorDirty ? { entityPatchOverlay: { boat: { scale: 1.5 } } } : {}),
    });
    let currentAiSettings: Record<string, unknown> = {
      activeEngine: "codex-cli",
      byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
      codex: { enabled: qa.aiReady, modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
    };
    Object.assign(window, {
      qa,
      pressmakeDesktop: {
        ...(opts.creatorSession ? {
          getCreatorSessionState: async () => makeCreatorSnapshot(),
          dispatchEditCommand: async ({ command }: { command: { operationId: string; patch: Request } }) => ({
            result: { status: "accepted", operationId: command.operationId, normalizedPatch: command.patch,
              documentRevision: 2, requiresBuild: false, impactScope: "object_prop", applyPolicy: "live" }, snapshot: makeCreatorSnapshot(),
          }),
          ackStageRevision: async (request: Request) => ({ accepted: true, ack: request, snapshot: makeCreatorSnapshot() }),
          createCreatorCheckpoint: async (request: Request) => {
            qa.checkpointRequests.push(request);
            if (request.promoteToRevision) { qa.revision++; qa.casVersion++; creatorDirty = false; }
            return { ok: true, checkpointId: "creator-checkpoint", documentRevision: 2,
              committedRevision: request.promoteToRevision ? qa.revision : null, persistedMs: 1, snapshot: makeCreatorSnapshot() };
          },
        } : {}),
        setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
        openExternalUrl: async ({ url }: { url: string }) => { qa.openedExternalUrls.push(url); return { ok: true }; },
        notifyTurnFinished: async () => ({ ok: true }),
        onStudioEvent(cb: typeof emitToApp) { emitToApp = cb; },
        getDesktopInfo: async () => null,
        getAiSettings: async () => ({
          ...currentAiSettings,
          codex: {
            ...(currentAiSettings.codex as Record<string, unknown>),
            enabled: qa.aiReady,
          },
        }),
        saveAiSettings: async (next: Record<string, unknown>) => {
          currentAiSettings = next;
          qa.savedAiSettings.push(next);
          return next;
        },
        listConfiguredProviders: async () => opts.imageReady ? ["openai"] : [],
        getByokPresets: async () => [],
        listEngineCatalog: async () => [],
        listManagedProjects: async () => qa.hasProject ? [{
          projectId: "fixture-project",
          name: "Fixture",
          engineId: qa.engine,
          skeletonId: "sunlit-cove",
          workspaceDir: "/fixture",
          updatedAt: now(),
          previewRev: qa.revision,
          revisionCount: qa.revision,
          diskBytes: 0,
          isExternal: false,
          missing: false,
          coverDataUrl: null,
        }] : [],
        getProjectStorageStats: async () => null,
        probeCodexStatus: async () => cliStatus(opts.readyCli === "codex"),
        probeClaudeCodeStatus: async () => cliStatus(opts.readyCli === "claude"),
        getProjectState: async () => qa.hasProject ? makeSnapshot() : null,
        getChatHistory: async () => ({
          revision: qa.revision,
          items: opts.chatItems
            ? opts.chatItems.map((item) => ({ ...item, timestamp: now(), adapterKind: "mock" }))
            : Array.from({ length: opts.history ?? 0 }, (_, i) => ({
                id: String(i), role: "assistant", text: `Message ${i} - ${"Earlier context. ".repeat(35)}`,
                timestamp: now(), adapterKind: "mock",
              })),
          ...(opts.interruptedTurn ? { interruptedTurn: opts.interruptedTurn } : {}),
        }),
        startPreview: async (req: Request) => {
          qa.previewRequests.push(req);
          return {
            projectSessionId: session, baseUrl: gameOrigin + "/", origin: gameOrigin,
            bridgeNonce: "test-nonce", revision: req.revision ?? qa.revision, seed: 1, sceneId: "main",
          };
        },
        getRevisionSummary: async () => ({ configValues: qa.tuning?.values ?? {} }),
        captureStageFrame: async () => ({ dataUrl: null }),
        listWorkspaceFiles: async () => [
          { path: "src/main.ts", kind: "code", bytes: 32, editable: true },
          ...(qa.hasGlb ? [{ path: "assets/test.GLB", kind: "model3d", bytes: 100, editable: false }] : []),
        ],
        readWorkspaceFile: async () => ({ path: "src/main.ts", content: "// external edit", sha256Hex: "f".repeat(64), kind: "code" }),
        readWorkspaceMediaAsset: async () => ({ kind: "image", dataUrl: png, bytes: 64, width: 1, height: 1 }),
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
        submitRollback: async (req: Request) => {
          qa.rollbackRequests.push(req);
          qa.revision = Number(req.targetRevision);
          qa.casVersion++;
          return { committed: true, revision: { revision: qa.revision } };
        },
        resolveExternalWorkspaceChanges: async (req: Request) => {
          qa.resolveExternalRequests.push(req);
          if (req.mode === "adopt") {
            qa.revision++;
            qa.casVersion++;
            return { ok: true, mode: "adopt", revision: qa.revision, snapshot: makeSnapshot() };
          }
          return { ok: true, mode: "restore", backupDir: "/fixture/.pressmake/restore-1/backup", snapshot: makeSnapshot() };
        },
        generateAndAdoptAsset: async (req: Request) => {
          qa.imageRequests.push(req);
          if (req.previewOnly) {
            return { committed: false, candidateId: "fixture-candidate", previewDataUrl: png };
          }
          qa.revision++;
          qa.casVersion++;
          return { committed: true, revision: { revision: qa.revision } };
        },
        pickExportZipPath: async () => ({ canceled: false, path: "/test.zip" }),
        pickExportHtmlPath: async () => ({ canceled: false, path: "/test.html" }),
        exportRevisionZip: async (req: { revision: number }) => exportResult("web", req),
        exportSourceZip: async (req: { revision: number }) => exportResult("source", req),
        exportSingleFileHtml: async (req: { revision: number; playableAdMode: string }) => exportResult(req.playableAdMode, req),
      },
    });
  }, { opts, gameOrigin: GAME_ORIGIN, session: SESSION, png: `data:image/png;base64,${PNG}` });
  await page.addInitScript(({ godotEnabled }) => {
    if (godotEnabled) localStorage.setItem("pressmake.plugin.godot-4", "1");
    else localStorage.removeItem("pressmake.plugin.godot-4");
  }, { godotEnabled: Boolean(opts.godotEnabled) });
  const targetUrl = opts.uiMode ? `${WORKBENCH_ORIGIN}/?uiMode=${opts.uiMode}` : WORKBENCH_ORIGIN;
  await page.goto(targetUrl);
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());
  return page;
}

async function send(text: string): Promise<void> {
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
}

it("saves object-only drafts from the inspector through complete-document promotion with a cancellable turn token", async () => {
  await openWorkbench({ creatorSession: true, uiMode: "developer" });
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
  const inspector = page.locator("#stage-object-inspector");
  await inspector.getByRole("button", { name: "保存为正式版本" }).click();
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.checkpointRequests.length)).toBe(1);
  const request = await page.evaluate(() => (window as FixtureWindow).qa.checkpointRequests[0]);
  expect(request).toMatchObject({ projectId: "fixture-project", projectSessionId: SESSION, promoteToRevision: true });
  expect(request?.turnToken).toMatch(/^tune-/);
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.revision)).toBe(2);
  await expect.poll(() => page.locator("#toast").textContent()).toContain("已保存完整正式版本");
});

it("keeps composer text, image and object selection through blocked sends until the host starts the turn", async () => {
  await openWorkbench({ uiMode: "developer" });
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

it("resolves external workspace edits in one click and automatically resumes the paused AI turn", async () => {
  await openWorkbench({ aiReady: true });
  await page.locator("#composer-input").fill("优化画圈处的视觉细节");
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));

  const conflict = { reason: "changed", changedFiles: ["scripts/main.gd"], changedFileCount: 1 };
  await page.evaluate((c) => {
    const qa = (window as FixtureWindow).qa;
    qa.emit({ type: "turn_failed", code: "MANUAL_EDIT_CONFLICT", workspaceConflict: c });
    qa.complete?.({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT", workspaceConflict: c });
  }, conflict);

  const adoptBtn = page.getByRole("button", { name: "保留外部修改并继续" });
  await expect.poll(() => adoptBtn.isVisible()).toBe(true);
  await expect.poll(() => page.getByRole("button", { name: "恢复上次版本并继续" }).isVisible()).toBe(true);

  await adoptBtn.click();
  await page.waitForFunction(() => (window as FixtureWindow).qa.agentRequests.length === 2);
  const { resolveReqs, agentReqs } = await page.evaluate(() => ({
    resolveReqs: (window as FixtureWindow).qa.resolveExternalRequests,
    agentReqs: (window as FixtureWindow).qa.agentRequests,
  }));
  expect(resolveReqs).toHaveLength(1);
  expect(resolveReqs[0]).toMatchObject({ mode: "adopt", expectedCasVersion: 1 });
  expect(agentReqs[1]).toMatchObject({
    prompt: "优化画圈处的视觉细节",
    expectedRevision: 2,
    expectedCasVersion: 2,
  });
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
  await expect.poll(() => pill.isVisible()).toBe(true);
  await pill.click();
  expect(await pill.getAttribute("aria-selected")).toBe("true");
  await expect.poll(() => page.locator("#studio3d-shell").isVisible()).toBe(true);
  await page.evaluate(() => { (window as FixtureWindow).qa.hasGlb = false; });
  await scan();
  await expect.poll(() => pill.isVisible()).toBe(false);
  expect(await page.locator('[data-assets-cat="visual"]').getAttribute("aria-selected")).toBe("true");
  for (const engine of ["three-3d", "godot-4"] as const) {
    await page.evaluate((engine) => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
      qa.engine = engine;
      return app.syncFromHost();
    }, engine);
    expect(await pill.isVisible()).toBe(true);
    if (engine === "godot-4") await pill.click();
    expect(await page.locator("#studio3d-shell").isVisible()).toBe(true);
  }
});

it("keeps the Plan A Home lobby top visible at 960×620 and centered with 4 columns at taller sizes", async () => {
  await openWorkbench({ hasProject: false, width: 960, height: 620 });
  const measure = () => page.locator("#welcome-overlay").evaluate((overlay) => {
    overlay.scrollTop = 0;
    const port = overlay.getBoundingClientRect();
    const lobby = overlay.querySelector(".pm-lobby")!.getBoundingClientRect();
    const hero = overlay.querySelector(".pm-hero")!.getBoundingClientRect();
    const grid = overlay.querySelector("#welcome-quick-templates")!;
    const cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
    return {
      surface: document.getElementById("appWindow")?.getAttribute("data-surface"),
      heroTopGap: hero.top - port.top,
      lobbyLeftGap: lobby.left - port.left,
      lobbyRightGap: port.right - lobby.right,
      lobbyWidth: lobby.width,
      overflowX: overlay.scrollWidth - overlay.clientWidth,
      scrollTop: overlay.scrollTop,
      cols,
    };
  });
  const short = await measure();
  expect(short.surface).toBe("home");
  expect(short.scrollTop).toBe(0);
  expect(short.heroTopGap).toBeGreaterThanOrEqual(0);
  expect(short.overflowX).toBeLessThanOrEqual(1);
  expect(short.cols).toBe(2);
  await page.setViewportSize({ width: 1440, height: 1100 });
  const tall = await measure();
  expect(tall.cols).toBe(4);
  expect(tall.lobbyWidth).toBeLessThanOrEqual(1060);
  expect(Math.abs(tall.lobbyLeftGap - tall.lobbyRightGap)).toBeLessThanOrEqual(2);
  expect(tall.overflowX).toBeLessThanOrEqual(1);
});

it("exports the same revision in all four formats on each A/B side", async () => {
  await openWorkbench({ revision: 2, uiMode: "developer" });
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
      if (suffix === "mraid-html") {
        expect(await formatButton.isVisible()).toBe(false);
        await page.locator("#export-advanced-details summary").click();
      }
      await formatButton.click();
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

type FixtureGameWindow = typeof window & {
  qaGame: {
    phase(value: "playing" | "menu" | "failed"): void;
    ackTune: boolean;
    pendingTune: (() => void) | null;
    tuneRequests: Request[];
    tuning: Record<string, number>;
  };
};

const tuning: TestTuning = {
  specs: [
    { key: "gravity", label: "重力加速度", type: "number", category: "difficulty", min: 100, max: 1000, step: 25, defaultValue: 500 },
    { key: "runSpeed", label: "屋檐奔跑速度", type: "number", category: "feel", min: 100, max: 300, step: 5, defaultValue: 160 },
    { key: "jumpVelocity", label: "起跳初速度", type: "number", category: "feel", min: 200, max: 500, step: 10, defaultValue: 300 },
  ],
  values: { runSpeed: 160, jumpVelocity: 300, gravity: 500 },
};

function gameFrame() {
  return page.frames().find((frame) => frame.url().startsWith(GAME_ORIGIN))!;
}

async function setGamePhase(phase: "playing" | "menu" | "failed"): Promise<void> {
  await gameFrame().evaluate((next) => (window as FixtureGameWindow).qaGame.phase(next), phase);
  await page.waitForFunction((expected) => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getLastProjection()?.phase === expected, phase);
}

async function completeAiEdit(): Promise<void> {
  await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    qa.revision++;
    qa.casVersion++;
    qa.complete!({ committed: true, revision: { revision: qa.revision, summary: "Updated gameplay" } });
  });
}

describe("Phase B — Quiet Workbench and creator flow", () => {
  it("keeps secondary stage tools in More and surfaces live errors and warnings in both themes", async () => {
    await openWorkbench({ uiMode: "developer" });
    const more = page.locator("#btn-stage-more");
    const popover = page.locator("#stage-more-popover");
    const secondary = ["btn-more-annotate", "btn-capture-cover", "btn-record-clip", "btn-console-toggle", "btn-diagnostics-toggle", "btn-rail-ai-settings"];
    const visibleDevToolbar = page.locator(".stage-icons > button:visible");
    const visibleStageHud = page.locator("#stage-floating-hud .stage-hud-actions > button:visible");
    expect(await visibleDevToolbar.evaluateAll((buttons) => buttons.map((button) => button.id))).toEqual([
      "btn-stage-title", "btn-ab-toggle", "bridgeIcon",
    ]);
    expect(await visibleStageHud.evaluateAll((buttons) => buttons.map((button) => button.id))).toEqual([
      "btn-stage-point-edit", "btn-stage-restart", "btn-aspect-toggle", "btn-stage-fullscreen", "btn-stage-more",
    ]);
    expect(await page.locator("#btn-pick-mode").isVisible()).toBe(true);
    expect(await page.locator("#btn-lan-preview").isVisible()).toBe(true);
    expect(await popover.isVisible()).toBe(false);
    await gameFrame().evaluate(() => {
      parent.postMessage({ type: "pm:preview:console", level: "error", message: "Game fixture error" }, "*");
      parent.postMessage({ type: "pm:preview:console", level: "warn", message: "Game fixture warning" }, "*");
    });
    await expect.poll(() => more.getAttribute("aria-label")).toContain("1 条运行错误，1 条警告");
    expect(await page.locator("#stage-more-err-badge").isVisible()).toBe(true);
    expect(await page.locator("#stage-more-warn-badge").isVisible()).toBe(true);
    await more.click();
    expect(await more.getAttribute("aria-expanded")).toBe("true");
    expect(await popover.locator("button").evaluateAll((buttons) => buttons.map((button) => button.id)))
      .toEqual(secondary);
    // Flush Chromium's cross-origin iframe hit-test regions after showing the overlay.
    await page.screenshot();
    await page.locator("#btn-console-toggle").click();
    expect(await popover.isVisible()).toBe(false);
    await expect.poll(() => page.locator("#stage-console-drawer").textContent()).toContain("Game fixture error");

    await more.click();
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="diagnostics"]').click();
    await page.locator("#btn-theme-toggle").click();
    await expect.poll(() => page.locator("#appWindow").getAttribute("data-theme")).toBe("light");
    await page.locator("#btn-close-ai-modal").click();
    await more.click();
    expect(await popover.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await popover.isVisible()).toBe(false);
    expect(await more.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the full template gallery from Plan A Home with a single primary CTA and filters cleanly", async () => {
    await openWorkbench({ hasProject: false, godotEnabled: true });
    expect(await page.locator("#welcome-quick-templates .welcome-quick-card").count()).toBe(4);
    expect(await page.locator("#btn-welcome-hero-create").isVisible()).toBe(true);
    expect(await page.locator("#btn-welcome-new").count()).toBe(0);
    expect(await page.locator("#welcome-quick-templates .pm-arcade-blank-card").count()).toBe(0);
    expect(await page.locator("#btn-welcome-start").getAttribute("class")).toContain("pm-more-link");
    await page.locator("#btn-welcome-start").click();
    const modal = page.locator("#new-project-modal");
    const cards = modal.locator("[data-skeleton-id]");
    const totalTemplates = CANONICAL_TEMPLATE_CATALOG.length;
    const phaserCount = CANONICAL_TEMPLATE_CATALOG.filter((t) => t.engineId === "phaser-2d").length;
    const threeCount = CANONICAL_TEMPLATE_CATALOG.filter((t) => t.engineId === "three-3d").length;
    await expect.poll(() => cards.count()).toBe(totalTemplates);
    expect(await modal.locator('[data-template-engine="all"]').textContent()).toBe(`全部 (${totalTemplates})`);
    expect(await modal.locator('[data-template-engine="all"]').getAttribute("aria-pressed")).toBe("true");
    expect(await cards.locator("text=Phaser 2D").count()).toBe(phaserCount);
    expect(await cards.locator("text=Three.js 3D").count()).toBe(threeCount);
    expect(await modal.locator('[data-skeleton-id="harbor-post-pilot"]').count()).toBe(0);
    expect(await modal.locator('[data-skeleton-id="reedlight-post"]').count()).toBe(1);
    expect(await modal.locator('[data-skeleton-id="lantern-hopper"]').textContent()).toContain("本机 Godot 4.3+");
    expect(await modal.locator('[data-skeleton-id="forward-plus-3d"]').textContent()).toContain("本机 Godot 4.7+");
    expect(await modal.locator('[data-starter-mode="blank"]').textContent()).not.toContain("推荐");

    await modal.locator('[data-template-engine="three-3d"]').click();
    expect(await cards.count()).toBe(threeCount);
    await modal.locator('[data-template-engine="all"]').click();
    expect(await cards.count()).toBe(totalTemplates);
    await modal.locator('[data-skeleton-id="lantern-hopper"]').click();
    expect(await modal.locator("#inp-new-proj-name").inputValue()).toBe("Lantern Hopper");
  });

  it.each([
    [undefined, "pi-byok"],
    ["codex", "codex-cli"],
    ["claude", "claude-code"],
  ] as const)("selects the useful Agent setup for a %s CLI and keeps the chat draft", async (readyCli, engine) => {
    await openWorkbench(readyCli ? { readyCli } : {});
    const composer = page.locator("#composer-input");
    await composer.fill("以后继续改这个游戏");
    await page.locator("#btn-composer-ai").click();
    const settings = page.locator("#ai-settings-modal");
    await settings.waitFor();
    await expect.poll(() => settings.locator(".agent-engine-tab.active").getAttribute("data-agent-engine")).toBe(engine);
    expect(await settings.locator("#codex-mcp-box").getAttribute("open")).toBeNull();
    expect(await settings.locator("#claude-advanced-details").getAttribute("open")).toBeNull();
    await settings.locator('[data-settings-tab="providers"]').click();
    expect(await settings.locator("[data-cap-filter]").allTextContents()).toEqual(["全部", "3D", "语言", "图片", "音频"]);
    expect(await settings.locator("#provider-defaults-rows").textContent()).toContain("3D 模型");
    await settings.locator("#btn-close-ai-modal").click();
    expect(await composer.inputValue()).toBe("以后继续改这个游戏");
  });

  it("applies non-boating natural language only after the preview bridge confirms it", async () => {
    await openWorkbench({ tuning });
    const game = gameFrame();
    await game.evaluate(() => { (window as FixtureGameWindow).qaGame.ackTune = false; });
    const composer = page.locator("#composer-input");
    const prompt = "跑快一点，同时把重力调到 400";
    await composer.fill(prompt);
    await page.locator("#btn-composer-send").click();
    await game.waitForFunction(() => (window as FixtureGameWindow).qaGame.tuneRequests.length === 1);
    expect(await composer.inputValue()).toBe(prompt);
    expect(await page.locator("#quick-runSpeed").inputValue()).toBe("160");
    expect(await page.locator("#chat-scroll").textContent()).not.toContain("已即时热调");
    await game.evaluate(() => (window as FixtureGameWindow).qaGame.pendingTune!());
    await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("重力加速度 → 400");
    expect(await page.locator("#quick-runSpeed").inputValue()).toBe("190");
    expect(await composer.inputValue()).toBe("");
    expect(await game.evaluate(() => (window as FixtureGameWindow).qaGame.tuning)).toEqual({ runSpeed: 190, gravity: 400 });

    const missingAck = "跳得更高";
    await composer.fill(missingAck);
    await page.locator("#btn-composer-send").click();
    await expect.poll(() => page.locator("#toast").textContent(), { timeout: 3500 }).toContain("舞台未确认这次调参");
    expect(await composer.inputValue()).toBe(missingAck);
    expect(await page.locator("#quick-jumpVelocity").inputValue()).toBe("300");
  });

  it("jumps from the selected object to its tuning rows and visual slot", async () => {
    await openWorkbench({ tuning, assets: true });
    const pick = () => page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
    await pick();
    await page.locator("#btn-sel-tune").click();
    expect(await page.locator("#view-tuning").isVisible()).toBe(true);
    expect(await page.locator('[data-tuning-row="runSpeed"]').getAttribute("class")).toContain("creator-target-focus");
    expect(await page.locator('[data-tuning-row="gravity"]').getAttribute("class")).not.toContain("creator-target-focus");

    await page.locator('[data-tab="assets"]').click();
    await page.locator('[data-assets-cat="audio"]').click();
    await page.locator('[data-tab="game"]').click();
    await pick();
    await page.locator("#btn-sel-asset").click();
    const slot = page.locator('[data-asset-slot-id="hero-boat"]');
    await expect.poll(() => slot.getAttribute("class")).toContain("creator-target-focus");
    expect(await slot.isVisible()).toBe(true);
    expect(await page.locator('[data-assets-cat="visual"]').getAttribute("aria-selected")).toBe("true");
    await page.locator("#btn-jump-creator-rules").click();
    expect(await page.locator("#guardrails-section").isVisible()).toBe(true);
    await page.locator("#btn-jump-art-bible").click();
    expect(await page.locator("#assets-art-bible-section").isVisible()).toBe(true);
  });

  it("keeps a generated slot image in the gallery until the creator adopts that candidate", async () => {
    await openWorkbench({ assets: true, imageReady: true });
    await page.locator('[data-tab="assets"]').click();
    const slot = page.locator('[data-asset-slot-id="hero-boat"]');
    // Flush the old game iframe's hit-test region after switching to the assets view.
    await page.screenshot();
    await slot.locator("[data-gen-slot-id]").click();
    await slot.getByRole("textbox", { name: "描述候选贴图" }).fill("画一艘水彩帆船");
    await slot.getByRole("button", { name: "生成候选贴图" }).click();
    const candidate = slot.locator(".slot-candidate");
    await candidate.waitFor();
    expect(await candidate.locator("img").getAttribute("src")).toBe("data:image/png;base64," + PNG);
    expect(await page.locator("#view-assets").isVisible()).toBe(true);
    expect(await page.evaluate(() => (window as FixtureWindow).qa.revision)).toBe(1);
    await candidate.getByRole("button", { name: "采用此图" }).click();
    await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
    const imageRequests = await page.evaluate(() => (window as FixtureWindow).qa.imageRequests);
    expect(imageRequests).toHaveLength(2);
    expect(imageRequests[0]).toMatchObject({ previewOnly: true, prompt: "画一艘水彩帆船", slotId: "hero-boat" });
    expect(imageRequests[1]).toMatchObject({ previewCandidateId: "fixture-candidate", expectedRevision: 1, slotId: "hero-boat" });
    expect(imageRequests[1]).not.toHaveProperty("prompt");
    expect(await page.locator("#view-game").isVisible()).toBe(true);
  });

  it.each(["play", "compare", "undo"] as const)("leaves a live run mounted until the creator chooses %s", async (choice) => {
    await openWorkbench({ aiReady: true, tuning });
    await setGamePhase("playing");
    const slider = page.locator("#quick-runSpeed");
    await slider.fill("200");
    await send("让游戏更有节奏感");
    await completeAiEdit();
    const actions = page.locator('.ai-revision-actions[data-revision="2"]');
    await expect.poll(() => actions.getByRole("button", { name: "试玩 v2" }).isEnabled()).toBe(true);
    expect(await actions.locator("button").allTextContents()).toEqual(["试玩 v2", "同起点对比", "撤回"]);
    expect(await page.evaluate(() => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
      return { requestCount: qa.previewRequests.length, revision: app.getState().currentPreview?.revision, phase: app.getLastProjection()?.phase };
    })).toEqual({ requestCount: 1, revision: 1, phase: "playing" });
    expect(await slider.inputValue()).toBe("200");
    expect(await page.locator("#chat-scroll").textContent()).toContain("已保留滑条草稿");

    if (choice === "play") {
      await actions.getByRole("button", { name: "试玩 v2" }).click();
      await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
      await gameFrame().waitForFunction(() => (window as FixtureGameWindow).qaGame.tuning.runSpeed === 200);
    } else if (choice === "compare") {
      await actions.getByRole("button", { name: "同起点对比" }).click();
      await page.waitForFunction(() => {
        const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
        return qa.previewRequests.length === 2 && app.getState().abState?.active === true;
      });
      await page.locator("#btn-ab-b").click();
      await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
      const requests = await page.evaluate(() => (window as FixtureWindow).qa.previewRequests.slice(1));
      expect(requests).toMatchObject([{ revision: 1, seed: 1, sceneId: "main" }, { revision: 2, seed: 1, sceneId: "main" }]);
    } else {
      await actions.getByRole("button", { name: "撤回" }).click();
      await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.rollbackRequests)).toMatchObject([
        { targetRevision: 1, expectedRevision: 2 },
      ]);
    }
  });

  it("automounts on the game menu and restores compatible drafts over the new baseline", async () => {
    await openWorkbench({ aiReady: true, tuning });
    await setGamePhase("menu");
    await page.locator("#quick-runSpeed").fill("210");
    await page.locator("#quick-jumpVelocity").fill("350");
    await send("保留动作，更新画面");
    await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      qa.tuning = {
        specs: qa.tuning!.specs.filter((spec) => spec.key !== "jumpVelocity"),
        values: { runSpeed: 175, gravity: 550 },
      };
    });
    await completeAiEdit();
    await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
    await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("起跳初速度 350");
    expect(await page.locator("#quick-runSpeed").inputValue()).toBe("210");
    expect(await page.locator("#quick-gravity").inputValue()).toBe("550");
    await gameFrame().waitForFunction(() => (window as FixtureGameWindow).qaGame.tuning.runSpeed === 210);
    await page.locator(".ai-revision-actions").getByRole("button", { name: "撤回" }).click();
    await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.rollbackRequests.length)).toBe(1);
  });

  it("returns to Welcome home and game title screen in one click and surfaces inline adopt errors", async () => {
    await openWorkbench({ assets: true, imageReady: true, uiMode: "developer" });
    // 1. One-click return to Press Make Home lobby & resume same session via recent project card
    await page.locator("#btn-rail-home").click();
    await expect.poll(() => page.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    await expect.poll(() => page.locator("#welcome-overlay").isVisible()).toBe(true);
    expect(await page.locator("#btn-welcome-resume").count()).toBe(0);
    // Flush the game iframe's OOPIF hit-test surface after covering it with the welcome overlay.
    await page.screenshot();
    const recentCard = page.locator('#welcome-recents-list .pm-recent-card[data-project-id="fixture-project"]');
    await recentCard.waitFor({ state: "visible" });
    await recentCard.click();
    await expect.poll(() => page.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await expect.poll(() => page.locator("#welcome-overlay").isVisible()).toBe(false);

    // 2. One-click return to the game's own start/title screen via #btn-stage-title
    const previewsBefore = await page.evaluate(() => (window as FixtureWindow).qa.previewRequests.length);
    await page.locator("#btn-stage-title").click();
    await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.previewRequests.length)).toBe(previewsBefore + 1);

    // 3. Inline Chinese error alert when adopting a slot candidate fails
    await page.locator('[data-tab="assets"]').click();
    await page.screenshot();
    const slot = page.locator('[data-asset-slot-id="hero-boat"]');
    await slot.locator("[data-gen-slot-id]").click();
    expect(await slot.locator(".slot-gen-context-hint").textContent()).toContain("自动附带当前游戏");
    await slot.getByRole("textbox", { name: "描述候选贴图" }).fill("测试贴图");
    await slot.getByRole("button", { name: "生成候选贴图" }).click();
    const candidate = slot.locator(".slot-candidate");
    await candidate.waitFor();
    await page.evaluate(() => {
      const desktop = (window as unknown as { pressmakeDesktop: { generateAndAdoptAsset: (req: unknown) => Promise<unknown> } }).pressmakeDesktop;
      const orig = desktop.generateAndAdoptAsset;
      desktop.generateAndAdoptAsset = async (req: unknown) => {
        if (req && typeof req === "object" && "previewCandidateId" in req) {
          return {
            committed: false,
            errorCode: "ASSET_ADOPTION_REJECTED",
            errorMessage: 'Decoded candidate aspect ratio (1672x941=1.777) deviates from slot "hero-boat" (1.000) by 77.7% > 15.0%',
            candidateId: "fixture-candidate",
            idempotencyKey: "k",
          };
        }
        return orig(req);
      };
    });
    await candidate.getByRole("button", { name: "采用此图" }).click();
    await expect.poll(() => slot.locator(".slot-candidate-error").textContent()).toContain("宽高比例");
  });

  it("auto-scrolls the live timeline body to the latest step without snapping back on timer ticks or manual scroll-up", async () => {
    await openWorkbench({ aiReady: true });
    await send("Build a tiny glade garden");
    const state1 = await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.emit({ type: "turn_started" }, token);
      for (let i = 1; i <= 16; i++) {
        qa.emit({ type: "tool_started", callId: `c-${i}`, toolName: "commandExecution", target: `step-${i}` }, token);
        qa.emit({
          type: "tool_finished",
          callId: `c-${i}`,
          toolName: "commandExecution",
          ok: true,
          durationMs: 25 + i,
          summary: `Completed step ${i}`,
        }, token);
      }
      qa.emit({ type: "tool_started", callId: "c-17", toolName: "pressmake_playtest_candidate", target: "desktop+mobile" }, token);
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      (window as unknown as { __liveTimelineBody?: HTMLElement }).__liveTimelineBody = body;
      return {
        overflow: body.scrollHeight > body.clientHeight,
        distanceToBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
        scrollTop: body.scrollTop,
        timer: document.querySelector(".live-stream-card .timeline-head-right span")?.textContent ?? "",
        headline: document.querySelector(".live-stream-card .timeline-headline")?.textContent ?? "",
      };
    });

    expect(state1.overflow).toBe(true);
    expect(state1.scrollTop).toBeGreaterThan(0);
    expect(state1.distanceToBottom).toBeLessThanOrEqual(2);
    expect(state1.headline).toContain("候选试玩自检");

    // Wait past a 1s live progress timer tick: timer updates, DOM node persists, and scroll stays at the bottom (never resets to 0).
    await expect.poll(() => page.locator(".live-stream-card .timeline-head-right span").first().textContent())
      .not.toBe(state1.timer);
    const afterTick = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      return {
        sameNode: body === (window as unknown as { __liveTimelineBody?: HTMLElement }).__liveTimelineBody,
        scrollTop: body.scrollTop,
        distanceToBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
      };
    });
    expect(afterTick.sameNode).toBe(true);
    expect(afterTick.scrollTop).toBeGreaterThan(0);
    expect(afterTick.distanceToBottom).toBeLessThanOrEqual(2);

    // Manually scroll up to inspect early steps: subsequent steps and ticks must NOT yank the user away.
    const afterManualScrollUp = await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      body.scrollTop = 12;
      body.dispatchEvent(new Event("scroll"));
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.emit({ type: "tool_finished", callId: "c-17", toolName: "pressmake_playtest_candidate", ok: true, durationMs: 420, summary: "12/12 passed" }, token);
      qa.emit({ type: "tool_started", callId: "c-18", toolName: "godot_run_headless", target: "scripts/main.gd" }, token);
      return { scrollTop: body.scrollTop };
    });
    expect(afterManualScrollUp.scrollTop).toBe(12);

    // Collapse & re-expand the timeline header: body hides cleanly when collapsed, then resumes following the bottom when reopened.
    const head = page.locator(".live-stream-card .timeline-head");
    await head.click();
    await expect.poll(() => page.locator(".live-stream-card .timeline-body").isVisible()).toBe(false);
    await head.click();
    await expect.poll(() => page.locator(".live-stream-card .timeline-body").isVisible()).toBe(true);
    const afterReopen = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      return {
        scrollTop: body.scrollTop,
        distanceToBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
      };
    });
    expect(afterReopen.scrollTop).toBeGreaterThan(0);
    expect(afterReopen.distanceToBottom).toBeLessThanOrEqual(2);
  });

  it("supports Codex speed pills (Normal/Fast/Ultra Fast), safe Markdown prose, and interrupted-turn recovery", async () => {
    await openWorkbench({
      aiReady: true,
      readyCli: "codex",
      revision: 3,
      chatItems: [
        {
          id: "m1",
          role: "assistant",
          text: [
            "### 本次更新",
            "已完成 **曲线石墙** 与 `src/config.json` 调优：",
            "- 支持拖拽拉墙",
            "- 查看 [设计文档](https://example.com/docs) 与 [拦截测试](javascript:alert(1))",
          ].join("\n"),
        },
      ],
      interruptedTurn: {
        attemptId: "att-lost-1",
        kind: "edit",
        status: "cancelled",
        baseRevision: 2,
        prompt: "加上昼夜切换滑条和屋顶炊烟",
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:02:15.000Z",
      },
    });

    // 1. Safe Markdown rendering: strong/code/list/safe external link button, zero javascript: links
    const chat = page.locator("#chat-scroll");
    expect(await chat.locator(".md-heading").textContent()).toBe("本次更新");
    expect(await chat.locator("strong", { hasText: "曲线石墙" }).count()).toBe(1);
    expect(await chat.locator("code.md-inline-code", { hasText: "src/config.json" }).count()).toBe(1);
    expect(await chat.locator("ul.md-list li").count()).toBe(2);
    expect(await chat.locator("a").count()).toBe(0);
    expect(await chat.locator("button.md-link").count()).toBe(1);
    await chat.locator("button.md-link", { hasText: "设计文档" }).click();
    await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.openedExternalUrls))
      .toEqual(["https://example.com/docs"]);

    // 2. Interrupted-turn recovery card renders and fills composer on click
    const card = page.locator(".interrupted-turn-card");
    expect(await card.isVisible()).toBe(true);
    expect(await card.textContent()).toContain("加上昼夜切换滑条和屋顶炊烟");
    expect(await card.textContent()).toContain("基于当前 v3 重试");
    await card.getByRole("button", { name: "填入输入框" }).click();
    expect(await page.locator("#composer-input").inputValue()).toBe("加上昼夜切换滑条和屋顶炊烟");
    expect(await card.count()).toBe(0);

    // 3. Codex speed selector (普通 / Fast / Ultra Fast) in quick model switcher
    await page.locator("#btn-composer-ai").click();
    const speedPills = page.locator("#model-switcher-speed-pills button");
    await expect.poll(() => speedPills.count()).toBe(3);
    expect(await speedPills.allTextContents()).toEqual(["普通", "Fast", "Ultra Fast"]);
    await page.locator('#model-switcher-speed-pills button[data-speed-value="priority"]').click();
    await expect.poll(() => page.locator("#composer-mode-label").textContent()).toContain("Fast");
    await page.locator('#model-switcher-speed-pills button[data-speed-value="ultrafast"]').click();
    await expect.poll(() => page.locator("#composer-mode-label").textContent()).toContain("Ultra Fast");
    const savedTiers = await page.evaluate(() =>
      (window as FixtureWindow).qa.savedAiSettings.map((s) => (s.codex as { serviceTier?: string })?.serviceTier),
    );
    expect(savedTiers).toEqual(["priority", "ultrafast"]);
  });

  it("defaults to ultra-clean Creator Mode hiding dev-only controls and switches cleanly to Developer Mode", async () => {
    await openWorkbench({ aiReady: true, readyCli: "codex", tuning });
    expect(await page.evaluate(() => document.documentElement.dataset.uiMode)).toBe("creator");
    for (const devSel of [
      "#btn-composer-skills",
      "#btn-composer-enhance",
      "#btn-composer-effort",
      "#composer-mode-seg",
      "#btn-chat-compact",
      '[data-tab="code"]',
      '[data-tab="diff"]',
      "#btn-inspector-toggle",
      "#btn-clip-studio",
      "#btn-ab-toggle",
    ]) {
      expect(await page.locator(devSel).isVisible(), `${devSel} hidden in creator mode`).toBe(false);
    }
    expect(await page.locator("#btn-composer-send").isVisible()).toBe(true);
    expect(await page.locator("#btn-composer-attach").isVisible()).toBe(true);
    expect(await page.locator("#btn-export-zip").textContent()).toContain("发布");

    await page.locator("#btn-stage-more").click();
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="studio"]').click();
    await page.locator("#studio-dev-mode-switch").click();
    await page.locator("#btn-close-ai-modal").click();
    expect(await page.evaluate(() => document.documentElement.dataset.uiMode)).toBe("developer");
    expect(await page.locator('[data-tab="code"]').isVisible()).toBe(true);
    expect(await page.locator("#btn-composer-skills").isVisible()).toBe(true);
    await page.locator('[data-tab="code"]').click();
    await page.keyboard.press("ControlOrMeta+,");
    await page.locator('[data-settings-tab="studio"]').click();
    await page.locator("#studio-dev-mode-switch").click();
    await page.locator("#btn-close-ai-modal").click();
    expect(await page.evaluate(() => document.documentElement.dataset.uiMode)).toBe("creator");
    expect(await page.locator('[data-tab="game"]').getAttribute("class")).toContain("active");
  });

  it("keeps all composer footer controls inside .chat-pane without overlapping #quick-tune-strip across viewports", async () => {
    await openWorkbench({ aiReady: true, readyCli: "codex", tuning, uiMode: "developer" });
    const controls = [
      "#btn-composer-ai",
      "#btn-composer-skills",
      "#btn-composer-enhance",
      "#btn-composer-auto-enhance",
      "#btn-composer-attach",
      "#btn-composer-effort",
      "#btn-mode-execute",
      "#btn-mode-plan",
      "#btn-composer-send",
    ];
    for (const [width, height] of [[1440, 900], [1280, 720], [1024, 768], [960, 740]] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const chatPaneBox = await page.locator(".chat-pane").boundingBox();
      const composerBox = await page.locator("#composer-box").boundingBox();
      const quickTuneBox = await page.locator("#quick-tune-strip").boundingBox();
      expect(chatPaneBox).not.toBeNull();
      expect(composerBox).not.toBeNull();
      expect(quickTuneBox).not.toBeNull();
      expect(composerBox!.x + composerBox!.width).toBeLessThanOrEqual(chatPaneBox!.x + chatPaneBox!.width);

      for (const selector of controls) {
        const box = await page.locator(selector).boundingBox();
        expect(box, `${selector} at ${width}x${height}`).not.toBeNull();
        expect(box!.x, `${selector} left edge at ${width}x${height}`).toBeGreaterThanOrEqual(composerBox!.x);
        expect(box!.x + box!.width, `${selector} right edge in composer at ${width}x${height}`).toBeLessThanOrEqual(
          composerBox!.x + composerBox!.width + 0.5,
        );
        expect(box!.x + box!.width, `${selector} right edge in chat pane at ${width}x${height}`).toBeLessThanOrEqual(
          chatPaneBox!.x + chatPaneBox!.width + 0.5,
        );
        const overlapsQuickTune =
          box!.x < quickTuneBox!.x + quickTuneBox!.width &&
          box!.x + box!.width > quickTuneBox!.x &&
          box!.y < quickTuneBox!.y + quickTuneBox!.height &&
          box!.y + box!.height > quickTuneBox!.y;
        expect(overlapsQuickTune, `${selector} overlap with #quick-tune-strip at ${width}x${height}`).toBe(false);
      }

      const sendHit = await page.evaluate(() => {
        const checkIds = ["btn-composer-skills", "btn-composer-effort", "btn-mode-plan", "btn-composer-send"];
        return checkIds.every((id) => {
          const el = document.getElementById(id);
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return Boolean(hit && (hit === el || el.contains(hit)));
        });
      });
      expect(sendHit, `hit-test at ${width}x${height}`).toBe(true);
    }

    // Verify direct clicking on #btn-mode-plan / #btn-composer-send and unclipped upward popover at tightest width
    await page.locator("#btn-mode-plan").click();
    expect(await page.locator("#btn-mode-plan").getAttribute("class")).toContain("active");
    await page.locator("#btn-mode-execute").click();
    await page.locator("#btn-composer-ai").click();
    const popoverBox = await page.locator("#model-switcher-popover").boundingBox();
    expect(popoverBox).not.toBeNull();
    expect(popoverBox!.y).toBeGreaterThanOrEqual(0);
    expect(popoverBox!.height).toBeGreaterThan(80);
  });
});
