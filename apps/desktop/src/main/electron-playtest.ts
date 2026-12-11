import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BrowserWindow, session, type Session } from "electron";
import {
  GameSnapshotSchema,
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  canonicalJson,
  evaluatePromotionGate,
  isConsoleErrorWaived,
  playtestProfileRequiresFullGate,
  resolveFastSmokeViewport,
  type AssertionResult,
  type BuiltArtifact,
  type ExperienceProbe,
  type GameSnapshot,
  type InputTraceStep,
  type MobileGestureProbeEvidence,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RuntimeEnvironmentInfo,
  type TerminalOutcomeRunEvidence,
  type ViewportPreset,
  type WheelRotationEvidence,
} from "@pressmake/protocol";
import type { PlaytestExecutor } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { ELECTRON_OFFLINE_SCRIPT } from "./electron-offline-script.js";
import {
  ACTION_CONTROL_END_TICK,
  SANDBOX_CONTROL_END_TICK,
  canvasTouchDragTrace,
  type CanvasTouchDrag,
  actionRecordingEndTick,
  postRestartRecordingEndTick,
  IN_PAGE_CLEAR_RECORDER_FN,
  IN_PAGE_DRAIN_RECORDER_FN,
  IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN,
  IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN,
  IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN,
  IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
  IN_PAGE_READ_GAMEPLAY_CANVAS_FN,
  assessNonBlankCanvasFrame,
  classifyAssetUrlKind,
  classifyHttpResponseAssetFailure,
  collectInPageHealthFailures,
  finalizeFastSmokeEvidence,
  formatCdpExceptionDetails,
  inspectSealedArtifactBinaryAsset,
  isHarmlessAssetPath,
  parseCanvasFrameRect,
  parseInPageDeliveryHealthSnapshot,
  sanitizeDiagnosticUrl,
  type CanvasFrameRect,
  type NonBlankCanvasAssessment,
  PlaytestSessionLifecycle,
  IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN,
  parseInteractiveElements,
  type PlaySessionPage,
  IN_PAGE_PROBE_RUNTIME_FN,
  inPageBootReady,
  IN_PAGE_ARM_INPUT_DELIVERY_FN,
  IN_PAGE_READ_INPUT_DELIVERY_FN,
  IN_PAGE_RELEASE_POINTER_LOCK_FN,
  REAL_RESTART_SELECTORS,
  classifyRenderMode,
  decodeStandardPngRgba,
  evaluateRestartCleanliness,
  evaluateSameTickDifferential,
  recoverGenericControlCoverage,
  GENERIC_IDLE_REPLAY_BUDGET_MS,
  finalizeGatedEvidence,
  formatStoredEvidencePath,
  executeGameSelfTests,
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  assessExperienceResult, findDeclaredMobileGesture, replayControlDuration, replayExperience, runMobileGestureProbe,
  observeRepresentativeAudio, type RepresentativeAudio,
  applyRepresentativeAudioFallback, collectViewportQuality, evaluateWheelRotationSamples, IN_PAGE_SAMPLE_WHEEL_RIG_FN, persistViewportQualityFrames, type SampledWheelRigSnapshot, type ViewportQuality,
  runTerminalPlaytestForViewport,
  inPageInstallRecorder,
  inPageQualityInputTarget,
  missingRequiredMetrics,
  parseDrainedTrajectory,
  startSealedArtifactServer,
  withGameplayCanvasEnvironment,
  withQualityGameplayInput,
  type DrainedTrajectory,
  type GameplayCanvasProbe,
  type GameplayVerificationMode,
  type InputDeliveryBoundary,
  type RuntimeProbeResult,
  type SealedArtifactServer,
} from "@pressmake/playtest/kernel";

interface ElectronPlaytestPageHandle {
  win: BrowserWindow;
  sess: Session;
  cdp: Electron.Debugger;
  tag: string;
  traceNavigation?: NavigationTrace;
  getPaintSeq(): number;
  getLatestPaintImage(): Electron.NativeImage | null;
  resetPaintCache(): void;
  waitForNextPaint(sinceSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<Electron.NativeImage | null>;
  close(): Promise<void>;
}

const TRACE_PLAYTEST = process.env.PRESSMAKE_SMOKE_TEST === "1";
const TRACE_NAVIGATION = TRACE_PLAYTEST && process.env.PRESSMAKE_SMOKE_NAV_TRACE === "1";
type NavigationTrace = (event: string, details?: Record<string, string | number | boolean>) => void;

function navigationUrlKind(url: string): string {
  // The smoke logs are public, so retain URL classes and match results only.
  if (url === "about:blank") return "about:blank";
  if (url.startsWith("about:")) return "other-about";
  if (/^https?:/.test(url)) return "http";
  return url === "" ? "empty" : "other";
}

function tracePt(startMs: number, tag: string, msg: string): void {
  if (!TRACE_PLAYTEST) return;
  console.log(`[playtest +${Date.now() - startMs}ms] [${tag}] ${msg}`);
}

export {
  assessNonBlankCanvasFrame as assessFastSmokeCanvasFrame,
  type CanvasFrameRect as ElectronCanvasFrameRect,
  type NonBlankCanvasAssessment as ElectronNonBlankCanvasAssessment,
} from "@pressmake/playtest/kernel";

interface ElementCenterResult {
  found: boolean;
  visible: boolean;
  enabled: boolean;
  x: number;
  y: number;
  reason?: string;
}

const CDP_KEY_MAP: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  KeyW: { key: "w", code: "KeyW", vk: 87, text: "w" },
  KeyA: { key: "a", code: "KeyA", vk: 65, text: "a" },
  KeyS: { key: "s", code: "KeyS", vk: 83, text: "s" },
  KeyD: { key: "d", code: "KeyD", vk: 68, text: "d" },
  KeyR: { key: "r", code: "KeyR", vk: 82, text: "r" },
};

function makeAbortError(msg = "Playtest cancelled"): Error {
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAllowedEgressUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl === "about:blank") {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      const equiv = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
      return equiv === allowedOrigin;
    }
    return parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

/**
 * Native Offline Desktop Playtest Runner powered by Electron's own bundled Chromium!
 * - Zero `playwright-core` or extra browser download in macOS `.dmg` or Windows NSIS installers
 * - Works natively on macOS arm64/x64, Windows x64, AND Windows arm64
 * - Shares `@pressmake/playtest/kernel` with `PlaywrightPlaytestRunner`, enforcing the exact same
 *   dual-viewport same-tick differential, native CDP keyboard/touch input, WebSocket/HTTP egress
 *   blocking, `seed=0` binding, restart cleanliness, and 4-frame PNG evidence gate!
 */
export class ElectronPlaytestRunner implements PlaytestExecutor {
  readonly suiteVersion = PLAYTEST_SUITE_VERSION;

  constructor(private readonly options: { forceCanvas2d?: boolean } = {}) {}

  createPlaySessionManager(onSessionClosed?: (sessionId: string) => void): PlaytestSessionLifecycle {
    const activeHandles = new Set<ElectronPlaytestPageHandle>();
    return new PlaytestSessionLifecycle({
      ...(onSessionClosed ? { onSessionClosed } : {}),
      openPage: async (params): Promise<PlaySessionPage> => {
        const startMs = Date.now();
        const handle = await this.openIsolatedPage({
          startMs,
          tag: `interactive:${params.viewport.id}`,
          viewport: params.viewport,
          allowedOrigin: new URL(params.url).origin,
          profile: { engineId: params.engineId, requiresWebGL: params.requiresWebGL, waivedConsolePatterns: [] },
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          onConsoleError: params.onConsoleError,
          onPageError: params.onPageError,
          signal: params.signal,
          activeHandles,
        });
        const send = (method: string, args: Record<string, unknown>) =>
          cdpSendWithTimeout(handle, method, args, 8000);
        const click: PlaySessionPage["click"] = async ({ x, y }, { button, doubleClick, touch }) => {
          if (touch) {
            await cdpTouchHold(handle, x, y, 40);
            return;
          }
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          for (let clickCount = 1; clickCount <= (doubleClick ? 2 : 1); clickCount++) {
            await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
            await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
          }
        };
        try {
          handle.resetPaintCache();
          await navigateWithTimeout(handle, params.url, params.bootTimeoutMs, params.signal);
          params.signal.throwIfAborted();
          return {
            evaluate: <T, A>(script: string | ((arg: A) => T | Promise<T>), arg?: A) =>
              evalJson<T>(handle, typeof script === "string" ? script : `(${script.toString()})(${JSON.stringify(arg)})`),
            async clickTarget(target, options) {
              let selector: string | undefined;
              if ("selector" in target) {
                selector = target.selector;
              } else {
                const elements = parseInteractiveElements(await evalJson(handle, IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN));
                const label = target.label.toLowerCase();
                selector = (elements.find((el) => el.label.toLowerCase() === label) ??
                  elements.find((el) => el.label.toLowerCase().includes(label)))?.selector;
              }
              if (!selector) throw new Error("Visible interactive element was not found");
              const element = await locateElementCenter(handle, selector);
              if (!element.visible || !element.enabled) throw new Error(element.reason ?? "Element cannot receive input");
              await click(element, options);
            },
            click,
            async drag(from, to, { steps, holdMs, touch, signal }) {
              const mouse = (type: string, x: number, y: number) => send("Input.dispatchMouseEvent", {
                type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1,
              });
              const touchAt = (type: string, x: number, y: number) => send("Input.dispatchTouchEvent", {
                type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1, radiusX: 12, radiusY: 12, force: 1 }],
              });
              if (touch) await touchAt("touchStart", from.x, from.y);
              else await mouse("mousePressed", from.x, from.y);
              try {
                for (let i = 1; i <= steps; i++) {
                  signal?.throwIfAborted();
                  const x = Math.round(from.x + (to.x - from.x) * i / steps);
                  const y = Math.round(from.y + (to.y - from.y) * i / steps);
                  if (touch) await touchAt("touchMove", x, y);
                  else await mouse("mouseMoved", x, y);
                  await sleep(16, signal);
                }
                await sleep(holdMs, signal);
              } finally {
                await (touch ? touchAt("touchEnd", to.x, to.y) : mouse("mouseReleased", to.x, to.y)).catch(() => {});
              }
            },
            key: (code, down) => cdpKeyEvent(handle, down ? "rawKeyDown" : "keyUp", code),
            async setViewport(viewport) {
              handle.resetPaintCache();
              handle.win.setContentSize(viewport.width, viewport.height);
              await send("Emulation.setDeviceMetricsOverride", {
                width: viewport.width, height: viewport.height, deviceScaleFactor: 1,
                mobile: viewport.isMobile, screenWidth: viewport.width, screenHeight: viewport.height,
                ...(viewport.isMobile
                  ? {
                      screenOrientation:
                        viewport.width > viewport.height
                          ? { type: "landscapePrimary", angle: 90 }
                          : { type: "portraitPrimary", angle: 0 },
                    }
                  : {}),
              });
              await send("Emulation.setTouchEmulationEnabled", {
                enabled: viewport.hasTouch, ...(viewport.hasTouch ? { maxTouchPoints: 5 } : {}),
              });
            },
            async capture() {
              const png = await capturePngBytes(handle, startMs, "interactive");
              if (!png) throw new Error("Interactive playtest did not capture a rendered PNG");
              return png;
            },
            close: () => handle.close(),
          };
        } catch (err) {
          await handle.close();
          throw err;
        }
      },
    });
  }

  async run(params: {
    artifact: BuiltArtifact;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    evidenceOutputDir: string;
    evidenceBaseDir?: string;
    fastSmoke?: boolean;
    signal?: AbortSignal;
  }): Promise<PlaytestEvidence> {
    if (params.signal?.aborted) {
      throw makeAbortError();
    }
    const startMs = Date.now();
    tracePt(startMs, "runner", `start seed=${params.seed} scene=${params.startSceneId} viewports=${params.profile.viewports.map((v) => v.id).join(",")}`);

    // Install internal 90-second runner deadline & external AbortSignal BEFORE any disk/server I/O
    // so every phase of `run()` is covered by cancellation and deadline cleanup!
    const runnerAc = new AbortController();
    let timedOutInternal = false;
    const internalTimer = setTimeout(() => {
      timedOutInternal = true;
      tracePt(startMs, "runner", "INTERNAL 90s DEADLINE REACHED — aborting active playtest");
      runnerAc.abort(makeAbortError());
    }, 90_000);
    const onExternalAbort = () => runnerAc.abort(makeAbortError());
    params.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const effectiveSignal = runnerAc.signal;

    let server: SealedArtifactServer | null = null;
    const activeHandles = new Set<ElectronPlaytestPageHandle>();

    const onAbort = () => {
      for (const handle of activeHandles) {
        void handle.close().catch(() => {});
      }
      void server?.close().catch(() => {});
    };
    effectiveSignal.addEventListener("abort", onAbort, { once: true });

    try {
      server = await startSealedArtifactServer(params.artifact, {
        mode: "playtest",
        signal: effectiveSignal,
      });
      effectiveSignal.throwIfAborted();
      const framesDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(framesDir, { recursive: true });
      effectiveSignal.throwIfAborted();

      const browserVersion = process.versions.chrome || "unknown";
      if (params.fastSmoke && !playtestProfileRequiresFullGate(params.profile)) {
        return await this.runFastSmoke({
          params,
          browserVersion,
          server,
          framesDir,
          startMs,
          activeHandles,
          signal: effectiveSignal,
        });
      }
      const environments: RuntimeEnvironmentInfo[] = [];
      const qualityRuns: ViewportQuality[] = [];
      const assertions: AssertionResult[] = [];
      const terminalEvidence: TerminalOutcomeRunEvidence[] = [];
      const wheelRotationEvidence: WheelRotationEvidence[] = [];
      const contactSheetPaths: string[] = [];
      const allConsoleErrors: string[] = [];
      const allWaivedConsoleErrors: string[] = [];
      const allPageErrors: string[] = [];
      const allTrace: InputTraceStep[] = [];
      let allViewportsDetectedHook = true;

      for (const vp of params.profile.viewports) {
        effectiveSignal.throwIfAborted();
        const vpResult = await this.runViewport({
          startMs,
          browserVersion,
          baseUrl: server.baseUrl,
          viewport: vp,
          profile: params.profile,
          artifact: params.artifact,
          seed: params.seed,
          startSceneId: params.startSceneId,
          framesDir,
          ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
          activeHandles,
          signal: effectiveSignal,
        });
        environments.push(vpResult.env);
        if (vpResult.quality) qualityRuns.push(vpResult.quality);
        assertions.push(...vpResult.assertions);
        if (vpResult.terminalEvidence?.length) terminalEvidence.push(...vpResult.terminalEvidence);
        if (vpResult.wheelRotationEvidence) wheelRotationEvidence.push(vpResult.wheelRotationEvidence);
        contactSheetPaths.push(...vpResult.frames);
        allConsoleErrors.push(...vpResult.consoleErrors);
        allWaivedConsoleErrors.push(...vpResult.waivedConsoleErrors);
        allPageErrors.push(...vpResult.pageErrors);
        allTrace.push(...vpResult.trace);
        if (!vpResult.hookDetected) allViewportsDetectedHook = false;
      }

      await server.close();
      allConsoleErrors.push(...server.getBlockedEgress());
      effectiveSignal.throwIfAborted();

      const tracePath = path.join(params.evidenceOutputDir, "trace.json");
      const writeOptions = { encoding: "utf8" as const, signal: effectiveSignal };
      await writeFile(tracePath, JSON.stringify(allTrace, null, 2), writeOptions);
      effectiveSignal.throwIfAborted();

      const { regressionProbes: lockedRegressionProbes, ...baseProfile } = params.profile;
      const disabledWebglOnHost =
        !baseProfile.requiresWebGL &&
        baseProfile.requireHardware3D === undefined &&
        process.env.PRESSMAKE_REQUIRE_HARDWARE_3D !== "1" &&
        (this.options.forceCanvas2d || (process.platform === "win32" && process.env.CI === "true"));
      const evaluationProfile = disabledWebglOnHost
        ? { ...baseProfile, requireHardware3D: false }
        : baseProfile;
      let finalEvidence = finalizeGatedEvidence({
        evidenceId: `ev-${randomUUID()}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        suiteVersion: this.suiteVersion,
        profile: evaluationProfile,
        seed: params.seed,
        startSceneId: params.startSceneId,
        environments,
        assertions,
        contactSheetPaths,
        qualityRuns,
        tracePath,
        consoleErrors: allConsoleErrors,
        waivedConsoleErrors: allWaivedConsoleErrors,
        pageErrors: allPageErrors,
        allViewportsDetectedHook,
        durationMs: Math.max(0, Date.now() - startMs),
        ...(terminalEvidence.length ? { terminalEvidence } : {}),
        ...(wheelRotationEvidence.length ? { wheelRotationEvidence } : {}),
        ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
      });
      if (lockedRegressionProbes?.length) {
        const withRegression: PlaytestEvidence = {
          ...finalEvidence,
          regressionProbes: [...lockedRegressionProbes],
        };
        const regressionGate = evaluatePromotionGate(withRegression, params.profile, {
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: this.suiteVersion,
          seed: params.seed,
          startSceneId: params.startSceneId,
        });
        finalEvidence = PlaytestEvidenceSchema.parse({
          ...withRegression,
          promotable: regressionGate.promotable,
          verificationLevel: regressionGate.promotable ? finalEvidence.verificationLevel : "failed",
        });
      }

      await writeFile(
        path.join(params.evidenceOutputDir, "evidence.json"),
        JSON.stringify(finalEvidence, null, 2),
        writeOptions,
      );
      effectiveSignal.throwIfAborted();

      tracePt(startMs, "runner", `done promotable=${finalEvidence.promotable} frames=${contactSheetPaths.length}`);
      return finalEvidence;
    } catch (err) {
      if (timedOutInternal) {
        throw new Error(
          `ElectronPlaytestRunner hit 90s internal deadline (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      effectiveSignal.throwIfAborted();
      throw err;
    } finally {
      clearTimeout(internalTimer);
      params.signal?.removeEventListener("abort", onExternalAbort);
      effectiveSignal.removeEventListener("abort", onAbort);
      await Promise.allSettled([...activeHandles].map((handle) => handle.close()));
      await server?.close().catch(() => {});
    }
  }

  private async runFastSmoke(ctx: {
    params: {
      artifact: BuiltArtifact;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      evidenceOutputDir: string;
      evidenceBaseDir?: string;
    };
    browserVersion: string;
    server: SealedArtifactServer;
    framesDir: string;
    startMs: number;
    activeHandles: Set<ElectronPlaytestPageHandle>;
    signal: AbortSignal;
  }): Promise<PlaytestEvidence> {
    const { params, browserVersion, server, framesDir, startMs, activeHandles, signal } = ctx;
    const vp = resolveFastSmokeViewport(params.profile);
    const useTouch = vp.hasTouch || vp.isMobile;
    const evidenceId = `ev-${randomUUID()}`;
    const allowedOrigin = new URL(server.baseUrl).origin;
    const url = `${server.baseUrl}/?seed=${params.seed}&scene=${encodeURIComponent(params.startSceneId)}`;
    const consoleErrors: string[] = [];
    const waivedConsoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const missingAssets: string[] = [];
    const nonBlockingWarnings: string[] = [];
    const pendingAssetChecks: Promise<void>[] = [];
    const trace: InputTraceStep[] = [];
    const frameSmoke = path.join(framesDir, `01-${vp.id}-smoke.png`);
    let navigationError: string | undefined;
    let inputError: string | undefined;
    let startTransitionError: string | undefined;
    let seedSceneMismatch: string | undefined;
    let bootPhase: GameSnapshot["phase"] | undefined;
    let clickedVisibleStart = false;
    let hookDetected = false;
    let hasCanvas = false;
    let smokeTick: number | undefined;
    let capturedSmoke = false;
    let frameSha256Hex: string | undefined;
    let env: RuntimeEnvironmentInfo = {
      browserName: "chromium",
      browserVersion,
      gpuBackend: "unknown",
      renderMode: "unknown",
      webgl2Available: false,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    };
    let canvasCheck: NonBlankCanvasAssessment = {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      reason: "Screenshot was not captured",
    };

    const handle = await this.openIsolatedPage({
      startMs,
      tag: `${vp.id}:smoke`,
      viewport: vp,
      allowedOrigin,
      profile: params.profile,
      artifact: params.artifact,
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      missingAssets,
      nonBlockingWarnings,
      pendingAssetChecks,
      activeHandles,
      signal,
    });
    try {
      try {
        handle.resetPaintCache();
        await navigateWithTimeout(handle, url, params.profile.bootTimeoutMs, signal);
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        navigationError = err instanceof Error ? err.message : String(err);
        pageErrors.push(`[${vp.id}] Navigation failed: ${navigationError}`);
      }

      if (!navigationError) {
        try {
          await waitForBootReady(handle, params.profile.bootTimeoutMs, params.profile.requiresPressMakeHook, signal);
          await sleep(140, signal);
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          navigationError = String(err);
          pageErrors.push(`[${vp.id}] ${navigationError}`);
        }
      }

      const probe: RuntimeProbeResult = await evalJson<RuntimeProbeResult>(
        handle,
        IN_PAGE_PROBE_RUNTIME_FN,
        signal,
      ).catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return {
          webgl2Available: false,
          scrollW: 0,
          clientW: 0,
          hasCanvas: false,
          hasHook: false,
        };
      });

      hookDetected = probe.hasHook;
      hasCanvas = probe.hasCanvas;
      env = {
        browserName: "chromium",
        browserVersion,
        gpuBackend: probe.renderer
          ? probe.renderer.slice(0, 80)
          : probe.webgl2Available
            ? "webgl2"
            : "canvas2d",
        ...(probe.vendor ? { gpuVendor: probe.vendor } : {}),
        ...(probe.renderer ? { gpuRenderer: probe.renderer } : {}),
        renderMode: classifyRenderMode(probe.renderer),
        webgl2Available: probe.webgl2Available,
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      };

      if (!navigationError && hookDetected) {
        const bootSnap = await readSnapshotSafe(handle, signal);
        if (!bootSnap.ok) {
          pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot on boot: ${bootSnap.error}`);
        } else {
          smokeTick = bootSnap.snapshot.tick;
          bootPhase = bootSnap.snapshot.phase;
          if (
            bootSnap.snapshot.seed !== params.seed ||
            bootSnap.snapshot.sceneId !== params.startSceneId
          ) {
            seedSceneMismatch = `Seed/scene mismatch: runtime=(seed=${bootSnap.snapshot.seed}, scene=${bootSnap.snapshot.sceneId}), expected=(seed=${params.seed}, scene=${params.startSceneId})`;
          }
        }
      }

      if (!navigationError) {
        try {
          const primaryStart = await locateElementCenter(handle, "#btn-start", signal);
          const startControl = primaryStart.visible || primaryStart.reason === "Element is obscured"
            ? primaryStart
            : await locateElementCenter(handle, "[data-pressmake-start]", signal);
          if (startControl.reason === "Element is obscured") {
            throw new Error("Visible Start button is obscured");
          }
          if (startControl.visible) {
            clickedVisibleStart = true;
            await triggerRealStart(handle, vp, trace, signal);
            if (hookDetected && bootPhase === "menu") {
              const deadline = Date.now() + 1000;
              let started = false;
              while (Date.now() < deadline) {
                const probeSnap = await readSnapshotSafe(handle, signal);
                if (probeSnap.ok && probeSnap.snapshot.phase === "playing") {
                  started = true;
                  break;
                }
                await sleep(40, signal);
              }
              if (!started) {
                startTransitionError = "Visible Start button did not transition game to 'playing' phase";
                throw new Error(startTransitionError);
              }
              await sleep(60, signal);
            } else {
              await sleep(80, signal);
            }
            if (!useTouch) {
              trace.push({ tick: smokeTick ?? 1, action: "key_down", key: "Space" });
              await cdpKeyEvent(handle, "rawKeyDown", "Space", signal);
              await sleep(40, signal);
              await cdpKeyEvent(handle, "keyUp", "Space", signal);
              trace.push({ tick: smokeTick ?? 1, action: "key_up", key: "Space" });
              await sleep(40, signal);
            } else {
              trace.push({ tick: smokeTick ?? 1, action: "pointer_tap", xRatio: 0.5, yRatio: 0.5 });
              await cdpTouchHold(handle, Math.round(vp.width * 0.5), Math.round(vp.height * 0.5), 45, signal);
              await sleep(40, signal);
            }
          } else if (useTouch) {
            trace.push({ tick: smokeTick ?? 0, action: "pointer_tap", xRatio: 0.5, yRatio: 0.5 });
            await cdpTouchHold(handle, Math.round(vp.width * 0.5), Math.round(vp.height * 0.5), 45, signal);
            await sleep(80, signal);
          } else {
            trace.push({ tick: smokeTick ?? 0, action: "key_down", key: "Space" });
            await cdpKeyEvent(handle, "rawKeyDown", "Space", signal);
            await sleep(45, signal);
            await cdpKeyEvent(handle, "keyUp", "Space", signal);
            trace.push({ tick: smokeTick ?? 0, action: "key_up", key: "Space" });
            await sleep(80, signal);
          }
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          inputError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!navigationError && hookDetected) {
        const afterSnap = await readSnapshotSafe(handle, signal);
        if (!afterSnap.ok) {
          pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot after smoke input: ${afterSnap.error}`);
        } else {
          smokeTick = afterSnap.snapshot.tick;
          if (clickedVisibleStart && bootPhase === "menu" && afterSnap.snapshot.phase === "menu") {
            startTransitionError = "Visible Start button did not transition game out of 'menu' phase";
          }
          if (
            !seedSceneMismatch &&
            (afterSnap.snapshot.seed !== params.seed ||
              afterSnap.snapshot.sceneId !== params.startSceneId)
          ) {
            seedSceneMismatch = `Seed/scene mismatch: runtime=(seed=${afterSnap.snapshot.seed}, scene=${afterSnap.snapshot.sceneId}), expected=(seed=${params.seed}, scene=${params.startSceneId})`;
          }
        }
      }

      if (
        params.profile.engineId === "three-3d" ||
        params.profile.requiresWebGL ||
        params.profile.requireHardware3D
      ) {
        const canvasProbe = await evalJson<GameplayCanvasProbe | null>(
          handle,
          IN_PAGE_READ_GAMEPLAY_CANVAS_FN,
          signal,
        ).catch((err) => {
          if ((err as Error).name === "AbortError") throw err;
          return null;
        });
        if (canvasProbe) {
          env = withGameplayCanvasEnvironment(env, canvasProbe);
        }
      }

      const rawCanvasRect = await evalJson<unknown>(
        handle,
        IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN,
        signal,
      ).catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return null;
      });
      const canvasRect = parseCanvasFrameRect(rawCanvasRect);
      if (canvasRect) hasCanvas = true;

      let decoded: ReturnType<typeof decodeStandardPngRgba> | undefined;
      try {
        const pngBytes = await capturePngBytes(handle, startMs, "01-smoke", signal);
        if (!pngBytes) throw new Error("No valid PNG frame");
        const frame = decodeStandardPngRgba(pngBytes);
        if (frame.width !== vp.width || frame.height !== vp.height) {
          throw new Error(`PNG dimensions ${frame.width}x${frame.height} do not match ${vp.width}x${vp.height}`);
        }
        await writeFile(frameSmoke, pngBytes, { signal });
        frameSha256Hex = sha256Hex(pngBytes);
        capturedSmoke = true;
        decoded = frame;
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        pageErrors.push(
          `[${vp.id}] Failed to capture fast smoke evidence screenshot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const rawHealth = await evalJson<unknown>(
        handle,
        IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
        signal,
      ).catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return null;
      });
      const runtimeHealth = parseInPageDeliveryHealthSnapshot(rawHealth);
      if (decoded) canvasCheck = assessNonBlankCanvasFrame(decoded, canvasRect, vp, runtimeHealth);

      await Promise.allSettled(pendingAssetChecks);
      const extraHealth = collectInPageHealthFailures({
        snapshot: runtimeHealth,
        viewportId: vp.id,
        allowedOrigin,
        existingPageErrors: pageErrors,
        existingConsoleErrors: consoleErrors,
        existingMissingAssets: missingAssets,
      });
      for (const pe of extraHealth.extraPageErrors) pageErrors.push(pe);
      for (const ma of extraHealth.extraMissingAssets) missingAssets.push(ma);

    } finally {
      await Promise.allSettled(pendingAssetChecks);
      await handle.close().catch(() => {});
    }

    await server.close();
    consoleErrors.push(...server.getBlockedEgress());
    signal.throwIfAborted();

    const writeOptions = { encoding: "utf8" as const, signal };
    const tracePath = path.join(params.evidenceOutputDir, "trace.json");
    await writeFile(
      tracePath,
      JSON.stringify(
        { seed: params.seed, fastSmoke: true, traceSteps: [{ viewportId: vp.id, steps: trace }] },
        null,
        2,
      ),
      writeOptions,
    );

    const finalEvidence = finalizeFastSmokeEvidence({
      evidenceId,
      artifactDigestHex: params.artifact.artifactDigestHex,
      suiteVersion: this.suiteVersion,
      profile: params.profile,
      seed: params.seed,
      startSceneId: params.startSceneId,
      viewport: vp,
      env,
      hookDetected,
      hasCanvas,
      navigationError,
      inputError,
      startTransitionError,
      seedSceneMismatch,
      capturedSmoke,
      frameSmokePath: frameSmoke,
      frameSha256Hex,
      tracePath,
      evidenceBaseDir: params.evidenceBaseDir,
      canvasCheck,
      smokeTick,
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      missingAssets,
      nonBlockingWarnings,
      durationMs: Math.max(0, Date.now() - startMs),
    });

    await writeFile(
      path.join(params.evidenceOutputDir, "evidence.json"),
      JSON.stringify(finalEvidence, null, 2),
      writeOptions,
    );
    signal.throwIfAborted();
    tracePt(startMs, "runner", `fastSmoke done promotable=${finalEvidence.promotable} frames=${finalEvidence.contactSheetPaths.length}`);
    return finalEvidence;
  }

  private async openIsolatedPage(params: {
    startMs: number;
    tag: string;
    viewport: ViewportPreset;
    allowedOrigin: string;
    profile: Pick<PlaytestProfile, "engineId" | "requireHardware3D" | "requiresWebGL" | "waivedConsolePatterns">;
    artifact?: Pick<BuiltArtifact, "outDir" | "manifest">;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    missingAssets?: string[];
    nonBlockingWarnings?: string[];
    pendingAssetChecks?: Promise<void>[];
    onConsoleError?: (message: string) => void;
    onPageError?: (message: string) => void;
    activeHandles: Set<ElectronPlaytestPageHandle>;
    signal?: AbortSignal;
  }): Promise<ElectronPlaytestPageHandle> {
    params.signal?.throwIfAborted();
    const vp = params.viewport;
    const pushConsoleError = (message: string) => {
      if (params.onConsoleError) params.onConsoleError(message);
      else params.consoleErrors.push(`[${vp.id}] ${message}`);
    };
    const pushPageError = (message: string) => {
      if (params.onPageError) params.onPageError(message);
      else params.pageErrors.push(`[${vp.id}] ${message}`);
    };
    const pushMissingAsset = (formatted: string) => {
      const tagged = `[${vp.id}] ${formatted}`;
      if (params.missingAssets) {
        if (!params.missingAssets.includes(tagged)) params.missingAssets.push(tagged);
      } else {
        pushConsoleError(formatted);
      }
    };
    const seenHarmlessFailedUrls = new Set<string>();
    const seenCriticalFailedUrls = new Set<string>();
    const checkedAssetPaths = new Set<string>();
    const readHeaderValue = (
      headers: Record<string, string[]> | undefined,
      name: string,
    ): string | undefined => {
      if (!headers) return undefined;
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) {
          return Array.isArray(v) ? v[0] : String(v);
        }
      }
      return undefined;
    };
    // Non-persistent partition (no `persist:` prefix): zero disk state, zero cookies/cache shared!
    const partition = `pm-playtest-${randomUUID()}`;
    const sess = session.fromPartition(partition, { cache: false });

    sess.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    sess.setPermissionCheckHandler(() => false);

    // Strict HTTP + WebSocket egress isolation BEFORE handshake!
    sess.webRequest.onBeforeRequest((details, callback) => {
      if (isAllowedEgressUrl(details.url, params.allowedOrigin)) {
        callback({ cancel: false });
        return;
      }
      const msg = `Blocked external network request: ${details.url}`;
      tracePt(params.startMs, params.tag, `webRequest: ${msg}`);
      pushConsoleError(msg);
      callback({ cancel: true });
    });

    // Browser-network-layer ServiceWorker blocking: Chromium attaches `Service-Worker: script`
    // to every SW script fetch (unspoofable from page JS; works across all Electron versions).
    sess.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = details.requestHeaders ?? {};
      const isSwScript = Object.entries(headers).some(
        ([k, v]) => k.toLowerCase() === "service-worker" && String(v).toLowerCase() === "script",
      );
      if (isSwScript) {
        const msg = `Blocked ServiceWorker script fetch: ${details.url}`;
        tracePt(params.startMs, params.tag, `webRequest: ${msg}`);
        pushConsoleError(msg);
        callback({ cancel: true });
        return;
      }
      callback({ cancel: false });
    });

    sess.webRequest.onCompleted?.((details) => {
      if (
        !details.url ||
        details.url.startsWith("data:") ||
        details.url.startsWith("blob:") ||
        details.url.startsWith("about:") ||
        !isAllowedEgressUrl(details.url, params.allowedOrigin)
      ) {
        return;
      }
      if (isHarmlessAssetPath(details.url)) {
        if (details.statusCode >= 400) {
          seenHarmlessFailedUrls.add(details.url);
          params.nonBlockingWarnings?.push(
            `[${vp.id}] Ignored harmless HTTP ${details.statusCode} for ${sanitizeDiagnosticUrl(details.url, params.allowedOrigin)}`,
          );
        }
        return;
      }
      const contentType = readHeaderValue(details.responseHeaders, "content-type");
      const rawLen = readHeaderValue(details.responseHeaders, "content-length");
      const contentLength = rawLen !== undefined && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
      const httpFailure = classifyHttpResponseAssetFailure({
        url: details.url,
        statusCode: details.statusCode,
        contentType,
        contentLength,
        resourceType: details.resourceType,
        allowedOrigin: params.allowedOrigin,
      });
      if (httpFailure?.blocking) {
        seenCriticalFailedUrls.add(details.url);
        tracePt(params.startMs, params.tag, `missingAsset: ${httpFailure.formatted}`);
        pushMissingAsset(httpFailure.formatted);
        return;
      }
      if (details.statusCode >= 200 && details.statusCode < 300 && params.artifact) {
        const assetPath = new URL(details.url).pathname;
        if (checkedAssetPaths.has(assetPath)) return;
        checkedAssetPaths.add(assetPath);
        const checkPromise = inspectSealedArtifactBinaryAsset(params.artifact, details.url, params.allowedOrigin)
          .then((corrupt) => {
            if (corrupt?.blocking) {
              seenCriticalFailedUrls.add(details.url);
              tracePt(params.startMs, params.tag, `corruptAsset: ${corrupt.formatted}`);
              pushMissingAsset(corrupt.formatted);
            }
          })
          .catch(() => {});
        params.pendingAssetChecks?.push(checkPromise);
      }
    });

    sess.webRequest.onErrorOccurred?.((details) => {
      if (
        !details.url ||
        details.url.startsWith("data:") ||
        details.url.startsWith("blob:") ||
        details.url.startsWith("about:") ||
        !isAllowedEgressUrl(details.url, params.allowedOrigin)
      ) {
        return;
      }
      if (/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|NS_BINDING_ABORTED/i.test(details.error)) return;
      if (isHarmlessAssetPath(details.url)) {
        seenHarmlessFailedUrls.add(details.url);
        params.nonBlockingWarnings?.push(
          `[${vp.id}] Ignored harmless request failure (${details.error}) for ${sanitizeDiagnosticUrl(details.url, params.allowedOrigin)}`,
        );
        return;
      }
      const kind = classifyAssetUrlKind(details.url);
      if (kind === "harmless") return;
      seenCriticalFailedUrls.add(details.url);
      const formatted = `[MISSING_ASSET:${kind}] Network failure (${details.error}) loading ${sanitizeDiagnosticUrl(details.url, params.allowedOrigin)}`;
      tracePt(params.startMs, params.tag, `missingAsset: ${formatted}`);
      pushMissingAsset(formatted);
    });

    const disableWebgl = !params.profile.requiresWebGL && !params.profile.requireHardware3D &&
      (this.options.forceCanvas2d || (process.platform === "win32" && process.env.CI === "true"));

    const win = new BrowserWindow({
      show: false,
      width: vp.width,
      height: vp.height,
      useContentSize: true,
      enableLargerThanScreen: true,
      paintWhenInitiallyHidden: true,
      backgroundColor: "#0c131d",
      webPreferences: {
        session: sess,
        // Offscreen rendering (OSR) with non-shared CPU bitmap (`useSharedTexture: false`) + 60Hz
        // frame pacing keeps compositor frame-sink creation reliable on headless Windows while
        // preserving full OS sandbox isolation (`sandbox: true`) and deterministic 60Hz rAF ticks.
        offscreen: {
          useSharedTexture: false,
          deviceScaleFactor: 1,
        },
        webgl: !disableWebgl,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        backgroundThrottling: false,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    });
    let traceNavigation: NavigationTrace | undefined;
    if (TRACE_NAVIGATION) {
      const contents = win.webContents;
      const id = contents.id;
      let sequence = 0;
      const trace: NavigationTrace = (event, details) => {
        tracePt(params.startMs, params.tag, `[nav-evidence] ${JSON.stringify({ id, sequence: ++sequence, event, ...details })}`);
      };
      traceNavigation = trace;
      const traceFrame = (event: string, url: string, mainFrame: boolean) => {
        trace(event, { mainFrame, urlKind: navigationUrlKind(url), matchesBlank: url === "about:blank" });
      };
      contents.on("did-start-navigation", (event) => traceFrame("did-start-navigation", event.url, event.isMainFrame));
      contents.on("did-frame-navigate", (_ev, url, _code, _status, mainFrame) => traceFrame("did-frame-navigate", url, mainFrame));
      contents.on("did-navigate", (_ev, url) => traceFrame("did-navigate", url, true));
      contents.on("did-frame-finish-load", (_ev, mainFrame) => trace("did-frame-finish-load", { mainFrame }));
      contents.on("did-finish-load", () => traceFrame("did-finish-load", contents.getURL(), true));
      contents.on("did-fail-load", (_ev, code, _reason, url, mainFrame) => {
        trace("did-fail-load", { mainFrame, code, urlKind: navigationUrlKind(url), matchesBlank: url === "about:blank" });
      });
      contents.on("did-fail-provisional-load", (_ev, code, _reason, url, mainFrame) => {
        trace("did-fail-provisional-load", { mainFrame, code, urlKind: navigationUrlKind(url), matchesBlank: url === "about:blank" });
      });
      contents.on("did-stop-loading", () => trace("did-stop-loading"));
      trace("native-listeners-installed");
    }
    win.webContents.setFrameRate(60);
    win.webContents.setAudioMuted(true);

    let paintSeq = 0;
    let latestPaintImage: Electron.NativeImage | null = null;
    const paintWaiters = new Set<(img: Electron.NativeImage | null) => void>();
    win.webContents.on("paint", (_ev, _dirty, image) => {
      if (image && !image.isEmpty()) {
        paintSeq += 1;
        latestPaintImage = image;
        if (paintSeq === 1) {
          const sz = image.getSize();
          tracePt(params.startMs, params.tag, `first paint (${sz.width}x${sz.height})`);
        }
        for (const fn of paintWaiters) {
          fn(image);
        }
        paintWaiters.clear();
      }
    });
    win.webContents.on("render-process-gone", (_ev, details) => {
      traceNavigation?.("render-process-gone", { reason: details.reason, exitCode: details.exitCode });
      tracePt(params.startMs, params.tag, `render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
      if (details.reason !== "clean-exit" && !params.signal?.aborted) {
        pushPageError(`Renderer exited during playtest (${details.reason}, ${details.exitCode})`);
      }
    });

    // Restrict WebRTC IP/UDP leak paths at the Chromium network layer
    win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-attach-webview", (ev) => ev.preventDefault());
    win.webContents.on("will-navigate", (ev, navUrl) => {
      if (!isAllowedEgressUrl(navUrl, params.allowedOrigin)) {
        ev.preventDefault();
        pushPageError(`Forbidden main-frame navigation outside sealed origin: ${navUrl}`);
      }
    });

    const cdp = win.webContents.debugger;
    cdp.on("detach", (_ev, reason) => {
      tracePt(params.startMs, params.tag, `cdp detached reason=${reason}`);
    });
    let closePromise: Promise<void> | undefined;
    const handle: ElectronPlaytestPageHandle = {
      win,
      sess,
      cdp,
      tag: params.tag,
      ...(traceNavigation ? { traceNavigation } : {}),
      getPaintSeq: () => paintSeq,
      getLatestPaintImage: () => latestPaintImage,
      resetPaintCache: () => {
        latestPaintImage = null;
      },
      waitForNextPaint(sinceSeq, timeoutMs, signal) {
        if (closePromise || signal?.aborted) return Promise.resolve(null);
        if (paintSeq > sinceSeq && latestPaintImage && !latestPaintImage.isEmpty()) {
          return Promise.resolve(latestPaintImage);
        }
        return new Promise((resolve) => {
          let settled = false;
          const finish = (img: Electron.NativeImage | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            paintWaiters.delete(onPaint);
            signal?.removeEventListener("abort", onAbort);
            resolve(img);
          };
          const onPaint = (img: Electron.NativeImage | null) => {
            if (!img) {
              finish(null);
              return;
            }
            if (paintSeq > sinceSeq) finish(img);
          };
          const onAbort = () => finish(null);
          // On timeout return `null` (NEVER a stale `latestPaintImage` from an earlier phase or about:blank)
          const timer = setTimeout(() => finish(null), timeoutMs);
          paintWaiters.add(onPaint);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
      close() {
        return closePromise ??= (async () => {
          try {
            if (!win.isDestroyed() && cdp.isAttached()) cdp.detach();
          } catch {
            // The renderer can exit before the debugger detaches.
          }
          if (!win.isDestroyed()) win.destroy();
          const pendingWaiters = [...paintWaiters];
          paintWaiters.clear();
          for (const fn of pendingWaiters) fn(null);
          sess.webRequest.onBeforeRequest(null);
          sess.webRequest.onBeforeSendHeaders(null);
          sess.webRequest.onCompleted?.(null);
          sess.webRequest.onErrorOccurred?.(null);
          let timeout: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              Promise.allSettled([sess.clearStorageData(), sess.clearCache()]),
              new Promise<void>((r) => { timeout = setTimeout(r, 2000); }),
            ]);
          } finally {
            clearTimeout(timeout);
            params.activeHandles.delete(handle);
          }
        })();
      },
    };
    // Register IMMEDIATELY after BrowserWindow creation so AbortSignal / cleanup ALWAYS destroys
    // this window even if initial loadURL or CDP attachment fails or cancels!
    params.activeHandles.add(handle);

    try {
      // Electron centers the native window during construction, clipping it to the
      // display work area on Windows. Restore the OSR surface before loading a page.
      win.setContentSize(vp.width, vp.height);
      tracePt(params.startMs, params.tag, "openIsolatedPage: load about:blank");
      // CDP needs the committed sandboxed frame. The initial blank document's
      // load event can lag behind the commit, and no game code has loaded yet.
      await navigateWithTimeout(handle, "about:blank", 8_000, params.signal, "commit");

      tracePt(params.startMs, params.tag, "openIsolatedPage: cdp attach & enable");
      traceNavigation?.("cdp-attach-start");
      cdp.attach("1.3");
      if (traceNavigation) traceNavigation("cdp-attached", { attached: cdp.isAttached() });
      await cdpSendWithTimeout(handle, "Page.enable", undefined, 8_000, params.signal);
      await cdpSendWithTimeout(handle, "Runtime.enable", undefined, 8_000, params.signal);
      traceNavigation?.("cdp-page-and-runtime-enabled");
      await cdpSendWithTimeout(handle, "Log.enable", undefined, 8_000, params.signal);
      await cdpSendWithTimeout(
        handle,
        "Page.addScriptToEvaluateOnNewDocument",
        { source: IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN },
        8_000,
        params.signal,
      );
      if (params.profile.engineId === "three-3d" || params.profile.requiresWebGL || params.profile.requireHardware3D) {
        await cdpSendWithTimeout(handle, "Page.addScriptToEvaluateOnNewDocument",
          { source: IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN }, 8_000, params.signal);
      }
      await cdpSendWithTimeout(handle, "Page.addScriptToEvaluateOnNewDocument",
        { source: IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN }, 8_000, params.signal);
      // Defense-in-depth alongside CSP `worker-src 'none'`: explicitly block WebRTC peer
      // connections & ServiceWorker registrations before any game script executes!
      await cdpSendWithTimeout(
        handle,
        "Page.addScriptToEvaluateOnNewDocument",
        { source: ELECTRON_OFFLINE_SCRIPT },
        8_000,
        params.signal,
      );
      await cdpSendWithTimeout(
        handle,
        "Emulation.setDeviceMetricsOverride",
        {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: vp.isMobile,
          screenWidth: vp.width,
          screenHeight: vp.height,
          ...(vp.isMobile
            ? {
                screenOrientation:
                  vp.width > vp.height
                    ? { type: "landscapePrimary", angle: 90 }
                    : { type: "portraitPrimary", angle: 0 },
              }
            : {}),
        },
        8_000,
        params.signal,
      );
      if (vp.hasTouch) {
        await cdpSendWithTimeout(
          handle,
          "Emulation.setTouchEmulationEnabled",
          {
            enabled: true,
            maxTouchPoints: 5,
          },
          8_000,
          params.signal,
        );
      }
      tracePt(params.startMs, params.tag, "openIsolatedPage: ready");

      const recordConsoleError = (source: string, rawText: string) => {
        const text = `[${vp.id}] ${rawText}`;
        if (isConsoleErrorWaived(text, params.profile.waivedConsolePatterns)) {
          params.waivedConsoleErrors.push(text);
        } else {
          tracePt(params.startMs, params.tag, `consoleError (${source}): ${rawText}`);
          pushConsoleError(rawText);
        }
      };

      cdp.on("message", (_event, method, payload) => {
        if (method === "Runtime.exceptionThrown") {
          const formatted = formatCdpExceptionDetails(payload?.exceptionDetails, params.allowedOrigin);
          tracePt(params.startMs, params.tag, `pageError: ${formatted}`);
          pushPageError(formatted);
        } else if (method === "Runtime.consoleAPICalled" && payload?.type === "error") {
          const args = Array.isArray(payload.args)
            ? payload.args
                .map((a: { value?: unknown; description?: string }) =>
                  a.value !== undefined ? String(a.value) : (a.description ?? ""),
                )
                .filter(Boolean)
                .join(" ")
            : "console.error";
          recordConsoleError("console.error", args || "console.error");
        } else if (method === "Log.entryAdded" && payload?.entry?.level === "error") {
          const entrySource = String(payload.entry.source ?? "browser");
          const entryText = String(payload.entry.text ?? "Browser log error");
          const entryUrl = typeof payload.entry.url === "string" ? payload.entry.url : "";
          if (
            /Failed to load resource/i.test(entryText) &&
            ((entryUrl && isHarmlessAssetPath(entryUrl)) ||
              (seenHarmlessFailedUrls.size > 0 &&
                seenCriticalFailedUrls.size === 0 &&
                (!entryUrl || seenHarmlessFailedUrls.has(entryUrl))))
          ) {
            params.nonBlockingWarnings?.push(`[${vp.id}] ${entryText}`);
            return;
          }
          recordConsoleError(`Log:${entrySource}`, entryText);
        }
      });

      return handle;
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  private async runViewport(params: {
    startMs: number;
    browserVersion: string;
    baseUrl: string;
    viewport: ViewportPreset;
    profile: PlaytestProfile;
    artifact?: Pick<BuiltArtifact, "outDir" | "manifest" | "artifactDigestHex">;
    seed: number;
    startSceneId: string;
    framesDir: string;
    evidenceBaseDir?: string;
    activeHandles: Set<ElectronPlaytestPageHandle>;
    signal?: AbortSignal;
  }): Promise<{
    env: RuntimeEnvironmentInfo;
    assertions: AssertionResult[];
    terminalEvidence?: TerminalOutcomeRunEvidence[];
    wheelRotationEvidence?: WheelRotationEvidence;
    frames: string[];
    quality?: ViewportQuality;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    trace: InputTraceStep[];
    hookDetected: boolean;
  }> {
    const vp = params.viewport;
    const allowedOrigin = new URL(params.baseUrl).origin;
    const consoleErrors: string[] = [];
    const waivedConsoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const assertions: AssertionResult[] = [];
    const frames: string[] = [];
    const trace: InputTraceStep[] = [];
    const mandatorySet = new Set(params.profile.mandatoryAssertions);
    const isMandatory = (id: string) => mandatorySet.has(id);

    const url = `${params.baseUrl}/?seed=${params.seed}&scene=${encodeURIComponent(params.startSceneId)}`;

    let env: RuntimeEnvironmentInfo = {
      browserName: "chromium",
      browserVersion: params.browserVersion,
      gpuBackend: "unknown",
      renderMode: "unknown",
      webgl2Available: false,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    };
    let hookDetected = false;
    let startOk = false;
    let snapCtrlStart: GameSnapshot | null = null;
    let ctrlDrained: DrainedTrajectory = { points: [], violations: [] };
    let fallbackScreenshot: string | undefined;
    const gameplayMode = params.profile.gameplayMode ?? "action";
    const hasExtendedProbes = Boolean(
      params.profile.experienceProbe || params.profile.regressionProbes?.length,
    );
    const maxProbeControlMs = [
      ...(params.profile.experienceProbe ? [params.profile.experienceProbe] : []),
      ...(params.profile.regressionProbes ?? []),
    ].reduce((max, p) => Math.max(max, replayControlDuration(p, vp)), 0);

    // =========================================================================
    // Phase A: Cold-Start Zero-Input Control Run in Isolated Partition A
    // =========================================================================
    const ctrlTag = `${vp.id}:ctrl`;
    const ctrlPendingAssetChecks: Promise<void>[] = [];
    const ctrlHandle = await this.openIsolatedPage({
      startMs: params.startMs,
      tag: ctrlTag,
      viewport: vp,
      allowedOrigin,
      profile: params.profile,
      ...(params.artifact ? { artifact: params.artifact } : {}),
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      pendingAssetChecks: ctrlPendingAssetChecks,
      activeHandles: params.activeHandles,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    try {
      let navigationError: string | undefined;
      try {
        ctrlHandle.resetPaintCache();
        tracePt(params.startMs, ctrlTag, `load game url`);
        await navigateWithTimeout(ctrlHandle, url, params.profile.bootTimeoutMs, params.signal);
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        navigationError = err instanceof Error ? err.message : String(err);
        pageErrors.push(`[${vp.id}] Navigation failed: ${navigationError}`);
      }

      if (!navigationError) {
        try {
          await waitForBootReady(ctrlHandle, params.profile.bootTimeoutMs, params.profile.requiresPressMakeHook, params.signal);
          await sleep(180, params.signal);
          tracePt(params.startMs, ctrlTag, `boot ready (paintSeq=${ctrlHandle.getPaintSeq()})`);
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          navigationError = String(err);
          pageErrors.push(`[${vp.id}] ${navigationError}`);
        }
      }

      const probe: RuntimeProbeResult = await evalJson<RuntimeProbeResult>(
        ctrlHandle,
        IN_PAGE_PROBE_RUNTIME_FN,
        params.signal,
      ).catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return {
          webgl2Available: false,
          scrollW: 0,
          clientW: 0,
          hasCanvas: false,
          hasHook: false,
        };
      });

      hookDetected = probe.hasHook;
      env = {
        browserName: "chromium",
        browserVersion: params.browserVersion,
        gpuBackend: probe.renderer
          ? probe.renderer.slice(0, 80)
          : probe.webgl2Available
            ? "webgl2"
            : "canvas2d",
        ...(probe.vendor ? { gpuVendor: probe.vendor } : {}),
        ...(probe.renderer ? { gpuRenderer: probe.renderer } : {}),
        renderMode: classifyRenderMode(probe.renderer),
        webgl2Available: probe.webgl2Available,
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      };

      const frameMenu = path.join(params.framesDir, `01-${vp.id}-menu.png`);
      const capturedMenu = await capturePng(ctrlHandle, frameMenu, params.startMs, "01-menu", params.signal);
      if (capturedMenu) {
        fallbackScreenshot = frameMenu;
        frames.push(frameMenu);
      } else {
        pageErrors.push(`[${vp.id}] Failed to capture valid menu evidence screenshot (01-menu)`);
      }

      // Assertion 1: boot_no_errors
      const bootOk =
        !navigationError &&
        pageErrors.length === 0 &&
        consoleErrors.length === 0 &&
        probe.hasCanvas;
      assertions.push({
        id: "boot_no_errors",
        viewportId: vp.id,
        name: "Boot cleanly without errors and render canvas",
        mandatory: isMandatory("boot_no_errors"),
        passed: bootOk,
        ...(capturedMenu ? { screenshotPath: frameMenu } : {}),
        ...(bootOk
          ? {}
          : {
              message: !probe.hasCanvas
                ? "No <canvas> element rendered on boot"
                : `Runtime errors on boot: ${[...pageErrors, ...consoleErrors].join(" | ")}`,
            }),
      });

      // Assertion 2: no_horizontal_overflow
      const overflowOk = !navigationError && probe.scrollW <= probe.clientW + 1;
      assertions.push({
        id: "no_horizontal_overflow",
        viewportId: vp.id,
        name: "No horizontal layout overflow",
        mandatory: isMandatory("no_horizontal_overflow"),
        passed: overflowOk,
        ...(overflowOk
          ? {}
          : {
              message: `Horizontal overflow detected: scrollWidth=${probe.scrollW} > clientWidth=${probe.clientW}`,
            }),
      });

      const menuSnapRes = !navigationError && probe.hasHook
        ? await readSnapshotSafe(ctrlHandle, params.signal)
        : { ok: false as const, error: "Hook missing" };
      if (!menuSnapRes.ok && !navigationError && probe.hasHook) {
        pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot on boot: ${menuSnapRes.error}`);
      } else if (menuSnapRes.ok) {
        const missingMenu = missingRequiredMetrics(menuSnapRes.snapshot, gameplayMode);
        if (missingMenu.length > 0) {
          ctrlDrained.violations.push(`boot/menu snapshot missing metrics: ${missingMenu.join(", ")}`);
        }
      }

      if (!navigationError && probe.hasHook) {
        await evalVoid(ctrlHandle, inPageInstallRecorder(gameplayMode, hasExtendedProbes), params.signal);
      }

      let startInteractionError: string | undefined;
      if (!navigationError) {
        try {
          ctrlHandle.resetPaintCache();
          await triggerRealStart(ctrlHandle, vp, trace, params.signal);
          await sleep(80, params.signal);
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          startInteractionError = err instanceof Error ? err.message : String(err);
        }
      }

      const snapCtrlStartRes = !navigationError && probe.hasHook ? await readSnapshotSafe(ctrlHandle, params.signal) : null;
      snapCtrlStart = snapCtrlStartRes?.ok ? snapCtrlStartRes.snapshot : null;
      if (snapCtrlStartRes && !snapCtrlStartRes.ok) {
        ctrlDrained.violations.push(`start snapshot malformed: ${snapCtrlStartRes.error}`);
      } else if (snapCtrlStart) {
        const missingStart = missingRequiredMetrics(snapCtrlStart, gameplayMode);
        if (missingStart.length > 0) {
          ctrlDrained.violations.push(`start snapshot missing metrics: ${missingStart.join(", ")}`);
        }
      }

      // Assertion 3: seed_and_scene_bound
      const seedSceneOk = Boolean(
        snapCtrlStart &&
          snapCtrlStart.seed === params.seed &&
          snapCtrlStart.sceneId === params.startSceneId,
      );
      assertions.push({
        id: "seed_and_scene_bound",
        viewportId: vp.id,
        name: "Runtime honors exact requested seed and startSceneId",
        mandatory: isMandatory("seed_and_scene_bound"),
        passed: seedSceneOk,
        ...(seedSceneOk
          ? {}
          : {
              message: snapCtrlStart
                ? `Seed/scene mismatch: runtime=(seed=${snapCtrlStart.seed}, scene=${snapCtrlStart.sceneId}), expected=(seed=${params.seed}, scene=${params.startSceneId})`
                : "Snapshot unavailable to verify seed & scene binding",
            }),
      });

      // Assertion 4: start_transitions_to_playing
      startOk = !startInteractionError && Boolean(snapCtrlStart && snapCtrlStart.phase === "playing");

      if (startOk && probe.hasHook) {
        ctrlHandle.resetPaintCache();
        if (maxProbeControlMs > 0) {
          await sleep(maxProbeControlMs, params.signal);
        }
        const controlEnd = params.profile.experienceProbe ? 36 :
          gameplayMode === "action" ? ACTION_CONTROL_END_TICK :
            gameplayMode === "sandbox-pointer" ? SANDBOX_CONTROL_END_TICK : 36;
        const reached = await waitForRecordedTick(ctrlHandle, controlEnd, 3500, params.signal);
        const drained = await drainRecordedTrajectory(ctrlHandle, params.signal, gameplayMode);
        tracePt(params.startMs, ctrlTag, `ctrl trajectory reachedTick=${reached} samples=${drained.points.length} paintSeq=${ctrlHandle.getPaintSeq()}`);
        ctrlDrained = {
          points: drained.points,
          violations: [...ctrlDrained.violations, ...drained.violations],
        };
      }

      const framePlaying = path.join(params.framesDir, `02-${vp.id}-playing.png`);
      const capturedPlaying = startOk && await capturePng(
        ctrlHandle,
        framePlaying,
        params.startMs,
        "02-playing",
        params.signal,
      );
      if (capturedPlaying) {
        fallbackScreenshot = framePlaying;
        frames.push(framePlaying);
      } else if (startOk) {
        pageErrors.push(`[${vp.id}] Failed to capture valid playing evidence screenshot (02-playing)`);
      }

      await Promise.allSettled(ctrlPendingAssetChecks);
      const ctrlRawHealth = await evalJson<unknown>(
        ctrlHandle,
        IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
        params.signal,
      ).catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return null;
      });
      const ctrlHealth = parseInPageDeliveryHealthSnapshot(ctrlRawHealth);
      const ctrlExtraHealth = collectInPageHealthFailures({
        snapshot: ctrlHealth,
        viewportId: vp.id,
        allowedOrigin,
        existingPageErrors: pageErrors,
        existingConsoleErrors: consoleErrors,
      });
      for (const pe of ctrlExtraHealth.extraPageErrors) pageErrors.push(pe);
      for (const ma of ctrlExtraHealth.extraMissingAssets) {
        if (!consoleErrors.includes(ma)) consoleErrors.push(ma);
      }
      if (ctrlHealth?.webglContextLost) {
        const lostMsg = `[${vp.id}] [BLANK_FRAME:CONTEXT_LOST] WebGL rendering context was lost during gameplay`;
        if (!pageErrors.includes(lostMsg)) pageErrors.push(lostMsg);
      }

      assertions.push({
        id: "start_transitions_to_playing",
        viewportId: vp.id,
        name: "Real start interaction transitions game to playing phase",
        mandatory: isMandatory("start_transitions_to_playing"),
        passed: startOk,
        ...(capturedPlaying ? { screenshotPath: framePlaying } : {}),
        ...(snapCtrlStart ? { tick: snapCtrlStart.tick } : {}),
        ...(startOk
          ? {}
          : {
              message: startInteractionError
                ? `Start interaction failed: ${startInteractionError}`
                : snapCtrlStart
                  ? `Expected phase='playing' after start, got '${snapCtrlStart.phase}'`
                  : "Could not confirm playing phase transition via __PRESSMAKE__",
            }),
      });
      if (!startOk && (hookDetected || isMandatory("game_self_tests"))) {
        const selfTests = await executeGameSelfTests(script => evalJson(ctrlHandle, script, params.signal), vp.id,
          { required: isMandatory("game_self_tests") });
        if (selfTests) assertions.push(selfTests);
      }
    } finally {
      tracePt(params.startMs, ctrlTag, "closing ctrlHandle");
      await ctrlHandle.close();
    }

    // =========================================================================
    // Phase B & C: Identical Cold-Start Real-Input Run + Restart Cleanliness
    // =========================================================================
    let quality: ViewportQuality | undefined;
    let baseControl: DrainedTrajectory = ctrlDrained;
    let experienceAssertionIndex = -1;
    const inputTag = `${vp.id}:input`;
    const inputHandle = await this.openIsolatedPage({
      startMs: params.startMs,
      tag: inputTag,
      viewport: vp,
      allowedOrigin,
      profile: params.profile,
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      activeHandles: params.activeHandles,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    try {
      let inputDrained: DrainedTrajectory = { points: [], violations: [] };
      let inputInteractionError: string | undefined;
      let probeResult: string | undefined;
      let probeError: string | undefined;
      let beforeInputFrame: string | undefined;
      let snapInputStart: GameSnapshot | null = null;
      let inputDelivery: InputDeliveryBoundary | null = null;
      let gestureEvidence: MobileGestureProbeEvidence | undefined;
      let snapInputEnd: GameSnapshot | null = null;
      let snapAfterRestart: GameSnapshot | null = null;
      let postRestartDrained: DrainedTrajectory = { points: [], violations: [] };
      let finalRestartError: string | undefined;

      if (startOk && hookDetected) {
        try {
          inputHandle.resetPaintCache();
          tracePt(params.startMs, inputTag, "load game url");
          await navigateWithTimeout(inputHandle, url, params.profile.bootTimeoutMs, params.signal);
          await waitForBootReady(inputHandle, params.profile.bootTimeoutMs, params.profile.requiresPressMakeHook, params.signal);
          await sleep(160, params.signal);
          await evalVoid(inputHandle, inPageInstallRecorder(gameplayMode, hasExtendedProbes), params.signal);

          await triggerRealStart(inputHandle, vp, trace, params.signal);
          await sleep(60, params.signal);

          let snapInStartRes = await readSnapshotSafe(inputHandle, params.signal);
          const earliestCtrlTick = Math.min(
            ...(snapCtrlStart ? [snapCtrlStart.tick] : []),
            ...ctrlDrained.points.map((pt) => pt.tick),
          );
          if (
            snapInStartRes.ok &&
            snapInStartRes.snapshot.phase === "playing" &&
            Number.isFinite(earliestCtrlTick) &&
            snapInStartRes.snapshot.tick < earliestCtrlTick
          ) {
            await waitForRecordedTick(inputHandle, earliestCtrlTick, 1200, params.signal);
            snapInStartRes = await readSnapshotSafe(inputHandle, params.signal);
          }
          snapInputStart = snapInStartRes.ok ? snapInStartRes.snapshot : null;
          if (!snapInStartRes.ok) {
            inputDrained.violations.push(`input-run start snapshot malformed: ${snapInStartRes.error}`);
          } else {
            const missingInStart = missingRequiredMetrics(snapInStartRes.snapshot, gameplayMode);
            if (missingInStart.length > 0) {
              inputDrained.violations.push(
                `input-run start snapshot missing metrics: ${missingInStart.join(", ")}`,
              );
            }
          }

          inputHandle.resetPaintCache();
          await evalVoid(inputHandle, IN_PAGE_ARM_INPUT_DELIVERY_FN, params.signal);
          const firstInputTraceIndex = trace.length;
          const gesture = vp.hasTouch && !params.profile.experienceProbe
            ? await findDeclaredMobileGesture(vp, { evaluate: script => evalJson(inputHandle, script, params.signal) })
            : undefined;
          if (params.profile.experienceProbe) {
            const probe = params.profile.experienceProbe;
            const before = path.join(params.framesDir, "02-" + vp.id + "-before-input.png");
            if (await capturePng(inputHandle, before, params.startMs, "before-input", params.signal)) {
              beforeInputFrame = before;
              frames.push(before);
            }

            try {
              probeResult = await replayExperience(probe, vp, {
                send: (method, args) => cdpSendWithTimeout(inputHandle, method, args, 8_000, params.signal),
                evaluate: script => evalJson(inputHandle, script, params.signal),
                readSnapshot: async () => { const r = await readSnapshotSafe(inputHandle, params.signal); return r.ok ? r.snapshot : null; },
                pause: ms => sleep(ms, params.signal),
              }, trace);
            } catch (err) {
              if (params.signal?.aborted) throw err;
              probeError = err instanceof Error ? err.message : String(err);
            }
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            inputDrained.points.push(...drained.points);
            inputDrained.violations.push(...drained.violations);
          } else if (gesture) {
            gestureEvidence = await runMobileGestureProbe(gesture, vp, {
              send: (method, args) => cdpSendWithTimeout(inputHandle, method, args, 8_000, params.signal),
              evaluate: script => evalJson(inputHandle, script, params.signal),
              readSnapshot: async () => { const result = await readSnapshotSafe(inputHandle, params.signal); return result.ok ? result.snapshot : null; },
              pause: ms => sleep(ms, params.signal),
            });
            const delivery = await evalJson<InputDeliveryBoundary | null>(inputHandle, IN_PAGE_READ_INPUT_DELIVERY_FN, params.signal);
            if (delivery?.nativeTouch) trace.push({ tick: delivery.tick, action: "pointer_tap", xRatio: delivery.nativeTouch.x / vp.width, yRatio: delivery.nativeTouch.y / vp.height });
            await waitForRecordedTick(inputHandle, actionRecordingEndTick(snapInputStart?.tick ?? 1, delivery?.tick), 3000, params.signal);
            inputDrained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
          } else if (vp.hasTouch && gameplayMode === "sandbox-pointer") {
            const startTick = snapInputStart?.tick ?? 1;
            const drag = await cdpTouchDragHoldUntilTick(
              inputHandle, vp, Math.max(startTick + 16, 28), 2800, params.signal,
            );
            trace.push(canvasTouchDragTrace(startTick, drag, vp.width, vp.height));
            const delivery = await evalJson<InputDeliveryBoundary | null>(inputHandle, IN_PAGE_READ_INPUT_DELIVERY_FN, params.signal);
            const reachedIn = await waitForRecordedTick(inputHandle, actionRecordingEndTick(startTick, delivery?.tick), 3000, params.signal);
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            tracePt(params.startMs, inputTag, `mobile sandbox drag reachedTick=${reachedIn} samples=${drained.points.length}`);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else if (vp.hasTouch) {
            const startTick = snapInputStart?.tick ?? 1;
            let sentCanonicalTouch = false;
            const boostEl = await locateElementCenter(inputHandle, "#touch-boost", params.signal);
            if (boostEl.found && boostEl.visible && boostEl.enabled) {
              sentCanonicalTouch = true;
              trace.push({ tick: startTick, action: "click_selector", selector: "#touch-boost" });
              await cdpTouchHoldUntilTick(
                inputHandle,
                boostEl.x,
                boostEl.y,
                startTick + 10,
                2200,
                params.signal,
              );
            }
            const midSnap = await readSnapshotSafe(inputHandle, params.signal);
            const midTick = midSnap.ok ? midSnap.snapshot.tick : startTick + 10;
            const rightEl = await locateElementCenter(inputHandle, "#touch-right", params.signal);
            if (rightEl.found && rightEl.visible && rightEl.enabled) {
              sentCanonicalTouch = true;
              trace.push({
                tick: midTick,
                action: "click_selector",
                selector: "#touch-right",
              });
              await cdpTouchHoldUntilTick(
                inputHandle,
                rightEl.x,
                rightEl.y,
                midTick + 14,
                2500,
                params.signal,
              );
            }
            if (!sentCanonicalTouch) {
              // Blank-project / custom games often name mobile D-pad buttons or canvas drag differently.
              // Discover visible generic directional touch controls first, then fall back to a real
              // native CDP touch-drag on the game canvas so trusted mobile input is always exercised!
              const genericEl = await locateGenericMobileTouchTarget(inputHandle, params.signal);
              if (genericEl.found && genericEl.visible && genericEl.enabled) {
                trace.push({
                  tick: startTick,
                  action: "click_selector",
                  selector: genericEl.selectorLabel || ".mobile-controls button",
                });
                await cdpTouchHoldUntilTick(
                  inputHandle,
                  genericEl.x,
                  genericEl.y,
                  startTick + 18,
                  2800,
                  params.signal,
                );
              }
              const afterBtnSnap = await readSnapshotSafe(inputHandle, params.signal);
              const movedAfterBtn =
                snapInputStart && afterBtnSnap.ok
                  ? Math.hypot(
                      (typeof afterBtnSnap.snapshot.metrics.playerX === "number" ? afterBtnSnap.snapshot.metrics.playerX : 0) -
                        (typeof snapInputStart.metrics.playerX === "number" ? snapInputStart.metrics.playerX : 0),
                      (typeof afterBtnSnap.snapshot.metrics.playerY === "number" ? afterBtnSnap.snapshot.metrics.playerY : 0) -
                        (typeof snapInputStart.metrics.playerY === "number" ? snapInputStart.metrics.playerY : 0),
                    )
                  : 0;
              if (!(genericEl.found && genericEl.visible && genericEl.enabled) || movedAfterBtn < 0.25) {
                const dragStartTick = afterBtnSnap.ok ? afterBtnSnap.snapshot.tick : startTick + 12;
                trace.push({ tick: dragStartTick, action: "pointer_tap", xRatio: 0.5, yRatio: 0.55 });
                await cdpTouchDragHoldUntilTick(
                  inputHandle,
                  vp,
                  Math.max(dragStartTick + 16, 28),
                  2800,
                  params.signal,
                );
              }
            }
            const delivery = gameplayMode === "action"
              ? await evalJson<InputDeliveryBoundary | null>(inputHandle, IN_PAGE_READ_INPUT_DELIVERY_FN, params.signal) : null;
            const endTick = delivery ? actionRecordingEndTick(startTick, delivery.tick) : 28;
            const reachedIn = await waitForRecordedTick(inputHandle, endTick, 3000, params.signal);
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            tracePt(params.startMs, inputTag, `mobile input trajectory reachedTick=${reachedIn} samples=${drained.points.length}`);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else if (gameplayMode === "sandbox-pointer") {
            const cx = Math.round(vp.width * 0.48);
            const cy = Math.round(vp.height * 0.52);
            const dx1 = Math.round(vp.width * 0.38);
            const dx2 = Math.round(vp.width * 0.62);
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "pointer_tap", xRatio: 0.48, yRatio: 0.52 });
            await cdpMouseClick(inputHandle, cx, cy, params.signal);
            await sleep(80, params.signal);
            await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mouseMoved", x: dx1, y: cy }, 8000, params.signal);
            await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mousePressed", x: dx1, y: cy, button: "left", clickCount: 1 }, 8000, params.signal);
            for (let step = 1; step <= 6; step++) {
              const mx = Math.round(dx1 + ((dx2 - dx1) * step) / 6);
              const my = Math.round(cy + (24 * step) / 6);
              await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mouseMoved", x: mx, y: my, button: "left", buttons: 1 }, 8000, params.signal);
              await sleep(20, params.signal);
            }
            await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mouseReleased", x: dx2, y: cy + 24, button: "left", clickCount: 1 }, 8000, params.signal);
            const reachedIn = await waitForRecordedTick(inputHandle, 28, 3500, params.signal);
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            tracePt(params.startMs, inputTag, `desktop sandbox pointer trajectory reachedTick=${reachedIn} samples=${drained.points.length}`);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else if (gameplayMode === "generic-interactive") {
            const startTick = snapInputStart?.tick ?? 1;
            trace.push({ tick: startTick, action: "key_down", key: "Space" });
            trace.push({ tick: startTick, action: "key_down", key: "ArrowRight" });
            trace.push({ tick: startTick, action: "key_down", key: "KeyD" });
            await cdpKeyEvent(inputHandle, "rawKeyDown", "Space", params.signal);
            await cdpKeyEvent(inputHandle, "rawKeyDown", "ArrowRight", params.signal);
            await cdpKeyEvent(inputHandle, "rawKeyDown", "KeyD", params.signal);
            try {
              await waitForRecordedTick(inputHandle, Math.max(startTick + 12, 16), 1800, params.signal);
            } finally {
              await cdpKeyEvent(inputHandle, "keyUp", "KeyD", params.signal).catch(() => {});
              await cdpKeyEvent(inputHandle, "keyUp", "ArrowRight", params.signal).catch(() => {});
              await cdpKeyEvent(inputHandle, "keyUp", "Space", params.signal).catch(() => {});
            }
            const midSnapRes = await readSnapshotSafe(inputHandle, params.signal);
            const midTick = midSnapRes.ok ? midSnapRes.snapshot.tick : Math.max(startTick + 12, 16);
            trace.push({ tick: midTick, action: "key_up", key: "KeyD" });
            trace.push({ tick: midTick, action: "key_up", key: "ArrowRight" });
            trace.push({ tick: midTick, action: "key_up", key: "Space" });

            const canvasBox = await evalJson<{ x: number; y: number; width: number; height: number } | null>(
              inputHandle,
              `(() => {
                const c = document.querySelector("canvas");
                if (!c) return null;
                const r = c.getBoundingClientRect();
                return r.width > 10 && r.height > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
              })()`,
              params.signal,
            ).catch(() => null);
            const cx = Math.round(canvasBox ? canvasBox.x + canvasBox.width * 0.48 : vp.width * 0.48);
            const cy = Math.round(canvasBox ? canvasBox.y + canvasBox.height * 0.52 : vp.height * 0.52);
            const dx1 = Math.round(canvasBox ? canvasBox.x + canvasBox.width * 0.38 : vp.width * 0.38);
            const dx2 = Math.round(canvasBox ? canvasBox.x + canvasBox.width * 0.62 : vp.width * 0.62);
            trace.push({ tick: midTick, action: "pointer_tap", xRatio: 0.48, yRatio: 0.52 });
            await cdpMouseClick(inputHandle, cx, cy, params.signal);
            await sleep(80, params.signal);
            await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mouseMoved", x: dx1, y: cy }, 8000, params.signal);
            await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mousePressed", x: dx1, y: cy, button: "left", clickCount: 1 }, 8000, params.signal);
            try {
              for (let step = 1; step <= 6; step++) {
                const mx = Math.round(dx1 + ((dx2 - dx1) * step) / 6);
                const my = Math.round(cy + (24 * step) / 6);
                await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mouseMoved", x: mx, y: my, button: "left", buttons: 1 }, 8000, params.signal);
                await sleep(20, params.signal);
              }
            } finally {
              await cdpSendWithTimeout(inputHandle, "Input.dispatchMouseEvent", { type: "mouseReleased", x: dx2, y: cy + 24, button: "left", clickCount: 1 }, 8000, params.signal).catch(() => {});
            }
            const reachedIn = await waitForRecordedTick(inputHandle, 28, 2500, params.signal);
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            tracePt(params.startMs, inputTag, `desktop generic-interactive trajectory reachedTick=${reachedIn} samples=${drained.points.length}`);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else {
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "key_down", key: "Space" });
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "key_down", key: "ArrowRight" });
            await cdpKeyEvent(inputHandle, "rawKeyDown", "Space", params.signal);
            await cdpKeyEvent(inputHandle, "rawKeyDown", "ArrowRight", params.signal);
            let reachedIn: number;
            try {
              const delivery = await evalJson<InputDeliveryBoundary | null>(inputHandle, IN_PAGE_READ_INPUT_DELIVERY_FN, params.signal);
              const endTick = actionRecordingEndTick(snapInputStart?.tick ?? 0, delivery?.tick);
              reachedIn = await waitForRecordedTick(inputHandle, endTick, 3500, params.signal);
            } finally {
              await cdpKeyEvent(inputHandle, "keyUp", "ArrowRight", params.signal).catch(() => {});
              await cdpKeyEvent(inputHandle, "keyUp", "Space", params.signal).catch(() => {});
            }
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            tracePt(params.startMs, inputTag, `desktop input trajectory reachedTick=${reachedIn} samples=${drained.points.length}`);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
            trace.push({ tick: inputDrained.points.at(-1)?.tick ?? 28, action: "key_up", key: "ArrowRight" });
            trace.push({ tick: inputDrained.points.at(-1)?.tick ?? 28, action: "key_up", key: "Space" });
          }
          inputDelivery = await evalJson<InputDeliveryBoundary | null>(inputHandle, IN_PAGE_READ_INPUT_DELIVERY_FN, params.signal);
          const firstInput = trace[firstInputTraceIndex];
          if (firstInput && inputDelivery) firstInput.tick = inputDelivery.tick;
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          inputInteractionError = err instanceof Error ? err.message : String(err);
        }
      }

      const fallbackEndRes = !inputDrained.points.at(-1) && hookDetected ? await readSnapshotSafe(inputHandle, params.signal) : null;
      snapInputEnd =
        inputDrained.points.at(-1)?.snapshot ?? (fallbackEndRes?.ok ? fallbackEndRes.snapshot : null);

      const reachedAction = inputDelivery !== null && snapInputEnd !== null;
      inputHandle.resetPaintCache();
      const frameAction = path.join(params.framesDir, `03-${vp.id}-action.png`);
      const capturedAction = reachedAction && await capturePng(
        inputHandle,
        frameAction,
        params.startMs,
        "03-action",
        params.signal,
      );
      if (capturedAction) {
        fallbackScreenshot = frameAction;
        frames.push(frameAction);
      } else if (reachedAction) {
        pageErrors.push(`[${vp.id}] Failed to capture valid action evidence screenshot (03-action)`);
      }

      let representativeAudio: RepresentativeAudio | undefined;
      if (params.profile.experienceProbe) {
        const outcome = await assessExperienceResult({
          probe: params.profile.experienceProbe, result: probeResult, error: probeError ?? inputInteractionError,
          control: ctrlDrained, active: inputDrained, deliveryTick: inputDelivery?.tick,
          before: beforeInputFrame, after: capturedAction ? frameAction : undefined,
        });
        if (outcome.passed && params.profile.engineId === "three-3d" && params.profile.experienceProbe.metric) {
          representativeAudio = observeRepresentativeAudio({
            metric: params.profile.experienceProbe.metric, delivery: inputDelivery, active: inputDrained, idle: ctrlDrained,
          });
        }
        experienceAssertionIndex = assertions.length;
        assertions.push({
          id: "representative_action_replayed", viewportId: vp.id, name: params.profile.experienceProbe.action,
          mandatory: true, ...outcome,
          ...(capturedAction ? { screenshotPath: frameAction } : {}),
        });
      }

      const inputCheck = inputInteractionError
        ? { ok: false, reason: `Input interaction failed: ${inputInteractionError}` }
        : evaluateSameTickDifferential(ctrlDrained, inputDrained, snapCtrlStart, snapInputStart, inputDelivery, gameplayMode);

      const inputAssertionIndex = assertions.length;
      assertions.push({
        id: "real_input_moves_player",
        viewportId: vp.id,
        name: "Real player input demonstrably diverges from identical cold-start baseline at matched simulation tick",
        mandatory: isMandatory("real_input_moves_player"),
        passed: inputCheck.ok,
        ...(capturedAction ? { screenshotPath: frameAction } : {}),
        ...(snapInputEnd ? { tick: snapInputEnd.tick } : {}),
        ...(inputCheck.reason ? { message: inputCheck.reason } : {}),
      });

      inputHandle.resetPaintCache();
      if (startOk && hookDetected && !inputInteractionError) {
        try {
          await evalVoid(inputHandle, IN_PAGE_CLEAR_RECORDER_FN, params.signal);
          await triggerRealRestart(inputHandle, vp.hasTouch, trace, snapInputEnd?.tick ?? 26, params.signal);
          await waitForBootReady(inputHandle, params.profile.bootTimeoutMs, true, params.signal);
          await evalVoid(inputHandle, IN_PAGE_CLEAR_RECORDER_FN, params.signal);
          await sleep(80, params.signal);

          const snapAfterRes = await readSnapshotSafe(inputHandle, params.signal);
          snapAfterRestart = snapAfterRes.ok ? snapAfterRes.snapshot : null;
          if (!snapAfterRes.ok) {
            postRestartDrained.violations.push(`post-restart snapshot malformed: ${snapAfterRes.error}`);
          }
          const maxCtrlTick = ctrlDrained.points.at(-1)?.tick;
          if (snapAfterRestart && snapAfterRestart.phase === "menu") {
            await evalVoid(inputHandle, IN_PAGE_CLEAR_RECORDER_FN, params.signal);
            await triggerRealStart(inputHandle, vp, trace, params.signal);
            await sleep(80, params.signal);
            const afterMenuStartRes = await readSnapshotSafe(inputHandle, params.signal);
            if (!afterMenuStartRes.ok) {
              postRestartDrained.violations.push(
                `post-restart start snapshot malformed: ${afterMenuStartRes.error}`,
              );
            } else if (afterMenuStartRes.snapshot.phase !== "playing") {
              postRestartDrained.violations.push(
                `post-restart start did not enter playing phase (got '${afterMenuStartRes.snapshot.phase}')`,
              );
            } else {
              if (
                afterMenuStartRes.snapshot.seed !== params.seed ||
                afterMenuStartRes.snapshot.sceneId !== params.startSceneId
              ) {
                postRestartDrained.violations.push(
                  `post-restart start changed seed/scene: got (seed=${afterMenuStartRes.snapshot.seed}, scene=${afterMenuStartRes.snapshot.sceneId}), expected (seed=${params.seed}, scene=${params.startSceneId})`,
                );
              }
              const reachedRb = await waitForRecordedTick(
                inputHandle,
                postRestartRecordingEndTick(afterMenuStartRes.snapshot.tick, maxCtrlTick),
                3000,
                params.signal,
              );
              const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
              tracePt(params.startMs, inputTag, `post-restart trajectory reachedTick=${reachedRb} samples=${drained.points.length}`);
              postRestartDrained = {
                points: drained.points,
                violations: [...postRestartDrained.violations, ...drained.violations],
              };
            }
          } else if (snapAfterRestart && snapAfterRestart.phase === "playing") {
            const reachedRb = await waitForRecordedTick(
              inputHandle,
              postRestartRecordingEndTick(snapAfterRestart.tick, maxCtrlTick),
              3000,
              params.signal,
            );
            const drained = await drainRecordedTrajectory(inputHandle, params.signal, gameplayMode);
            tracePt(params.startMs, inputTag, `post-restart trajectory reachedTick=${reachedRb} samples=${drained.points.length}`);
            postRestartDrained = {
              points: drained.points,
              violations: [...postRestartDrained.violations, ...drained.violations],
            };
          }
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          finalRestartError = err instanceof Error ? err.message : String(err);
        }
      }

      const reachedRestart = snapAfterRestart !== null && !finalRestartError;
      inputHandle.resetPaintCache();
      const frameRestart = path.join(params.framesDir, `04-${vp.id}-restarted.png`);
      const capturedRestart = reachedRestart && await capturePng(
        inputHandle,
        frameRestart,
        params.startMs,
        "04-restarted",
        params.signal,
      );
      if (capturedRestart) {
        frames.push(frameRestart);
      } else if (reachedRestart) {
        pageErrors.push(
          `[${vp.id}] Failed to capture valid restarted evidence screenshot (04-restarted)`,
        );
      }

      const restartCheck = finalRestartError
        ? { ok: false, reason: `Restart interaction failed: ${finalRestartError}` }
        : evaluateRestartCleanliness(
            snapInputStart,
            snapInputEnd,
            snapAfterRestart,
            ctrlDrained.points,
            postRestartDrained,
            params.seed,
            params.startSceneId,
            gameplayMode,
          );
      assertions.push({
        id: "restart_resets_state_cleanly",
        viewportId: vp.id,
        name: "Real restart resets score, hull, progress, boost, upgrades, tick, position, and baseline dynamics cleanly",
        mandatory: isMandatory("restart_resets_state_cleanly"),
        passed: restartCheck.ok,
        ...(capturedRestart ? { screenshotPath: frameRestart } : {}),
        ...(snapAfterRestart ? { tick: snapAfterRestart.tick } : {}),
        ...(restartCheck.reason ? { message: restartCheck.reason } : {}),
      });

      quality = await collectViewportQuality({
        viewport: vp.id, hasTouch: vp.hasTouch, profile: params.profile, seed: params.seed,
        ...(params.artifact?.artifactDigestHex ? { artifactDigestHex: params.artifact.artifactDigestHex } : {}),
        ...(vp.hasTouch && inputCheck.ok && inputDelivery?.nativeTouch ? { gameplayTouchProbe: inputDelivery.nativeTouch } : {}),
        ...(gestureEvidence && inputDelivery?.nativeTouch ? { gestureProbeEvidence: { ...gestureEvidence, stateChanged: inputCheck.ok } } : {}),
        verifiedCombatInput: inputCheck.ok && experienceAssertionIndex >= 0 && assertions[experienceAssertionIndex]?.passed === true,
        representativeAudio,
        evaluate: script => evalJson(inputHandle, script, params.signal),
        ...(startOk ? { startGameplay: () => triggerRealStart(inputHandle, vp, [], params.signal) } : {}),
        capture: async label => {
          inputHandle.resetPaintCache();
          return capturePngBytes(inputHandle, params.startMs, "quality-" + label, params.signal);
        },
        observeGameplayCanvas: async () => {
          const probe = await evalJson<GameplayCanvasProbe | null>(inputHandle, IN_PAGE_READ_GAMEPLAY_CANVAS_FN, params.signal);
          if (probe || params.profile.engineId === "three-3d" || params.profile.requireHardware3D) {
            env = withGameplayCanvasEnvironment(env, probe);
          }
        },
        replayRepresentativeAction: async probe => {
          await replayExperience(probe, vp, {
            send: (method, args) => cdpSendWithTimeout(inputHandle, method, args, 8_000, params.signal),
            evaluate: script => evalJson(inputHandle, script, params.signal),
            readSnapshot: async () => {
              const result = await readSnapshotSafe(inputHandle, params.signal);
              return result.ok ? result.snapshot : null;
            },
            pause: ms => sleep(ms, params.signal),
          }, []);
        },
        withGameplayInput: async observe => {
          const target = await evalJson<Parameters<typeof withQualityGameplayInput>[1]>(
            inputHandle, inPageQualityInputTarget(vp.hasTouch), params.signal);
          await withQualityGameplayInput(
            (method, args) => cdpSendWithTimeout(inputHandle, method, args, 8_000, params.signal),
            target, vp.hasTouch, observe);
        },
      });
      await persistViewportQualityFrames(quality, params.framesDir, params.evidenceBaseDir, params.signal);
      if (startOk && hookDetected) {
        const selfTests = await executeGameSelfTests(script => evalJson(inputHandle, script, params.signal), vp.id,
          { required: isMandatory("game_self_tests") });
        if (selfTests) assertions.push(selfTests);
      }
      const recoveredInput = await recoverGenericControlCoverage(
        inputCheck, gameplayMode, ctrlDrained, inputDrained, snapCtrlStart, snapInputStart, inputDelivery,
        async targetTick => {
          await inputHandle.close();
          const budget = AbortSignal.timeout(GENERIC_IDLE_REPLAY_BUDGET_MS);
          const retrySignal = params.signal ? AbortSignal.any([params.signal, budget]) : budget;
          const timeout = Math.min(params.profile.bootTimeoutMs, GENERIC_IDLE_REPLAY_BUDGET_MS);
          try {
            const handle = await this.openIsolatedPage({
              startMs: params.startMs, tag: vp.id + ":idle-retry", viewport: vp, allowedOrigin,
              profile: params.profile, consoleErrors, waivedConsoleErrors, pageErrors, activeHandles: params.activeHandles,
              signal: retrySignal,
            });
            try {
              await navigateWithTimeout(handle, url, timeout, retrySignal);
              await waitForBootReady(handle, timeout, params.profile.requiresPressMakeHook, retrySignal);
              await evalVoid(handle, inPageInstallRecorder(gameplayMode), retrySignal);
              await triggerRealStart(handle, vp, [], retrySignal);
              await sleep(80, retrySignal);
              const started = await readSnapshotSafe(handle, retrySignal);
              if (!started.ok) return null;
              await waitForRecordedTick(handle, targetTick, 2800, retrySignal);
              return { start: started.snapshot, control: await drainRecordedTrajectory(handle, retrySignal, gameplayMode) };
            } finally {
              await handle.close();
            }
          } catch (err) {
            if (params.signal?.aborted) throw err;
            return null;
          }
        },
      );
      if (recoveredInput !== inputCheck) {
        const inputAssertion = assertions[inputAssertionIndex]!;
        inputAssertion.passed = recoveredInput.ok;
        if (recoveredInput.reason) inputAssertion.message = recoveredInput.reason;
        else delete inputAssertion.message;
      }
      if (recoveredInput.recoveredControl) {
        baseControl = recoveredInput.recoveredControl;
      }
      if (recoveredInput.recoveredControl && params.profile.experienceProbe && experienceAssertionIndex >= 0) {
        const expAssertion = assertions[experienceAssertionIndex]!;
        if (!expAssertion.passed) {
          const reOutcome = await assessExperienceResult({
            probe: params.profile.experienceProbe, result: probeResult, error: probeError ?? inputInteractionError,
            control: recoveredInput.recoveredControl, active: inputDrained, deliveryTick: inputDelivery?.tick,
            before: beforeInputFrame, after: capturedAction ? frameAction : undefined,
          });
          expAssertion.passed = reOutcome.passed;
          expAssertion.message = reOutcome.message;
          if (reOutcome.passed && params.profile.engineId === "three-3d" && params.profile.experienceProbe.metric) {
            const recoveredAudio = observeRepresentativeAudio({
              metric: params.profile.experienceProbe.metric, delivery: inputDelivery, active: inputDrained,
              idle: recoveredInput.recoveredControl,
            });
            applyRepresentativeAudioFallback(quality.runtime, recoveredAudio);
          }
        }
      }
    } finally {
      tracePt(params.startMs, inputTag, "closing inputHandle");
      await inputHandle.close();
    }

    if (params.profile.regressionProbes?.length) {
      const regressionAssertion = await this.replayRegressionProbesForViewport({
        startMs: params.startMs,
        viewport: vp,
        allowedOrigin,
        url,
        profile: params.profile,
        gameplayMode,
        startOk,
        hookDetected,
        baseControl,
        experienceProbe: params.profile.experienceProbe,
        experienceAssertion: experienceAssertionIndex >= 0 ? assertions[experienceAssertionIndex] : undefined,
        fallbackScreenshot,
        framesDir: params.framesDir,
        frames,
        trace,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
        activeHandles: params.activeHandles,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      assertions.push(regressionAssertion);
    }

    let vpTerminalEvidence: TerminalOutcomeRunEvidence[] = [];
    if (params.profile.terminalPlaytest) {
      const terminalRes = await runTerminalPlaytestForViewport({
        terminalPlaytest: params.profile.terminalPlaytest,
        viewport: vp,
        url,
        seed: params.seed,
        startSceneId: params.startSceneId,
        bootTimeoutMs: params.profile.bootTimeoutMs,
        framesDir: params.framesDir,
        ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
        frames,
        trace,
        parentConsoleErrors: consoleErrors,
        parentWaivedConsoleErrors: waivedConsoleErrors,
        parentPageErrors: pageErrors,
        hosts: {
          openIsolatedSession: async (targetVp, role, outcome) => {
            const localConsoleErrors: string[] = [];
            const localWaived: string[] = [];
            const localPageErrors: string[] = [];
            const localPendingAssetChecks: Promise<void>[] = [];
            const handle = await this.openIsolatedPage({
              startMs: params.startMs,
              tag: `${targetVp.id}:terminal-${outcome}-${role}`,
              viewport: targetVp,
              allowedOrigin,
              profile: params.profile,
              ...(params.artifact ? { artifact: params.artifact } : {}),
              consoleErrors: localConsoleErrors,
              waivedConsoleErrors: localWaived,
              pageErrors: localPageErrors,
              pendingAssetChecks: localPendingAssetChecks,
              activeHandles: params.activeHandles,
              ...(params.signal ? { signal: params.signal } : {}),
            });
            return {
              consoleErrors: localConsoleErrors,
              waivedConsoleErrors: localWaived,
              pageErrors: localPageErrors,
              navigate: async (targetUrl, timeoutMs) => {
                handle.resetPaintCache();
                await navigateWithTimeout(handle, targetUrl, timeoutMs, params.signal);
              },
              waitForBootReady: (timeoutMs) => waitForBootReady(handle, timeoutMs, true, params.signal),
              triggerRealStart: (targetTrace) => triggerRealStart(handle, targetVp, targetTrace, params.signal),
              evaluate: <T = unknown>(expression: string) => evalJson<T>(handle, expression, params.signal),
              readSnapshot: async () => {
                const res = await readSnapshotSafe(handle, params.signal);
                return res.ok ? res.snapshot : null;
              },
              sendCdp: (method, args) => cdpSendWithTimeout(handle, method, args, 8_000, params.signal),
              pause: (ms) => sleep(ms, params.signal),
              clickPoint: (x, y) => cdpMouseClick(handle, x, y, params.signal),
              tapPoint: (x, y) => cdpTouchHold(handle, x, y, 45, params.signal),
              capturePngBytes: async (label) => {
                handle.resetPaintCache();
                return capturePngBytes(
                  handle,
                  params.startMs,
                  `06-${targetVp.id}-terminal-${outcome}-${label}`,
                  params.signal,
                );
              },
              drainPendingChecks: async () => {
                await Promise.allSettled(localPendingAssetChecks);
                const rawHealth = await evalJson<unknown>(
                  handle,
                  IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
                  params.signal,
                ).catch((err) => {
                  if ((err as Error).name === "AbortError") throw err;
                  localPageErrors.push(`[${targetVp.id}] Could not read delivery health during terminal outcome probe`);
                  return null;
                });
                const runtimeHealth = parseInPageDeliveryHealthSnapshot(rawHealth);
                const extraHealth = collectInPageHealthFailures({
                  snapshot: runtimeHealth,
                  viewportId: targetVp.id,
                  allowedOrigin,
                  existingPageErrors: localPageErrors,
                  existingConsoleErrors: localConsoleErrors,
                });
                for (const pe of extraHealth.extraPageErrors) localPageErrors.push(pe);
                for (const ma of extraHealth.extraMissingAssets) {
                  if (!localConsoleErrors.includes(ma)) localConsoleErrors.push(ma);
                }
                if (runtimeHealth?.webglContextLost) {
                  const lostMsg = `[${targetVp.id}] [BLANK_FRAME:CONTEXT_LOST] WebGL rendering context was lost during terminal outcome probe`;
                  if (!localPageErrors.includes(lostMsg)) localPageErrors.push(lostMsg);
                }
              },
              close: async () => {
                await Promise.allSettled(localPendingAssetChecks);
                await handle.close();
              },
            };
          },
        },
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (terminalRes.assertion) {
        assertions.push(terminalRes.assertion);
      }
      vpTerminalEvidence = terminalRes.runs;
    }

    let vpWheelRotationEvidence: WheelRotationEvidence | undefined;
    if (params.profile.requiresFourWheelRotation) {
      const wheelPendingAssetChecks: Promise<void>[] = [];
      const wheelHandle = await this.openIsolatedPage({
        startMs: params.startMs,
        tag: `${vp.id}:wheel`,
        viewport: vp,
        allowedOrigin,
        profile: params.profile,
        ...(params.artifact ? { artifact: params.artifact } : {}),
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
        pendingAssetChecks: wheelPendingAssetChecks,
        activeHandles: params.activeHandles,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      try {
        wheelHandle.resetPaintCache();
        await navigateWithTimeout(wheelHandle, url, params.profile.bootTimeoutMs, params.signal);
        await waitForBootReady(wheelHandle, params.profile.bootTimeoutMs, true, params.signal);
        await triggerRealStart(wheelHandle, vp, trace, params.signal);

        const startDeadline = Date.now() + 2_500;
        let startedSnap = await readSnapshotSafe(wheelHandle, params.signal);
        while (Date.now() < startDeadline && (!startedSnap.ok || startedSnap.snapshot.phase !== "playing")) {
          params.signal?.throwIfAborted();
          await sleep(30, params.signal);
          startedSnap = await readSnapshotSafe(wheelHandle, params.signal);
        }
        if (
          !startedSnap.ok ||
          startedSnap.snapshot.phase !== "playing" ||
          startedSnap.snapshot.seed !== params.seed ||
          startedSnap.snapshot.sceneId !== params.startSceneId
        ) {
          throw new Error("Wheel probe could not start the requested seed and scene");
        }

        const advanceWheelTicks = async (ticks: number): Promise<void> => {
          const start = await readSnapshotSafe(wheelHandle, params.signal);
          if (
            !start.ok ||
            start.snapshot.phase !== "playing" ||
            start.snapshot.seed !== params.seed ||
            start.snapshot.sceneId !== params.startSceneId
          ) {
            throw new Error("Wheel probe requires an active simulation");
          }
          const deadline = Date.now() + params.profile.bootTimeoutMs;
          while (Date.now() < deadline) {
            params.signal?.throwIfAborted();
            const current = await readSnapshotSafe(wheelHandle, params.signal);
            if (
              !current.ok ||
              current.snapshot.phase !== "playing" ||
              current.snapshot.seed !== params.seed ||
              current.snapshot.sceneId !== params.startSceneId
            ) {
              throw new Error("Wheel probe lost the active seed or scene");
            }
            if (current.snapshot.tick >= start.snapshot.tick + ticks) return;
            await sleep(16, params.signal);
          }
          throw new Error("Wheel probe simulation stopped advancing");
        };
        await advanceWheelTicks(1);

        const emptySample: SampledWheelRigSnapshot = {
          probeDetected: false,
          heroDetected: false,
          heroWorldPos: [0, 0, 0],
          heroWorldQuat: [0, 0, 0, 1],
          usedFallbackOrAccentOnly: false,
          wheels: [],
        };
        const sampleWheelRig = async (): Promise<SampledWheelRigSnapshot> => {
          try {
            const raw = await evalJson<unknown>(wheelHandle, IN_PAGE_SAMPLE_WHEEL_RIG_FN, params.signal);
            if (raw && typeof raw === "object" && "probeDetected" in raw) {
              return raw as SampledWheelRigSnapshot;
            }
          } catch (err) {
            if ((err as Error).name === "AbortError" || params.signal?.aborted) throw err;
            // fallback to empty
          }
          return emptySample;
        };

        const baseline = await sampleWheelRig();
        const straightSamples: SampledWheelRigSnapshot[] = [];
        let steer: SampledWheelRigSnapshot;
        try {
          if (vp.hasTouch) {
            const throttle = await locateWheelTouchPoint(
              wheelHandle,
              '[data-pm-action="move-forward"], [data-pm-control="throttle"], #touch-gas, #touch-forward',
              1,
              params.signal,
            );
            await cdpSendWithTimeout(
              wheelHandle,
              "Input.dispatchTouchEvent",
              { type: "touchStart", touchPoints: [throttle] },
              8_000,
              params.signal,
            );
            for (let slice = 0; slice < 4; slice++) {
              await advanceWheelTicks(6);
              straightSamples.push(await sampleWheelRig());
            }
            const steerRight = await locateWheelTouchPoint(
              wheelHandle,
              '[data-pm-action="steer-right"], [data-pm-action="move-right"], #touch-right',
              2,
              params.signal,
            );
            await cdpSendWithTimeout(
              wheelHandle,
              "Input.dispatchTouchEvent",
              { type: "touchStart", touchPoints: [throttle, steerRight] },
              8_000,
              params.signal,
            );
          } else {
            await cdpKeyEvent(wheelHandle, "rawKeyDown", "KeyW", params.signal);
            await cdpKeyEvent(wheelHandle, "rawKeyDown", "ArrowUp", params.signal);
            for (let slice = 0; slice < 4; slice++) {
              await advanceWheelTicks(6);
              straightSamples.push(await sampleWheelRig());
            }
            await cdpKeyEvent(wheelHandle, "rawKeyDown", "KeyD", params.signal);
            await cdpKeyEvent(wheelHandle, "rawKeyDown", "ArrowRight", params.signal);
          }
          await advanceWheelTicks(12);
          steer = await sampleWheelRig();
        } finally {
          if (vp.hasTouch) {
            await cdpSendWithTimeout(
              wheelHandle,
              "Input.dispatchTouchEvent",
              { type: "touchEnd", touchPoints: [] },
              4_000,
            ).catch(() => {});
          } else {
            for (const key of ["KeyD", "ArrowRight", "KeyW", "ArrowUp"]) {
              await cdpKeyEvent(wheelHandle, "keyUp", key).catch(() => {});
            }
          }
        }

        await Promise.allSettled(wheelPendingAssetChecks);
        const wheelRawHealth = await evalJson<unknown>(
          wheelHandle,
          IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
          params.signal,
        ).catch((err) => {
          if ((err as Error).name === "AbortError") throw err;
          pageErrors.push(`[${vp.id}] Could not read delivery health during wheel rotation probe`);
          return null;
        });
        const wheelHealth = parseInPageDeliveryHealthSnapshot(wheelRawHealth);
        const wheelExtraHealth = collectInPageHealthFailures({
          snapshot: wheelHealth,
          viewportId: vp.id,
          allowedOrigin,
          existingPageErrors: pageErrors,
          existingConsoleErrors: consoleErrors,
        });
        for (const pe of wheelExtraHealth.extraPageErrors) pageErrors.push(pe);
        for (const ma of wheelExtraHealth.extraMissingAssets) {
          if (!consoleErrors.includes(ma)) consoleErrors.push(ma);
        }
        if (wheelHealth?.webglContextLost) {
          const lostMsg = `[${vp.id}] [BLANK_FRAME:CONTEXT_LOST] WebGL rendering context was lost during wheel rotation probe`;
          if (!pageErrors.includes(lostMsg)) pageErrors.push(lostMsg);
        }

        const straight = straightSamples[straightSamples.length - 1] ?? baseline;
        vpWheelRotationEvidence = evaluateWheelRotationSamples({
          viewportId: vp.id,
          baseline,
          straight,
          straightSamples,
          steer,
        });
        assertions.push({
          id: "vehicle_wheel_rotation",
          viewportId: vp.id,
          name: "4 visible wheel pivots spin proportionally with travel, front wheels steer, and calipers stay stationary",
          mandatory: true,
          passed: vpWheelRotationEvidence.passed,
          message: vpWheelRotationEvidence.passed
            ? `displacement=${vpWheelRotationEvidence.straightDisplacementMeters}m, spin=${JSON.stringify(vpWheelRotationEvidence.spinAngleDeltasRad)}, frontSteer=${vpWheelRotationEvidence.frontSteerDeflectionRad}rad`
            : vpWheelRotationEvidence.failureReason ?? "4-wheel rotation check failed",
        });
      } catch (err) {
        if ((err as Error).name === "AbortError" || params.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        vpWheelRotationEvidence = {
          viewportId: vp.id,
          wheelCount: 0,
          detectedRoles: [],
          usedFallbackOrAccentOnly: false,
          straightDisplacementMeters: 0,
          passed: false,
          failureReason: msg.slice(0, 400),
        };
        assertions.push({
          id: "vehicle_wheel_rotation",
          viewportId: vp.id,
          name: "4 visible wheel pivots spin proportionally with travel, front wheels steer, and calipers stay stationary",
          mandatory: true,
          passed: false,
          message: msg,
        });
      } finally {
        await Promise.allSettled(wheelPendingAssetChecks);
        await wheelHandle.close();
      }
    }

    return {
      env,
      ...(quality ? { quality } : {}),
      assertions,
      ...(vpTerminalEvidence.length ? { terminalEvidence: vpTerminalEvidence } : {}),
      ...(vpWheelRotationEvidence ? { wheelRotationEvidence: vpWheelRotationEvidence } : {}),
      frames,
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      trace,
      hookDetected,
    };
  }

  private async replayRegressionProbesForViewport(params: {
    startMs: number;
    viewport: ViewportPreset;
    allowedOrigin: string;
    url: string;
    profile: PlaytestProfile;
    gameplayMode: GameplayVerificationMode;
    startOk: boolean;
    hookDetected: boolean;
    baseControl: DrainedTrajectory;
    experienceProbe?: ExperienceProbe | undefined;
    experienceAssertion?: AssertionResult | undefined;
    fallbackScreenshot?: string | undefined;
    framesDir: string;
    frames: string[];
    trace: InputTraceStep[];
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    activeHandles: Set<ElectronPlaytestPageHandle>;
    signal?: AbortSignal;
  }): Promise<AssertionResult> {
    const probes = params.profile.regressionProbes ?? [];
    const vp = params.viewport;
    const cachedByCanonical = new Map<
      string,
      { passed: boolean; message: string; screenshotPath?: string | undefined }
    >();
    if (params.experienceProbe && params.experienceAssertion) {
      cachedByCanonical.set(canonicalJson(params.experienceProbe), {
        passed: params.experienceAssertion.passed,
        message:
          params.experienceAssertion.message ??
          (params.experienceAssertion.passed
            ? "Verified via primary experienceProbe"
            : "Primary experienceProbe failed"),
        screenshotPath: params.experienceAssertion.screenshotPath ?? params.fallbackScreenshot,
      });
    }

    const outcomes: Array<{
      index: number;
      action: string;
      passed: boolean;
      message: string;
      screenshotPath?: string | undefined;
    }> = [];

    for (let i = 0; i < probes.length; i++) {
      params.signal?.throwIfAborted();
      const probe = probes[i]!;
      const probeNum = i + 1;
      const key = canonicalJson(probe);
      const cached = cachedByCanonical.get(key);
      if (cached) {
        outcomes.push({
          index: probeNum,
          action: probe.action,
          passed: cached.passed,
          message: cached.message,
          ...(cached.screenshotPath ? { screenshotPath: cached.screenshotPath } : {}),
        });
        continue;
      }

      const result = await this.replaySingleRegressionProbe({
        startMs: params.startMs,
        viewport: vp,
        allowedOrigin: params.allowedOrigin,
        url: params.url,
        profile: params.profile,
        gameplayMode: params.gameplayMode,
        startOk: params.startOk,
        hookDetected: params.hookDetected,
        baseControl: params.baseControl,
        probe,
        probeNum,
        framesDir: params.framesDir,
        frames: params.frames,
        trace: params.trace,
        consoleErrors: params.consoleErrors,
        waivedConsoleErrors: params.waivedConsoleErrors,
        pageErrors: params.pageErrors,
        activeHandles: params.activeHandles,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      cachedByCanonical.set(key, result);
      outcomes.push({
        index: probeNum,
        action: probe.action,
        passed: result.passed,
        message: result.message,
        ...(result.screenshotPath ? { screenshotPath: result.screenshotPath } : {}),
      });
    }

    const failures = outcomes.filter((o) => !o.passed);
    const allPassed = failures.length === 0;
    const passedCount = outcomes.length - failures.length;
    const chosenScreenshot =
      (allPassed
        ? [...outcomes].reverse().find((o) => Boolean(o.screenshotPath))?.screenshotPath
        : failures.find((o) => Boolean(o.screenshotPath))?.screenshotPath ??
          [...outcomes].reverse().find((o) => Boolean(o.screenshotPath))?.screenshotPath) ??
      params.fallbackScreenshot;

    const message = allPassed
      ? `${outcomes.length}/${outcomes.length} locked regression probes passed`
      : `${passedCount}/${outcomes.length} locked regression probes passed; failed: ${failures
          .map((f) => `[#${f.index} "${f.action}"] ${f.message}`)
          .join(" | ")}`;

    return {
      id: "regression_probes_replayed",
      viewportId: vp.id,
      name: `Replay ${outcomes.length} locked regression probe(s)`,
      mandatory: true,
      passed: allPassed,
      message,
      ...(chosenScreenshot ? { screenshotPath: chosenScreenshot } : {}),
    };
  }

  private async replaySingleRegressionProbe(params: {
    startMs: number;
    viewport: ViewportPreset;
    allowedOrigin: string;
    url: string;
    profile: PlaytestProfile;
    gameplayMode: GameplayVerificationMode;
    startOk: boolean;
    hookDetected: boolean;
    baseControl: DrainedTrajectory;
    probe: ExperienceProbe;
    probeNum: number;
    framesDir: string;
    frames: string[];
    trace: InputTraceStep[];
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    activeHandles: Set<ElectronPlaytestPageHandle>;
    signal?: AbortSignal;
  }): Promise<{ passed: boolean; message: string; screenshotPath?: string | undefined }> {
    const vp = params.viewport;
    if (!params.startOk || !params.hookDetected) {
      return {
        passed: false,
        message: !params.hookDetected
          ? "window.__PRESSMAKE__ hook is unavailable to replay locked regression probe"
          : "Game did not enter playing phase before regression probe replay",
      };
    }

    let probeResult: string | undefined;
    let probeError: string | undefined;
    let activeDrained: DrainedTrajectory = { points: [], violations: [] };
    let delivery: InputDeliveryBoundary | null = null;
    const beforePath = path.join(params.framesDir, `05-${vp.id}-reg-${params.probeNum}-before.png`);
    const afterPath = path.join(params.framesDir, `05-${vp.id}-reg-${params.probeNum}-action.png`);
    let capturedBefore = false;
    let capturedAfter = false;

    const probeTag = `${vp.id}:reg-${params.probeNum}`;
    const probeHandle = await this.openIsolatedPage({
      startMs: params.startMs,
      tag: probeTag,
      viewport: vp,
      allowedOrigin: params.allowedOrigin,
      profile: params.profile,
      consoleErrors: params.consoleErrors,
      waivedConsoleErrors: params.waivedConsoleErrors,
      pageErrors: params.pageErrors,
      activeHandles: params.activeHandles,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    try {
      probeHandle.resetPaintCache();
      await navigateWithTimeout(probeHandle, params.url, params.profile.bootTimeoutMs, params.signal);
      await waitForBootReady(probeHandle, params.profile.bootTimeoutMs, params.profile.requiresPressMakeHook, params.signal);
      await sleep(160, params.signal);
      await evalVoid(probeHandle, inPageInstallRecorder(params.gameplayMode, true), params.signal);

      probeHandle.resetPaintCache();
      await triggerRealStart(probeHandle, vp, params.trace, params.signal);
      await sleep(60, params.signal);

      const startSnapRes = await readSnapshotSafe(probeHandle, params.signal);
      if (!startSnapRes.ok) {
        activeDrained.violations.push(`regression probe start snapshot malformed: ${startSnapRes.error}`);
      } else {
        const missing = missingRequiredMetrics(startSnapRes.snapshot, params.gameplayMode);
        if (missing.length > 0) {
          activeDrained.violations.push(`regression probe start snapshot missing metrics: ${missing.join(", ")}`);
        }
      }

      probeHandle.resetPaintCache();
      await evalVoid(probeHandle, IN_PAGE_ARM_INPUT_DELIVERY_FN, params.signal);
      capturedBefore = await capturePng(
        probeHandle,
        beforePath,
        params.startMs,
        `reg-${params.probeNum}-before`,
        params.signal,
      );

      try {
        probeResult = await replayExperience(
          params.probe,
          vp,
          {
            send: (method, args) => cdpSendWithTimeout(probeHandle, method, args, 8_000, params.signal),
            evaluate: (script) => evalJson(probeHandle, script, params.signal),
            readSnapshot: async () => {
              const r = await readSnapshotSafe(probeHandle, params.signal);
              return r.ok ? r.snapshot : null;
            },
            pause: (ms) => sleep(ms, params.signal),
          },
          params.trace,
        );
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        probeError = err instanceof Error ? err.message : String(err);
      }

      const drained = await drainRecordedTrajectory(probeHandle, params.signal, params.gameplayMode);
      activeDrained = {
        points: drained.points,
        violations: [...activeDrained.violations, ...drained.violations],
      };
      delivery = await evalJson<InputDeliveryBoundary | null>(
        probeHandle,
        IN_PAGE_READ_INPUT_DELIVERY_FN,
        params.signal,
      ).catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return null;
      });

      probeHandle.resetPaintCache();
      capturedAfter = await capturePng(
        probeHandle,
        afterPath,
        params.startMs,
        `reg-${params.probeNum}-action`,
        params.signal,
      );
      if (capturedAfter) {
        params.frames.push(afterPath);
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      probeError ??= err instanceof Error ? err.message : String(err);
    } finally {
      tracePt(params.startMs, probeTag, "closing probeHandle");
      await probeHandle.close();
    }

    let outcome = await assessExperienceResult({
      probe: params.probe,
      result: probeResult,
      error: probeError,
      control: params.baseControl,
      active: activeDrained,
      deliveryTick: delivery?.tick,
      before: capturedBefore ? beforePath : undefined,
      after: capturedAfter ? afterPath : undefined,
    });

    if (!outcome.passed && params.probe.metric && !probeError && probeResult && delivery !== null) {
      const baseTicks = new Set(params.baseControl.points.map((p) => p.tick));
      const uncoveredTicks = activeDrained.points
        .filter(
          (p) =>
            p.tick >= delivery.tick &&
            p.snapshot.metrics[params.probe.metric!.name] === params.probe.metric!.equals,
        )
        .map((p) => p.tick)
        .filter((t) => !baseTicks.has(t));
      if (uncoveredTicks.length > 0) {
        const idleControl = await this.collectRegressionIdleControl({
          startMs: params.startMs,
          viewport: vp,
          allowedOrigin: params.allowedOrigin,
          url: params.url,
          profile: params.profile,
          gameplayMode: params.gameplayMode,
          probe: params.probe,
          probeNum: params.probeNum,
          targetTick: Math.max(...uncoveredTicks) + 4,
          consoleErrors: params.consoleErrors,
          waivedConsoleErrors: params.waivedConsoleErrors,
          pageErrors: params.pageErrors,
          activeHandles: params.activeHandles,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        if (idleControl) {
          outcome = await assessExperienceResult({
            probe: params.probe,
            result: probeResult,
            error: probeError,
            control: idleControl,
            active: activeDrained,
            deliveryTick: delivery.tick,
            before: capturedBefore ? beforePath : undefined,
            after: capturedAfter ? afterPath : undefined,
          });
        }
      }
    }

    return {
      ...outcome,
      ...(capturedAfter ? { screenshotPath: afterPath } : capturedBefore ? { screenshotPath: beforePath } : {}),
    };
  }

  private async collectRegressionIdleControl(params: {
    startMs: number;
    viewport: ViewportPreset;
    allowedOrigin: string;
    url: string;
    profile: PlaytestProfile;
    gameplayMode: GameplayVerificationMode;
    probe: ExperienceProbe;
    probeNum: number;
    targetTick: number;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    activeHandles: Set<ElectronPlaytestPageHandle>;
    signal?: AbortSignal;
  }): Promise<DrainedTrajectory | null> {
    const idleTag = `${params.viewport.id}:reg-${params.probeNum}-idle`;
    const handle = await this.openIsolatedPage({
      startMs: params.startMs,
      tag: idleTag,
      viewport: params.viewport,
      allowedOrigin: params.allowedOrigin,
      profile: params.profile,
      consoleErrors: params.consoleErrors,
      waivedConsoleErrors: params.waivedConsoleErrors,
      pageErrors: params.pageErrors,
      activeHandles: params.activeHandles,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    try {
      handle.resetPaintCache();
      await navigateWithTimeout(handle, params.url, params.profile.bootTimeoutMs, params.signal);
      await waitForBootReady(handle, params.profile.bootTimeoutMs, params.profile.requiresPressMakeHook, params.signal);
      await sleep(160, params.signal);
      await evalVoid(handle, inPageInstallRecorder(params.gameplayMode, true), params.signal);
      handle.resetPaintCache();
      await triggerRealStart(handle, params.viewport, [], params.signal);
      await sleep(60, params.signal);
      await waitForRecordedTick(
        handle,
        params.targetTick,
        Math.max(4000, replayControlDuration(params.probe, params.viewport) + 2000),
        params.signal,
      );
      return await drainRecordedTrajectory(handle, params.signal, params.gameplayMode);
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      return null;
    } finally {
      await handle.close();
    }
  }
}

async function navigateWithTimeout(
  handle: ElectronPlaytestPageHandle,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  ready: "commit" | "load" = "load",
): Promise<void> {
  if (signal?.aborted) throw makeAbortError();
  const contents = handle.win.webContents;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (ready === "commit" && !handle.win.isDestroyed()) {
        contents.removeListener("did-navigate", onCommit);
      }
      if (err) reject(err);
      else resolve();
    };
    const trace = handle.traceNavigation;
    const timer = setTimeout(() => {
      if (trace) {
        try {
          const currentUrl = contents.getURL();
          const mainFrame = contents.mainFrame;
          const frameUrl = mainFrame.url;
          trace("navigation-deadline", {
            ready,
            timeoutMs,
            matchesTarget: currentUrl === url,
            urlKind: navigationUrlKind(currentUrl),
            frameMatchesTarget: frameUrl === url,
            frameUrlKind: navigationUrlKind(frameUrl),
            frameProcessId: mainFrame.processId,
            frameRoutingId: mainFrame.routingId,
            loadingMainFrame: contents.isLoadingMainFrame(),
            cdpAttached: handle.cdp.isAttached(),
          });
        } catch {
          trace("navigation-deadline", { ready, timeoutMs, snapshotUnavailable: true, destroyed: contents.isDestroyed() });
        }
      }
      finish(new Error(`Navigation timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => finish(makeAbortError());
    const onCommit = (_event: Electron.Event, committedUrl: string) => {
      trace?.("commit-listener", { matchesTarget: committedUrl === url, urlKind: navigationUrlKind(committedUrl) });
      if (committedUrl === url) finish();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (ready === "commit") contents.on("did-navigate", onCommit);
    trace?.("call-load-url", { ready, urlKind: navigationUrlKind(url), commitListener: ready === "commit" });
    handle.win
      .loadURL(url)
      .then(() => {
        trace?.("load-url-resolved", { ready, alreadySettled: settled });
        finish();
      })
      .catch((err) => {
        trace?.("load-url-rejected", { ready, alreadySettled: settled });
        finish(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

async function cdpSendWithTimeout<T = any>(
  handle: ElectronPlaytestPageHandle,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw makeAbortError();
  if (handle.win.isDestroyed()) {
    throw new Error(`CDP command "${method}" aborted: playtest window destroyed`);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (!handle.win.isDestroyed()) {
        handle.win.webContents.removeListener("render-process-gone", onGone);
      }
      handle.cdp.removeListener("detach", onDetach);
      if (err) reject(err);
      else resolve(val as T);
    };
    const timer = setTimeout(
      () => finish(new Error(`CDP "${method}" timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    const onAbort = () => finish(makeAbortError());
    const onGone = () => finish(new Error(`CDP "${method}" failed: renderer process exited`));
    const onDetach = () => finish(new Error(`CDP "${method}" failed: debugger detached`));
    signal?.addEventListener("abort", onAbort, { once: true });
    handle.win.webContents.once("render-process-gone", onGone);
    handle.cdp.once("detach", onDetach);
    handle.cdp
      .sendCommand(method, params)
      .then((res) => finish(null, res as T))
      .catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

async function evalJson<T>(
  handle: ElectronPlaytestPageHandle,
  expression: string,
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<T> {
  const res = await cdpSendWithTimeout<{
    exceptionDetails?: { exception?: { description?: string }; text?: string };
    result?: { value?: unknown };
  }>(
    handle,
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
    },
    timeoutMs,
    signal,
  );
  if (res?.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Runtime.evaluate exception",
    );
  }
  return res?.result?.value as T;
}

async function evalVoid(
  handle: ElectronPlaytestPageHandle,
  expression: string,
  signal?: AbortSignal,
): Promise<void> {
  await evalJson(handle, expression, signal);
}

async function waitForBootReady(
  handle: ElectronPlaytestPageHandle,
  timeoutMs: number,
  requireHook: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw makeAbortError();
    const remaining = Math.max(1, Math.min(3_000, deadline - Date.now()));
    const ready = await evalJson<boolean>(
      handle,
      inPageBootReady(requireHook),
      signal,
      remaining,
    ).catch((err) => {
      if ((err as Error).name === "AbortError") throw err;
      return false;
    });
    if (ready) return;
    await sleep(40, signal);
  }
  throw new Error(`Game did not become ready within the ${timeoutMs} ms boot budget`);
}

async function readSnapshotSafe(
  handle: ElectronPlaytestPageHandle,
  signal?: AbortSignal,
  timeoutMs = 5_000,
): Promise<{ ok: true; snapshot: GameSnapshot } | { ok: false; error: string }> {
  try {
    const raw = await evalJson<unknown>(
      handle,
      `(() => (window.__PRESSMAKE__ && window.__PRESSMAKE__.getSnapshot ? window.__PRESSMAKE__.getSnapshot() : null))()`,
      signal,
      timeoutMs,
    );
    if (raw === null || raw === undefined) {
      return { ok: false, error: "window.__PRESSMAKE__.getSnapshot() returned null/undefined" };
    }
    const parsed = GameSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      };
    }
    return { ok: true, snapshot: parsed.data };
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function waitForRecordedTick(
  handle: ElectronPlaytestPageHandle,
  targetTick: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastTick = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw makeAbortError();
    const remaining = Math.max(250, Math.min(2_500, deadline - Date.now()));
    const last = await evalJson<{ tick: number; phase: string } | null>(
      handle,
      "window.__pmSamples?.at(-1) ?? null",
      signal,
      remaining,
    ).catch((err) => {
      if ((err as Error).name === "AbortError") throw err;
      return null;
    });
    if (last) {
      lastTick = last.tick;
      if (last.tick >= targetTick || last.phase !== "playing") return lastTick;
    }
    await sleep(30, signal);
  }
  return lastTick;
}

async function drainRecordedTrajectory(
  handle: ElectronPlaytestPageHandle,
  signal?: AbortSignal,
  gameplayMode: GameplayVerificationMode = "action",
): Promise<DrainedTrajectory> {
  const raw = await evalJson<{ samples: unknown[]; errors: string[] }>(
    handle,
    IN_PAGE_DRAIN_RECORDER_FN,
    signal,
  ).catch((err) => {
    if ((err as Error).name === "AbortError") throw err;
    return { samples: [], errors: ["Failed to drain recorder"] };
  });
  return parseDrainedTrajectory(raw.samples, raw.errors, gameplayMode);
}

async function locateElementCenter(
  handle: ElectronPlaytestPageHandle,
  selector: string,
  signal?: AbortSignal,
): Promise<ElementCenterResult> {
  return evalJson<ElementCenterResult>(
    handle,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { found: false, visible: false, enabled: false, x: 0, y: 0, reason: "Element not found" };
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible = style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && rect.width > 1 && rect.height > 1;
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      const hit = visible ? document.elementFromPoint(cx, cy) : null;
      const unobscured = Boolean(hit && (hit === el || el.contains(hit)));
      const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true" || style.pointerEvents === "none";
      return {
        found: true,
        visible: visible && unobscured,
        enabled: !disabled,
        x: cx,
        y: cy,
        reason: !visible ? "Element is hidden" : !unobscured ? "Element is obscured" : disabled ? "Element is disabled" : undefined,
      };
    })()`,
    signal,
  );
}

async function locateWheelTouchPoint(
  handle: ElectronPlaytestPageHandle,
  selector: string,
  id: number,
  signal?: AbortSignal,
): Promise<{ x: number; y: number; id: number; radiusX: number; radiusY: number; force: number }> {
  const loc = await locateElementCenter(handle, selector, signal);
  if (!loc.found || !loc.enabled || loc.reason === "Element is hidden") {
    throw new Error(`Wheel probe touch target unavailable: ${selector}`);
  }
  if (!loc.visible || loc.reason === "Element is obscured") {
    throw new Error(`Wheel probe touch target obstructed: ${selector}`);
  }
  return { x: loc.x, y: loc.y, id, radiusX: 12, radiusY: 12, force: 1 };
}

async function cdpMouseClick(
  handle: ElectronPlaytestPageHandle,
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<void> {
  await cdpSendWithTimeout(handle, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 8000, signal);
  await cdpSendWithTimeout(
    handle,
    "Input.dispatchMouseEvent",
    { type: "mousePressed", x, y, button: "left", clickCount: 1 },
    8000,
    signal,
  );
  await cdpSendWithTimeout(
    handle,
    "Input.dispatchMouseEvent",
    { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
    8000,
    signal,
  );
}

async function cdpTouchHold(
  handle: ElectronPlaytestPageHandle,
  x: number,
  y: number,
  holdMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await cdpSendWithTimeout(
    handle,
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x, y, id: 1, radiusX: 8, radiusY: 8, force: 1 }] },
    8000,
    signal,
  );
  await sleep(holdMs, signal);
  await cdpSendWithTimeout(
    handle,
    "Input.dispatchTouchEvent",
    { type: "touchEnd", touchPoints: [] },
    8000,
    signal,
  );
}

async function cdpTouchHoldUntilTick(
  handle: ElectronPlaytestPageHandle,
  x: number,
  y: number,
  targetTick: number,
  maxMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await cdpSendWithTimeout(
    handle,
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x, y, id: 1, radiusX: 12, radiusY: 12, force: 1 }] },
    8000,
    signal,
  );
  try {
    const minHoldEnd = Date.now() + 180;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw makeAbortError();
      const remaining = Math.max(250, Math.min(2_000, deadline - Date.now()));
      const snap = await readSnapshotSafe(handle, signal, remaining);
      if (snap.ok && snap.snapshot.tick >= targetTick && Date.now() >= minHoldEnd) {
        break;
      }
      await sleep(25, signal);
    }
  } finally {
    await cdpSendWithTimeout(
      handle,
      "Input.dispatchTouchEvent",
      { type: "touchEnd", touchPoints: [] },
      8000,
      signal,
    ).catch(() => {});
  }
}

async function locateGenericMobileTouchTarget(
  handle: ElectronPlaytestPageHandle,
  signal?: AbortSignal,
): Promise<ElementCenterResult & { selectorLabel?: string }> {
  return evalJson<ElementCenterResult & { selectorLabel?: string }>(
    handle,
    `(() => {
      const groups = [
        { label: "[data-touch='right']", sel: "[data-touch='right'], [data-dir='right'], [data-direction='right']" },
        { label: ".touch-right", sel: ".touch-right, .dpad-right, .touch-btn.right, button[class*='right']" },
        { label: ".touch-pad button", sel: ".touch-pad button, .dpad button, .mobile-controls button, [data-mobile-controls] button" },
      ];
      for (const g of groups) {
        const list = Array.from(document.querySelectorAll(g.sel)).slice(0, 12);
        let fallback = null;
        for (const el of list) {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const visible = style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && rect.width > 1 && rect.height > 1;
          if (!visible) continue;
          const cx = Math.round(rect.left + rect.width / 2);
          const cy = Math.round(rect.top + rect.height / 2);
          const hit = document.elementFromPoint(cx, cy);
          if (!hit || (hit !== el && !el.contains(hit))) continue;
          const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true" || style.pointerEvents === "none";
          if (disabled) continue;
          const meta = (el.id || "") + " " + (el.className || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.textContent || "");
          if (/pause|mute|audio|sound|setting|restart|menu|close/i.test(meta)) continue;
          const entry = { found: true, visible: true, enabled: true, x: cx, y: cy, selectorLabel: g.label };
          if (/right|east|→|▶|►|右|\\bd\\b/i.test(meta)) return entry;
          if (!fallback) fallback = entry;
        }
        if (fallback) return fallback;
      }
      return { found: false, visible: false, enabled: false, x: 0, y: 0 };
    })()`,
    signal,
  );
}

async function cdpTouchDragHoldUntilTick(
  handle: ElectronPlaytestPageHandle,
  vp: ViewportPreset,
  targetTick: number,
  maxMs: number,
  signal?: AbortSignal,
): Promise<CanvasTouchDrag> {
  const canvasBox = await evalJson<{ x: number; y: number; width: number; height: number } | null>(
    handle,
    `(() => {
      const c = document.querySelector("canvas");
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return r.width > 10 && r.height > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    })()`,
    signal,
  ).catch(() => null);
  const startX = Math.round(canvasBox ? canvasBox.x + canvasBox.width * 0.42 : vp.width * 0.42);
  const startY = Math.round(canvasBox ? canvasBox.y + canvasBox.height * 0.56 : vp.height * 0.56);
  const endX = Math.min(vp.width - 20, startX + 84);
  const endY = Math.max(40, startY - 26);

  await cdpSendWithTimeout(
    handle,
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: startX, y: startY, id: 1, radiusX: 14, radiusY: 14, force: 1 }] },
    8000,
    signal,
  );
  try {
    const steps = 6;
    for (let s = 1; s <= steps; s += 1) {
      if (signal?.aborted) throw makeAbortError();
      const frac = s / steps;
      const x = Math.round(startX + (endX - startX) * frac);
      const y = Math.round(startY + (endY - startY) * frac);
      await cdpSendWithTimeout(
        handle,
        "Input.dispatchTouchEvent",
        { type: "touchMove", touchPoints: [{ x, y, id: 1, radiusX: 14, radiusY: 14, force: 1 }] },
        8000,
        signal,
      );
      await sleep(24, signal);
    }
    const minHoldEnd = Date.now() + 240;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw makeAbortError();
      const remaining = Math.max(250, Math.min(2_000, deadline - Date.now()));
      const snap = await readSnapshotSafe(handle, signal, remaining);
      if (snap.ok && snap.snapshot.tick >= targetTick && Date.now() >= minHoldEnd) {
        break;
      }
      await sleep(25, signal);
    }
  } finally {
    await cdpSendWithTimeout(
      handle,
      "Input.dispatchTouchEvent",
      { type: "touchEnd", touchPoints: [] },
      8000,
      signal,
    ).catch(() => {});
  }
  return { startX, startY, endX, endY };
}

async function cdpKeyEvent(
  handle: ElectronPlaytestPageHandle,
  type: "rawKeyDown" | "char" | "keyUp",
  codeKey: string,
  signal?: AbortSignal,
): Promise<void> {
  const spec = CDP_KEY_MAP[codeKey] ?? { key: codeKey, code: codeKey, vk: 0 };
  await cdpSendWithTimeout(
    handle,
    "Input.dispatchKeyEvent",
    {
      type,
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      nativeVirtualKeyCode: spec.vk,
      ...(type === "char" && spec.text ? { text: spec.text } : {}),
    },
    8000,
    signal,
  );
}

async function triggerRealStart(
  handle: ElectronPlaytestPageHandle,
  vp: ViewportPreset,
  trace: InputTraceStep[],
  signal?: AbortSignal,
): Promise<void> {
  const selectors = ["#btn-start", "[data-pressmake-start]", "button"];
  for (const sel of selectors) {
    const loc = await locateElementCenter(handle, sel, signal);
    if (loc.found && loc.visible) {
      if (!loc.enabled) {
        throw new Error(`Start control "${sel}" is visible but disabled`);
      }
      trace.push({ tick: 0, action: "click_selector", selector: sel });
      if (vp.hasTouch || vp.isMobile) {
        await cdpTouchHold(handle, loc.x, loc.y, 45, signal);
      } else {
        await cdpMouseClick(handle, loc.x, loc.y, signal);
      }
      return;
    }
  }
  // Fallback: press Space if no visible start button exists
  trace.push({ tick: 0, action: "key_down", key: "Space" });
  await cdpKeyEvent(handle, "rawKeyDown", "Space", signal);
  await sleep(50, signal);
  await cdpKeyEvent(handle, "keyUp", "Space", signal);
  trace.push({ tick: 0, action: "key_up", key: "Space" });
}

async function triggerRealRestart(
  handle: ElectronPlaytestPageHandle,
  hasTouch: boolean,
  trace: InputTraceStep[],
  tick: number,
  signal?: AbortSignal,
): Promise<void> {
  await evalVoid(handle, IN_PAGE_RELEASE_POINTER_LOCK_FN, signal);
  for (const sel of REAL_RESTART_SELECTORS) {
    const loc = await locateElementCenter(handle, sel, signal);
    if (loc.found && loc.visible) {
      if (!loc.enabled) {
        throw new Error(`Restart control "${sel}" is visible but disabled`);
      }
      trace.push({ tick, action: "click_selector", selector: sel });
      if (hasTouch) {
        await cdpTouchHold(handle, loc.x, loc.y, 45, signal);
      } else {
        await cdpMouseClick(handle, loc.x, loc.y, signal);
      }
      return;
    }
  }
  trace.push({ tick, action: "key_down", key: "KeyR" });
  await cdpKeyEvent(handle, "rawKeyDown", "KeyR", signal);
  await cdpKeyEvent(handle, "char", "KeyR", signal);
  await sleep(50, signal);
  await cdpKeyEvent(handle, "keyUp", "KeyR", signal);
  trace.push({ tick, action: "key_up", key: "KeyR" });
}

function isValidDecodedPng(png: Buffer): boolean {
  if (png.byteLength === 0) return false;
  try {
    const decoded = decodeStandardPngRgba(png);
    return decoded.width > 0 && decoded.height > 0 && decoded.pixels.byteLength > 0;
  } catch {
    return false;
  }
}

async function capturePng(
  handle: ElectronPlaytestPageHandle,
  outPath: string,
  startMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const png = await capturePngBytes(handle, startMs, label, signal);
  if (!png) return false;
  await writeFile(outPath, png, { signal });
  return true;
}

async function capturePngBytes(
  handle: ElectronPlaytestPageHandle,
  startMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  if (signal?.aborted) throw makeAbortError();
  try {
    if (handle.win.isDestroyed()) return undefined;
    const beforeSeq = handle.getPaintSeq();
    try {
      handle.win.webContents.invalidate();
    } catch {
      // ignore
    }
    let image = await handle.waitForNextPaint(beforeSeq, 450, signal);
    if (signal?.aborted) throw makeAbortError();
    // The phase transition clears the cache. Refuse compositor fallbacks until this
    // phase has painted, so a previous stage's surface cannot be saved as evidence.
    image ??= handle.getLatestPaintImage();
    if (!image || image.isEmpty()) {
      tracePt(startMs, handle.tag, `capture ${label} FAILED (no paint for this stage)`);
      return undefined;
    }
    const osrPng = image.toPNG();
    if (isValidDecodedPng(osrPng)) {
      tracePt(startMs, handle.tag, `capture ${label} via osr-paint (${osrPng.byteLength}B)`);
      return osrPng;
    }

    // Fallback 1: bounded CDP surface screenshot
    try {
      const cdpShot = await cdpSendWithTimeout<{ data?: string }>(
        handle,
        "Page.captureScreenshot",
        { format: "png", fromSurface: true },
        2_500,
        signal,
      );
      if (cdpShot?.data) {
        const png = Buffer.from(cdpShot.data, "base64");
        if (isValidDecodedPng(png)) {
          tracePt(startMs, handle.tag, `capture ${label} via cdp-surface (${png.byteLength}B)`);
          return png;
        }
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      // Fall through to capturePage
    }

    if (signal?.aborted) throw makeAbortError();

    // Fallback 2: bounded capturePage
    image = await Promise.race([
      handle.win.webContents.capturePage(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_500)),
    ]);
    if (signal?.aborted) throw makeAbortError();
    if (image && !image.isEmpty()) {
      const png = image.toPNG();
      if (isValidDecodedPng(png)) {
        tracePt(startMs, handle.tag, `capture ${label} via capturePage (${png.byteLength}B)`);
        return png;
      }
    }
    tracePt(startMs, handle.tag, `capture ${label} FAILED (empty/invalid frame)`);
    return undefined;
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    tracePt(startMs, handle.tag, `capture ${label} ERROR (${err instanceof Error ? err.message : String(err)})`);
    return undefined;
  }
}
