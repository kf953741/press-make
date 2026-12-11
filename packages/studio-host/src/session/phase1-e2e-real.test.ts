/// <reference lib="dom" />

import http from "node:http";
import type { AddressInfo } from "node:net";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaytestExecutor } from "@pressmake/core";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "@pressmake/playtest";
import {
  PlaytestEvidenceSchema,
  type EditCommandApplyPolicy,
  type EditCommandTarget,
  type EditPatchValue,
  type PlaytestEvidence,
  type StagePatchAck,
} from "@pressmake/protocol";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import {
  materializePhase1FixtureWorkspace,
  PHASE1_FIXTURES,
  type Phase1FixtureId,
} from "./phase1-fixtures.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=",
  "base64",
);

// CI (especially 2-core Windows/SwiftShader) is a correctness lane, not a benchmark machine.
const isSlowCi = Boolean(process.env.CI) || process.platform === "win32";
const browserTimeoutMs = isSlowCi ? 60_000 : 15_000;
const e2eTimeoutMs = isSlowCi ? 360_000 : 180_000;
const forceSoftwareGL = process.env.PRESSMAKE_PHASE1_SWIFTSHADER === "1";

function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

function createFastPassPlaytest(suiteVersion = "phase1-real-e2e-v1"): PlaytestExecutor {
  return {
    suiteVersion,
    async run({ artifact, profile, seed, startSceneId, evidenceOutputDir, evidenceBaseDir }): Promise<PlaytestEvidence> {
      await mkdir(evidenceOutputDir, { recursive: true });
      const frames = new Map<string, string>();
      for (const vp of profile.viewports) {
        const abs = path.join(evidenceOutputDir, `${vp.id}-playing.png`);
        await writeFile(abs, TINY_PNG);
        frames.set(
          vp.id,
          evidenceBaseDir ? path.relative(evidenceBaseDir, abs).split(path.sep).join("/") : abs,
        );
      }
      return PlaytestEvidenceSchema.parse({
        schemaVersion: 1,
        evidenceId: `ev-${seed}-${Date.now()}`,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed,
        startSceneId,
        testSuiteVersion: suiteVersion,
        hookDetected: true,
        gameplayMode: profile.gameplayMode ?? "arcade-action",
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        promotable: true,
        environments: profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: profile.viewports.flatMap((vp) =>
          [
            ...profile.mandatoryAssertions,
            ...(profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frames.get(vp.id)!,
          })),
        ),
        contactSheetPaths: profile.viewports.map((vp) => frames.get(vp.id)!),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

const HARNESS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>PressMake Real Stage Bridge Harness</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #0f172a; overflow: hidden; }
    #stage-host { width: 960px; height: 540px; position: relative; }
    iframe { width: 960px; height: 540px; border: 0; display: block; }
  </style>
</head>
<body>
  <div id="stage-host"></div>
  <script>
    let activePort = null;
    let activeFrame = null;
    let pendingReqs = new Map();
    let reqCounter = 0;
    let lastProjection = null;

    function destroyStage() {
      for (const [, p] of pendingReqs) p.reject(new Error("Stage destroyed"));
      pendingReqs.clear();
      if (activePort) {
        try { activePort.onmessage = null; activePort.close(); } catch {}
        activePort = null;
      }
      if (activeFrame) {
        try { activeFrame.src = "about:blank"; } catch {}
        activeFrame.remove();
        activeFrame = null;
      }
      lastProjection = null;
    }

    function sendPortRequest(payload, expectedReplyType, timeoutMs = ${browserTimeoutMs}) {
      if (!activePort) return Promise.reject(new Error("No active bridge port"));
      const reqId = "req-" + (++reqCounter);
      const t0 = performance.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingReqs.delete(reqId);
          reject(new Error("Timed out waiting for " + expectedReplyType));
        }, timeoutMs);
        pendingReqs.set(reqId, {
          expectedReplyType,
          resolve: (msg) => {
            clearTimeout(timer);
            resolve({ msg, latencyMs: Math.round((performance.now() - t0) * 100) / 100 });
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        activePort.postMessage({ ...payload, reqId });
      });
    }

    function mountStage(baseUrl, nonce) {
      destroyStage();
      return new Promise((resolve, reject) => {
        const host = document.getElementById("stage-host");
        const iframe = document.createElement("iframe");
        iframe.id = "stage-frame";
        iframe.referrerPolicy = "origin";
        const url = new URL(baseUrl);
        url.searchParams.set("pm_bridge", "1");
        url.searchParams.set("pm_parent_origin", window.location.origin);
        iframe.src = url.toString();
        activeFrame = iframe;

        let settled = false;
        let retryTimer = null;
        let latestAttempt = 0;
        const targetOrigin = url.origin;
        const overallTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            if (retryTimer) clearInterval(retryTimer);
            reject(new Error("Timed out waiting for pm:bridge:ready from " + baseUrl));
          }
        }, ${browserTimeoutMs});

        const tryConnect = () => {
          if (settled || !iframe.contentWindow) return;
          const attemptId = ++latestAttempt;
          const ch = new MessageChannel();
          const port = ch.port1;
          port.onmessage = (ev) => {
            const msg = ev.data;
            if (!msg || typeof msg !== "object") return;
            if (msg.type === "pm:bridge:projection") {
              if (attemptId === latestAttempt) lastProjection = msg;
              return;
            }
            if (msg.type === "pm:bridge:ready") {
              // stage-bridge closes earlier ports whenever a later queued pm:bridge:connect arrives.
              // Only bind activePort once the latest in-flight attempt answers so we never talk to a closed port.
              if (attemptId < latestAttempt) {
                try { port.onmessage = null; port.close(); } catch {}
                return;
              }
              if (activePort && activePort !== port) {
                try { activePort.onmessage = null; activePort.close(); } catch {}
              }
              activePort = port;
              if (!settled) {
                settled = true;
                clearTimeout(overallTimer);
                if (retryTimer) clearInterval(retryTimer);
                resolve({ ready: msg });
              }
              return;
            }
            if (typeof msg.reqId === "string" && pendingReqs.has(msg.reqId)) {
              const entry = pendingReqs.get(msg.reqId);
              if (msg.type === entry.expectedReplyType) {
                pendingReqs.delete(msg.reqId);
                entry.resolve(msg);
              }
            }
          };
          port.start();
          try {
            iframe.contentWindow.postMessage(
              { type: "pm:bridge:connect", protocolVersion: 1, nonce },
              targetOrigin,
              [ch.port2],
            );
          } catch {
            try { port.close(); } catch {}
          }
        };

        iframe.addEventListener("load", () => {
          setTimeout(tryConnect, 60);
          retryTimer = setInterval(tryConnect, 250);
        });
        host.appendChild(iframe);
      });
    }

    window.__HARNESS__ = {
      mountStage,
      destroyStage,
      getLastProjection: () => lastProjection,
      patchObject: (objectId, patch, meta) =>
        sendPortRequest({ type: "pm:bridge:patch_object", objectId, patch, ...(meta || {}) }, "pm:bridge:object_patched"),
      tune: (patch, meta) =>
        sendPortRequest({ type: "pm:bridge:tune", patch, ...(meta || {}) }, "pm:bridge:tuned"),
      restart: (seed, autoPlay) =>
        sendPortRequest({ type: "pm:bridge:restart", ...(seed !== undefined ? { seed } : {}), autoPlay }, "pm:bridge:restarted"),
    };
  </script>
</body>
</html>`;

interface StageInspectState {
  fixtureId: string;
  phase: string;
  tick: number;
  restartCount: number;
  appliedRevision: number;
  tuning: Record<string, number | boolean>;
  entities: Record<string, Record<string, EditPatchValue>>;
  runtime: Record<string, unknown> | null;
}

interface RealE2ETask {
  readonly id: string;
  readonly kind: "nl" | "direct" | "slider_drag" | "undo" | "redo";
  readonly text?: string;
  readonly target?: EditCommandTarget;
  readonly patch?: Record<string, EditPatchValue>;
  readonly dragSteps?: readonly Record<string, EditPatchValue>[];
  readonly coalesceKey?: string;
  readonly applyPolicy?: EditCommandApplyPolicy;
  readonly verifyRuntime: (inspected: StageInspectState) => void;
}

async function createMaterializedStudioProject(
  host: StudioHost,
  fixtureId: Phase1FixtureId,
  projectDir: string,
) {
  const fixture = PHASE1_FIXTURES[fixtureId];
  await host.createProject({
    targetDir: projectDir,
    name: fixture.name,
    engineId: fixture.engineId,
    skeletonId: fixture.baselineSkeletonId,
    autoBootstrapV1: false,
  });
  await host.closeProject();

  // Materialize the real playable fixture source into a temp dir and copy its src/ into the project workspace
  const staging = await mkdtemp(path.join(os.tmpdir(), `pm-fixture-src-${fixtureId}-`));
  try {
    await materializePhase1FixtureWorkspace(fixtureId, staging);
    await cp(path.join(staging, "src"), path.join(projectDir, "src"), { recursive: true, force: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
  const req = {
    projectId: opened.project.projectId,
    projectSessionId: opened.projectSessionId,
  };
  const adopted = await host.resolveExternalWorkspaceChanges({
    ...req,
    expectedCasVersion: opened.pointers.casVersion,
    mode: "adopt",
    summary: `Bootstrap real ${fixture.name} fixture`,
  });
  expect(adopted.ok, adopted.turnResult?.errorMessage).toBe(true);
  if (adopted.revision !== 1) {
    const v1 = await host.ensureV1Bootstrapped(req);
    expect(v1?.committed, v1?.errorMessage).toBe(true);
    expect(v1?.revision?.revision).toBe(1);
  }
  return { opened, req, fixture };
}

async function getStageFrame(page: Page): Promise<Frame> {
  const frame = page.frames().find((f) => f !== page.mainFrame() && f.url().includes("pm_bridge=1"));
  if (!frame) throw new Error("Stage iframe not found in Playwright page");
  return frame;
}

async function inspectStageFrame(page: Page): Promise<StageInspectState> {
  const frame = await getStageFrame(page);
  return frame.evaluate(() => {
    const fn = (window as unknown as { __PHASE1_INSPECT__?: () => StageInspectState }).__PHASE1_INSPECT__;
    if (typeof fn !== "function") throw new Error("__PHASE1_INSPECT__ missing on stage frame");
    return fn();
  });
}

async function startGameInStageFrame(page: Page): Promise<void> {
  const frame = await getStageFrame(page);
  await frame.waitForFunction(
    () => Boolean((window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__?.isReady?.()),
    undefined, { timeout: browserTimeoutMs },
  );
  await frame.evaluate(() => {
    (window as unknown as { __PRESSMAKE__?: { start?: () => void } }).__PRESSMAKE__?.start?.();
  });
  await frame.waitForFunction(
    () => {
      const fn = (window as unknown as { __PHASE1_INSPECT__?: () => StageInspectState }).__PHASE1_INSPECT__;
      const s = fn?.();
      return Boolean(s && s.phase === "playing" && s.tick >= 2);
    },
    undefined, { timeout: browserTimeoutMs },
  );
}

async function mountRealStageInBrowser(
  page: Page,
  harnessUrl: string,
  baseUrl: string,
  bridgeNonce: string,
): Promise<void> {
  if (!page.url().startsWith(harnessUrl)) {
    await page.goto(harnessUrl, { waitUntil: "domcontentloaded" });
  }
  await page.evaluate(
    async ({ url, nonce }) => {
      await (window as unknown as { __HARNESS__: { mountStage(u: string, n: string): Promise<unknown> } }).__HARNESS__.mountStage(
        url,
        nonce,
      );
    },
    { url: baseUrl, nonce: bridgeNonce },
  );
  const frame = await getStageFrame(page);
  await frame.waitForFunction(
    () => Boolean((window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__?.isReady?.()),
    undefined, { timeout: browserTimeoutMs },
  );
}

async function sendEditOverRealBridge(
  page: Page,
  target: EditCommandTarget,
  patch: Record<string, EditPatchValue>,
  meta: { documentRevision?: number; operationId?: string; applyPolicy?: EditCommandApplyPolicy },
  cameraEntityId?: string,
): Promise<{ ack: StagePatchAck; latencyMs: number }> {
  return page.evaluate(
    async ({ targetArg, patchArg, metaArg, camId }) => {
      const h = (window as unknown as {
        __HARNESS__: {
          tune(p: Record<string, unknown>, m?: Record<string, unknown>): Promise<{ msg: { ack: StagePatchAck }; latencyMs: number }>;
          patchObject(id: string, p: Record<string, unknown>, m?: Record<string, unknown>): Promise<{ msg: { ack: StagePatchAck }; latencyMs: number }>;
        };
      }).__HARNESS__;
      if (targetArg.kind === "param") {
        const res = await h.tune(patchArg, metaArg);
        return { ack: res.msg.ack, latencyMs: res.latencyMs };
      }
      if (targetArg.kind === "ui_skin") throw new Error("UI skin adoption uses verified asset staging");
      const entityId =
        targetArg.kind === "camera"
          ? (targetArg.entityId ?? targetArg.cameraId ?? camId ?? "main-camera")
          : targetArg.kind === "asset_slot"
            ? targetArg.slotId
            : targetArg.entityId;
      const res = await h.patchObject(entityId, patchArg, metaArg);
      return { ack: res.msg.ack, latencyMs: res.latencyMs };
    },
    { targetArg: target, patchArg: patch, metaArg: meta, camId: cameraEntityId },
  );
}

async function destroyStageInBrowser(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __HARNESS__?: { destroyStage(): void } }).__HARNESS__?.destroyStage();
  }).catch(() => {});
}

let replayBindingSequence = 0;
let cachedWorkbenchReplayBundle: Promise<string> | null = null;
function getWorkbenchReplayBundle(): Promise<string> {
  if (!cachedWorkbenchReplayBundle) {
    const clientPath = fileURLToPath(new URL("../../../../apps/workbench/src/session/creator-session-client.ts", import.meta.url));
    const bridgePath = fileURLToPath(new URL("../../../../apps/workbench/src/bridge-client.ts", import.meta.url));
    cachedWorkbenchReplayBundle = bundle({
      stdin: {
        contents: `
          import { CreatorSessionClient } from ${JSON.stringify(clientPath)};
          import { PreviewBridgeClient } from ${JSON.stringify(bridgePath)};
          window.__replayWorkbenchDraft = async (project, nonce, rpcName) => {
            const iframe = document.getElementById("stage-frame");
            const bridge = new PreviewBridgeClient();
            const connected = await bridge.connect({ targetWindow: iframe.contentWindow,
              targetOrigin: new URL(iframe.src).origin, nonce, tuningSpecs: project.config?.specs,
              timeoutMs: ${browserTimeoutMs} });
            if (connected.mode !== "connected") throw new Error("Workbench PreviewBridgeClient handshake failed");
            const stage = { bridge, getBridgeMode: () => bridge.getMode(), getMountGeneration: () => 1 };
            const desktop = Object.fromEntries(["getCreatorSessionState", "dispatchEditCommand", "ackStageRevision"]
              .map(method => [method, request => window[rpcName](method, request)]));
            const client = new CreatorSessionClient({ desktop, stage, getProjectSnapshot: () => project });
            return client.replayDraftStateToStage(project);
          };`,
        resolveDir: fileURLToPath(new URL("../../../../apps/workbench", import.meta.url)),
        loader: "ts",
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      target: "es2022",
      logLevel: "silent",
    }).then((out) => out.outputFiles[0]!.text);
  }
  return cachedWorkbenchReplayBundle;
}

async function replayWithWorkbenchClient(page: Page, host: StudioHost, project: Awaited<ReturnType<StudioHost["getProjectState"]>>, nonce: string) {
  const rpcName = `__creatorSessionRpc${++replayBindingSequence}`;
  await page.exposeBinding(rpcName, async (_source, method: string, request: unknown) => {
    if (method === "getCreatorSessionState") return host.getCreatorSessionState(request as Parameters<StudioHost["getCreatorSessionState"]>[0]);
    if (method === "dispatchEditCommand") return host.dispatchEditCommand(request as Parameters<StudioHost["dispatchEditCommand"]>[0]);
    if (method === "ackStageRevision") return host.ackStageRevision(request as Parameters<StudioHost["ackStageRevision"]>[0]);
    throw new Error(`Unexpected Workbench RPC: ${method}`);
  });
  const hasHelper = await page.evaluate(() => typeof (window as unknown as { __replayWorkbenchDraft?: unknown }).__replayWorkbenchDraft === "function");
  if (!hasHelper) {
    await page.addScriptTag({ content: await getWorkbenchReplayBundle() });
  }
  return page.evaluate(async ({ project, nonce, rpcName }) =>
    (window as unknown as { __replayWorkbenchDraft(p: unknown, n: string, rpc: string): Promise<{ allAcked: boolean; replayedEntities: number }> }).__replayWorkbenchDraft(project, nonce, rpcName),
  { project, nonce, rpcName });
}

let cachedPointEditWorkbenchBundle: Promise<string> | null = null;
function getPointEditWorkbenchBundle(): Promise<string> {
  if (!cachedPointEditWorkbenchBundle) {
    const clientPath = fileURLToPath(new URL("../../../../apps/workbench/src/session/creator-session-client.ts", import.meta.url));
    const bridgePath = fileURLToPath(new URL("../../../../apps/workbench/src/bridge-client.ts", import.meta.url));
    const pointEditPath = fileURLToPath(new URL("../../../../apps/workbench/src/stage-point-edit.ts", import.meta.url));
    const statePath = fileURLToPath(new URL("../../../../apps/workbench/src/state.ts", import.meta.url));
    const turnsPath = fileURLToPath(new URL("../../../../apps/workbench/src/turns.ts", import.meta.url));
    cachedPointEditWorkbenchBundle = bundle({
      stdin: {
        contents: `
          import { CreatorSessionClient } from ${JSON.stringify(clientPath)};
          import { PreviewBridgeClient } from ${JSON.stringify(bridgePath)};
          import { createStagePointEditController } from ${JSON.stringify(pointEditPath)};
          import { createWorkbenchState } from ${JSON.stringify(statePath)};
          import { createTurnController, projectPostCommitDraftHandoff } from ${JSON.stringify(turnsPath)};

          window.__projectPostCommitDraftHandoff = projectPostCommitDraftHandoff;

          window.__mountPointEditWorkbench = async ({ project, preview, rpcName }) => {
            const iframe = document.getElementById("stage-frame");
            const stageHost = document.getElementById("stage-host");
            const bridge = new PreviewBridgeClient();
            const connected = await bridge.connect({
              targetWindow: iframe.contentWindow,
              targetOrigin: new URL(iframe.src).origin,
              nonce: preview.bridgeNonce,
              tuningSpecs: project.config?.specs,
              timeoutMs: ${browserTimeoutMs},
            });
            if (connected.mode !== "connected") {
              throw new Error("Workbench PreviewBridgeClient handshake failed for point-edit E2E");
            }

            let mountGeneration = 1;
            const currentPreview = { ...preview };
            const state = createWorkbenchState();
            state.project.snapshot = project;

            const makeEl = (tag = "div") => document.createElement(tag);
            const domCache = new Map();
            const overlay = makeEl("div");
            overlay.id = "point-edit-overlay";
            overlay.tabIndex = -1;
            overlay.style.cssText = "position:absolute;inset:0;width:960px;height:540px;";
            stageHost.appendChild(overlay);
            const frameCanvas = makeEl("canvas");
            const selectionBox = makeEl("div");
            const hintText = makeEl("div");
            const cancelButton = makeEl("button");
            const toggleButton = makeEl("button");
            const composerInput = makeEl("textarea");
            const composerAttachmentsRow = makeEl("div");
            const composerQueueBar = makeEl("div");
            const composerQueueList = makeEl("div");
            const composerQueueTitle = makeEl("span");
            const composerRetryBanner = makeEl("div");
            const composerRetryText = makeEl("span");
            const btnModeExecute = makeEl("button");
            const btnModePlan = makeEl("button");
            const composerPlanBanner = makeEl("div");
            const btnComposerSend = makeEl("button");
            const btnComposerEnhance = makeEl("button");
            const composerEnhanceLabel = makeEl("span");
            const btnComposerEnhanceUndo = makeEl("button");
            const btnCancelTurn = makeEl("button");
            const btnClearPromptQueue = makeEl("button");
            const btnCancelAutoRetry = makeEl("button");
            const btnChatCompact = makeEl("button");
            const btnChatNew = makeEl("button");
            const btnComposerAttach = makeEl("button");
            const inpComposerFile = makeEl("input");
            const composerBox = makeEl("div");

            const preset = {
              composerInput,
              composerAttachmentsRow,
              composerQueueBar,
              composerQueueList,
              composerQueueTitle,
              composerRetryBanner,
              composerRetryText,
              btnModeExecute,
              btnModePlan,
              composerPlanBanner,
              btnComposerSend,
              btnComposerEnhance,
              composerEnhanceLabel,
              btnComposerEnhanceUndo,
              btnCancelTurn,
              btnClearPromptQueue,
              btnCancelAutoRetry,
              btnChatCompact,
              btnChatNew,
              btnComposerAttach,
              inpComposerFile,
              composerBox,
              stageFrame: iframe,
              stageFrameBox: stageHost,
            };
            const dom = new Proxy(preset, {
              get(target, key) {
                if (key in target) return target[key];
                if (!domCache.has(key)) domCache.set(key, makeEl("div"));
                return domCache.get(key);
              },
            });

            const rpcTimings = {
              nlResolveMs: [],
              hostDispatchMs: [],
              stagePatchMs: [],
              hostAckMs: [],
            };

            const origPatchObject = bridge.patchObject.bind(bridge);
            bridge.patchObject = async (...args) => {
              const t0 = performance.now();
              const res = await origPatchObject(...args);
              rpcTimings.stagePatchMs.push(performance.now() - t0);
              return res;
            };

            const stage = {
              bridge,
              getCurrentPreview: () => currentPreview,
              getMountGeneration: () => mountGeneration,
              getBridgeMode: () => bridge.getMode(),
              getAbState: () => null,
              isCandidatePreview: () => false,
            };

            const desktop = {
              getCreatorSessionState: (req) => window[rpcName]("getCreatorSessionState", req),
              resolveDeclaredNaturalLanguageEdit: async (req) => {
                const t0 = performance.now();
                const res = await window[rpcName]("resolveDeclaredNaturalLanguageEdit", req);
                rpcTimings.nlResolveMs.push(performance.now() - t0);
                return res;
              },
              dispatchEditCommand: async (req) => {
                const t0 = performance.now();
                const res = await window[rpcName]("dispatchEditCommand", req);
                rpcTimings.hostDispatchMs.push(performance.now() - t0);
                return res;
              },
              ackStageRevision: async (req) => {
                const t0 = performance.now();
                const res = await window[rpcName]("ackStageRevision", req);
                rpcTimings.hostAckMs.push(performance.now() - t0);
                return res;
              },
              undoEditCommand: (req) => window[rpcName]("undoEditCommand", req),
              redoEditCommand: (req) => window[rpcName]("redoEditCommand", req),
              submitAgentTurn: async () => {
                throw new Error("submitAgentTurn MUST NOT be called during local point-to-edit!");
              },
            };

            const creatorSession = new CreatorSessionClient({
              desktop,
              stage,
              getProjectSnapshot: () => state.project.snapshot,
            });
            await creatorSession.syncFromProject(project);

            const notes = [];
            const toasts = [];
            const turns = createTurnController({
              dom,
              state,
              desktop,
              creatorSession,
              stage,
              shell: {
                isAnyWriteRunning: () => false,
                isSyncPendingSnapshot: () => false,
                isCurrentWorkspaceRevision: () => true,
                showToast: (msg) => toasts.push(String(msg)),
                updateStatusChrome: () => {},
              },
              settings: { t: (k) => k, isAiReady: () => false, openAiSettingsModal: () => {} },
              skills: { closeSkillMentionPopover: () => {} },
              assets: { renderAssetsPanel: () => {} },
              tuning: { renderTuningPanel: () => {} },
              preview: {
                hasUsableStageBox: () => true,
                captureStageFreezeUrl: async () => null,
                clearSelectionUi: () => {},
                reloadActivePreview: async () => {},
              },
              stream: {
                expandLiveTimeline: () => {},
                renderStream: () => {},
                addNote: (role, text, opts) => notes.push({ role, text, subtext: opts?.subtext }),
                getCurrentAiErrorContext: () => ({}),
              },
            });

            let lastAttached = null;
            const pointEdit = createStagePointEditController({
              overlay,
              frameCanvas,
              selectionBox,
              hintText,
              cancelButton,
              toggleButton,
              stageFrameBox: stageHost,
              stageFrame: iframe,
              getProjectSessionId: () => state.project.snapshot?.projectSessionId ?? null,
              isProjectSwitching: () => false,
              getActiveTab: () => "game",
              getMountGeneration: () => mountGeneration,
              getCurrentPreview: () => currentPreview,
              readBridgeFrame: () => bridge.readPointEditFrame(),
              pickBridgeObject: (x, y, frame) => bridge.pick(x, y, frame),
              captureStageFrame: async (rect) => {
                const dataUrl = await window[rpcName]("captureStageFrame", rect);
                return { dataUrl, boundsCss: rect, pageZoom: 1 };
              },
              onAttachSample: (result) => {
                lastAttached = result;
                return turns.attachPointEditSample(result).ok;
              },
              showToast: (msg) => toasts.push(String(msg)),
            });
            pointEdit.bindEvents();

            window.__POINT_EDIT_SESSION__ = {
              async pickPoint(normX, normY) {
                lastAttached = null;
                const opened = await pointEdit.open();
                if (!opened) throw new Error("pointEdit.open() failed: " + toasts.at(-1));
                const rect = iframe.getBoundingClientRect();
                const clientX = rect.left + normX * rect.width;
                const clientY = rect.top + normY * rect.height;
                overlay.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX, clientY }));
                overlay.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, button: 0, isPrimary: true, clientX, clientY }));
                const start = performance.now();
                while (!lastAttached && performance.now() - start < 5000) {
                  await new Promise((r) => setTimeout(r, 5));
                }
                if (!lastAttached) throw new Error("pointEdit selection did not attach: " + toasts.at(-1));
                return {
                  entityId: lastAttached.verifiedEntityBinding?.entityId ?? null,
                  appliedRevision: lastAttached.verifiedEntityBinding?.appliedRevision ?? null,
                  tick: lastAttached.verifiedEntityBinding?.tick ?? null,
                };
              },
              async submitPrompt(text) {
                const beforeNotes = notes.length;
                const beforeToasts = toasts.length;
                const beforeNl = rpcTimings.nlResolveMs.length;
                const beforeDispatch = rpcTimings.hostDispatchMs.length;
                const beforePatch = rpcTimings.stagePatchMs.length;
                const beforeAck = rpcTimings.hostAckMs.length;
                composerInput.value = text;
                const t0 = performance.now();
                await turns.handleComposerSubmit();
                const totalMs = performance.now() - t0;
                return {
                  totalMs,
                  nlResolveMs: rpcTimings.nlResolveMs[beforeNl] ?? null,
                  hostDispatchMs: rpcTimings.hostDispatchMs[beforeDispatch] ?? null,
                  stagePatchMs: rpcTimings.stagePatchMs[beforePatch] ?? null,
                  hostAckMs: rpcTimings.hostAckMs[beforeAck] ?? null,
                  remainingInput: composerInput.value,
                  remainingAttachments: composerAttachmentsRow.querySelectorAll(".composer-att-chip").length,
                  newNotes: notes.slice(beforeNotes),
                  newToasts: toasts.slice(beforeToasts),
                  snapshot: creatorSession.getSnapshot(),
                };
              },
              async undo() {
                return creatorSession.undo();
              },
              async redo() {
                return creatorSession.redo();
              },
              async restartStage(seed = 42, autoPlay = true) {
                return bridge.restart(seed, autoPlay);
              },
              resetComposerAttachments() {
                turns.resetComposerAttachments();
              },
              dispose() {
                pointEdit.dispose();
                turns.disposePromptQueueAndRetry();
                bridge.disconnectImmediate();
                overlay.remove();
              },
            };
            return { ok: true, connected };
          };`,
        resolveDir: fileURLToPath(new URL("../../../../apps/workbench", import.meta.url)),
        loader: "ts",
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      target: "es2022",
      logLevel: "silent",
    }).then((out) => out.outputFiles[0]!.text);
  }
  return cachedPointEditWorkbenchBundle;
}

describe("Phase 1 Real Browser & Real StudioHost E2E Acceptance (3 Playable Genres + Remount + Faults)", () => {
  let browser: Browser;
  let harnessServer: http.Server;
  let harnessOrigin: string;
  let harnessUrl: string;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    harnessServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(HARNESS_HTML);
    });
    await new Promise<void>((resolve) => harnessServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = harnessServer.address() as AddressInfo;
    harnessOrigin = `http://127.0.0.1:${addr.port}`;
    harnessUrl = `${harnessOrigin}/`;

    const { executablePath } = await resolveChromiumBinary();
    const softwareGlArgs = forceSoftwareGL
      ? process.platform === "linux"
        ? ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"]
        : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
      : [];
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      args: [...new Set([...chromiumPlatformArgs(), ...chromiumRenderingArgs(true), ...softwareGlArgs])],
      ...(executablePath ? { executablePath } : {}),
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    if (harnessServer) {
      await new Promise<void>((resolve) => harnessServer.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);

  it("executes 30 real editing tasks across 3 real playable games in Chromium with real Stage ACKs, 0 agent calls, 0 rebuilds, and real cold-boot/remount/fault recovery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-p1-real-e2e-"));
    tempDirs.push(root);

    const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
    const pageErrors: string[] = [];
    const consoleLogs: string[] = [];
    const stageAckLatenciesMs: number[] = [];
    const persistLatenciesMs: number[] = [];
    const nlResolveLatenciesMs: number[] = [];
    let promoteToRevisionMs = 0;
    let completedTasks = 0;
    let totalAgentCallsDuringEdits = 0;
    let totalBuildCallsDuringEdits = 0;

    try {
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        consoleLogs.push(`[${msg.type()}] ${msg.text()}`);
      }
    });
    page.on("requestfailed", (req) => {
      consoleLogs.push(`[reqfailed] ${req.url()} (${req.failure()?.errorText ?? ""})`);
    });

    const projectDirs: Record<Phase1FixtureId, string> = {
      "coastal-kart-3d": path.join(root, "coastal-kart-3d"),
      "ceramic-studio-3d": path.join(root, "ceramic-studio-3d"),
      "clockwork-puzzle-2d": path.join(root, "clockwork-puzzle-2d"),
    };

    const taskSuites: Record<Phase1FixtureId, readonly RealE2ETask[]> = {
      "coastal-kart-3d": [
        {
          id: "E01-kart-nl-camera-closer",
          kind: "nl",
          text: "把追尾镜头拉近一点",
          verifyRuntime: (s) => {
            expect(Number(s.entities["main-camera"]?.chaseDistance)).toBeLessThan(5.8);
            expect(s.tuning.chaseDistance).toBe(s.entities["main-camera"]?.chaseDistance);
          },
        },
        {
          id: "E02-kart-direct-camera-fov",
          kind: "direct",
          target: { kind: "camera", entityId: "main-camera" },
          patch: { fov: 72, cameraHeight: 3.4 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { cameraFov: number }; camera: { cameraHeight: number } };
            expect(rt.actualThree.cameraFov).toBe(72);
            expect(rt.camera.cameraHeight).toBe(3.4);
          },
        },
        {
          id: "E03-kart-nl-color",
          kind: "nl",
          text: "把主角卡丁车改成天蓝色",
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { kartColorHex: string } };
            expect(rt.actualThree.kartColorHex).toBe("#38bdf8");
          },
        },
        {
          id: "E04-kart-direct-material",
          kind: "direct",
          target: { kind: "material", entityId: "hero-kart" },
          patch: { roughness: 0.2, metalness: 0.75 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { kartRoughness: number; kartMetalness: number } };
            expect(rt.actualThree.kartRoughness).toBeCloseTo(0.2, 2);
            expect(rt.actualThree.kartMetalness).toBeCloseTo(0.75, 2);
          },
        },
        {
          id: "E05-kart-slider-drag-coalesced",
          kind: "slider_drag",
          target: { kind: "param", key: "turnRate" },
          coalesceKey: "e2e-slider:turnRate:g1",
          dragSteps: [{ turnRate: 3.5 }, { turnRate: 4.0 }, { turnRate: 4.25 }],
          verifyRuntime: (s) => {
            expect(s.tuning.turnRate).toBe(4.25);
          },
        },
        {
          id: "E06-kart-nl-topspeed",
          kind: "nl",
          text: "最高车速调高一点",
          verifyRuntime: (s) => {
            expect(Number(s.tuning.topSpeed)).toBeGreaterThan(38);
          },
        },
        {
          id: "E07-kart-direct-transform",
          kind: "direct",
          target: { kind: "transform", entityId: "hero-kart" },
          patch: { scale: 1.35, posY: 0.8 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { kartScale: number } };
            expect(rt.actualThree.kartScale).toBeCloseTo(1.35, 2);
          },
        },
        {
          id: "E08-kart-direct-gate",
          kind: "direct",
          target: { kind: "transform", entityId: "checkpoint-gate" },
          patch: { posX: 4.5, scale: 1.5 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { gatePosX: number; gateScale: number } };
            expect(rt.actualThree.gatePosX).toBeCloseTo(4.5, 2);
            expect(rt.actualThree.gateScale).toBeCloseTo(1.5, 2);
          },
        },
        {
          id: "E09-kart-undo-gate",
          kind: "undo",
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { gatePosX: number; gateScale: number } };
            expect(rt.actualThree.gatePosX).toBeCloseTo(0, 2);
            expect(rt.actualThree.gateScale).toBeCloseTo(1, 2);
          },
        },
        {
          id: "E10-kart-redo-gate",
          kind: "redo",
          verifyRuntime: (s) => {
            const rt = s.runtime as { actualThree: { gatePosX: number; gateScale: number } };
            expect(rt.actualThree.gatePosX).toBeCloseTo(4.5, 2);
            expect(rt.actualThree.gateScale).toBeCloseTo(1.5, 2);
          },
        },
      ],
      "ceramic-studio-3d": [
        {
          id: "E11-ceramic-nl-color",
          kind: "nl",
          text: "把陶艺花瓶改成翠绿色",
          verifyRuntime: (s) => {
            expect((s.runtime as { vaseColorHex: string }).vaseColorHex).toBe("#22c55e");
          },
        },
        {
          id: "E12-ceramic-direct-glaze",
          kind: "direct",
          target: { kind: "material", entityId: "ceramic-vase" },
          patch: { glazeFinish: "glossy", roughness: 0.15 },
          verifyRuntime: (s) => {
            expect((s.runtime as { vaseRoughness: number }).vaseRoughness).toBeCloseTo(0.15, 2);
          },
        },
        {
          id: "E13-ceramic-nl-camera-closer",
          kind: "nl",
          text: "把镜头拉近一点",
          verifyRuntime: (s) => {
            expect(Number((s.runtime as { cameraZ: number }).cameraZ)).toBeLessThan(4.8);
          },
        },
        {
          id: "E14-ceramic-direct-camera",
          kind: "direct",
          target: { kind: "camera", entityId: "studio-camera" },
          patch: { fov: 38, cameraHeight: 2.6 },
          verifyRuntime: (s) => {
            expect((s.runtime as { cameraFov: number }).cameraFov).toBe(38);
            expect((s.runtime as { cameraY: number }).cameraY).toBeCloseTo(2.6, 2);
          },
        },
        {
          id: "E15-ceramic-slider-spin",
          kind: "slider_drag",
          target: { kind: "param", key: "wheelSpinSpeed" },
          coalesceKey: "e2e-slider:wheelSpinSpeed:g1",
          dragSteps: [{ wheelSpinSpeed: 60 }, { wheelSpinSpeed: 75 }, { wheelSpinSpeed: 90 }],
          verifyRuntime: (s) => {
            expect(s.tuning.wheelSpinSpeed).toBe(90);
          },
        },
        {
          id: "E16-ceramic-direct-lamp",
          kind: "direct",
          target: { kind: "entity_prop", entityId: "key-lamp" },
          patch: { color: "#ffd166", intensity: 2.8, posX: -2.0 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { lampColorHex: string; lampIntensity: number; lampPosX: number };
            expect(rt.lampColorHex).toBe("#ffd166");
            expect(rt.lampIntensity).toBeCloseTo(2.8, 2);
            expect(rt.lampPosX).toBeCloseTo(-2.0, 2);
          },
        },
        {
          id: "E17-ceramic-nl-scale-up",
          kind: "nl",
          text: "把陶艺花瓶放大一点",
          verifyRuntime: (s) => {
            expect(Number((s.runtime as { vaseScale: number }).vaseScale)).toBeGreaterThan(1.0);
          },
        },
        {
          id: "E18-ceramic-direct-posY",
          kind: "direct",
          target: { kind: "transform", entityId: "ceramic-vase" },
          patch: { posY: 1.15 },
          verifyRuntime: (s) => {
            expect((s.runtime as { vasePosY: number }).vasePosY).toBeCloseTo(1.15, 2);
          },
        },
        {
          id: "E19-ceramic-undo-posY",
          kind: "undo",
          verifyRuntime: (s) => {
            expect((s.runtime as { vasePosY: number }).vasePosY).toBeCloseTo(0.75, 2);
          },
        },
        {
          id: "E20-ceramic-redo-posY",
          kind: "redo",
          verifyRuntime: (s) => {
            expect((s.runtime as { vasePosY: number }).vasePosY).toBeCloseTo(1.15, 2);
          },
        },
      ],
      "clockwork-puzzle-2d": [
        {
          id: "E21-puzzle-nl-gear-red",
          kind: "nl",
          text: "把主驱动齿轮改成红色",
          verifyRuntime: (s) => {
            expect((s.runtime as { gearFillHex: string }).gearFillHex).toBe("#ef4444");
          },
        },
        {
          id: "E22-puzzle-direct-gear-transform",
          kind: "direct",
          target: { kind: "transform", entityId: "master-gear" },
          patch: { posX: 420, posY: 300, scale: 1.4 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { gearX: number; gearY: number; gearScale: number };
            expect(rt.gearX).toBe(420);
            expect(rt.gearY).toBe(300);
            expect(rt.gearScale).toBeCloseTo(1.4, 2);
          },
        },
        {
          id: "E23-puzzle-direct-camera",
          kind: "direct",
          target: { kind: "camera", entityId: "puzzle-camera" },
          patch: { cameraZoom: 1.25, offsetX: 40 },
          verifyRuntime: (s) => {
            const rt = s.runtime as { cameraZoom: number; cameraScrollX: number };
            expect(rt.cameraZoom).toBeCloseTo(1.25, 2);
            expect(rt.cameraScrollX).toBe(40);
          },
        },
        {
          id: "E24-puzzle-slider-conveyor",
          kind: "slider_drag",
          target: { kind: "param", key: "conveyorSpeed" },
          coalesceKey: "e2e-slider:conveyorSpeed:g1",
          dragSteps: [{ conveyorSpeed: 140 }, { conveyorSpeed: 170 }, { conveyorSpeed: 190 }],
          verifyRuntime: (s) => {
            expect(s.tuning.conveyorSpeed).toBe(190);
          },
        },
        {
          id: "E25-puzzle-nl-snapAngle-exact",
          kind: "nl",
          text: "把齿轮步进角度调到 45",
          verifyRuntime: (s) => {
            expect(s.tuning.gearSnapAngle).toBe(45);
          },
        },
        {
          id: "E26-puzzle-direct-exit-gate",
          kind: "direct",
          target: { kind: "entity_prop", entityId: "exit-gate" },
          patch: { tint: "#f59e0b", posX: 820, locked: false },
          verifyRuntime: (s) => {
            const rt = s.runtime as { gateX: number; gateFillHex: string };
            expect(rt.gateX).toBe(820);
            expect(rt.gateFillHex).toBe("#f59e0b");
          },
        },
        {
          id: "E27-puzzle-next-restart-toothCount",
          kind: "direct",
          target: { kind: "entity_prop", entityId: "master-gear" },
          patch: { toothCount: 18 },
          applyPolicy: "next_restart",
          verifyRuntime: (s) => {
            // Mid-run MUST keep liveToothCount at 12 without restarting until explicit restart!
            expect((s.runtime as { liveToothCount: number }).liveToothCount).toBe(12);
            expect((s.runtime as { renderedToothCount: number }).renderedToothCount).toBe(12);
            expect(s.entities["master-gear"]?.toothCount).toBe(18);
          },
        },
        {
          id: "E28-puzzle-direct-opacity",
          kind: "direct",
          target: { kind: "material", entityId: "master-gear" },
          patch: { opacity: 0.75 },
          verifyRuntime: (s) => {
            expect((s.runtime as { gearAlpha: number }).gearAlpha).toBeCloseTo(0.75, 2);
          },
        },
        {
          id: "E29-puzzle-undo-opacity",
          kind: "undo",
          verifyRuntime: (s) => {
            expect((s.runtime as { gearAlpha: number }).gearAlpha).toBeCloseTo(1.0, 2);
          },
        },
        {
          id: "E30-puzzle-redo-opacity",
          kind: "redo",
          verifyRuntime: (s) => {
            expect((s.runtime as { gearAlpha: number }).gearAlpha).toBeCloseTo(0.75, 2);
          },
        },
      ],
    };

    // 1. Run all 30 real editing tasks across the 3 real playable games in Chromium!
    for (const fixtureId of ["coastal-kart-3d", "ceramic-studio-3d", "clockwork-puzzle-2d"] as const) {
      const host = new StudioHost({ playtest: createFastPassPlaytest("phase1-real-e2e-v1") });
      try {
        const { req, fixture } = await createMaterializedStudioProject(host, fixtureId, projectDirs[fixtureId]);
        const preview = await host.startPreview({
          ...req,
          frameAncestorsOrigin: harnessOrigin,
        });
        expect(preview.bridgeNonce).toBeTruthy();

        try {
          await mountRealStageInBrowser(page, harnessUrl, preview.baseUrl, preview.bridgeNonce!);
        } catch (mountErr) {
          throw new Error(
            `${mountErr instanceof Error ? mountErr.message : String(mountErr)} | pageErrors=${JSON.stringify(pageErrors)} | console=${JSON.stringify(consoleLogs)}`,
          );
        }
        await startGameInStageFrame(page);

        // Attach REAL spies directly to live StudioHost & EngineAdapter AFTER boot/preview setup!
        const activeEngine = (host as unknown as {
          activeProject: { engine: { build: (...a: unknown[]) => unknown; validateAndBuild: (...a: unknown[]) => unknown } };
        }).activeProject.engine;
        const agentSpy = vi.spyOn(host, "submitAgentTurn");
        const buildSpy = vi.spyOn(activeEngine, "build");
        const compileSpy = vi.spyOn(activeEngine, "validateAndBuild");

        let opIdx = 0;
        for (const task of taskSuites[fixtureId]) {
          // Regression guard for slow CI hosts: simulate >10s of live high-speed gameplay before
          // E10-kart-redo-gate so coastal-kart-3d proves it never auto-pauses into "upgrade" or "cleared".
          if (fixtureId === "coastal-kart-3d" && task.id === "E10-kart-redo-gate") {
            const frame = await getStageFrame(page);
            await frame.evaluate(() => {
              (window as unknown as { __PRESSMAKE__?: { step?: (ticks: number) => void } }).__PRESSMAKE__?.step?.(600);
            });
          }
          const snap = await host.getCreatorSessionState(req);
          if (task.kind === "nl") {
            const tNl = performance.now();
            const resolved = await host.resolveDeclaredNaturalLanguageEdit({
              ...req,
              text: task.text!,
              operationId: `${task.id}-${++opIdx}`,
            });
            nlResolveLatenciesMs.push(performance.now() - tNl);
            expect(resolved.kind, task.id).toBe("edit_command");
            if (resolved.kind !== "edit_command") throw new Error(`Expected edit_command for ${task.id}`);

            const tPersist = performance.now();
            const dispatched = await host.dispatchEditCommand({ ...req, command: resolved.command });
            persistLatenciesMs.push(performance.now() - tPersist);
            expect(dispatched.result.status, `${task.id}: ${dispatched.result.reason ?? ""}`).toBe("accepted");

            const { ack } = await sendEditOverRealBridge(
              page,
              resolved.command.target,
              dispatched.result.normalizedPatch!,
              {
                documentRevision: dispatched.result.documentRevision,
                operationId: dispatched.result.operationId,
                applyPolicy: dispatched.result.applyPolicy,
              },
              fixture.cameraEntityId,
            );
            expect(ack.ok, `${task.id}: ${ack.error ?? ""}`).toBe(true);

            const acked = await host.ackStageRevision({
              ...req,
              projectSessionEpoch: dispatched.snapshot.projectSessionEpoch,
              appliedRevision: ack.appliedRevision,
              ok: ack.ok,
              ...(ack.operationId ? { operationId: ack.operationId } : {}),
              ...(ack.entityId ? { entityId: ack.entityId } : {}),
              appliedProps: ack.appliedProps,
              applyPolicy: ack.applyPolicy,
            });
            expect(acked.accepted, `${task.id}: ${acked.reason ?? ""}`).toBe(true);
            stageAckLatenciesMs.push(performance.now() - tPersist);
          } else if (task.kind === "direct") {
            const tPersist = performance.now();
            const dispatched = await host.dispatchEditCommand({
              ...req,
              command: {
                operationId: `${task.id}-${++opIdx}`,
                projectSessionEpoch: snap.projectSessionEpoch,
                expectedDocumentRevision: snap.documentRevision,
                target: task.target!,
                patch: task.patch!,
                applyPolicy: task.applyPolicy ?? "live",
                source: "inspector",
              },
            });
            persistLatenciesMs.push(performance.now() - tPersist);
            expect(dispatched.result.status, `${task.id}: ${dispatched.result.reason ?? ""}`).toBe("accepted");

            const { ack } = await sendEditOverRealBridge(
              page,
              task.target!,
              dispatched.result.normalizedPatch!,
              {
                documentRevision: dispatched.result.documentRevision,
                operationId: dispatched.result.operationId,
                applyPolicy: dispatched.result.applyPolicy,
              },
              fixture.cameraEntityId,
            );
            expect(ack.ok, `${task.id}: ${ack.error ?? ""}`).toBe(true);

            const acked = await host.ackStageRevision({
              ...req,
              projectSessionEpoch: dispatched.snapshot.projectSessionEpoch,
              appliedRevision: ack.appliedRevision,
              ok: ack.ok,
              ...(ack.operationId ? { operationId: ack.operationId } : {}),
              ...(ack.entityId ? { entityId: ack.entityId } : {}),
              appliedProps: ack.appliedProps,
              applyPolicy: ack.applyPolicy,
            });
            expect(acked.accepted, `${task.id}: ${acked.reason ?? ""}`).toBe(true);
            stageAckLatenciesMs.push(performance.now() - tPersist);
          } else if (task.kind === "slider_drag") {
            const undoBefore = snap.undoCount;
            for (const stepPatch of task.dragSteps!) {
              const cur = await host.getCreatorSessionState(req);
              const tPersist = performance.now();
              const dispatched = await host.dispatchEditCommand({
                ...req,
                command: {
                  operationId: `${task.id}-${++opIdx}`,
                  projectSessionEpoch: cur.projectSessionEpoch,
                  expectedDocumentRevision: cur.documentRevision,
                  target: task.target!,
                  patch: stepPatch,
                  applyPolicy: "live",
                  coalesceKey: task.coalesceKey,
                  source: "slider",
                },
              });
              persistLatenciesMs.push(performance.now() - tPersist);
              expect(dispatched.result.status, task.id).toBe("accepted");
              const { ack } = await sendEditOverRealBridge(
                page,
                task.target!,
                dispatched.result.normalizedPatch!,
                {
                  documentRevision: dispatched.result.documentRevision,
                  operationId: dispatched.result.operationId,
                  applyPolicy: dispatched.result.applyPolicy,
                },
                fixture.cameraEntityId,
              );
                expect(ack.ok, task.id).toBe(true);
              const acked = await host.ackStageRevision({
                ...req,
                projectSessionEpoch: dispatched.snapshot.projectSessionEpoch,
                appliedRevision: ack.appliedRevision,
                ok: ack.ok,
                ...(ack.operationId ? { operationId: ack.operationId } : {}),
                ...(ack.entityId ? { entityId: ack.entityId } : {}),
                appliedProps: ack.appliedProps,
                applyPolicy: ack.applyPolicy,
              });
              expect(acked.accepted, task.id).toBe(true);
              stageAckLatenciesMs.push(performance.now() - tPersist);
            }
            const afterDrag = await host.getCreatorSessionState(req);
            expect(afterDrag.undoCount).toBe(undoBefore + 1);
          } else if (task.kind === "undo" || task.kind === "redo") {
            const tPersist = performance.now();
            const res =
              task.kind === "undo"
                ? await host.undoEditCommand({ ...req, projectSessionEpoch: snap.projectSessionEpoch })
                : await host.redoEditCommand({ ...req, projectSessionEpoch: snap.projectSessionEpoch });
            persistLatenciesMs.push(performance.now() - tPersist);
            expect(res.result.status, task.id).toBe("accepted");
            const { ack } = await sendEditOverRealBridge(
              page,
              res.appliedCommand!.target,
              res.result.normalizedPatch!,
              {
                documentRevision: res.result.documentRevision,
                operationId: res.result.operationId,
                applyPolicy: res.result.applyPolicy,
              },
              fixture.cameraEntityId,
            );
            expect(ack.ok, task.id).toBe(true);
            const acked = await host.ackStageRevision({
              ...req,
              projectSessionEpoch: res.snapshot.projectSessionEpoch,
              appliedRevision: ack.appliedRevision,
              ok: ack.ok,
              ...(ack.operationId ? { operationId: ack.operationId } : {}),
              ...(ack.entityId ? { entityId: ack.entityId } : {}),
              appliedProps: ack.appliedProps,
              applyPolicy: ack.applyPolicy,
            });
            expect(acked.accepted, task.id).toBe(true);
              stageAckLatenciesMs.push(performance.now() - tPersist);
          }

          // Inspect REAL live Three.js / Phaser runtime inside the Chromium iframe!
          const inspected = await inspectStageFrame(page);
          expect(inspected.phase, `${task.id} must stay playing mid-run`).toBe("playing");
          expect(inspected.restartCount, `${task.id} must not restart active run`).toBe(0);
          task.verifyRuntime(inspected);
          completedTasks += 1;
        }

        // Verify explicit restart applies queued next_restart prop on Clockwork Puzzle 2D
        if (fixtureId === "clockwork-puzzle-2d") {
          await page.evaluate(async () => {
            await (window as unknown as { __HARNESS__: { restart(seed?: number, autoPlay?: boolean): Promise<unknown> } }).__HARNESS__.restart(42, true);
          });
          const afterRestart = await inspectStageFrame(page);
          expect(afterRestart.restartCount).toBe(1);
          expect((afterRestart.runtime as { liveToothCount: number }).liveToothCount).toBe(18);
          expect((afterRestart.runtime as { renderedToothCount: number }).renderedToothCount).toBe(18);
        }

        // Control group check on coastal-kart-3d: 5 complex/compound prompts MUST route to coding_agent
        if (fixtureId === "coastal-kart-3d") {
          const controlPrompts = [
            "新增一个二段跳和空中冲刺连击机制",
            "加一个第二关和最终 Boss 战",
            "把相机拉近一点，同时加个联机排行榜",
            "不要把追尾镜头拉近",
            "把最高车速调到 9999",
          ];
          for (const prompt of controlPrompts) {
            const res = await host.resolveDeclaredNaturalLanguageEdit({ ...req, text: prompt });
            expect(res.kind, `control "${prompt}"`).toBe("not_declared");
            if (res.kind === "not_declared") {
              expect(res.suggestedPath).toBe("coding_agent");
            }
          }
        }

        // Assert ZERO coding-agent invocations and ZERO engine rebuilds during all 10 declared tasks!
        totalAgentCallsDuringEdits += agentSpy.mock.calls.length;
        totalBuildCallsDuringEdits += buildSpy.mock.calls.length + compileSpy.mock.calls.length;
        expect(agentSpy).toHaveBeenCalledTimes(0);
        expect(buildSpy).toHaveBeenCalledTimes(0);
        expect(compileSpy).toHaveBeenCalledTimes(0);

        await destroyStageInBrowser(page);
      } finally {
        await destroyStageInBrowser(page);
        await host.closeProject();
      }
    }

    // 2. Real Cold-Start, Iframe Destruction/Remount, Full promoteToRevision, GC & Stale-Epoch Fault Injection!
    const ceramicDir = projectDirs["ceramic-studio-3d"];

    // Cover both other presenters too, including next_restart edits restored BEFORE the first Start.
    for (const id of ["coastal-kart-3d", "clockwork-puzzle-2d"] as const) {
      const host = new StudioHost({ playtest: createFastPassPlaytest("phase1-real-e2e-v1") });
      try {
        const opened = await host.openProject({ projectDir: projectDirs[id], autoBootstrapV1: false });
        let req = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
        const draft = await host.getCreatorSessionState(req);
        const preview = await host.startPreview({ ...req, frameAncestorsOrigin: harnessOrigin });
        await mountRealStageInBrowser(page, harnessUrl, preview.baseUrl, preview.bridgeNonce!);
        expect((await replayWithWorkbenchClient(page, host, opened, preview.bridgeNonce!)).allAcked).toBe(true);
        await startGameInStageFrame(page);
        const verifyRestored = (state: StageInspectState) => {
          for (const [entityId, patch] of Object.entries(draft.entityPatchOverlay ?? {})) {
            for (const [key, value] of Object.entries(patch)) expect(state.entities[entityId]?.[key], `${id}.${entityId}.${key}`).toEqual(value);
          }
          expect(state.tuning).toEqual(draft.documentView.values);
          if (id === "coastal-kart-3d") {
            const runtime = state.runtime as { actualThree: { kartColorHex: string; kartScale: number; gatePosX: number } };
            expect(runtime.actualThree.kartColorHex).toBe("#38bdf8");
            expect(runtime.actualThree.kartScale).toBeCloseTo(1.35, 2);
            expect(runtime.actualThree.gatePosX).toBeCloseTo(4.5, 2);
          } else {
            const runtime = state.runtime as { renderedToothCount: number; gearAlpha: number; cameraZoom: number };
            expect(runtime.renderedToothCount).toBe(18);
            expect(runtime.gearAlpha).toBeCloseTo(0.75, 2);
            expect(runtime.cameraZoom).toBeCloseTo(1.25, 2);
          }
        };
        verifyRestored(await inspectStageFrame(page));
        expect((await host.getCreatorSessionState(req)).undoCount).toBe(draft.undoCount);
        // Tear down active WebGL/Canvas iframe before checkpoint build so software rendering does not starve CPU.
        await destroyStageInBrowser(page);
        const promoted = await host.createCreatorCheckpoint({ ...req, promoteToRevision: true });
        expect(promoted.ok, `${id} checkpoint promotion: ${promoted.reason}`).toBe(true);
        await host.pruneProjectCache({ ...req, minAgeMs: 0 });
        await host.closeProject();
        const cold = await host.openProject({ projectDir: projectDirs[id], autoBootstrapV1: false });
        req = { projectId: cold.project.projectId, projectSessionId: cold.projectSessionId };
        expect((await host.getCreatorSessionState(req)).entityPatchOverlay).toBeUndefined();
        const coldPreview = await host.startPreview({ ...req, frameAncestorsOrigin: harnessOrigin });
        await mountRealStageInBrowser(page, harnessUrl, coldPreview.baseUrl, coldPreview.bridgeNonce!);
        await startGameInStageFrame(page);
        verifyRestored(await inspectStageFrame(page)); // No Workbench replay in this new iframe.
        await destroyStageInBrowser(page);
      } finally {
        await destroyStageInBrowser(page);
        await host.closeProject();
      }
    }

    // 2A. Reopen ceramic-studio-3d in a brand-new StudioHost (process restart simulation) ->
    //     mount brand-new iframe -> replay unsealed draft overlay -> verify 100% real Three.js restoration!
    const hostRestarted = new StudioHost({ playtest: createFastPassPlaytest("phase1-real-e2e-v1") });
    let oldSessionEpoch = 0;
    try {
      const reopened = await hostRestarted.openProject({ projectDir: ceramicDir, autoBootstrapV1: false });
      const req = { projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId };
      const restoredSnap = await hostRestarted.getCreatorSessionState(req);
      oldSessionEpoch = restoredSnap.projectSessionEpoch;
      expect(restoredSnap.dirty).toBe(true);
      expect(restoredSnap.entityPatchOverlay?.["ceramic-vase"]).toMatchObject({ color: "#22c55e", posY: 1.15 });
      expect(restoredSnap.entityPatchOverlay?.["studio-camera"]).toMatchObject({ fov: 38, cameraHeight: 2.6 });

      const preview = await hostRestarted.startPreview({ ...req, frameAncestorsOrigin: harnessOrigin });
      await mountRealStageInBrowser(page, harnessUrl, preview.baseUrl, preview.bridgeNonce!);
      await startGameInStageFrame(page);

      // Exercise the product's actual Workbench client AND PreviewBridgeClient, not a manual protocol imitation.
      const replay = await replayWithWorkbenchClient(page, hostRestarted, reopened, preview.bridgeNonce!);
      expect(replay.allAcked).toBe(true);
      expect(replay.replayedEntities).toBe(Object.keys(restoredSnap.entityPatchOverlay ?? {}).length);
      const acknowledged = await hostRestarted.getCreatorSessionState(req);
      expect(acknowledged.activeRuntimeRevision).toBe(restoredSnap.documentRevision);
      expect(acknowledged.undoCount).toBe(restoredSnap.undoCount);
      const afterRemount = await inspectStageFrame(page);
      expect((afterRemount.runtime as { vaseColorHex: string }).vaseColorHex).toBe("#22c55e");
      expect((afterRemount.runtime as { vasePosY: number }).vasePosY).toBeCloseTo(1.15, 2);
      expect((afterRemount.runtime as { cameraFov: number }).cameraFov).toBe(38);
      expect(afterRemount.tuning.wheelSpinSpeed).toBe(90);

      // Tear down the Three.js iframe before building the promoted revision so software WebGL does not starve CPU.
      await destroyStageInBrowser(page);

      // 2B. Save unpromoted CAS draft checkpoint + promote complete document to official v2 + aggressive GC!
      const draftCkpt = await hostRestarted.createCreatorCheckpoint({ ...req, label: "Pre-v2 draft" });
      expect(draftCkpt.ok).toBe(true);

      const tPromote = performance.now();
      const promoted = await hostRestarted.createCreatorCheckpoint({
        ...req,
        label: "Real v2 Ceramic Studio",
        promoteToRevision: true,
      });
      promoteToRevisionMs = Math.round((performance.now() - tPromote) * 100) / 100;
      expect(promoted.ok, promoted.reason).toBe(true);
      expect(promoted.committedRevision).toBe(2);

      // Aggressive CAS GC with minAgeMs: 0 MUST retain both checkpoint and v2!
      await hostRestarted.pruneProjectCache({ ...req, minAgeMs: 0 });
    } finally {
      await destroyStageInBrowser(page);
      await hostRestarted.closeProject();
    }

    // 2C. Cold boot v2 in a THIRD StudioHost + brand-new iframe with ZERO draft replay ->
    //     Three.js scene MUST hydrate 100% directly from built #pm-editable-document!
    const hostColdBoot = new StudioHost({ playtest: createFastPassPlaytest("phase1-real-e2e-v1") });
    try {
      const reopenedV2 = await hostColdBoot.openProject({ projectDir: ceramicDir, autoBootstrapV1: false });
      expect(reopenedV2.pointers.previewRev).toBe(2);
      const reqV2 = { projectId: reopenedV2.project.projectId, projectSessionId: reopenedV2.projectSessionId };
      const cleanSession = await hostColdBoot.getCreatorSessionState(reqV2);
      expect(cleanSession.dirty).toBe(false);
      expect(cleanSession.entityPatchOverlay).toBeUndefined();

      const previewV2 = await hostColdBoot.startPreview({ ...reqV2, frameAncestorsOrigin: harnessOrigin });
      await mountRealStageInBrowser(page, harnessUrl, previewV2.baseUrl, previewV2.bridgeNonce!);
      await startGameInStageFrame(page);

      // ZERO draft replay sent! Pure cold-boot from embedded #pm-editable-document + config.json!
      const coldBooted = await inspectStageFrame(page);
      expect((coldBooted.runtime as { vaseColorHex: string }).vaseColorHex).toBe("#22c55e");
      expect((coldBooted.runtime as { vasePosY: number }).vasePosY).toBeCloseTo(1.15, 2);
      expect((coldBooted.runtime as { cameraFov: number }).cameraFov).toBe(38);
      expect((coldBooted.runtime as { lampIntensity: number }).lampIntensity).toBeCloseTo(2.8, 2);
      expect(coldBooted.tuning.wheelSpinSpeed).toBe(90);
      await destroyStageInBrowser(page);

      // 2D. Switch project + verify stale epoch & forged ACK are strictly rejected!
      const switched = await hostColdBoot.openProject({
        projectDir: projectDirs["clockwork-puzzle-2d"],
        autoBootstrapV1: false,
      });
      const switchedReq = { projectId: switched.project.projectId, projectSessionId: switched.projectSessionId };
      const switchedSnap = await hostColdBoot.getCreatorSessionState(switchedReq);
      const staleAck = await hostColdBoot.ackStageRevision({
        ...switchedReq,
        projectSessionEpoch: oldSessionEpoch + 999,
        appliedRevision: 1,
        ok: true,
        operationId: "late-from-old-iframe",
        entityId: "ceramic-vase",
        appliedProps: { color: "#22c55e" },
        applyPolicy: "live",
      });
      expect(staleAck.accepted).toBe(false);
      expect(staleAck.reason).toBe("STALE_EPOCH");

      const forgedAck = await hostColdBoot.ackStageRevision({
        ...switchedReq,
        projectSessionEpoch: switchedSnap.projectSessionEpoch,
        appliedRevision: switchedSnap.documentRevision,
        ok: true,
        operationId: "forged-op-id",
        entityId: "master-gear",
        appliedProps: { opacity: 0.5 },
        applyPolicy: "live",
      });
      expect(forgedAck.accepted).toBe(false);
      expect(forgedAck.reason).toBe("ACK_COMMAND_MISMATCH");
    } finally {
      await destroyStageInBrowser(page);
      await hostColdBoot.closeProject();
    }
    } finally {
      await destroyStageInBrowser(page);
      await page.close().catch(() => {});
    }

    // Final stop-line assertions & exact measured report!
    expect(pageErrors).toEqual([]);
    expect(completedTasks).toBe(30);
    expect(totalAgentCallsDuringEdits).toBe(0);
    expect(totalBuildCallsDuringEdits).toBe(0);

    const stageAckP95 = percentile(stageAckLatenciesMs, 95);
    const persistP95 = percentile(persistLatenciesMs, 95);
    const nlResolveP95 = percentile(nlResolveLatenciesMs, 95);

    expect(stageAckP95).toBeLessThan(isSlowCi ? 5_000 : 100);
    expect(persistP95).toBeLessThan(isSlowCi ? 5_000 : 300);
    expect(nlResolveP95).toBeLessThan(isSlowCi ? 5_000 : 2000);

    console.log(
      `[Phase1-RealBrowser-E2E] 30/30 real browser tasks passed across Racing3D + CeramicStudio3D + ClockworkPuzzle2D | ` +
        `codingAgent=${totalAgentCallsDuringEdits} fullBuilds=${totalBuildCallsDuringEdits} | ` +
        `hostDispatchToConfirmedAck_p95=${stageAckP95}ms (interactive target <100ms) | realPersist_p95=${persistP95}ms (interactive target <300ms) | ` +
        `realNlResolve_p95=${nlResolveP95}ms (interactive target <2000ms) | realPromoteToRevision=${promoteToRevisionMs}ms | ` +
        `remountReplay=100% | coldBootZeroReplay=100% | gcRetained=true | staleEpochBlocked=true | ` +
        `lane=${isSlowCi ? "CI correctness (5000ms ceiling; interactive targets reported only)" : "local performance targets"} | ` +
        `gpu=${forceSoftwareGL ? "forced SwiftShader" : "browser default"}`,
    );
  }, e2eTimeoutMs);

  it("Round 3 Lane B Real Browser E2E: point-to-edit color/scale/camera zoom with real pixel + ACK verification, undo/redo, in-game restart & reopen persistence, 30-run latency report, and Wave 2D post-commit handoff", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-r3b-point-edit-e2e-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "clockwork-puzzle-2d");

    const page = await browser.newPage({ viewport: { width: 1024, height: 640 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // Allow freezing ONLY the stage iframe's rAF during point-edit capture so the frozen overlay
    // snapshot matches the exact same frame tick while keeping the game live at 60fps during submit & playback.
    await page.addInitScript(() => {
      const origRaf = window.requestAnimationFrame.bind(window);
      const pending: Array<FrameRequestCallback> = [];
      let frozen = false;
      const schedule = (cb: FrameRequestCallback): number => {
        if (frozen) {
          pending.push(cb);
          return pending.length;
        }
        return origRaf((ts) => {
          if (frozen) {
            pending.push(cb);
            return;
          }
          cb(ts);
        });
      };
      Object.defineProperty(window, "__PM_TEST_SET_RAF_FROZEN__", {
        value: (next: boolean) => {
          frozen = Boolean(next);
          if (!frozen) {
            const batch = pending.splice(0);
            for (const cb of batch) schedule(cb);
          }
        },
        configurable: true,
      });
      window.requestAnimationFrame = schedule;
    });

    const captureCanvasPngDataUrl = async (): Promise<string> => {
      const buf = await page.screenshot({ clip: { x: 0, y: 0, width: 960, height: 540 }, type: "png" });
      return `data:image/png;base64,${buf.toString("base64")}`;
    };

    const measureCanvasPixels = async (
      pngDataUrl: string,
      region: { x: number; y: number; w: number; h: number; ring?: { x: number; y: number; inner: number; outer: number } },
    ): Promise<{ r: number; g: number; b: number; nonBgCount: number; totalCount: number }> => {
      return page.evaluate(
        ({ dataUrl, rect }) =>
          new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
              const canvas = document.createElement("canvas");
              canvas.width = img.naturalWidth || 960;
              canvas.height = img.naturalHeight || 540;
              const ctx = canvas.getContext("2d");
              if (!ctx) return reject(new Error("2D context unavailable"));
              ctx.drawImage(img, 0, 0);
              const sx = Math.max(0, Math.floor((rect.x / 960) * canvas.width));
              const sy = Math.max(0, Math.floor((rect.y / 540) * canvas.height));
              const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil((rect.w / 960) * canvas.width)));
              const sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil((rect.h / 540) * canvas.height)));
              const data = ctx.getImageData(sx, sy, sw, sh).data;
              let rSum = 0;
              let gSum = 0;
              let bSum = 0;
              let nonBgCount = 0;
              let totalCount = 0;
              for (let i = 0; i < data.length; i += 4) {
                if (rect.ring) {
                  const pixel = i / 4;
                  const dx = ((sx + pixel % sw + 0.5) * 960) / canvas.width - rect.ring.x;
                  const dy = ((sy + Math.floor(pixel / sw) + 0.5) * 540) / canvas.height - rect.ring.y;
                  const distanceSquared = dx * dx + dy * dy;
                  if (distanceSquared < rect.ring.inner ** 2 || distanceSquared > rect.ring.outer ** 2) continue;
                }
                totalCount += 1;
                const r = data[i]!;
                const g = data[i + 1]!;
                const b = data[i + 2]!;
                rSum += r;
                gSum += g;
                bSum += b;
                // Background is #1e293b (30, 41, 59) with grid lines #334155 (51, 65, 85)
                const distBg = Math.abs(r - 30) + Math.abs(g - 41) + Math.abs(b - 59);
                const distGrid = Math.abs(r - 51) + Math.abs(g - 65) + Math.abs(b - 85);
                if (distBg > 45 && distGrid > 45) nonBgCount += 1;
              }
              if (totalCount === 0) return reject(new Error("The evidence region contains no pixels"));
              resolve({
                r: Math.round(rSum / totalCount),
                g: Math.round(gSum / totalCount),
                b: Math.round(bSum / totalCount),
                nonBgCount,
                totalCount,
              });
            };
            img.onerror = () => reject(new Error("Failed to decode PNG"));
            img.src = dataUrl;
          }),
        { dataUrl: pngDataUrl, rect: region },
      );
    };

    const computeFrameDiffRatio = async (pngA: string, pngB: string): Promise<number> => {
      return page.evaluate(
        ({ a, b }) =>
          new Promise<number>((resolve, reject) => {
            const load = (src: string) =>
              new Promise<HTMLImageElement>((res, rej) => {
                const i = new Image();
                i.onload = () => res(i);
                i.onerror = () => rej(new Error("decode failed"));
                i.src = src;
              });
            void Promise.all([load(a), load(b)])
              .then(([ia, ib]) => {
                const w = ia.naturalWidth || 960;
                const h = ia.naturalHeight || 540;
                const read = (img: HTMLImageElement) => {
                  const c = document.createElement("canvas");
                  c.width = w;
                  c.height = h;
                  const ctx = c.getContext("2d")!;
                  ctx.drawImage(img, 0, 0);
                  return ctx.getImageData(0, 0, w, h).data;
                };
                const da = read(ia);
                const db = read(ib);
                let changed = 0;
                const total = w * h;
                for (let i = 0; i < da.length; i += 4) {
                  if (
                    Math.abs(da[i]! - db[i]!) +
                      Math.abs(da[i + 1]! - db[i + 1]!) +
                      Math.abs(da[i + 2]! - db[i + 2]!) >
                    24
                  ) {
                    changed += 1;
                  }
                }
                resolve(changed / total);
              })
              .catch(reject);
          }),
        { a: pngA, b: pngB },
      );
    };

    const waitTwoFrames = async () => {
      const frame = await getStageFrame(page);
      await frame.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
    };

    const setStageRafFrozen = async (frozen: boolean) => {
      const frame = await getStageFrame(page);
      await frame.evaluate((val) => {
        (window as unknown as { __PM_TEST_SET_RAF_FROZEN__?: (v: boolean) => void }).__PM_TEST_SET_RAF_FROZEN__?.(val);
      }, frozen);
    };

    const pickWithFrozenFrame = async (normX: number, normY: number) => {
      await setStageRafFrozen(true);
      try {
        return await page.evaluate(
          ({ x, y }) =>
            (window as unknown as {
              __POINT_EDIT_SESSION__: {
                pickPoint(nx: number, ny: number): Promise<{ entityId: string | null; appliedRevision: number | null; tick: number | null }>;
              };
            }).__POINT_EDIT_SESSION__.pickPoint(x, y),
          { x: normX, y: normY },
        );
      } finally {
        await setStageRafFrozen(false);
      }
    };

    const submitPointEditPrompt = async (text: string) =>
      page.evaluate(
        (promptText) =>
          (window as unknown as {
            __POINT_EDIT_SESSION__: {
              submitPrompt(t: string): Promise<{
                totalMs: number;
                nlResolveMs: number | null;
                hostDispatchMs: number | null;
                stagePatchMs: number | null;
                hostAckMs: number | null;
                remainingInput: string;
                remainingAttachments: number;
                newNotes: Array<{ role: string; text: string; subtext?: string }>;
                newToasts: string[];
                snapshot: { documentRevision: number; lastStageAckRevision: number; activeRuntimeRevision: number };
              }>;
            };
          }).__POINT_EDIT_SESSION__.submitPrompt(promptText),
        text,
      );

    const mountWorkbenchSession = async (
      host: StudioHost,
      project: Awaited<ReturnType<StudioHost["getProjectState"]>>,
      preview: Awaited<ReturnType<StudioHost["startPreview"]>>,
    ) => {
      const rpcName = `__pointEditWorkbenchRpc${++replayBindingSequence}`;
      await page.exposeBinding(rpcName, async (_source, method: string, request: unknown) => {
        if (method === "getCreatorSessionState") {
          return host.getCreatorSessionState(request as Parameters<StudioHost["getCreatorSessionState"]>[0]);
        }
        if (method === "resolveDeclaredNaturalLanguageEdit") {
          return host.resolveDeclaredNaturalLanguageEdit(
            request as Parameters<StudioHost["resolveDeclaredNaturalLanguageEdit"]>[0],
          );
        }
        if (method === "dispatchEditCommand") {
          return host.dispatchEditCommand(request as Parameters<StudioHost["dispatchEditCommand"]>[0]);
        }
        if (method === "ackStageRevision") {
          return host.ackStageRevision(request as Parameters<StudioHost["ackStageRevision"]>[0]);
        }
        if (method === "undoEditCommand") {
          return host.undoEditCommand(request as Parameters<StudioHost["undoEditCommand"]>[0]);
        }
        if (method === "redoEditCommand") {
          return host.redoEditCommand(request as Parameters<StudioHost["redoEditCommand"]>[0]);
        }
        if (method === "captureStageFrame") {
          const rect = request as { x: number; y: number; width: number; height: number };
          const buf = await page.screenshot({
            clip: {
              x: Math.max(0, Math.floor(rect.x)),
              y: Math.max(0, Math.floor(rect.y)),
              width: Math.max(2, Math.floor(rect.width)),
              height: Math.max(2, Math.floor(rect.height)),
            },
            type: "png",
          });
          return `data:image/png;base64,${buf.toString("base64")}`;
        }
        throw new Error(`Unexpected point-edit RPC: ${method}`);
      });

      const hasBundle = await page.evaluate(
        () => typeof (window as unknown as { __mountPointEditWorkbench?: unknown }).__mountPointEditWorkbench === "function",
      );
      if (!hasBundle) {
        await page.addScriptTag({ content: await getPointEditWorkbenchBundle() });
      }
      await page.evaluate(
        ({ p, prev, rpc }) =>
          (window as unknown as {
            __mountPointEditWorkbench(args: { project: unknown; preview: unknown; rpcName: string }): Promise<unknown>;
          }).__mountPointEditWorkbench({ project: p, preview: prev, rpcName: rpc }),
        { p: project, prev: preview, rpc: rpcName },
      );
    };

    const disposeWorkbenchSession = async () => {
      await page.evaluate(() => {
        (window as unknown as { __POINT_EDIT_SESSION__?: { dispose(): void } }).__POINT_EDIT_SESSION__?.dispose();
      }).catch(() => {});
    };

    const totalSubmitLatenciesMs: number[] = [];
    const nlResolveLatenciesMs: number[] = [];
    const hostDispatchLatenciesMs: number[] = [];
    const stagePatchLatenciesMs: number[] = [];
    const hostAckLatenciesMs: number[] = [];

    try {
      // 1. Create materialized real playable project and boot in Chromium
      const host1 = new StudioHost({ playtest: createFastPassPlaytest("r3b-point-edit-e2e-v1") });
      try {
        const { req } = await createMaterializedStudioProject(host1, "clockwork-puzzle-2d", projectDir);
        const projectSnap = await host1.getProjectState();
        expect(projectSnap.pointers.previewRev).toBe(1);
        const preview = await host1.startPreview({ ...req, frameAncestorsOrigin: harnessOrigin });
        await mountRealStageInBrowser(page, harnessUrl, preview.baseUrl, preview.bridgeNonce!);
        await startGameInStageFrame(page);

        // Spy on real StudioHost & EngineAdapter to assert 0 coding-agent calls and 0 rebuilds!
        const activeEngine = (host1 as unknown as {
          activeProject: { engine: { build: (...a: unknown[]) => unknown; validateAndBuild: (...a: unknown[]) => unknown } };
        }).activeProject.engine;
        const agentSpy = vi.spyOn(host1, "submitAgentTurn");
        const buildSpy = vi.spyOn(activeEngine, "build");
        const compileSpy = vi.spyOn(activeEngine, "validateAndBuild");

        await mountWorkbenchSession(host1, projectSnap, preview);
        await waitTwoFrames();

        // Sample a full ring of fill inside the teeth and stroke so the rotating spoke cannot dominate.
        const gearRim = { x: 273, y: 213, w: 94, h: 94, ring: { x: 320, y: 260, inner: 42, outer: 47 } };
        const basePng = await captureCanvasPngDataUrl();
        const baseGearRim = await measureCanvasPixels(basePng, gearRim);
        const baseGearArea = await measureCanvasPixels(basePng, { x: 200, y: 140, w: 240, h: 240 });
        const baseGate = await measureCanvasPixels(basePng, { x: 748, y: 258, w: 24, h: 24 });
        // Brass #d4a24c -> warm yellow-orange; Gate #22c55e -> green
        expect(baseGearRim.r).toBeGreaterThan(170);
        expect(baseGearRim.g).toBeGreaterThan(120);
        expect(baseGate.g).toBeGreaterThan(160);

        // 1A. Color edit on master-gear via Chinese pronoun ("把这个改成红色")
        const pickGear1 = await pickWithFrozenFrame(0.33, 0.48);
        expect(pickGear1.entityId).toBe("master-gear");
        expect(pickGear1.appliedRevision).toBe(0);
        const compoundPrompt = "make this bigger smaller";
        expect(await submitPointEditPrompt(compoundPrompt)).toMatchObject({
          remainingInput: compoundPrompt,
          remainingAttachments: 1,
          hostDispatchMs: null,
          stagePatchMs: null,
          snapshot: { documentRevision: 0 },
        });
        await waitTwoFrames(); // Let tick advance naturally while user types!
        const colorRes = await submitPointEditPrompt("把这个改成红色");
        expect(colorRes.remainingInput).toBe("");
        expect(colorRes.newNotes.some((n) => n.role === "user" && n.text === "把这个改成红色")).toBe(true);
        expect(colorRes.newNotes.some((n) => n.role === "agent" && n.text.includes("舞台已更新"))).toBe(true);
        expect(colorRes.snapshot.documentRevision).toBe(1);
        expect(colorRes.snapshot.lastStageAckRevision).toBe(1);
        await waitTwoFrames();

        const afterColorPng = await captureCanvasPngDataUrl();
        const afterColorRim = await measureCanvasPixels(afterColorPng, gearRim);
        const afterColorGate = await measureCanvasPixels(afterColorPng, { x: 748, y: 258, w: 24, h: 24 });
        expect(afterColorRim.r).toBeGreaterThan(200);
        expect(afterColorRim.g).toBeLessThan(100);
        expect(afterColorGate.g).toBeGreaterThan(160); // Gate untouched!
        expect(((await inspectStageFrame(page)).runtime as { gearFillHex: string }).gearFillHex).toBe("#ef4444");

        // 1B. Scale edit on master-gear ("把这个尺寸调到 1.5")
        const pickGear2 = await pickWithFrozenFrame(0.33, 0.48);
        expect(pickGear2.entityId).toBe("master-gear");
        expect(pickGear2.appliedRevision).toBe(1);
        await waitTwoFrames();
        const scaleRes = await submitPointEditPrompt("把这个尺寸调到 1.5");
        expect(scaleRes.newNotes.some((n) => n.role === "agent" && n.text.includes("舞台已更新"))).toBe(true);
        expect(scaleRes.snapshot.documentRevision).toBe(2);
        await waitTwoFrames();

        const afterScalePng = await captureCanvasPngDataUrl();
        const afterScaleArea = await measureCanvasPixels(afterScalePng, { x: 200, y: 140, w: 240, h: 240 });
        expect(afterScaleArea.nonBgCount).toBeGreaterThan(baseGearArea.nonBgCount * 1.4);
        expect(((await inspectStageFrame(page)).runtime as { gearScale: number }).gearScale).toBeCloseTo(1.5, 2);

        // 1C. Camera zoom edit ("镜头拉近一点")
        const pickGear3 = await pickWithFrozenFrame(0.33, 0.48);
        expect(pickGear3.entityId).toBe("master-gear");
        await waitTwoFrames();
        const camRes = await submitPointEditPrompt("镜头拉近一点");
        expect(camRes.newNotes.some((n) => n.role === "agent" && n.text.includes("舞台已更新"))).toBe(true);
        expect(camRes.snapshot.documentRevision).toBe(3);
        await waitTwoFrames();

        const afterCamPng = await captureCanvasPngDataUrl();
        const camDiffRatio = await computeFrameDiffRatio(afterScalePng, afterCamPng);
        expect(camDiffRatio).toBeGreaterThan(0.05);
        expect(((await inspectStageFrame(page)).runtime as { cameraZoom: number }).cameraZoom).toBeCloseTo(1.1, 2);

        // 1D. Switch point-pick to exit-gate + English color name ("make this blue")
        const pickGate = await pickWithFrozenFrame(0.79, 0.49);
        expect(pickGate.entityId).toBe("exit-gate");
        await waitTwoFrames();
        const gateRes = await submitPointEditPrompt("make this blue");
        expect(gateRes.newNotes.some((n) => n.role === "agent" && n.text.includes("舞台已更新"))).toBe(true);
        expect(gateRes.snapshot.documentRevision).toBe(4);
        await waitTwoFrames();
        const inspectedAfterGate = await inspectStageFrame(page);
        expect((inspectedAfterGate.runtime as { gateFillHex: string }).gateFillHex).toBe("#3b82f6");
        expect((inspectedAfterGate.runtime as { gearFillHex: string }).gearFillHex).toBe("#ef4444");

        // Verify playable commit pointer remained at v1 while documentRevision incremented to 4
        expect((await host1.getProjectState()).pointers.previewRev).toBe(1);

        // 1E. Command Undo & Redo with real Stage ACK + runtime & pixel verification
        const undoOut = await page.evaluate(() =>
          (window as unknown as {
            __POINT_EDIT_SESSION__: { undo(): Promise<{ ok: boolean; stageAckConfirmed?: boolean }> };
          }).__POINT_EDIT_SESSION__.undo(),
        );
        expect(undoOut.ok).toBe(true);
        expect(undoOut.stageAckConfirmed).toBe(true);
        await waitTwoFrames();
        expect(((await inspectStageFrame(page)).runtime as { gateFillHex: string }).gateFillHex).toBe("#22c55e");

        const redoOut = await page.evaluate(() =>
          (window as unknown as {
            __POINT_EDIT_SESSION__: { redo(): Promise<{ ok: boolean; stageAckConfirmed?: boolean }> };
          }).__POINT_EDIT_SESSION__.redo(),
        );
        expect(redoOut.ok).toBe(true);
        expect(redoOut.stageAckConfirmed).toBe(true);
        await waitTwoFrames();
        expect(((await inspectStageFrame(page)).runtime as { gateFillHex: string }).gateFillHex).toBe("#3b82f6");

        // 1F. In-game restart preserves live draft AND invalidates pre-restart point selection!
        const stalePick = await pickWithFrozenFrame(0.33, 0.48);
        expect(stalePick.entityId).toBe("master-gear");
        const restarted = await page.evaluate(() =>
          (window as unknown as { __POINT_EDIT_SESSION__: { restartStage(seed: number, autoPlay: boolean): Promise<boolean> } })
            .__POINT_EDIT_SESSION__.restartStage(42, true),
        );
        expect(restarted).toBe(true);
        await waitTwoFrames();
        const afterRestart = await inspectStageFrame(page);
        expect(afterRestart.restartCount).toBe(1);
        expect((afterRestart.runtime as { gearFillHex: string }).gearFillHex).toBe("#ef4444");
        expect((afterRestart.runtime as { gearScale: number }).gearScale).toBeCloseTo(1.5, 2);
        expect((afterRestart.runtime as { cameraZoom: number }).cameraZoom).toBeCloseTo(1.1, 2);
        expect((afterRestart.runtime as { gateFillHex: string }).gateFillHex).toBe("#3b82f6");

        // Pre-restart point selection MUST reject cleanly with zero writes!
        const docRevBeforeStale = (await host1.getCreatorSessionState(req)).documentRevision;
        const staleSubmit = await submitPointEditPrompt("把这个改成金色");
        expect(staleSubmit.remainingInput).toBe("把这个改成金色");
        expect(staleSubmit.remainingAttachments).toBe(1);
        expect(staleSubmit.newToasts.some((t) => t.includes("重新点选"))).toBe(true);
        expect((await host1.getCreatorSessionState(req)).documentRevision).toBe(docRevBeforeStale);
        await page.evaluate(() => {
          (window as unknown as { __POINT_EDIT_SESSION__: { resetComposerAttachments(): void } })
            .__POINT_EDIT_SESSION__.resetComposerAttachments();
        });

        expect(agentSpy).toHaveBeenCalledTimes(0);
        expect(buildSpy).toHaveBeenCalledTimes(0);
        expect(compileSpy).toHaveBeenCalledTimes(0);

        await disposeWorkbenchSession();
        await destroyStageInBrowser(page);
      } finally {
        await disposeWorkbenchSession();
        await destroyStageInBrowser(page);
        await host1.closeProject();
      }

      // 2. Project Close & Reopen Persistence + 30-run warmed latency benchmark + Wave 2D Agent commit handoff!
      let agentEditVariant: "unrelated_with_entity_conflict" | "unrelated_param_only" = "unrelated_with_entity_conflict";
      const host2 = new StudioHost({
        playtest: createFastPassPlaytest("r3b-point-edit-e2e-v1"),
        codingSessionFactory: ({ initialSnapshot }) => {
          const base = createDeterministicStudioSession(initialSnapshot);
          return {
            ...base,
            async run(turnReq) {
              const filename =
                agentEditVariant === "unrelated_with_entity_conflict"
                  ? "wave2d-agent-commit-v2.ts"
                  : "wave2d-agent-commit-v3.ts";
              await writeFile(
                path.join(turnReq.workspaceDir, "src", filename),
                `export const WAVE2D_COMMIT = ${JSON.stringify(filename)};\n`,
                "utf8",
              );
              return base.run(turnReq);
            },
          };
        },
      });

      try {
        const reopened = await host2.openProject({ projectDir, autoBootstrapV1: false });
        expect(reopened.pointers.previewRev).toBe(1);
        const req2 = { projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId };
        const persistedDraft = await host2.getCreatorSessionState(req2);
        expect(persistedDraft.dirty).toBe(true);
        expect(persistedDraft.documentRevision).toBe(6);
        expect(persistedDraft.entityPatchOverlay?.["master-gear"]).toMatchObject({ tint: "#ef4444", scale: 1.5 });
        expect(persistedDraft.entityPatchOverlay?.["puzzle-camera"]).toMatchObject({ cameraZoom: 1.1 });
        expect(persistedDraft.entityPatchOverlay?.["exit-gate"]).toMatchObject({ tint: "#3b82f6" });

        // Remount fresh iframe and replay persisted draft via real Workbench client!
        const preview2 = await host2.startPreview({ ...req2, frameAncestorsOrigin: harnessOrigin });
        await mountRealStageInBrowser(page, harnessUrl, preview2.baseUrl, preview2.bridgeNonce!);
        await startGameInStageFrame(page);
        const replay = await replayWithWorkbenchClient(page, host2, reopened, preview2.bridgeNonce!);
        expect(replay.allAcked).toBe(true);
        await waitTwoFrames();

        const restoredRuntime = (await inspectStageFrame(page)).runtime as {
          gearFillHex: string;
          gearScale: number;
          cameraZoom: number;
          gateFillHex: string;
        };
        expect(restoredRuntime.gearFillHex).toBe("#ef4444");
        expect(restoredRuntime.gearScale).toBeCloseTo(1.5, 2);
        expect(restoredRuntime.cameraZoom).toBeCloseTo(1.1, 2);
        expect(restoredRuntime.gateFillHex).toBe("#3b82f6");

        // 2B. Warm 30-iteration point-to-edit latency measurement (real Workbench -> Host -> Chromium Stage ACK)
        await mountWorkbenchSession(host2, reopened, preview2);
        const activeEngine2 = (host2 as unknown as {
          activeProject: { engine: { build: (...a: unknown[]) => unknown; validateAndBuild: (...a: unknown[]) => unknown } };
        }).activeProject.engine;
        const agentSpy2 = vi.spyOn(host2, "submitAgentTurn");
        const buildSpy2 = vi.spyOn(activeEngine2, "build");
        const compileSpy2 = vi.spyOn(activeEngine2, "validateAndBuild");

        // Warm-up run
        await pickWithFrozenFrame(0.33, 0.48);
        const warmRes = await submitPointEditPrompt("把这个改成金色");
        expect(warmRes.newNotes.some((n) => n.role === "agent" && n.text.includes("舞台已更新"))).toBe(true);

        const benchPrompts = [
          "把这个改成天蓝色",
          "把这个改成翠绿色",
          "把这个改成红色",
          "make this gold",
          "把这个尺寸调到 1.2",
          "set this scale to 1.4",
        ];
        for (let i = 0; i < 30; i++) {
          const picked = await pickWithFrozenFrame(0.33, 0.48);
          expect(picked.entityId).toBe("master-gear");
          const out = await submitPointEditPrompt(benchPrompts[i % benchPrompts.length]!);
          expect(
            out.newNotes.some((n) => n.role === "agent" && n.text.includes("舞台已更新")),
            "Iteration " + i + " · " + [...out.newToasts, ...out.newNotes.map((note) => note.text)].join(" | "),
          ).toBe(true);
          totalSubmitLatenciesMs.push(out.totalMs);
          if (out.nlResolveMs !== null) nlResolveLatenciesMs.push(out.nlResolveMs);
          if (out.hostDispatchMs !== null) hostDispatchLatenciesMs.push(out.hostDispatchMs);
          if (out.stagePatchMs !== null) stagePatchLatenciesMs.push(out.stagePatchMs);
          if (out.hostAckMs !== null) hostAckLatenciesMs.push(out.hostAckMs);
        }
        expect(agentSpy2).toHaveBeenCalledTimes(0);
        expect(buildSpy2).toHaveBeenCalledTimes(0);
        expect(compileSpy2).toHaveBeenCalledTimes(0);
        expect((await host2.getProjectState()).pointers.previewRev).toBe(1);

        // 2C. Subsequent normal Agent commit v2 with BOTH independent param draft AND entity point-edit drafts:
        //     verifies Wave 2D compatible param replay + entity draft conflict archiving & honest UI notice!
        const beforeCommitSession = await host2.getCreatorSessionState(req2);
        const paramDraftRes = await host2.dispatchEditCommand({
          ...req2,
          command: {
            operationId: "r3b-param-conveyor-150",
            projectSessionEpoch: beforeCommitSession.projectSessionEpoch,
            expectedDocumentRevision: beforeCommitSession.documentRevision,
            target: { kind: "param", key: "conveyorSpeed" },
            patch: { conveyorSpeed: 150 },
            applyPolicy: "live",
            source: "slider",
          },
        });
        expect(paramDraftRes.result.status).toBe("accepted");

        // Close iframe before agent build so CPU isn't starved
        await disposeWorkbenchSession();
        await destroyStageInBrowser(page);

        agentEditVariant = "unrelated_with_entity_conflict";
        const stateBeforeV2 = await host2.getProjectState();
        const commitV2 = await host2.submitAgentTurn({
          ...req2,
          prompt: "Add an unrelated metadata module for v2",
          expectedRevision: stateBeforeV2.pointers.previewRev ?? 1,
          expectedCasVersion: stateBeforeV2.pointers.casVersion,
        });
        expect(commitV2.committed, commitV2.errorMessage).toBe(true);
        expect(commitV2.revision?.revision).toBe(2);

        const afterV2Session = await host2.getCreatorSessionState(req2);
        expect(afterV2Session.documentView.values.conveyorSpeed).toBe(150);
        expect(afterV2Session.postCommitHandoff).toMatchObject({
          status: "archived_conflict",
          committedRevision: 2,
          replayedParamKeys: ["conveyorSpeed"],
          conflicts: expect.arrayContaining([
            expect.objectContaining({ kind: "entity_or_asset_draft", key: expect.stringMatching(/^master-gear\./) }),
          ]),
        });
        const archiveFile = afterV2Session.postCommitHandoff?.archivedJournalFile;
        expect(archiveFile).toMatch(/^journal-before-source-change-.*\.json$/);
        const archivedRaw = await readFile(path.join(projectDir, ".pressmake", "creator-session", archiveFile!), "utf8");
        expect(archivedRaw).toContain("master-gear");

        const projectedV2Notice = await page.evaluate(
          ({ sessionSnap, specs }) =>
            (window as unknown as {
              __projectPostCommitDraftHandoff(args: {
                revision: number;
                sessionSnapshot: unknown;
                dirtyParamPatch: Record<string, number | boolean>;
                previousSpecs: unknown[];
              }): { draftToSync: Record<string, number | boolean>; notices: string[] };
            }).__projectPostCommitDraftHandoff({
              revision: 2,
              sessionSnapshot: sessionSnap,
              dirtyParamPatch: { conveyorSpeed: 150 },
              previousSpecs: specs,
            }),
          { sessionSnap: afterV2Session, specs: reopened.config?.specs ?? [] },
        );
        expect(projectedV2Notice.draftToSync).toEqual({ conveyorSpeed: 150 });
        expect(projectedV2Notice.notices.join(" ")).toContain("已保留未冲突的独立滑条草稿");
        expect(projectedV2Notice.notices.join(" ")).toContain("已归档保护而未覆盖新版");

        // 2D. Subsequent normal Agent commit v3 with ONLY compatible param draft (conveyorSpeed=150) => clean replayed!
        agentEditVariant = "unrelated_param_only";
        const stateBeforeV3 = await host2.getProjectState();
        const commitV3 = await host2.submitAgentTurn({
          ...req2,
          prompt: "Add a second unrelated metadata module for v3",
          expectedRevision: stateBeforeV3.pointers.previewRev ?? 2,
          expectedCasVersion: stateBeforeV3.pointers.casVersion,
        });
        expect(commitV3.committed, commitV3.errorMessage).toBe(true);
        expect(commitV3.revision?.revision).toBe(3);

        const afterV3Session = await host2.getCreatorSessionState(req2);
        expect(afterV3Session.documentView.values.conveyorSpeed).toBe(150);
        expect(afterV3Session.postCommitHandoff).toMatchObject({
          status: "replayed",
          committedRevision: 3,
          replayedParamKeys: ["conveyorSpeed"],
          conflicts: [],
        });
      } finally {
        await disposeWorkbenchSession();
        await destroyStageInBrowser(page);
        await host2.closeProject();
      }
    } finally {
      await disposeWorkbenchSession();
      await destroyStageInBrowser(page);
      await page.close().catch(() => {});
    }

    expect(pageErrors).toEqual([]);
    expect(totalSubmitLatenciesMs).toHaveLength(30);

    const totalP50 = percentile(totalSubmitLatenciesMs, 50);
    const totalP95 = percentile(totalSubmitLatenciesMs, 95);
    const nlP50 = percentile(nlResolveLatenciesMs, 50);
    const nlP95 = percentile(nlResolveLatenciesMs, 95);
    const dispatchP50 = percentile(hostDispatchLatenciesMs, 50);
    const dispatchP95 = percentile(hostDispatchLatenciesMs, 95);
    const patchP50 = percentile(stagePatchLatenciesMs, 50);
    const patchP95 = percentile(stagePatchLatenciesMs, 95);
    const ackP50 = percentile(hostAckLatenciesMs, 50);
    const ackP95 = percentile(hostAckLatenciesMs, 95);

    expect(totalP95).toBeLessThan(isSlowCi ? 5_000 : 2_000);

    console.log(
      `[Round3-LaneB-PointEdit-RealBrowser-E2E] 30/30 warmed point-to-edit cycles confirmed in Chromium | ` +
        `totalSubmitToAck p50=${totalP50}ms p95=${totalP95}ms (warm reference target <=250ms) | ` +
        `nlResolve p50=${nlP50}ms p95=${nlP95}ms | hostDispatch p50=${dispatchP50}ms p95=${dispatchP95}ms | ` +
        `stagePatch p50=${patchP50}ms p95=${patchP95}ms | hostAck p50=${ackP50}ms p95=${ackP95}ms | ` +
        `pixelColorScaleZoom=verified | undoRedo=verified | inGameRestartAndReopen=verified | wave2dHandoff=verified`,
    );
  }, e2eTimeoutMs);
});
