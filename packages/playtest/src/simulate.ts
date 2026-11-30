import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  GameSnapshotSchema,
  SimulationSeedsSchema,
  type BuiltArtifact,
  type GameSnapshot,
  type MultiSeedSimulationReport,
  type SeedSimulationResult,
} from "@pressmake/protocol";
import { verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import {
  IN_PAGE_ARM_INPUT_DELIVERY_FN,
  IN_PAGE_DRAIN_RECORDER_FN,
  inPageInstallRecorder,
  IN_PAGE_READ_INPUT_DELIVERY_FN,
  evaluateSameTickDifferential,
  parseDrainedTrajectory,
  type DrainedTrajectory,
  type GameplayVerificationMode,
  type InputDeliveryBoundary,
} from "./core-assertions.js";
import { PlaytestInfraError } from "./runner.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

export interface MultiSeedSimulationParams {
  artifact: BuiltArtifact;
  seeds?: number[];
  sceneId?: string;
  durationMsPerSeed?: number;
  gameplayMode?: GameplayVerificationMode;
  executablePath?: string;
  signal?: AbortSignal;
}

export type { MultiSeedSimulationReport, SeedSimulationResult } from "@pressmake/protocol";

const DEFAULT_SEEDS = [1, 7, 42] as const;
const DEFAULT_DURATION_MS_PER_SEED = 650;
const SIM_VIEWPORT = { width: 1280, height: 720 } as const;

function roundMetric(val: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function extractNumericMetrics(snap: GameSnapshot | null): Record<string, number> {
  const out: Record<string, number> = {};
  if (!snap) return out;
  for (const [k, v] of Object.entries(snap.metrics)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

async function createHardenedSimContext(params: {
  browser: Browser;
  allowedOrigin: string;
  consoleErrors: string[];
  seedLabel: string;
}): Promise<BrowserContext> {
  const context = await params.browser.newContext({
    viewport: { width: SIM_VIEWPORT.width, height: SIM_VIEWPORT.height },
    isMobile: false,
    hasTouch: false,
    serviceWorkers: "block",
  });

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
    params.consoleErrors.push(`[${params.seedLabel}] Blocked external network request: ${reqUrl}`);
    await route.abort("blockedbyclient");
  });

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
      params.consoleErrors.push(`[${params.seedLabel}] Blocked external WebSocket egress: ${wsUrl}`);
      ws.close({ code: 1008, reason: "Blocked external WebSocket egress" });
      return;
    }
    ws.connectToServer();
  });

  return context;
}

async function openObservedSimPage(params: {
  context: BrowserContext;
  allowedOrigin: string;
  consoleErrors: string[];
  pageErrors: string[];
  seedLabel: string;
}): Promise<Page> {
  const page = await params.context.newPage();
  page.on("pageerror", (err) => {
    params.pageErrors.push(`[${params.seedLabel}] ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      params.consoleErrors.push(`[${params.seedLabel}] ${msg.text()}`);
    }
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      const u = frame.url();
      if (u !== "about:blank" && URL.parse(u)?.origin !== params.allowedOrigin) {
        params.pageErrors.push(
          `[${params.seedLabel}] Forbidden main-frame navigation outside sealed origin: ${u}`,
        );
      }
    }
  });
  return page;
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

async function drainSimTrajectory(
  page: Page,
  gameplayMode: GameplayVerificationMode,
): Promise<DrainedTrajectory> {
  const raw = await page
    .evaluate<{ samples: unknown[]; errors: string[] }>(IN_PAGE_DRAIN_RECORDER_FN)
    .catch(() => ({ samples: [] as unknown[], errors: [] as string[] }));
  return parseDrainedTrajectory(raw.samples, raw.errors, gameplayMode);
}

async function triggerSimStart(page: Page): Promise<void> {
  const startSelectors = ["#btn-start", "[data-pressmake-start]"];
  for (const sel of startSelectors) {
    const btn = page.locator(sel).first();
    const visible = (await btn.count().catch(() => 0)) > 0 && (await btn.isVisible().catch(() => false));
    if (visible) {
      if (await btn.isDisabled().catch(() => false)) {
        throw new Error(`Start control "${sel}" is disabled`);
      }
      await btn.click({ timeout: 8_000 });
      return;
    }
  }
  const existing = await readSnapshotSafe(page);
  if (existing.ok && existing.snapshot.phase === "playing") {
    return;
  }
  const canvas = page.locator("canvas").first();
  const box =
    (await canvas.count().catch(() => 0)) > 0
      ? await canvas.boundingBox({ timeout: 2_000 }).catch(() => null)
      : null;
  const cx = box ? Math.round(box.x + box.width * 0.5) : Math.round(SIM_VIEWPORT.width * 0.5);
  const cy = box ? Math.round(box.y + box.height * 0.5) : Math.round(SIM_VIEWPORT.height * 0.5);
  await page.mouse.click(cx, cy);
}

async function performCanvasClickAndDrag(page: Page): Promise<void> {
  const canvas = page.locator("canvas").first();
  const box =
    (await canvas.count().catch(() => 0)) > 0
      ? await canvas.boundingBox({ timeout: 2_500 }).catch(() => null)
      : null;
  const cx = box ? Math.round(box.x + box.width * 0.48) : Math.round(SIM_VIEWPORT.width * 0.48);
  const cy = box ? Math.round(box.y + box.height * 0.52) : Math.round(SIM_VIEWPORT.height * 0.52);
  const dx1 = box ? Math.round(box.x + box.width * 0.38) : Math.round(SIM_VIEWPORT.width * 0.38);
  const dx2 = box ? Math.round(box.x + box.width * 0.62) : Math.round(SIM_VIEWPORT.width * 0.62);
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(50);
  await page.mouse.move(dx1, cy);
  await page.mouse.down();
  try {
    await page.mouse.move(dx2, cy + 24, { steps: 6 });
  } finally {
    await page.mouse.up().catch(() => {});
  }
}

function checkObservedScenario(
  pass: string,
  expectedSeed: number,
  expectedScene: string | undefined,
  start: GameSnapshot | null,
  end: GameSnapshot | null,
  recorded: DrainedTrajectory,
): string | undefined {
  if (!start || !end) return `${pass} scenario unavailable: missing start or final snapshot`;
  const scene = expectedScene ?? start.sceneId;
  const mismatch = [start, ...recorded.points.map(pt => pt.snapshot), end]
    .find(snap => snap.seed !== expectedSeed || snap.sceneId !== scene);
  if (mismatch) {
    return `${pass} scenario mismatch at tick ${mismatch.tick}: observed seed=${mismatch.seed}, scene=${mismatch.sceneId}, expected seed=${expectedSeed}, scene=${scene}`;
  }
}

async function runSingleSeed(params: {
  browser: Browser;
  baseUrl: string;
  allowedOrigin: string;
  seed: number;
  sceneId?: string;
  durationMsPerSeed: number;
  gameplayMode: GameplayVerificationMode;
  signal?: AbortSignal;
}): Promise<SeedSimulationResult> {
  const seedStartMs = Date.now();
  const seedLabel = `seed=${params.seed}`;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  const query = new URLSearchParams({ seed: String(params.seed) });
  if (params.sceneId && params.sceneId.trim().length > 0) {
    query.set("scene", params.sceneId.trim());
  }
  const url = `${params.baseUrl}/?${query.toString()}`;

  const idleWaitMs = Math.max(180, Math.round(params.durationMsPerSeed * 0.55));
  const activeKeyMs = Math.max(80, Math.round(params.durationMsPerSeed * 0.28));
  const activeTailMs = Math.max(60, Math.round(params.durationMsPerSeed * 0.17));

  let bootOk = false;
  let hookDetected = false;
  let startOk = false;
  let snapIdleStart: GameSnapshot | null = null;
  let snapIdleEnd: GameSnapshot | null = null;
  let idleDrained: DrainedTrajectory = { points: [], violations: [] };

  // Pass 1: Cold-start zero-input idle pass
  const idleContext = await createHardenedSimContext({
    browser: params.browser,
    allowedOrigin: params.allowedOrigin,
    consoleErrors,
    seedLabel: `${seedLabel}:idle`,
  });
  try {
    const page = await openObservedSimPage({
      context: idleContext,
      allowedOrigin: params.allowedOrigin,
      consoleErrors,
      pageErrors,
      seedLabel: `${seedLabel}:idle`,
    });

    let navFailed = false;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    } catch (err) {
      navFailed = true;
      pageErrors.push(
        `[${seedLabel}:idle] Navigation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!navFailed) {
      await page
        .waitForFunction(
          () =>
            Boolean(
              (window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__ ||
                document.querySelector("canvas"),
            ),
          undefined,
          { timeout: 5_000 },
        )
        .catch(() => {});
      await page.waitForTimeout(100);
    }

    const probe = await page
      .evaluate(() => ({
        hasCanvas: Boolean(document.querySelector("canvas")),
        hasHook: Boolean(
          (window as unknown as { __PRESSMAKE__?: { getSnapshot?: unknown } }).__PRESSMAKE__
            ?.getSnapshot,
        ),
      }))
      .catch(() => ({ hasCanvas: false, hasHook: false }));

    hookDetected = probe.hasHook;
    bootOk = !navFailed && probe.hasCanvas && pageErrors.length === 0 && consoleErrors.length === 0;

    if (!navFailed && hookDetected) {
      await page.evaluate(inPageInstallRecorder(params.gameplayMode));
      try {
        await triggerSimStart(page);
        await page.waitForTimeout(60);
      } catch (err) {
        idleDrained.violations.push(
          `Start interaction failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const startRes = await readSnapshotSafe(page);
      snapIdleStart = startRes.ok ? startRes.snapshot : null;
      startOk = Boolean(snapIdleStart && snapIdleStart.phase === "playing");

      if (startOk) {
        await page.waitForTimeout(idleWaitMs);
        const drained = await drainSimTrajectory(page, params.gameplayMode);
        idleDrained = {
          points: drained.points,
          violations: [...idleDrained.violations, ...drained.violations],
        };
      }
      const endRes = await readSnapshotSafe(page);
      snapIdleEnd = endRes.ok
        ? endRes.snapshot
        : null;
    }
  } finally {
    await idleContext.close().catch(() => {});
  }

  params.signal?.throwIfAborted();

  // Pass 2: Cold-start active input pass
  let snapActiveStart: GameSnapshot | null = null;
  let snapActiveEnd: GameSnapshot | null = null;
  let activeDrained: DrainedTrajectory = { points: [], violations: [] };
  let inputDelivery: InputDeliveryBoundary | null = null;
  let activeInteractionError: string | undefined;

  if (bootOk && hookDetected && startOk) {
    const activeContext = await createHardenedSimContext({
      browser: params.browser,
      allowedOrigin: params.allowedOrigin,
      consoleErrors,
      seedLabel: `${seedLabel}:active`,
    });
    try {
      const page = await openObservedSimPage({
        context: activeContext,
        allowedOrigin: params.allowedOrigin,
        consoleErrors,
        pageErrors,
        seedLabel: `${seedLabel}:active`,
      });

      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page
        .waitForFunction(
          () => Boolean((window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__),
          undefined,
          { timeout: 5_000 },
        )
        .catch(() => {});
      await page.waitForTimeout(100);
      await page.evaluate(inPageInstallRecorder(params.gameplayMode));

      await triggerSimStart(page);
      await page.waitForTimeout(60);

      const startRes = await readSnapshotSafe(page);
      snapActiveStart = startRes.ok ? startRes.snapshot : null;

      await page.evaluate(IN_PAGE_ARM_INPUT_DELIVERY_FN);
      if (params.gameplayMode === "sandbox-pointer") {
        await performCanvasClickAndDrag(page);
        await page.waitForTimeout(activeKeyMs + activeTailMs);
      } else if (params.gameplayMode === "action") {
        await page.keyboard.down("Space");
        await page.keyboard.down("ArrowRight");
        try {
          await page.waitForTimeout(activeKeyMs + activeTailMs);
        } finally {
          await page.keyboard.up("ArrowRight").catch(() => {});
          await page.keyboard.up("Space").catch(() => {});
        }
      } else {
        await page.keyboard.down("Space");
        await page.keyboard.down("ArrowRight");
        await page.keyboard.down("KeyD");
        try {
          await page.waitForTimeout(activeKeyMs);
        } finally {
          await page.keyboard.up("KeyD").catch(() => {});
          await page.keyboard.up("ArrowRight").catch(() => {});
          await page.keyboard.up("Space").catch(() => {});
        }
        await performCanvasClickAndDrag(page);
        await page.waitForTimeout(activeTailMs);
      }

      inputDelivery = await page.evaluate<InputDeliveryBoundary | null>(
        IN_PAGE_READ_INPUT_DELIVERY_FN,
      );
      const drained = await drainSimTrajectory(page, params.gameplayMode);
      activeDrained = {
        points: drained.points,
        violations: [...activeDrained.violations, ...drained.violations],
      };

      const endRes = await readSnapshotSafe(page);
      snapActiveEnd = endRes.ok
        ? endRes.snapshot
        : null;
    } catch (err) {
      activeInteractionError = err instanceof Error ? err.message : String(err);
    } finally {
      await activeContext.close().catch(() => {});
    }
  }

  // Re-check bootOk in case active pass triggered page/console errors
  bootOk = bootOk && pageErrors.length === 0 && consoleErrors.length === 0;

  const expectedScene = params.sceneId ?? snapIdleStart?.sceneId;
  const scenarioErrors = [
    checkObservedScenario("Idle pass", params.seed, expectedScene, snapIdleStart, snapIdleEnd, idleDrained),
    checkObservedScenario("Active pass", params.seed, expectedScene, snapActiveStart, snapActiveEnd, activeDrained),
  ].filter((error): error is string => error !== undefined);
  startOk = startOk && snapActiveStart?.phase === "playing";

  let inputDiverged = false;
  let divergenceReason: string | undefined;
  if (!bootOk || !hookDetected || !startOk) {
    divergenceReason = !hookDetected
      ? "window.__PRESSMAKE__ hook not detected"
      : !startOk
        ? "Game did not transition to playing phase"
        : "Boot or runtime errors prevented active simulation";
  } else if (activeInteractionError) {
    divergenceReason = `Active pass interaction failed: ${activeInteractionError}`;
  } else if (scenarioErrors.length > 0) {
    divergenceReason = scenarioErrors.join("; ");
  } else {
    const diff = evaluateSameTickDifferential(
      idleDrained,
      activeDrained,
      snapIdleStart,
      snapActiveStart,
      inputDelivery,
      params.gameplayMode,
    );
    inputDiverged = diff.ok;
    if (!diff.ok) {
      divergenceReason = diff.reason;
    }
  }

  const finalSnap = snapActiveEnd ?? snapIdleEnd ?? snapActiveStart ?? snapIdleStart;
  const numericMetrics = extractNumericMetrics(scenarioErrors.length === 0 ? finalSnap : null);
  const score = typeof numericMetrics.score === "number" ? numericMetrics.score : null;
  const resolvedSceneId = finalSnap?.sceneId ?? expectedScene ?? "";

  return {
    seed: params.seed,
    sceneId: resolvedSceneId,
    bootOk,
    startOk,
    hookDetected,
    scenarioErrors,
    inputDiverged,
    ...(divergenceReason ? { divergenceReason } : {}),
    finalTick: finalSnap?.tick ?? 0,
    finalPhase: finalSnap?.phase ?? "unknown",
    idleFinalTick: snapIdleEnd?.tick ?? 0,
    idleFinalPhase: snapIdleEnd?.phase ?? "unknown",
    numericMetrics,
    score,
    pageErrors,
    consoleErrors,
    durationMs: Math.max(0, Date.now() - seedStartMs),
  };
}

/**
 * Multi-seed headless balance & interactive smoke simulation.
 * Starts ONE sealed artifact server and ONE sandboxed headless Chromium instance,
 * then runs isolated idle and active passes for each of 1–10 unique seeds (default `[1, 7, 42]`).
 */
export async function runMultiSeedSimulation(
  params: MultiSeedSimulationParams,
): Promise<MultiSeedSimulationReport> {
  const startMs = Date.now();
  const seeds = SimulationSeedsSchema.parse(params.seeds ?? [...DEFAULT_SEEDS]);
  const sceneId = params.sceneId?.trim();
  if (params.sceneId !== undefined && !sceneId) throw new Error("Simulation scene must be non-empty");
  const requiresWebGL = params.artifact.manifest.engineId !== "phaser-2d";
  const gameplayMode: GameplayVerificationMode = params.gameplayMode ?? "generic-interactive";
  const durationMsPerSeed = Math.max(
    200,
    Math.min(15_000, Math.round(params.durationMsPerSeed ?? DEFAULT_DURATION_MS_PER_SEED)),
  );

  params.signal?.throwIfAborted();
  await verifyBuiltArtifactOnDisk(params.artifact, params.signal);

  let server: SealedArtifactServer | null = null;
  let browser: Browser | null = null;
  const onAbort = () => {
    void browser?.close().catch(() => {});
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    params.signal?.throwIfAborted();

    let resolvedBin: { executablePath?: string; source: string };
    try {
      resolvedBin = await resolveChromiumBinary(params.executablePath);
    } catch (err) {
      throw new PlaytestInfraError(
        "PLAYTEST_BROWSER_MISSING",
        err instanceof Error ? err.message : String(err),
      );
    }

    server = await startSealedArtifactServer(params.artifact, params.signal ? { signal: params.signal } : undefined);
    const allowedOrigin = new URL(server.baseUrl).origin;

    try {
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
        args: [
          "--no-first-run",
          "--no-default-browser-check",
          "--no-pings",
          "--mute-audio",
          "--disable-extensions",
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
          ...chromiumRenderingArgs(requiresWebGL),
        ],
      });
    } catch (err) {
      throw new PlaytestInfraError(
        "PLAYTEST_INFRA_ERROR",
        `Failed to launch sandboxed Chromium for multi-seed simulation: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const perSeed: SeedSimulationResult[] = [];
    for (const seed of seeds) {
      params.signal?.throwIfAborted();
      const res = await runSingleSeed({
        browser,
        baseUrl: server.baseUrl,
        allowedOrigin,
        seed,
        ...(sceneId ? { sceneId } : {}),
        durationMsPerSeed,
        gameplayMode,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      perSeed.push(res);
    }

    const seedsRun = perSeed.length;
    const matchedScenarios = perSeed.filter(r => r.scenarioErrors.length === 0);
    const bootPassed = matchedScenarios.filter(r => r.bootOk).length;
    const startPassed = matchedScenarios.filter(r => r.startOk).length;
    const divergedCount = matchedScenarios.filter(r => r.inputDiverged).length;
    const bootPassRate = seedsRun > 0 ? roundMetric(bootPassed / seedsRun) : 0;
    const startPassRate = seedsRun > 0 ? roundMetric(startPassed / seedsRun) : 0;
    const inputDivergenceRate = seedsRun > 0 ? roundMetric(divergedCount / seedsRun) : 0;

    const scores = matchedScenarios
      .map((r) => r.score)
      .filter((s): s is number => typeof s === "number" && Number.isFinite(s));
    const meanScore =
      scores.length > 0
        ? roundMetric(scores.reduce((acc, s) => acc + s, 0) / scores.length)
        : null;
    const minScore = scores.length > 0 ? Math.min(...scores) : null;
    const maxScore = scores.length > 0 ? Math.max(...scores) : null;

    const meanTicks =
      matchedScenarios.length > 0
        ? roundMetric(matchedScenarios.reduce((acc, r) => acc + r.finalTick, 0) / matchedScenarios.length, 2)
        : 0;

    const ok =
      seedsRun > 0 &&
      bootPassed === seedsRun &&
      startPassed === seedsRun &&
      divergedCount === seedsRun &&
      perSeed.every((r) => r.pageErrors.length === 0 && r.consoleErrors.length === 0);

    const scoreSummary =
      meanScore !== null
        ? `, score=${minScore}..${maxScore} (mean ${meanScore})`
        : "";
    const unmatchedCount = seedsRun - matchedScenarios.length;
    const scenarioSummary = unmatchedCount > 0 ? `, scenario verification failed=${unmatchedCount}/${seedsRun}` : "";
    const summary = `Multi-seed simulation (${seedsRun} seeds, mode=${gameplayMode}): boot=${bootPassed}/${seedsRun}, start=${startPassed}/${seedsRun}, divergence=${divergedCount}/${seedsRun}, meanTicks=${meanTicks}${scoreSummary}${scenarioSummary}`;

    return {
      ok,
      seedsRun,
      bootPassRate,
      startPassRate,
      inputDivergenceRate,
      meanScore,
      minScore,
      maxScore,
      meanTicks,
      perSeed,
      summary,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
  }
}
