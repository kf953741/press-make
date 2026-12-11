import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  MessageChannelMain,
  app,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
} from "electron";
import { pruneOrphanedExternalStaging, type PlaytestExecutor } from "@pressmake/core";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { PlaySessionBackend } from "@pressmake/playtest/kernel";
import {
  buildMinimalChildEnv,
  type SequencedStudioEvent,
  type SharedBrowserVerificationTransport,
  type StudioEnginesOptions,
} from "@pressmake/studio-host/main";
import type {
  MainToWorkerMessage,
  MainToWorkerRpcRequest,
  PlaySessionOperation,
  WorkerToMainMessage,
} from "../shared/ipc-contract.js";
import type { DesktopAiRuntime } from "./ai-runtime.js";

function isSubpath(parent: string, child: string, caseInsensitive: boolean): boolean {
  const norm = (p: string) => {
    const cleaned = p.replace(/[\\/]+$/, "");
    return caseInsensitive ? cleaned.toLowerCase() : cleaned;
  };
  const p = norm(parent);
  const c = norm(child);
  if (!p || !c) return false;
  return c === p || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`);
}

/**
 * Resolves the external candidate-staging root outside OS user-config directories
 * (`~/Library/Application Support`, `AppData\Roaming`, `~/.config`) which agent terminal
 * sandboxes (such as Antigravity CLI `--sandbox`) block shell writes to by default.
 * Preserves `path.join(userDataDir, "candidate-staging")` for custom/isolated test dirs.
 */
export async function resolveExternalStagingBaseDir(
  userDataDir: string,
  opts?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    tmpDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<string> {
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? os.homedir();
  const env = opts?.env ?? process.env;
  const pathMod = platform === "win32" ? path.win32 : path.posix;

  if (platform === "darwin") {
    const appSupportDir = pathMod.join(homeDir, "Library", "Application Support");
    if (isSubpath(appSupportDir, userDataDir, true)) {
      const rawTmp = opts?.tmpDir ?? os.tmpdir();
      const realTmp = opts?.tmpDir ? rawTmp : await realpath(rawTmp).catch(() => rawTmp);
      if (realTmp.startsWith("/private/var/folders/") || realTmp.startsWith("/var/folders/")) {
        return pathMod.join(realTmp, "pressmake-staging");
      }
      return pathMod.join(homeDir, ".pressmake-runtime", "candidate-staging");
    }
    return pathMod.join(userDataDir, "candidate-staging");
  }

  if (platform === "win32") {
    const roamingDir = env.APPDATA || pathMod.join(homeDir, "AppData", "Roaming");
    if (isSubpath(roamingDir, userDataDir, true)) {
      const localAppData = env.LOCALAPPDATA?.trim();
      return localAppData
        ? pathMod.join(localAppData, "PressMake", "candidate-staging")
        : pathMod.join(homeDir, ".pressmake-runtime", "candidate-staging");
    }
    return pathMod.join(userDataDir, "candidate-staging");
  }

  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || pathMod.join(homeDir, ".config");
  if (isSubpath(xdgConfig, userDataDir, false)) {
    const xdgCache = env.XDG_CACHE_HOME?.trim() || pathMod.join(homeDir, ".cache");
    return pathMod.join(xdgCache, "pressmake", "candidate-staging");
  }
  return pathMod.join(userDataDir, "candidate-staging");
}

/**
 * Main-process supervisor for the trusted Press Make Studio UtilityProcess:
 * - Spawns the worker with `buildMinimalChildEnv()` so NO API keys, `NODE_OPTIONS`,
 *   `ESBUILD_BINARY_PATH`, or proxy env vars ever leak into build/ledger child processes!
 * - Communicates exclusively over a dedicated `MessageChannelMain`
 * - Bridges `run_playtest` / `cancel_playtest` AND `run_agent_turn` / `run_image_gen`
 *   so secrets (`safeStorage`) & external CLI processes stay strictly in Main!
 */
export class StudioWorkerBridge {
  private child: UtilityProcess | null = null;
  private port: MessagePortMain | null = null;
  private workerGeneration = 0;
  private startup: Promise<{ pid: number }> | undefined;
  private shutdown?: Promise<void>;
  private readonly activePlaySessionOperations = new Map<string, AbortController>();
  private playSessions?: PlaySessionBackend;
  private readonly pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly activePlaytests = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeSharedVerifications = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeAgentRuns = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeImageRuns = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeTtsRuns = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeEnhanceRuns = new Map<
    string,
    { rpcId: string; requestId?: string; cancel: () => void }
  >();
  private readonly eventListeners = new Set<(ev: SequencedStudioEvent) => void>();

  constructor(
    private readonly opts: {
      workerEntryPath: string;
      driveHelperPath?: string;
      studioSkillsDir?: string;
      mediaJobsDbPath?: string;
      libraryRoots?: readonly string[];
      engineOptions: Phaser2DEngineOptions;
      enginesOptions?: StudioEnginesOptions;
      playtest: PlaytestExecutor;
      sharedVerificationTransport?: SharedBrowserVerificationTransport;
      createPlaySessionManager?: (onClosed: (sessionId: string) => void) => PlaySessionBackend;
      aiRuntime?: DesktopAiRuntime;
    },
  ) {}

  cancelEnhancePrompt(requestId?: string): { cancelled: number } {
    let cancelled = 0;
    const targetId = requestId?.trim() || undefined;
    for (const [rpcId, entry] of [...this.activeEnhanceRuns.entries()]) {
      if (!targetId || entry.requestId === targetId || rpcId === targetId) {
        this.activeEnhanceRuns.delete(rpcId);
        entry.cancel();
        cancelled += 1;
      }
    }
    return { cancelled };
  }

  onEvent(listener: (ev: SequencedStudioEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  getGeneration(): number {
    return this.workerGeneration;
  }

  start(): Promise<{ pid: number }> {
    if (this.shutdown) return Promise.reject(new Error("Studio UtilityProcess is stopping"));
    return this.startup ??= this.startWorker().finally(() => { this.startup = undefined; });
  }

  private async startWorker(): Promise<{ pid: number }> {
    if (this.child && this.port) {
      return { pid: this.child.pid ?? 0 };
    }

    const userDataDir = app.getPath("userData");
    const workerTempDir = path.join(userDataDir, "worker-tmp");
    const externalStagingBaseDir = await resolveExternalStagingBaseDir(userDataDir);
    const mediaJobsDbPath = this.opts.mediaJobsDbPath?.trim()
      ? path.resolve(this.opts.mediaJobsDbPath.trim())
      : path.join(userDataDir, "media-jobs.sqlite");
    await mkdir(workerTempDir, { recursive: true });
    await mkdir(externalStagingBaseDir, { recursive: true, mode: 0o700 });
    await pruneOrphanedExternalStaging(externalStagingBaseDir);
    const legacyStagingDir = path.join(userDataDir, "candidate-staging");
    if (legacyStagingDir !== externalStagingBaseDir) {
      await pruneOrphanedExternalStaging(legacyStagingDir).catch(() => {});
    }
    if (this.shutdown) throw new Error("Studio UtilityProcess is stopping");

    const minimalEnv = buildMinimalChildEnv({
      controlledTempDir: workerTempDir,
    });
    // Match the store's bounded I/O queue on macOS. Hashing and durable
    // writes otherwise share the default four libuv threads on this worker.
    if (process.platform === "darwin") minimalEnv.UV_THREADPOOL_SIZE = "8";

    const child = utilityProcess.fork(this.opts.workerEntryPath, [], {
      env: minimalEnv,
      serviceName: "PressMakeStudioHost",
      execArgv: [],
      stdio: "pipe",
    });
    // Always drain UtilityProcess pipes so child binaries (`esbuild.exe`, etc.) on Windows
    // GUI-subsystem builds can NEVER deadlock waiting on an unread OS stdio pipe buffer!
    child.stdout?.on("data", (chunk: Buffer) => {
      if (process.env.PRESSMAKE_SMOKE_TEST === "1") {
        process.stdout.write(chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (process.env.PRESSMAKE_SMOKE_TEST === "1") {
        process.stderr.write(chunk);
      }
    });

    const channel = new MessageChannelMain();
    const mainPort = channel.port1;
    const workerPort = channel.port2;

    this.child = child;
    this.port = mainPort;
    this.workerGeneration += 1;
    const playSessions = this.opts.createPlaySessionManager?.((sessionId) => {
      if (this.port === mainPort) this.safePost({ type: "play_session_closed", sessionId });
    });
    if (playSessions) this.playSessions = playSessions;

    const readyPromise = new Promise<{ pid: number }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Studio UtilityProcess failed to report ready within 15s"));
      }, 15_000);

      child.once("exit", (code) => {
        clearTimeout(timeout);
        const exitErr = new Error(`Studio UtilityProcess exited unexpectedly (code=${code})`);
        mainPort.close();
        if (this.port !== mainPort) {
          reject(exitErr);
          return;
        }
        for (const [, p] of this.pendingRpc) p.reject(exitErr);
        this.pendingRpc.clear();
        for (const [, entry] of this.activePlaytests) entry.ac.abort();
        this.activePlaytests.clear();
        for (const [, entry] of this.activeSharedVerifications) entry.ac.abort();
        this.activeSharedVerifications.clear();
        for (const ac of this.activePlaySessionOperations.values()) ac.abort();
        this.activePlaySessionOperations.clear();
        void playSessions?.closeAll().catch(() => {});
        for (const [, entry] of this.activeAgentRuns) entry.ac.abort();
        this.activeAgentRuns.clear();
        for (const [, entry] of this.activeImageRuns) entry.ac.abort();
        this.activeImageRuns.clear();
        for (const [, entry] of this.activeTtsRuns) entry.ac.abort();
        this.activeTtsRuns.clear();
        this.activeEnhanceRuns.clear();
        this.child = null;
        this.port = null;
        reject(exitErr);
      });

      mainPort.on("message", (event) => {
        if (this.port !== mainPort) return;
        const msg = event.data as WorkerToMainMessage;
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "worker_ready") {
          clearTimeout(timeout);
          resolve({ pid: msg.pid });
          return;
        }

        if (msg.type === "studio_event") {
          for (const fn of this.eventListeners) {
            try {
              fn(msg.payload);
            } catch {
              // isolate subscriber failure
            }
          }
          return;
        }

        if (msg.type === "rpc_response") {
          const pending = this.pendingRpc.get(msg.id);
          if (!pending) return;
          this.pendingRpc.delete(msg.id);
          if (msg.ok) {
            pending.resolve(msg.result);
          } else {
            const err = new Error(msg.error?.message ?? "Worker RPC failed");
            err.name = msg.error?.name ?? "Error";
            if (msg.error?.code) {
              (err as { code?: string }).code = msg.error.code;
            }
            pending.reject(err);
          }
          return;
        }

        if (msg.type === "run_playtest") {
          const ac = new AbortController();
          this.activePlaytests.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void this.opts.playtest
            .run({
              ...msg.params,
              signal: ac.signal,
            })
            .then((evidence) => {
              this.activePlaytests.delete(msg.runId);
              this.safePost({
                type: "playtest_result",
                runId: msg.runId,
                ok: true,
                evidence,
              });
            })
            .catch((err) => {
              this.activePlaytests.delete(msg.runId);
              const e = err instanceof Error ? err : new Error(String(err));
              this.safePost({
                type: "playtest_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "cancel_playtest") {
          const entry = this.activePlaytests.get(msg.runId);
          if (entry) {
            entry.ac.abort();
          }
          return;
        }

        if (msg.type === "run_shared_verification_env" || msg.type === "run_shared_verification") {
          const transport = this.opts.sharedVerificationTransport;
          if (!transport) {
            this.safePost({
              type: "shared_verification_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Shared browser verification transport is unavailable",
            });
            return;
          }
          const ac = new AbortController();
          const entry = {
            ac,
            ...(msg.type === "run_shared_verification" && msg.turnToken ? { turnToken: msg.turnToken } : {}),
          };
          this.activeSharedVerifications.set(msg.runId, entry);
          const respond = (result: MainToWorkerMessage) => {
            if (this.port === mainPort && this.activeSharedVerifications.get(msg.runId) === entry) {
              this.activeSharedVerifications.delete(msg.runId);
              this.safePost(result);
            }
          };
          void Promise.resolve().then(async () => {
            ac.signal.throwIfAborted();
            if (msg.type === "run_shared_verification_env") {
              const profile = await transport.resolveEnvironmentProfile(msg.params, ac.signal);
              ac.signal.throwIfAborted();
              respond({ type: "shared_verification_env_result", runId: msg.runId, ok: true, profile });
            } else {
              const observations = await transport.runMilestones(msg.request, ac.signal);
              ac.signal.throwIfAborted();
              respond({ type: "shared_verification_result", runId: msg.runId, ok: true, observations });
            }
          }).catch((err) => {
            const e = err instanceof Error ? err : new Error(String(err));
            respond({ type: "shared_verification_error", runId: msg.runId, ok: false, name: e.name, message: e.message });
          });
          return;
        }

        if (msg.type === "cancel_shared_verification") {
          this.activeSharedVerifications.get(msg.runId)?.ac.abort();
          return;
        }

        if (msg.type === "run_play_session") {
          const ac = new AbortController();
          this.activePlaySessionOperations.set(msg.runId, ac);
          void this.runPlaySessionOperation(playSessions, msg.operation, ac.signal)
            .then((result) => {
              if (this.port === mainPort) this.safePost({ type: "play_session_result", runId: msg.runId, result });
            }, (err: unknown) => {
              if (this.port !== mainPort) return;
              const e = err instanceof Error ? err : new Error(String(err));
              this.safePost({ type: "play_session_error", runId: msg.runId, name: e.name, message: e.message });
            })
            .finally(() => this.activePlaySessionOperations.delete(msg.runId));
          return;
        }
        if (msg.type === "cancel_play_session") {
          this.activePlaySessionOperations.get(msg.runId)?.abort();
          return;
        }

        if (msg.type === "run_agent_turn") {
          if (!this.opts.aiRuntime) {
            this.safePost({
              type: "agent_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Main AI runtime is not configured",
            });
            return;
          }
          const ac = new AbortController();
          this.activeAgentRuns.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void this.opts.aiRuntime
            .runAgentTurn(
              { ...msg.params, ...(msg.turnToken ? { turnToken: msg.turnToken } : {}) },
              (ev) => {
                this.safePost({ type: "agent_event", runId: msg.runId, event: ev });
              },
              ac.signal,
              msg.playSessionAvailable
                ? ({ signal, ...args }) => this.call(
                    "playSessionAction",
                    { ...args, agentRunId: msg.runId },
                    300_000,
                    signal ? AbortSignal.any([signal, ac.signal]) : ac.signal,
                  )
                : undefined,
              msg.playtestCandidateAvailable
                ? (opts) => this.call(
                    "playtestCandidateWorkspace",
                    {
                      agentRunId: msg.runId,
                      seed: opts?.seed,
                      sceneId: opts?.sceneId,
                      viewports: opts?.viewports,
                    },
                    180_000,
                    opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal,
                  )
                : undefined,
            )
            .then((result) => {
              this.activeAgentRuns.delete(msg.runId);
              this.safePost({ type: "agent_result", runId: msg.runId, ok: true, result });
            })
            .catch((err) => {
              this.activeAgentRuns.delete(msg.runId);
              const e = err instanceof Error ? err : new Error(String(err));
              this.safePost({
                type: "agent_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "cancel_agent_turn") {
          this.activeAgentRuns.get(msg.runId)?.ac.abort();
          return;
        }

        if (msg.type === "run_image_gen") {
          if (!this.opts.aiRuntime) {
            this.safePost({
              type: "image_gen_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Main image generator is not configured",
            });
            return;
          }
          const ac = new AbortController();
          this.activeImageRuns.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void this.opts.aiRuntime
            .generateImage(
              {
                ...(msg.params.projectId !== undefined ? { projectId: msg.params.projectId } : {}),
                prompt: msg.params.prompt,
                ...(msg.params.providerId !== undefined ? { providerId: msg.params.providerId } : {}),
                ...(msg.params.modelId !== undefined ? { modelId: msg.params.modelId } : {}),
                ...(msg.params.aspectRatio !== undefined ? { aspectRatio: msg.params.aspectRatio } : {}),
                ...(msg.params.transparentBackground !== undefined
                  ? { transparentBackground: msg.params.transparentBackground }
                  : {}),
                ...(msg.params.referenceImages !== undefined
                  ? { referenceImages: msg.params.referenceImages }
                  : {}),
                ...(msg.params.idempotencyKey !== undefined
                  ? { idempotencyKey: msg.params.idempotencyKey }
                  : {}),
              },
              ac.signal,
            )
            .then((res) => {
              this.activeImageRuns.delete(msg.runId);
              this.safePost({
                type: "image_gen_result",
                runId: msg.runId,
                ok: true,
                ...res,
              });
            })
            .catch((err) => {
              this.activeImageRuns.delete(msg.runId);
              const e = err instanceof Error ? err : new Error(String(err));
              this.safePost({
                type: "image_gen_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "recover_image_gen") {
          const ac = new AbortController();
          this.activeImageRuns.set(msg.runId, { ac, ...(msg.turnToken ? { turnToken: msg.turnToken } : {}) });
          void Promise.resolve().then(() => {
            if (!this.opts.aiRuntime) throw new Error("Main image generator is not configured");
            return this.opts.aiRuntime.recoverWorkerImage(msg.projectId, msg.operationId, ac.signal);
          }).then((result) => {
            if (this.port === mainPort) this.safePost({ type: "image_gen_recovered", runId: msg.runId, result });
          }, (err: unknown) => {
            const e = err instanceof Error ? err : new Error(String(err));
            if (this.port === mainPort) this.safePost({ type: "image_gen_error", runId: msg.runId, ok: false, name: e.name, message: e.message });
          }).finally(() => { this.activeImageRuns.delete(msg.runId); });
          return;
        }

        if (msg.type === "cancel_image_gen") {
          this.activeImageRuns.get(msg.runId)?.ac.abort();
          return;
        }

        if (msg.type === "run_tts_gen") {
          if (!this.opts.aiRuntime) {
            this.safePost({
              type: "tts_gen_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Main TTS generator is not configured",
            });
            return;
          }
          const ac = new AbortController();
          this.activeTtsRuns.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void this.opts.aiRuntime
            .generateTts(msg.params, ac.signal)
            .then((res) => {
              this.activeTtsRuns.delete(msg.runId);
              this.safePost({
                type: "tts_gen_result",
                runId: msg.runId,
                ok: true,
                ...res,
              });
            })
            .catch((err) => {
              this.activeTtsRuns.delete(msg.runId);
              const e = err instanceof Error ? err : new Error(String(err));
              this.safePost({
                type: "tts_gen_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "cancel_tts_gen") {
          this.activeTtsRuns.get(msg.runId)?.ac.abort();
        }
      });

      mainPort.start();
      child.postMessage({
        type: "init",
        engineOptions: this.opts.engineOptions,
        enginesOptions: this.opts.enginesOptions,
        driveHelperPath: this.opts.driveHelperPath,
        externalStagingBaseDir,
        mediaJobsDbPath,
        studioSkillsDir: this.opts.studioSkillsDir,
        libraryRoots: this.opts.libraryRoots,
        hasNativePlaySessions: Boolean(playSessions),
        ...(this.opts.sharedVerificationTransport
          ? {
              sharedVerification: {
                driverKind: this.opts.sharedVerificationTransport.driverKind,
                driverVersion: this.opts.sharedVerificationTransport.driverVersion,
              },
            }
          : {}),
      }, [workerPort]);
    });

    return readyPromise;
  }

  private safePost(msg: MainToWorkerMessage): void {
    if (!this.port) return;
    try {
      this.port.postMessage(msg);
    } catch {
      // Ignore post failures during worker teardown
    }
  }

  private async runPlaySessionOperation(
    backend: PlaySessionBackend | undefined,
    operation: PlaySessionOperation,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!backend) throw new Error("Interactive playtesting requires a configured browser backend");
    switch (operation.method) {
      case "open": return backend.open({ ...operation.args, signal });
      case "act": return backend.act({ ...operation.args, signal });
      case "inspect": return backend.inspect({ ...operation.args, signal });
      case "capture": {
        const capture = await backend.capture({ ...operation.args, signal });
        const { frames, ...summary } = capture;
        // Send each image once even when the native backend also exposes PNG buffers.
        const { dataUrl: _dataUrl, buffer: _buffer, ...metadata } = summary as typeof summary & { dataUrl?: string; buffer?: Buffer };
        return { ...metadata, frames: frames.map(({ dataUrl }) => ({ dataUrl })) };
      }
      case "close": return backend.close({ sessionId: operation.sessionId });
      case "closeAll": return backend.closeAll();
    }
  }

  private post(msg: MainToWorkerMessage): void {
    if (!this.port) {
      throw new Error("Studio UtilityProcess is not running");
    }
    this.port.postMessage(msg);
  }

  async call<T>(
    method: MainToWorkerRpcRequest["method"],
    params?: unknown,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!this.port || !this.child) {
      throw new Error("Studio UtilityProcess is not running");
    }
    const TURN_METHODS = new Set<MainToWorkerRpcRequest["method"]>([
      "ensureV1Bootstrapped",
      "submitTuningSave",
      "submitRollback",
      "importAndAdoptLocalAsset",
      "submitAgentTurn",
      "submitManualFileEdit",
      "submitPlanTurn",
      "generateAndAdoptAsset",
      "produceUiSkin",
      "generateTtsAsset",
      "processWorkspaceImage",
      "convertBlendToGlb",
      "useAssetFromLibrary",
      "adoptInlineGeneratedImage",
      "updateLockedRules",
      "runFullShipVerification",
    ]);
    const id = randomUUID();
    const isTurnMethod = TURN_METHODS.has(method) || (
      (method === "synthesizeProceduralAudio" || method === "generateProcedural3DProp") &&
      (params as { adoptIntoProject?: unknown } | undefined)?.adoptIntoProject === true
    );
    const suppliedTurnToken =
      params && typeof params === "object" && "turnToken" in params && typeof (params as { turnToken?: unknown }).turnToken === "string"
        ? (params as { turnToken: string }).turnToken
        : undefined;
    const effectiveTurnToken = isTurnMethod ? (suppliedTurnToken ?? id) : undefined;
    const enhanceToken = method === "enhancePrompt" ? id : undefined;
    const enhanceClientRequestId =
      method === "enhancePrompt" &&
      params &&
      typeof params === "object" &&
      "requestId" in params &&
      typeof (params as { requestId?: unknown }).requestId === "string"
        ? (params as { requestId: string }).requestId.trim() || undefined
        : undefined;
    const outboundParams =
      isTurnMethod && params && typeof params === "object" && !suppliedTurnToken
        ? { ...(params as Record<string, unknown>), turnToken: effectiveTurnToken }
        : params;

    return new Promise<T>((resolve, reject) => {
      const cancelCandidate = () => {
        if (method === "playtestCandidateWorkspace" || method === "playSessionAction") {
          this.safePost({ type: "cancel_candidate_playtest", playtestRunId: id });
        } else if (method === "enhancePrompt") {
          this.activeEnhanceRuns.delete(id);
          this.safePost({ type: "cancel_enhance_prompt", enhanceRunId: id });
          this.opts.aiRuntime?.releaseTurnPin(id);
          for (const [, entry] of this.activeAgentRuns) {
            if (entry.turnToken === id) entry.ac.abort();
          }
        }
      };
      if (method === "enhancePrompt") {
        this.activeEnhanceRuns.set(id, {
          rpcId: id,
          ...(enhanceClientRequestId ? { requestId: enhanceClientRequestId } : {}),
          cancel: cancelCandidate,
        });
      }
      const timer =
        Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpc.delete(id);
              signal?.removeEventListener("abort", cancelCandidate);
              cancelCandidate();
              // On turn RPC timeout, abort playtests/agents/images scoped to the EXACT unified `effectiveTurnToken`!
              if (isTurnMethod && effectiveTurnToken) {
                this.opts.aiRuntime?.releaseTurnPin(effectiveTurnToken);
                for (const map of [this.activePlaytests, this.activeSharedVerifications, this.activeAgentRuns, this.activeImageRuns, this.activeTtsRuns]) {
                  for (const [, entry] of map) {
                    if (entry.turnToken === effectiveTurnToken) {
                      entry.ac.abort();
                    }
                  }
                }
                if (this.port && this.child) {
                  this.safePost({
                    type: "rpc_request",
                    id: `timeout-cancel-${randomUUID()}`,
                    method: "cancelActiveTurn",
                    params: { turnToken: effectiveTurnToken },
                  });
                }
              }
              reject(new Error(`Studio worker RPC "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;

      this.pendingRpc.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", cancelCandidate);
          if (enhanceToken) this.activeEnhanceRuns.delete(id);
          if (effectiveTurnToken) this.opts.aiRuntime?.releaseTurnPin(effectiveTurnToken);
          if (enhanceToken) this.opts.aiRuntime?.releaseTurnPin(enhanceToken);
          if (signal?.aborted) reject(signal.reason);
          else resolve(val as T);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", cancelCandidate);
          if (enhanceToken) this.activeEnhanceRuns.delete(id);
          if (effectiveTurnToken) this.opts.aiRuntime?.releaseTurnPin(effectiveTurnToken);
          if (enhanceToken) this.opts.aiRuntime?.releaseTurnPin(enhanceToken);
          reject(err);
        },
      });

      try {
        signal?.addEventListener("abort", cancelCandidate, { once: true });
        this.post({ type: "rpc_request", id, method, params: outboundParams });
      } catch (err) {
        const pending = this.pendingRpc.get(id);
        this.pendingRpc.delete(id);
        pending?.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  stop(): Promise<void> {
    return this.shutdown ??= this.stopWorker();
  }

  private async stopWorker(): Promise<void> {
    for (const [, entry] of this.activePlaytests) entry.ac.abort();
    this.activePlaytests.clear();
    for (const [, entry] of this.activeSharedVerifications) entry.ac.abort();
    for (const ac of this.activePlaySessionOperations.values()) ac.abort();
    this.activePlaySessionOperations.clear();
    for (const [, entry] of this.activeAgentRuns) entry.ac.abort();
    this.activeAgentRuns.clear();
    for (const [, entry] of this.activeImageRuns) entry.ac.abort();
    this.activeImageRuns.clear();
    for (const [, entry] of this.activeTtsRuns) entry.ac.abort();
    this.activeTtsRuns.clear();
    this.cancelEnhancePrompt();
    await Promise.allSettled([
      this.opts.aiRuntime?.disposeAll(),
      this.port && this.child ? this.call("closeProject", undefined, 5000) : undefined,
      this.playSessions?.closeAll(),
    ]);
    this.activeSharedVerifications.clear();
    for (const [, pending] of this.pendingRpc) pending.reject(new Error("Studio UtilityProcess stopped"));
    this.pendingRpc.clear();
    if (this.port) {
      try {
        this.port.close();
      } catch {
        // ignore
      }
      this.port = null;
    }
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
    }
  }
}
