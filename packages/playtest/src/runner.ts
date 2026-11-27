import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { inflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import {
  GameSnapshotSchema,
  PlaytestEvidenceSchema,
  canonicalArtifactRoute,
  evaluatePromotionGate,
  isConsoleErrorWaived,
  type AssertionResult,
  type BuiltArtifact,
  type GameSnapshot,
  type InputTraceStep,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RenderMode,
  type RuntimeEnvironmentInfo,
  type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { resolveChromiumBinary } from "./browser.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

export class PlaytestInfraError extends Error {
  constructor(
    readonly code: "PLAYTEST_BROWSER_MISSING" | "PLAYTEST_INFRA_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "PlaytestInfraError";
  }
}

export interface PlaywrightPlaytestRunnerOptions {
  executablePath?: string;
  /** Default true; set false for local headed visual debugging. */
  headless?: boolean;
}

export interface PlaytestRunParams {
  artifact: BuiltArtifact;
  profile: PlaytestProfile;
  seed: number;
  startSceneId: string;
  evidenceOutputDir: string;
  signal?: AbortSignal;
}

/**
 * Mandatory gameplay telemetry fields checked on every `window.__PRESSMAKE__` run.
 * Missing any field fails both input-differential and restart assertions (never silently skipped!).
 */
const REQUIRED_GAMEPLAY_NUMERIC_METRICS = [
  "score",
  "hull",
  "maxHull",
  "ringsPassed",
  "playerX",
  "playerY",
  "boostCharge",
  "upgradeCount",
] as const;

interface TrajectoryPoint {
  tick: number;
  x: number;
  y: number;
  boostCharge: number;
  score: number;
  recentEvents: string[];
  snapshot: GameSnapshot;
}

/**
 * External real-browser Playwright Chromium Playtest Runner.
 * Security & anti-bypass invariants:
 * - Pre-verifies sealed artifact & serves pre-buffered immutable bytes on `127.0.0.1` with strict CSP
 * - Launches Chromium with OS sandbox enabled (`chromiumSandbox: true`) & blocks ALL non-same-origin HTTP & WebSocket egress
 * - Verifies exact `seed` (including `seed=0`) & `startSceneId` reported by runtime
 * - Defeats auto-cruise AND fixed-tick auto-acceleration via EXACT same-tick matched zero-input vs real-input trajectory comparison
 * - Dispatches genuine browser keyboard (desktop) & CDP native touch events (mobile)
 * - Converts real gameplay UI interaction failures (e.g. unclickable start button) into structured failed assertions
 */
export class PlaywrightPlaytestRunner {
  readonly suiteVersion = "1.0.0" as const;

  constructor(private readonly options: PlaywrightPlaytestRunnerOptions = {}) {}

  async run(params: PlaytestRunParams): Promise<PlaytestEvidence> {
    const startMs = Date.now();
    const evidenceId = `ev-${randomUUID()}`;

    await verifyBuiltArtifactOnDisk(params.artifact);

    await mkdir(params.evidenceOutputDir, { recursive: true });
    const framesDir = path.join(params.evidenceOutputDir, "frames");
    await mkdir(framesDir, { recursive: true });

    let server: SealedArtifactServer | null = null;
    let browser: Browser | null = null;
    const onAbort = () => {
      void browser?.close().catch(() => {});
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (params.signal?.aborted) {
        throw new PlaytestInfraError("PLAYTEST_INFRA_ERROR", "Playtest cancelled before start");
      }

      let resolvedBin: { executablePath?: string; source: string };
      try {
        resolvedBin = await resolveChromiumBinary(this.options.executablePath);
      } catch (err) {
        throw new PlaytestInfraError(
          "PLAYTEST_BROWSER_MISSING",
          err instanceof Error ? err.message : String(err),
        );
      }

      server = await startSealedArtifactServer(params.artifact);

      try {
        browser = await chromium.launch({
          headless: this.options.headless ?? true,
          chromiumSandbox: true,
          ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
          args: [
            "--no-first-run",
            "--no-default-browser-check",
            "--no-pings",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-sync",
            "--disable-client-side-phishing-detection",
            "--disable-preconnect",
            "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,DialMediaRouteProvider,CertificateTransparencyComponentUpdater",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
            `--proxy-server=http://127.0.0.1:${server.port}`,
            `--proxy-bypass-list=<-loopback>;127.0.0.1:${server.port}`,
          ],
        });
      } catch (err) {
        throw new PlaytestInfraError(
          "PLAYTEST_INFRA_ERROR",
          `Failed to launch sandboxed Chromium: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const browserVersion = browser.version();
      const environments: RuntimeEnvironmentInfo[] = [];
      const assertions: AssertionResult[] = [];
      const contactSheetPaths: string[] = [];
      const allConsoleErrors: string[] = [];
      const allWaivedConsoleErrors: string[] = [];
      const allPageErrors: string[] = [];
      const traceSteps: Array<{ viewportId: string; steps: InputTraceStep[] }> = [];
      let allViewportsDetectedHook = true;

      for (const vp of params.profile.viewports) {
        if (params.signal?.aborted) {
          throw new PlaytestInfraError(
            "PLAYTEST_INFRA_ERROR",
            "Playtest cancelled during viewport loop",
          );
        }
        const vpResult = await this.runViewport({
          browser,
          browserVersion,
          baseUrl: server.baseUrl,
          viewport: vp,
          profile: params.profile,
          seed: params.seed,
          startSceneId: params.startSceneId,
          framesDir,
        });

        environments.push(vpResult.env);
        assertions.push(...vpResult.assertions);
        contactSheetPaths.push(...vpResult.frames);
        allConsoleErrors.push(...vpResult.consoleErrors);
        allWaivedConsoleErrors.push(...vpResult.waivedConsoleErrors);
        allPageErrors.push(...vpResult.pageErrors);
        traceSteps.push({ viewportId: vp.id, steps: vpResult.trace });
        if (!vpResult.hookDetected) {
          allViewportsDetectedHook = false;
        }
      }

      // All outbound proxy/CONNECT/upgrade traffic is hard-dropped with HTTP 403 at `server.ts`.
      // Page/worker external requests to ANY domain are already captured in `consoleErrors` by
      // strict CSP (served on all HTML/JS/asset responses) + Playwright `context.route`/`routeWebSocket`.
      // Additionally fold any loopback/upgrade proxy hits (never generated by Chromium's internal
      // Google updater/network-time probes) into `allConsoleErrors` as defense-in-depth.
      const PAGE_LEVEL_PROXY_EGRESS =
        /Blocked WebSocket\/protocol upgrade|\b(?:127\.0\.0\.1|localhost|\[::1\])\b/i;
      for (const blocked of server.getBlockedEgress()) {
        if (PAGE_LEVEL_PROXY_EGRESS.test(blocked)) {
          allConsoleErrors.push(`[egress-proxy] ${blocked}`);
        }
      }

      const tracePath = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(tracePath, JSON.stringify({ seed: params.seed, traceSteps }, null, 2), "utf8");

      const hookDetected = allViewportsDetectedHook && environments.length > 0;
      const smokeAuthorized = Boolean(params.profile.allowSmokePromotion);
      const hasErrors = allPageErrors.length > 0 || allConsoleErrors.length > 0;
      const anyMandatoryFailed = assertions.some((a) => a.mandatory && !a.passed);

      const verificationLevel: PlaytestEvidence["verificationLevel"] =
        hasErrors || anyMandatoryFailed
          ? "failed"
          : hookDetected
            ? "gameplay_verified"
            : "boot_smoke_only";

      const provisionalPromotable =
        verificationLevel === "gameplay_verified" ||
        (verificationLevel === "boot_smoke_only" && smokeAuthorized);

      const candidateEvidence: PlaytestEvidence = {
        evidenceId,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: this.suiteVersion,
        seed: params.seed,
        startSceneId: params.startSceneId,
        hookDetected,
        smokePromotionAuthorized: smokeAuthorized,
        verificationLevel,
        promotable: provisionalPromotable,
        environments,
        assertions,
        contactSheetPaths,
        tracePath,
        consoleErrors: allConsoleErrors,
        waivedConsoleErrors: allWaivedConsoleErrors,
        pageErrors: allPageErrors,
        durationMs: Math.max(0, Date.now() - startMs),
        createdAt: new Date().toISOString(),
      };

      const gate = evaluatePromotionGate(candidateEvidence, params.profile, {
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: this.suiteVersion,
        seed: params.seed,
        startSceneId: params.startSceneId,
      });

      const finalEvidence = PlaytestEvidenceSchema.parse({
        ...candidateEvidence,
        promotable: gate.promotable,
        verificationLevel: gate.promotable ? candidateEvidence.verificationLevel : "failed",
      });

      await writeFile(
        path.join(params.evidenceOutputDir, "evidence.json"),
        JSON.stringify(finalEvidence, null, 2),
        "utf8",
      );

      return finalEvidence;
    } finally {
      params.signal?.removeEventListener("abort", onAbort);
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
    }
  }

  private async createHardenedContext(params: {
    browser: Browser;
    viewport: ViewportPreset;
    allowedOrigin: string;
    consoleErrors: string[];
  }): Promise<BrowserContext> {
    const vp = params.viewport;
    const context = await params.browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      // P0-4: Completely disable Service Workers so no SW can intercept or cache outside sandbox routes!
      serviceWorkers: "block",
    });

    // P0-4: Strict HTTP egress isolation
    await context.route("**/*", async (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
        await route.continue();
        return;
      }
      try {
        const parsed = new URL(reqUrl);
        if (parsed.origin === params.allowedOrigin) {
          await route.continue();
          return;
        }
      } catch {
        // Malformed URL blocked below
      }
      params.consoleErrors.push(`[${vp.id}] Blocked external network request: ${reqUrl}`);
      await route.abort("blockedbyclient");
    });

    // P0-4: Strict WebSocket egress isolation (blocks ws:// & wss:// BEFORE any TCP handshake!)
    await context.routeWebSocket(/.*/, (ws) => {
      const wsUrl = ws.url();
      let allowed = false;
      try {
        const parsed = new URL(wsUrl);
        const httpEquivOrigin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
        allowed = httpEquivOrigin === params.allowedOrigin;
      } catch {
        allowed = false;
      }
      if (!allowed) {
        params.consoleErrors.push(`[${vp.id}] Blocked external WebSocket egress: ${wsUrl}`);
        ws.close({ code: 1008, reason: "Blocked external WebSocket egress" });
        return;
      }
      ws.connectToServer();
    });

    return context;
  }

  private async openObservedPage(params: {
    context: BrowserContext;
    viewport: ViewportPreset;
    allowedOrigin: string;
    profile: PlaytestProfile;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
  }): Promise<Page> {
    const vp = params.viewport;
    const page = await params.context.newPage();
    page.on("pageerror", (err) => {
      params.pageErrors.push(`[${vp.id}] ${err.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = `[${vp.id}] ${msg.text()}`;
        if (isConsoleErrorWaived(text, params.profile.waivedConsolePatterns)) {
          params.waivedConsoleErrors.push(text);
        } else {
          params.consoleErrors.push(text);
        }
      }
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        const u = frame.url();
        if (u !== "about:blank" && !u.startsWith(params.allowedOrigin)) {
          params.pageErrors.push(
            `[${vp.id}] Forbidden main-frame navigation outside sealed origin: ${u}`,
          );
        }
      }
    });
    return page;
  }

  private async runViewport(params: {
    browser: Browser;
    browserVersion: string;
    baseUrl: string;
    viewport: ViewportPreset;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    framesDir: string;
  }): Promise<{
    env: RuntimeEnvironmentInfo;
    assertions: AssertionResult[];
    frames: string[];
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

    // =========================================================================
    // Phase A: Cold-Start Zero-Input Control Run in Fresh Isolated Context A
    // =========================================================================
    const ctrlContext = await this.createHardenedContext({
      browser: params.browser,
      viewport: vp,
      allowedOrigin,
      consoleErrors,
    });
    try {
      const page = await this.openObservedPage({
        context: ctrlContext,
        viewport: vp,
        allowedOrigin,
        profile: params.profile,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
      });

      let navigationError: string | undefined;
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: params.profile.bootTimeoutMs });
      } catch (err) {
        navigationError = err instanceof Error ? err.message : String(err);
        pageErrors.push(`[${vp.id}] Navigation failed: ${navigationError}`);
      }

      if (!navigationError) {
        await page
          .waitForFunction(
            () =>
              Boolean(
                (window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__ ||
                  document.querySelector("canvas"),
              ),
            undefined,
            { timeout: Math.min(params.profile.bootTimeoutMs, 5000) },
          )
          .catch(() => {});
        await page.waitForTimeout(180);
      }

      const probe = await page
        .evaluate(() => {
          const canvas = document.createElement("canvas");
          const gl2 = canvas.getContext("webgl2");
          const gl = gl2 ?? canvas.getContext("webgl");
          let vendor: string | undefined;
          let renderer: string | undefined;
          if (gl) {
            const dbg = gl.getExtension("WEBGL_debug_renderer_info");
            if (dbg) {
              vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "");
              renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "");
            } else {
              vendor = String(gl.getParameter(gl.VENDOR) ?? "");
              renderer = String(gl.getParameter(gl.RENDERER) ?? "");
            }
          }
          return {
            webgl2Available: Boolean(gl2),
            vendor,
            renderer,
            scrollW: document.documentElement.scrollWidth,
            clientW: document.documentElement.clientWidth,
            hasCanvas: Boolean(document.querySelector("canvas")),
            hasHook: Boolean(
              (window as unknown as { __PRESSMAKE__?: { getSnapshot?: unknown } }).__PRESSMAKE__
                ?.getSnapshot,
            ),
          };
        })
        .catch(() => ({
          webgl2Available: false,
          vendor: undefined,
          renderer: undefined,
          scrollW: 0,
          clientW: 0,
          hasCanvas: false,
          hasHook: false,
        }));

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
      await page.screenshot({ path: frameMenu }).catch(() => {});
      frames.push(frameMenu);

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
        screenshotPath: frameMenu,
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

      const menuSnapRes = probe.hasHook
        ? await readSnapshotSafe(page)
        : { ok: false as const, error: "Hook missing" };
      if (!menuSnapRes.ok && probe.hasHook) {
        pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot on boot: ${menuSnapRes.error}`);
      } else if (menuSnapRes.ok) {
        const missingMenu = missingRequiredMetrics(menuSnapRes.snapshot);
        if (missingMenu.length > 0) {
          ctrlDrained.violations.push(`boot/menu snapshot missing metrics: ${missingMenu.join(", ")}`);
        }
      }

      if (!navigationError && probe.hasHook) {
        await installPassiveTickRecorder(page);
      }

      let startInteractionError: string | undefined;
      if (!navigationError) {
        try {
          await triggerRealStart(ctrlContext, page, vp, trace);
          await page.waitForTimeout(80);
        } catch (err) {
          startInteractionError = err instanceof Error ? err.message : String(err);
        }
      }

      const snapCtrlStartRes = probe.hasHook ? await readSnapshotSafe(page) : null;
      snapCtrlStart = snapCtrlStartRes?.ok ? snapCtrlStartRes.snapshot : null;
      if (snapCtrlStartRes && !snapCtrlStartRes.ok) {
        ctrlDrained.violations.push(`start snapshot malformed: ${snapCtrlStartRes.error}`);
      } else if (snapCtrlStart) {
        const missingStart = missingRequiredMetrics(snapCtrlStart);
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
        await waitForRecordedTick(page, 36, 1100);
        const drained = await drainRecordedTrajectory(page);
        ctrlDrained = {
          points: drained.points,
          violations: [...ctrlDrained.violations, ...drained.violations],
        };
      }

      const framePlaying = path.join(params.framesDir, `02-${vp.id}-playing.png`);
      await page.screenshot({ path: framePlaying }).catch(() => {});
      frames.push(framePlaying);

      assertions.push({
        id: "start_transitions_to_playing",
        viewportId: vp.id,
        name: "Real start interaction transitions game to playing phase",
        mandatory: isMandatory("start_transitions_to_playing"),
        passed: startOk,
        screenshotPath: framePlaying,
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
    } finally {
      await ctrlContext.close().catch(() => {});
    }

    // =========================================================================
    // Phase B: IDENTICAL Cold-Start Real-Input Run in Fresh Isolated Context B
    // (Same cold boot + Start flow as Phase A -> eliminates any Restart-leak false positive!)
    // + Phase C: Real Restart Cleanliness & Post-Restart Determinism Verification
    // =========================================================================
    const inputContext = await this.createHardenedContext({
      browser: params.browser,
      viewport: vp,
      allowedOrigin,
      consoleErrors,
    });
    try {
      const page = await this.openObservedPage({
        context: inputContext,
        viewport: vp,
        allowedOrigin,
        profile: params.profile,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
      });

      let inputDrained: DrainedTrajectory = { points: [], violations: [] };
      let inputInteractionError: string | undefined;
      let snapInputStart: GameSnapshot | null = null;
      let snapInputEnd: GameSnapshot | null = null;
      let snapAfterRestart: GameSnapshot | null = null;
      let postRestartDrained: DrainedTrajectory = { points: [], violations: [] };
      let finalRestartError: string | undefined;

      if (startOk && hookDetected) {
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: params.profile.bootTimeoutMs });
          await page
            .waitForFunction(
              () => Boolean((window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__),
              undefined,
              { timeout: Math.min(params.profile.bootTimeoutMs, 5000) },
            )
            .catch(() => {});
          await page.waitForTimeout(160);
          await installPassiveTickRecorder(page);

          // Start via the EXACT same `#btn-start` cold path as Phase A!
          await triggerRealStart(inputContext, page, vp, trace);
          await page.waitForTimeout(60);

          const snapInStartRes = await readSnapshotSafe(page);
          snapInputStart = snapInStartRes.ok ? snapInStartRes.snapshot : null;
          if (!snapInStartRes.ok) {
            inputDrained.violations.push(`input-run start snapshot malformed: ${snapInStartRes.error}`);
          } else {
            const missingInStart = missingRequiredMetrics(snapInStartRes.snapshot);
            if (missingInStart.length > 0) {
              inputDrained.violations.push(
                `input-run start snapshot missing metrics: ${missingInStart.join(", ")}`,
              );
            }
          }

          if (vp.hasTouch) {
            const touchBoost = page.locator("#touch-boost");
            const touchRight = page.locator("#touch-right");
            if ((await touchBoost.count()) > 0 && (await touchBoost.isVisible())) {
              trace.push({ tick: snapInputStart?.tick ?? 1, action: "click_selector", selector: "#touch-boost" });
              await nativeTouchHoldWithSampling(inputContext, page, touchBoost.first(), 220, []);
            }
            if ((await touchRight.count()) > 0 && (await touchRight.isVisible())) {
              trace.push({ tick: (snapInputStart?.tick ?? 1) + 12, action: "click_selector", selector: "#touch-right" });
              await nativeTouchHoldWithSampling(inputContext, page, touchRight.first(), 260, []);
            }
            await waitForRecordedTick(page, 28, 700);
            const drained = await drainRecordedTrajectory(page);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else {
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "key_down", key: "Space" });
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "key_down", key: "ArrowRight" });
            await page.keyboard.down("Space");
            await page.keyboard.down("ArrowRight");
            await waitForRecordedTick(page, 28, 900);
            await page.keyboard.up("ArrowRight");
            await page.keyboard.up("Space");
            const drained = await drainRecordedTrajectory(page);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
            trace.push({ tick: inputDrained.points.at(-1)?.tick ?? 28, action: "key_up", key: "ArrowRight" });
            trace.push({ tick: inputDrained.points.at(-1)?.tick ?? 28, action: "key_up", key: "Space" });
          }
        } catch (err) {
          inputInteractionError = err instanceof Error ? err.message : String(err);
        }
      }

      const fallbackEndRes = !inputDrained.points.at(-1) && hookDetected ? await readSnapshotSafe(page) : null;
      snapInputEnd =
        inputDrained.points.at(-1)?.snapshot ?? (fallbackEndRes?.ok ? fallbackEndRes.snapshot : null);

      const frameAction = path.join(params.framesDir, `03-${vp.id}-action.png`);
      await page.screenshot({ path: frameAction }).catch(() => {});
      frames.push(frameAction);

      // Assertion 5: real_input_moves_player (identical cold-start baseline + zero missing telemetry + exact same-tick!)
      const inputCheck = inputInteractionError
        ? { ok: false, reason: `Input interaction failed: ${inputInteractionError}` }
        : evaluateSameTickDifferential(
            ctrlDrained,
            inputDrained,
            snapCtrlStart,
            snapInputStart,
          );

      assertions.push({
        id: "real_input_moves_player",
        viewportId: vp.id,
        name: "Real player input demonstrably diverges from identical cold-start baseline at matched simulation tick",
        mandatory: isMandatory("real_input_moves_player"),
        passed: inputCheck.ok,
        screenshotPath: frameAction,
        ...(snapInputEnd ? { tick: snapInputEnd.tick } : {}),
        ...(inputCheck.reason ? { message: inputCheck.reason } : {}),
      });

      // Phase C: Trigger REAL restart after non-trivial progress & verify clean reset + post-restart determinism!
      if (startOk && hookDetected && !inputInteractionError) {
        try {
          await clearRecordedTrajectory(page);
          await triggerRealRestart(inputContext, page, vp.hasTouch, trace, snapInputEnd?.tick ?? 26);
          await clearRecordedTrajectory(page);
          await page.waitForTimeout(80);
          const snapAfterRes = await readSnapshotSafe(page);
          snapAfterRestart = snapAfterRes.ok ? snapAfterRes.snapshot : null;
          if (!snapAfterRes.ok) {
            postRestartDrained.violations.push(`post-restart snapshot malformed: ${snapAfterRes.error}`);
          }
          // If restart returns to menu, re-enter playing via the real Start control so post-restart
          // dynamics and seed/scene binding are ALWAYS verified (never skipped!)
          if (snapAfterRestart && snapAfterRestart.phase === "menu") {
            await clearRecordedTrajectory(page);
            await triggerRealStart(inputContext, page, vp, trace);
            await page.waitForTimeout(80);
            const afterMenuStartRes = await readSnapshotSafe(page);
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
              await waitForRecordedTick(page, 22, 900);
              const drained = await drainRecordedTrajectory(page);
              postRestartDrained = {
                points: drained.points,
                violations: [...postRestartDrained.violations, ...drained.violations],
              };
            }
          } else if (snapAfterRestart && snapAfterRestart.phase === "playing") {
            await waitForRecordedTick(page, 22, 900);
            const drained = await drainRecordedTrajectory(page);
            postRestartDrained = {
              points: drained.points,
              violations: [...postRestartDrained.violations, ...drained.violations],
            };
          }
        } catch (err) {
          finalRestartError = err instanceof Error ? err.message : String(err);
        }
      }

      const frameRestart = path.join(params.framesDir, `04-${vp.id}-restarted.png`);
      await page.screenshot({ path: frameRestart }).catch(() => {});
      frames.push(frameRestart);

      // Assertion 6: restart_resets_state_cleanly (state reset + seed/scene preserved + zero telemetry drops + matches cold-start zero-input baseline!)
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
          );
      assertions.push({
        id: "restart_resets_state_cleanly",
        viewportId: vp.id,
        name: "Real restart resets score, hull, progress, boost, upgrades, tick, position, and baseline dynamics cleanly",
        mandatory: isMandatory("restart_resets_state_cleanly"),
        passed: restartCheck.ok,
        screenshotPath: frameRestart,
        ...(snapAfterRestart ? { tick: snapAfterRestart.tick } : {}),
        ...(restartCheck.reason ? { message: restartCheck.reason } : {}),
      });

      return {
        env,
        assertions,
        frames,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
        trace,
        hookDetected,
      };
    } finally {
      await inputContext.close().catch(() => {});
    }
  }
}

async function sampleOnce(page: Page, out: TrajectoryPoint[]): Promise<TrajectoryPoint | null> {
  const res = await readSnapshotSafe(page);
  if (!res.ok) return null;
  const snap = res.snapshot;
  const missing = missingRequiredMetrics(snap);
  if (missing.length > 0) return null;
  const pt: TrajectoryPoint = {
    tick: snap.tick,
    x: getFiniteMetric(snap, "playerX")!,
    y: getFiniteMetric(snap, "playerY")!,
    boostCharge: getFiniteMetric(snap, "boostCharge")!,
    score: getFiniteMetric(snap, "score")!,
    recentEvents: [...snap.recentEvents],
    snapshot: snap,
  };
  if (out.length === 0 || out.at(-1)!.tick !== pt.tick) {
    out.push(pt);
  }
  return pt;
}

async function nativeTouchTap(
  context: BrowserContext,
  page: Page,
  locator: Locator,
): Promise<void> {
  const box = await locator.boundingBox({ timeout: 2500 });
  if (!box) {
    throw new Error("Touch target element has no visible bounding box");
  }
  // Verify element is actually clickable (not disabled / covered)
  if (await locator.isDisabled()) {
    throw new Error("Touch target element is disabled");
  }
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
    });
    await page.waitForTimeout(40);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function nativeTouchHoldWithSampling(
  context: BrowserContext,
  page: Page,
  locator: Locator,
  holdMs: number,
  trajectory: TrajectoryPoint[],
): Promise<void> {
  const box = await locator.boundingBox({ timeout: 2500 });
  if (!box) return;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, radiusX: 14, radiusY: 14, force: 1, id: 1 }],
    });
    const end = Date.now() + holdMs;
    while (Date.now() < end) {
      await sampleOnce(page, trajectory);
      await page.waitForTimeout(18);
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function triggerRealRestart(
  context: BrowserContext,
  page: Page,
  hasTouch: boolean,
  trace: InputTraceStep[],
  tick: number,
): Promise<void> {
  const hudRestart = page.locator("#btn-hud-restart");
  const endRestart = page.locator("#btn-restart");
  if ((await hudRestart.count()) > 0 && (await hudRestart.first().isVisible())) {
    trace.push({ tick, action: "click_selector", selector: "#btn-hud-restart" });
    if (hasTouch) {
      await nativeTouchTap(context, page, hudRestart.first());
    } else {
      await hudRestart.first().click({ timeout: 2500 });
    }
  } else if ((await endRestart.count()) > 0 && (await endRestart.first().isVisible())) {
    trace.push({ tick, action: "click_selector", selector: "#btn-restart" });
    if (hasTouch) {
      await nativeTouchTap(context, page, endRestart.first());
    } else {
      await endRestart.first().click({ timeout: 2500 });
    }
  } else {
    trace.push({ tick, action: "key_down", key: "KeyR" });
    await page.keyboard.press("KeyR");
  }
  await page
    .evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.tagName === "BUTTON") active.blur();
    })
    .catch(() => {});
}

async function readSnapshotSafe(
  page: Page,
): Promise<{ ok: true; snapshot: GameSnapshot } | { ok: false; error: string }> {
  try {
    const raw = await page.evaluate(() => {
      const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } })
        .__PRESSMAKE__;
      return hook?.getSnapshot ? hook.getSnapshot() : null;
    });
    if (!raw) return { ok: false, error: "getSnapshot() returned null" };
    const parsed = GameSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };
    }
    return { ok: true, snapshot: parsed.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function classifyRenderMode(renderer?: string): RenderMode {
  if (!renderer) return "unknown";
  if (/swiftshader|llvmpipe|software|basic render/i.test(renderer)) return "software";
  if (/metal|apple|nvidia|amd|radeon|intel|angle|geforce|adreno|mali/i.test(renderer)) {
    return "hardware";
  }
  return "unknown";
}

function getFiniteMetric(snap: GameSnapshot, key: string): number | null {
  const v = snap.metrics[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function missingRequiredMetrics(snap: GameSnapshot): string[] {
  return REQUIRED_GAMEPLAY_NUMERIC_METRICS.filter((k) => getFiniteMetric(snap, k) === null);
}

interface DrainedTrajectory {
  points: TrajectoryPoint[];
  violations: string[];
}

async function triggerRealStart(
  context: BrowserContext,
  page: Page,
  vp: ViewportPreset,
  trace: InputTraceStep[],
): Promise<void> {
  const startBtn = page.locator("#btn-start");
  const hasStartBtn = (await startBtn.count()) > 0 && (await startBtn.first().isVisible());
  if (hasStartBtn) {
    trace.push({ tick: 0, action: "click_selector", selector: "#btn-start" });
    if (vp.hasTouch) {
      await nativeTouchTap(context, page, startBtn.first());
    } else {
      await startBtn.first().click({ timeout: 2500 });
    }
  } else {
    trace.push({ tick: 0, action: "pointer_tap", xRatio: 0.5, yRatio: 0.5 });
    await page.mouse.click(Math.round(vp.width * 0.5), Math.round(vp.height * 0.5));
  }
}

async function installPassiveTickRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __PRESSMAKE__?: { getSnapshot?: () => unknown };
      __pmSamples?: unknown[];
      __pmRecorderErrors?: string[];
      __pmRecActive?: boolean;
      __pmSawPlaying?: boolean;
    };
    if (w.__pmRecActive) return;
    w.__pmRecActive = true;
    w.__pmSamples = [];
    w.__pmRecorderErrors = [];
    w.__pmSawPlaying = false;
    const VALID_PHASES = new Set(["menu", "playing", "paused", "upgrade", "cleared", "failed"]);
    const tick = () => {
      try {
        const s = w.__PRESSMAKE__?.getSnapshot?.() as { phase?: unknown; tick?: unknown } | null;
        if (!s || typeof s !== "object") {
          if (w.__pmSawPlaying) {
            w.__pmRecorderErrors!.push("getSnapshot() returned null or non-object during playing");
          }
        } else if (typeof s.phase !== "string" || !VALID_PHASES.has(s.phase)) {
          if (w.__pmSawPlaying) {
            w.__pmRecorderErrors!.push(
              `getSnapshot() returned missing or invalid phase (${String(s.phase)}) during playing`,
            );
          }
        } else if (s.phase === "playing") {
          w.__pmSawPlaying = true;
          if (typeof s.tick !== "number" || !Number.isFinite(s.tick)) {
            w.__pmRecorderErrors!.push("getSnapshot() missing finite numeric tick during playing");
          } else {
            const arr = w.__pmSamples!;
            const prev = arr.length > 0 ? (arr[arr.length - 1] as { tick?: number }) : null;
            if (!prev || prev.tick !== s.tick) {
              arr.push(s);
              if (arr.length > 400) arr.shift();
            }
          }
        }
      } catch (err) {
        w.__pmRecorderErrors!.push(
          `getSnapshot() threw during recording: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  });
}

async function clearRecordedTrajectory(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __pmSamples?: unknown[];
      __pmRecorderErrors?: string[];
      __pmSawPlaying?: boolean;
    };
    w.__pmSamples = [];
    w.__pmRecorderErrors = [];
    w.__pmSawPlaying = false;
  });
}

async function waitForRecordedTick(
  page: Page,
  targetTick: number,
  maxWaitMs: number,
): Promise<void> {
  await page
    .waitForFunction(
      (t: number) => {
        const w = window as unknown as { __pmSamples?: Array<{ tick?: number }> };
        const arr = w.__pmSamples;
        return Boolean(arr && arr.length > 0 && (arr[arr.length - 1]?.tick ?? 0) >= t);
      },
      targetTick,
      { timeout: maxWaitMs, polling: 16 },
    )
    .catch(() => {});
}

async function drainRecordedTrajectory(page: Page): Promise<DrainedTrajectory> {
  const drained = await page
    .evaluate(() => {
      const w = window as unknown as { __pmSamples?: unknown[]; __pmRecorderErrors?: string[] };
      const samples = w.__pmSamples ? [...w.__pmSamples] : [];
      const errors = w.__pmRecorderErrors ? [...w.__pmRecorderErrors] : [];
      w.__pmSamples = [];
      w.__pmRecorderErrors = [];
      return { samples, errors };
    })
    .catch(() => ({ samples: [] as unknown[], errors: [] as string[] }));

  const points: TrajectoryPoint[] = [];
  const violations: string[] = [...drained.errors];

  for (const raw of drained.samples) {
    const parsed = GameSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      violations.push(
        `Malformed recorded snapshot: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
      continue;
    }
    const snap = parsed.data;
    const missing = missingRequiredMetrics(snap);
    if (missing.length > 0) {
      violations.push(
        `Tick ${snap.tick} missing mandatory telemetry metric(s): ${missing.join(", ")}`,
      );
      continue;
    }
    points.push({
      tick: snap.tick,
      x: getFiniteMetric(snap, "playerX")!,
      y: getFiniteMetric(snap, "playerY")!,
      boostCharge: getFiniteMetric(snap, "boostCharge")!,
      score: getFiniteMetric(snap, "score")!,
      recentEvents: [...snap.recentEvents],
      snapshot: snap,
    });
  }
  return { points, violations };
}

/**
 * P0-1 / P1-2 Exact Same-Tick Matched Differential (IDENTICAL cold-start conditions, ZERO interpolation,
 * ZERO silently dropped telemetry frames!):
 * Evaluates player trajectory strictly at identical simulation ticks `T` captured in BOTH
 * cold-start zero-input Context A and cold-start real-input Context B!
 */
function evaluateSameTickDifferential(
  ctrl: DrainedTrajectory,
  input: DrainedTrajectory,
  snapCtrlStart: GameSnapshot | null,
  snapInputStart: GameSnapshot | null,
): { ok: boolean; reason?: string } {
  const allViolations = [...ctrl.violations, ...input.violations];
  if (allViolations.length > 0) {
    return {
      ok: false,
      reason: `Mandatory telemetry violation during run (${allViolations.length}): ${allViolations.slice(0, 3).join(" | ")}`,
    };
  }
  if (!snapCtrlStart || !snapInputStart) {
    return {
      ok: false,
      reason: "Missing initial playing snapshot for control or input run",
    };
  }
  if (
    snapCtrlStart.seed !== snapInputStart.seed ||
    snapCtrlStart.sceneId !== snapInputStart.sceneId ||
    snapCtrlStart.phase !== "playing" ||
    snapInputStart.phase !== "playing"
  ) {
    return {
      ok: false,
      reason: `Initial state inconsistency between control (seed=${snapCtrlStart.seed}, scene=${snapCtrlStart.sceneId}, phase=${snapCtrlStart.phase}) and input (seed=${snapInputStart.seed}, scene=${snapInputStart.sceneId}, phase=${snapInputStart.phase}) runs`,
    };
  }

  if (ctrl.points.length < 3 || input.points.length < 3) {
    return {
      ok: false,
      reason: `Insufficient telemetry samples with all required metrics (${REQUIRED_GAMEPLAY_NUMERIC_METRICS.join(", ")}) for exact same-tick differential (ctrl=${ctrl.points.length}, input=${input.points.length})`,
    };
  }

  const ctrlByTick = new Map<number, TrajectoryPoint>();
  for (const pt of ctrl.points) {
    if (!ctrlByTick.has(pt.tick)) {
      ctrlByTick.set(pt.tick, pt);
    }
  }

  let bestDx = 0;
  let bestDy = 0;
  let bestDBoost = 0;
  const matchedTickSet = new Set<number>();
  let inputBoostEvent = false;

  for (const pt of input.points) {
    if (pt.tick < 8) continue;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    matchedTickSet.add(pt.tick);
    bestDx = Math.max(bestDx, Math.abs(pt.x - baseline.x));
    bestDy = Math.max(bestDy, Math.abs(pt.y - baseline.y));
    bestDBoost = Math.max(bestDBoost, baseline.boostCharge - pt.boostCharge);
    if (pt.recentEvents.includes("boost") && !baseline.recentEvents.includes("boost")) {
      inputBoostEvent = true;
    }
  }

  if (matchedTickSet.size < 2) {
    return {
      ok: false,
      reason: `Insufficient distinct exact matching simulation ticks between control and input runs (matchedDistinct=${matchedTickSet.size})`,
    };
  }

  if (bestDx >= 8 || bestDy >= 14 || bestDBoost >= 0.08 || inputBoostEvent) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: `Real input produced zero divergence from identical cold-start zero-input baseline across ${matchedTickSet.size} distinct matched tick(s) (maxDx=${bestDx.toFixed(2)}, maxDy=${bestDy.toFixed(2)}, maxDBoost=${bestDBoost.toFixed(2)})`,
  };
}

function evaluateRestartCleanliness(
  inStart: GameSnapshot | null,
  inEnd: GameSnapshot | null,
  afterRestart: GameSnapshot | null,
  ctrlPoints: readonly TrajectoryPoint[],
  postRestartDrained: DrainedTrajectory,
  expectedSeed: number,
  expectedSceneId: string,
): { ok: boolean; reason?: string } {
  if (postRestartDrained.violations.length > 0) {
    return {
      ok: false,
      reason: `Mandatory telemetry violation after restart: ${postRestartDrained.violations.slice(0, 3).join(" | ")}`,
    };
  }
  if (!inStart || !inEnd || !afterRestart) {
    return { ok: false, reason: "window.__PRESSMAKE__ snapshot unavailable for restart verification" };
  }
  if (afterRestart.seed !== expectedSeed || afterRestart.sceneId !== expectedSceneId) {
    return {
      ok: false,
      reason: `Restart mutated seed/scene: got (seed=${afterRestart.seed}, scene=${afterRestart.sceneId}), expected (seed=${expectedSeed}, scene=${expectedSceneId})`,
    };
  }
  const missingStart = missingRequiredMetrics(inStart);
  const missingEnd = missingRequiredMetrics(inEnd);
  const missingAfter = missingRequiredMetrics(afterRestart);
  if (missingStart.length > 0 || missingEnd.length > 0 || missingAfter.length > 0) {
    return {
      ok: false,
      reason: `Missing required metrics for restart verification: ${[...new Set([...missingStart, ...missingEnd, ...missingAfter])].join(", ")}`,
    };
  }

  const movedDist = Math.hypot(
    getFiniteMetric(inEnd, "playerX")! - getFiniteMetric(inStart, "playerX")!,
    getFiniteMetric(inEnd, "playerY")! - getFiniteMetric(inStart, "playerY")!,
  );
  const inScore = getFiniteMetric(inEnd, "score")!;
  const inBoost = getFiniteMetric(inEnd, "boostCharge")!;
  const stateMutated = inEnd.tick >= 12 && (inScore > 0 || movedDist > 20 || inBoost < 0.95);
  if (!stateMutated) {
    return {
      ok: false,
      reason: `Insufficient gameplay state progression before restart (tick=${inEnd.tick}, score=${inScore}, movedDist=${movedDist.toFixed(1)})`,
    };
  }

  if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
    return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
  }

  const score = getFiniteMetric(afterRestart, "score")!;
  const ringsPassed = getFiniteMetric(afterRestart, "ringsPassed")!;
  const hull = getFiniteMetric(afterRestart, "hull")!;
  const maxHull = getFiniteMetric(afterRestart, "maxHull")!;
  const upgradeCount = getFiniteMetric(afterRestart, "upgradeCount")!;
  const boostCharge = getFiniteMetric(afterRestart, "boostCharge")!;

  if (score !== 0) {
    return { ok: false, reason: `Score failed to reset to 0 after restart (got ${score})` };
  }
  if (ringsPassed !== 0) {
    return { ok: false, reason: `ringsPassed failed to reset to 0 after restart (got ${ringsPassed})` };
  }
  if (hull !== maxHull) {
    return { ok: false, reason: `Hull failed to restore to maxHull (${hull}/${maxHull})` };
  }
  if (upgradeCount !== 0) {
    return { ok: false, reason: `upgradeCount failed to reset to 0 (got ${upgradeCount})` };
  }
  if (boostCharge < 0.9) {
    return { ok: false, reason: `boostCharge failed to reset after restart (got ${boostCharge})` };
  }
  if (afterRestart.tick >= inEnd.tick) {
    return {
      ok: false,
      reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
    };
  }

  const startX = getFiniteMetric(inStart, "playerX")!;
  const startY = getFiniteMetric(inStart, "playerY")!;
  const afterX = getFiniteMetric(afterRestart, "playerX")!;
  const afterY = getFiniteMetric(afterRestart, "playerY")!;
  const restartDist = Math.hypot(afterX - startX, afterY - startY);
  if (movedDist > 40 && restartDist >= movedDist * 0.85) {
    return {
      ok: false,
      reason: `Player position failed to reset near spawn (movedDist=${movedDist.toFixed(1)}, restartDist=${restartDist.toFixed(1)})`,
    };
  }

  // ALWAYS verify post-restart zero-input dynamics match cold-start zero-input baseline at matched ticks
  // (covers BOTH direct playing-restart AND menu-restart after re-clicking Start; catches leaked speed & seed drift!)
  if (ctrlPoints.length < 3 || postRestartDrained.points.length < 2) {
    return {
      ok: false,
      reason: `Insufficient post-restart trajectory samples to verify baseline dynamics (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
    };
  }
  const ctrlByTick = new Map<number, TrajectoryPoint>();
  for (const pt of ctrlPoints) {
    if (!ctrlByTick.has(pt.tick)) ctrlByTick.set(pt.tick, pt);
  }
  const matchedPostRestartTicks = new Set<number>();
  for (const pt of postRestartDrained.points) {
    if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
      return {
        ok: false,
        reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}: got (seed=${pt.snapshot.seed}, scene=${pt.snapshot.sceneId}), expected (seed=${expectedSeed}, scene=${expectedSceneId})`,
      };
    }
    if (pt.tick < 8) continue;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    matchedPostRestartTicks.add(pt.tick);
    const dx = Math.abs(pt.x - baseline.x);
    const dy = Math.abs(pt.y - baseline.y);
    if (dx > 6 || dy > 12) {
      return {
        ok: false,
        reason: `Post-restart zero-input dynamics diverged from cold-start baseline at tick ${pt.tick} (dx=${dx.toFixed(2)}, dy=${dy.toFixed(2)}) — state leaked across restart`,
      };
    }
  }
  if (matchedPostRestartTicks.size < 2) {
    return {
      ok: false,
      reason: `Insufficient distinct exact matching ticks between post-restart run and cold-start baseline (matchedDistinct=${matchedPostRestartTicks.size})`,
    };
  }

  return { ok: true };
}

export interface VerifyAdoptedAssetParams {
  artifact: BuiltArtifact;
  assetRelPath: string;
  expectedSha256: string;
  expectedRgb: [number, number, number];
  /** Required non-empty objectId whose in-viewport screenBounds constrain pixel sampling. */
  targetObjectId: string;
  seed?: number;
  startSceneId?: string;
  executablePath?: string;
}

export interface VerifyAdoptedAssetResult {
  ok: boolean;
  fetchedStatus: number | null;
  fetchedSha256Matched: boolean;
  heroTextureLoaded: boolean;
  heroAssetHashMatched: boolean;
  matchingVisiblePixels: number;
  error?: string;
}

function decodeStandardPngRgba(png: Buffer): { width: number; height: number; pixels: Uint8Array; channels: number } {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Invalid PNG screenshot buffer");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Buffer[] = [];
  while (pos + 12 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.subarray(pos + 4, pos + 8).toString("ascii");
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported screenshot PNG format (bitDepth=${bitDepth}, colorType=${colorType})`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const inflated = inflateSync(Buffer.concat(idats));
  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filter = inflated[srcRow]!;
    const dstRow = y * stride;
    for (let i = 0; i < stride; i++) {
      const raw = inflated[srcRow + 1 + i]!;
      const a = i >= channels ? pixels[dstRow + i - channels]! : 0;
      const b = y > 0 ? pixels[dstRow - stride + i]! : 0;
      const c = y > 0 && i >= channels ? pixels[dstRow - stride + i - channels]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (raw + pr) & 0xff;
      }
      pixels[dstRow + i] = val;
    }
  }
  return { width, height, pixels, channels };
}

/**
 * Verifies in a real sandboxed Chromium browser that an adopted static asset is:
 * 1. Fetched from the sealed artifact server with HTTP 200 & exact SHA-256 bytes,
 * 2. Loaded as a live Phaser texture (`heroTextureLoaded === true` & matching `heroAssetHash`), AND
 * 3. Visibly rendered with matching RGB pixels onto the live playing viewport around the target object!
 */
export async function verifyAdoptedAssetRendered(
  params: VerifyAdoptedAssetParams,
): Promise<VerifyAdoptedAssetResult> {
  const trimmedTargetId =
    typeof params.targetObjectId === "string" ? params.targetObjectId.trim() : "";
  if (trimmedTargetId.length === 0) {
    return {
      ok: false,
      fetchedStatus: null,
      fetchedSha256Matched: false,
      heroTextureLoaded: false,
      heroAssetHashMatched: false,
      matchingVisiblePixels: 0,
      error: "targetObjectId must be a non-empty object identifier",
    };
  }
  await verifyBuiltArtifactOnDisk(params.artifact);
  const resolvedBin = await resolveChromiumBinary(params.executablePath);
  const server = await startSealedArtifactServer(params.artifact);
  const expectedRoute = canonicalArtifactRoute(params.assetRelPath);
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
      args: [
        "--no-first-run",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-background-networking",
        "--disable-preconnect",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
        `--proxy-server=http://127.0.0.1:${server.port}`,
        `--proxy-bypass-list=<-loopback>;127.0.0.1:${server.port}`,
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      let fetchedStatus: number | null = null;
      let fetchedSha256Matched = false;

      page.on("response", (res) => {
        try {
          const pathname = new URL(res.url()).pathname;
          if (pathname === expectedRoute) {
            fetchedStatus = res.status();
            void res
              .body()
              .then((buf) => {
                if (sha256Hex(buf) === params.expectedSha256) {
                  fetchedSha256Matched = true;
                }
              })
              .catch(() => {});
          }
        } catch {
          // ignore
        }
      });

      const seed = params.seed ?? 42;
      const scene = params.startSceneId ?? "cove-main";
      await page.goto(`${server.baseUrl}/?seed=${seed}&scene=${encodeURIComponent(scene)}`, {
        waitUntil: "networkidle",
        timeout: 12_000,
      });
      await page
        .waitForFunction(
          () => Boolean((window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__),
          undefined,
          { timeout: 5000 },
        )
        .catch(() => {});
      await page.locator("#btn-start").first().click({ timeout: 3000 });
      await page.waitForTimeout(350);

      const snapRes = await readSnapshotSafe(page);
      if (!snapRes.ok) {
        return {
          ok: false,
          fetchedStatus,
          fetchedSha256Matched,
          heroTextureLoaded: false,
          heroAssetHashMatched: false,
          matchingVisiblePixels: 0,
          error: snapRes.error,
        };
      }
      const snap = snapRes.snapshot;
      const heroTextureLoaded = snap.metrics.heroTextureLoaded === true;
      const heroAssetHashMatched = snap.metrics.heroAssetHash === params.expectedSha256;

      const shotPng = await page.screenshot({ type: "png" });
      const decoded = decodeStandardPngRgba(shotPng);

      // Strictly require target object's valid in-viewport screenBounds (never full-screen scan!)
      const targetObj = snap.objects.find((o) => o.objectId === trimmedTargetId);
      const b = targetObj?.screenBounds;
      const validBounds = Boolean(
        b &&
          Number.isFinite(b.x) &&
          Number.isFinite(b.y) &&
          Number.isFinite(b.w) &&
          Number.isFinite(b.h) &&
          b.w > 0 &&
          b.h > 0 &&
          b.x >= 0 &&
          b.y >= 0 &&
          b.x + b.w <= 1 &&
          b.y + b.h <= 1,
      );
      if (!validBounds || !b) {
        return {
          ok: false,
          fetchedStatus,
          fetchedSha256Matched,
          heroTextureLoaded,
          heroAssetHashMatched,
          matchingVisiblePixels: 0,
          error: `Target object "${trimmedTargetId}" missing valid in-viewport screenBounds`,
        };
      }

      const pad = 12;
      const minX = Math.max(0, Math.floor(b.x * decoded.width) - pad);
      const minY = Math.max(0, Math.floor(b.y * decoded.height) - pad);
      const maxX = Math.min(decoded.width - 1, Math.ceil((b.x + b.w) * decoded.width) + pad);
      const maxY = Math.min(decoded.height - 1, Math.ceil((b.y + b.h) * decoded.height) + pad);

      const [tr, tg, tb] = params.expectedRgb;
      const tol = 36;
      let matchingVisiblePixels = 0;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const idx = (y * decoded.width + x) * decoded.channels;
          const r = decoded.pixels[idx]!;
          const g = decoded.pixels[idx + 1]!;
          const bl = decoded.pixels[idx + 2]!;
          if (Math.abs(r - tr) <= tol && Math.abs(g - tg) <= tol && Math.abs(bl - tb) <= tol) {
            matchingVisiblePixels++;
          }
        }
      }

      const ok =
        fetchedStatus === 200 &&
        fetchedSha256Matched &&
        heroTextureLoaded &&
        heroAssetHashMatched &&
        matchingVisiblePixels >= 100;

      return {
        ok,
        fetchedStatus,
        fetchedSha256Matched,
        heroTextureLoaded,
        heroAssetHashMatched,
        matchingVisiblePixels,
      };
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser?.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
