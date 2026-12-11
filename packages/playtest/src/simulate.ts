import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  GameSnapshotSchema,
  SimulationSeedsSchema,
  SimulationStrategySchema,
  type BuiltArtifact,
  type GameSnapshot,
  type MultiSeedSimulationReport,
  type SeedSimulationResult,
  type SimulationBalanceDiagnostics,
  type SimulationStrategy,
  type StrategySimulationResult,
} from "@pressmake/protocol";
import { verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import {
  IN_PAGE_ARM_INPUT_DELIVERY_FN,
  IN_PAGE_DRAIN_RECORDER_FN,
  inPageInstallRecorder,
  IN_PAGE_READ_INPUT_DELIVERY_FN,
  evaluateSameTickDifferential,
  GENERIC_IDLE_REPLAY_BUDGET_MS,
  parseDrainedTrajectory,
  recoverGenericControlCoverage,
  type DrainedTrajectory,
  type GameplayVerificationMode,
  type InputDeliveryBoundary,
} from "./core-assertions.js";
import { PlaytestInfraError, waitForRecordedTick } from "./runner.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

export interface MultiSeedSimulationParams {
  artifact: BuiltArtifact;
  seeds?: number[];
  sceneId?: string;
  durationMsPerSeed?: number;
  gameplayMode?: GameplayVerificationMode;
  strategies?: SimulationStrategy[];
  executablePath?: string;
  signal?: AbortSignal;
}

export type {
  MultiSeedSimulationReport,
  SeedSimulationResult,
  SimulationBalanceDiagnostics,
  SimulationStrategy,
  StrategySimulationResult,
} from "@pressmake/protocol";

const DEFAULT_SEEDS = [1, 7, 42] as const;
const DEFAULT_STRATEGIES: readonly SimulationStrategy[] = ["reference", "idle"];
const DEFAULT_DURATION_MS_PER_SEED = 650;
const SIM_VIEWPORT = { width: 1280, height: 720 } as const;
const CLOCK_METRIC_RE = /^(?:tick|elapsed|elapsedSec|elapsedMs|time|dt|frame|fps)$/i;
const VITALITY_METRICS = ["hull", "hp", "health", "lives", "shield", "integrity", "armor"] as const;
const PROGRESS_METRICS = [
  "score", "ringsPassed", "distance", "progress", "moves", "kills", "wave", "level", "collected", "clearedCount",
  ...VITALITY_METRICS,
] as const;
const IDLE_DEGRADATION_EVENT_RE = /(?:^|[^a-z0-9])(?:damage|damaged|hurt|hit|crash|crashed|collide|collision|fail|failed|died|death|lost|game_over|gameover|defeat)(?:$|[^a-z0-9])/i;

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

function eventsAdded(current: readonly string[], baseline: readonly string[]): boolean {
  if (current.length > baseline.length) return true;
  const counts = new Map<string, number>();
  for (const ev of baseline) counts.set(ev, (counts.get(ev) ?? 0) + 1);
  for (const ev of current) {
    const left = counts.get(ev) ?? 0;
    if (left <= 0) return true;
    counts.set(ev, left - 1);
  }
  return false;
}

function objectsDiverged(a: GameSnapshot["objects"], b: GameSnapshot["objects"]): boolean {
  if (a.length !== b.length) return true;
  const byId = new Map(b.map((obj) => [obj.objectId, obj]));
  for (const obj of a) {
    const prev = byId.get(obj.objectId);
    if (!prev) return true;
    if (obj.screenBounds && prev.screenBounds) {
      if (
        Math.abs(obj.screenBounds.x - prev.screenBounds.x) >= 1e-3 ||
        Math.abs(obj.screenBounds.y - prev.screenBounds.y) >= 1e-3 ||
        Math.abs(obj.screenBounds.w - prev.screenBounds.w) >= 1e-3 ||
        Math.abs(obj.screenBounds.h - prev.screenBounds.h) >= 1e-3
      ) {
        return true;
      }
    }
    if (obj.label !== prev.label || obj.kind !== prev.kind) return true;
  }
  return false;
}

function snapshotsShowFeedback(active: GameSnapshot, baseline: GameSnapshot): boolean {
  if (active.phase !== baseline.phase) return true;
  if (eventsAdded(active.recentEvents, baseline.recentEvents)) return true;
  const keys = new Set([...Object.keys(active.metrics), ...Object.keys(baseline.metrics)]);
  for (const k of keys) {
    if (CLOCK_METRIC_RE.test(k)) continue;
    const va = active.metrics[k];
    const vb = baseline.metrics[k];
    if (typeof va === "number" && typeof vb === "number") {
      if (Math.abs(va - vb) >= 1e-4) return true;
    } else if (va !== vb) {
      return true;
    }
  }
  return objectsDiverged(active.objects, baseline.objects);
}

/**
 * Earliest simulation tick at or after input delivery where gameplay state, events,
 * numeric metrics, or object transforms diverged from the idle baseline.
 */
export function computeFirstFeedbackTick(
  activePoints: ReadonlyArray<{ tick: number; snapshot: GameSnapshot }>,
  idlePoints: ReadonlyArray<{ tick: number; snapshot: GameSnapshot }>,
  startSnap: GameSnapshot | null,
  deliveryTick?: number,
  activeEnd?: GameSnapshot | null,
  idleEnd?: GameSnapshot | null,
): number | null {
  const minTick = deliveryTick ?? (startSnap ? startSnap.tick + 1 : 0);
  const idleByTick = new Map(idlePoints.map((pt) => [pt.tick, pt.snapshot]));
  for (const pt of activePoints) {
    const baseline = idleByTick.get(pt.tick) ?? startSnap;
    if (!baseline) continue;
    if (pt.tick < minTick && pt.snapshot.phase === baseline.phase) continue;
    if (snapshotsShowFeedback(pt.snapshot, baseline)) return pt.tick;
  }
  if (activeEnd) {
    const baseline = idleByTick.get(activeEnd.tick) ?? idleEnd ?? startSnap;
    if (baseline && (activeEnd.tick >= minTick || activeEnd.phase !== baseline.phase) && snapshotsShowFeedback(activeEnd, baseline)) {
      return activeEnd.tick;
    }
  }
  return null;
}

/** Returns true if doing nothing (`idle`) caused failure, vitality loss, or damage events. */
export function didIdleDegradeOrFail(
  idleStart: GameSnapshot | null,
  idleEnd: GameSnapshot | null,
  idlePoints: ReadonlyArray<{ tick: number; snapshot: GameSnapshot }> = [],
): boolean {
  if (idleEnd?.phase === "failed" || idlePoints.some((pt) => pt.snapshot.phase === "failed")) {
    return true;
  }
  if (idleStart) {
    const timeline = [...idlePoints.map((pt) => pt.snapshot), ...(idleEnd ? [idleEnd] : [])];
    for (const key of VITALITY_METRICS) {
      const startVal = idleStart.metrics[key];
      if (typeof startVal !== "number" || !Number.isFinite(startVal)) continue;
      for (const snap of timeline) {
        const cur = snap.metrics[key];
        if (typeof cur === "number" && Number.isFinite(cur) && cur < startVal - 1e-6) {
          return true;
        }
      }
    }
    const baseFailEvents = new Set(idleStart.recentEvents.filter((ev) => IDLE_DEGRADATION_EVENT_RE.test(ev)));
    for (const snap of timeline) {
      if (snap.recentEvents.some((ev) => IDLE_DEGRADATION_EVENT_RE.test(ev) && !baseFailEvents.has(ev))) {
        return true;
      }
    }
  }
  return false;
}

export interface StrategyOutcomeSummary {
  finalTick: number;
  finalPhase: string;
  score: number | null;
  numericMetrics: Record<string, number>;
}

/** Evaluates whether `candidate` achieved a meaningfully better gameplay outcome than `baseline`. */
export function doesStrategyOutperformBaseline(
  candidate: StrategyOutcomeSummary,
  baseline: StrategyOutcomeSummary,
): boolean {
  if (candidate.finalPhase === "failed" && baseline.finalPhase !== "failed") return false;
  if (candidate.finalPhase === "cleared" && baseline.finalPhase !== "cleared") return true;
  if (baseline.finalPhase === "failed" && candidate.finalPhase !== "failed") return true;
  if (candidate.finalPhase === "failed" && baseline.finalPhase === "failed") {
    if (candidate.score !== null && baseline.score !== null && Math.abs(candidate.score - baseline.score) > 1e-6) {
      return candidate.score > baseline.score;
    }
    return candidate.finalTick > baseline.finalTick + 2;
  }
  if (candidate.score !== null && baseline.score !== null) {
    if (candidate.score > baseline.score + 1e-6) return true;
    if (candidate.score < baseline.score - 1e-6) return false;
  } else if (candidate.score !== null && baseline.score === null && candidate.score > 0) {
    return true;
  }
  for (const key of PROGRESS_METRICS) {
    if (key === "score") continue;
    const ca = candidate.numericMetrics[key];
    const cb = baseline.numericMetrics[key];
    if (typeof ca === "number" && typeof cb === "number" && ca > cb + 1e-6) {
      return true;
    }
  }
  return false;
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

async function performWeakAction(
  page: Page,
  gameplayMode: GameplayVerificationMode,
  activeKeyMs: number,
  activeTailMs: number,
): Promise<void> {
  // Weak strategy waits noticeably longer before reacting and only performs minimal brief input without boost/combos.
  await page.waitForTimeout(Math.max(50, Math.round(activeKeyMs * 0.65)));
  if (gameplayMode === "sandbox-pointer") {
    const canvas = page.locator("canvas").first();
    const box =
      (await canvas.count().catch(() => 0)) > 0
        ? await canvas.boundingBox({ timeout: 2_500 }).catch(() => null)
        : null;
    const cx = box ? Math.round(box.x + box.width * 0.35) : Math.round(SIM_VIEWPORT.width * 0.35);
    const cy = box ? Math.round(box.y + box.height * 0.5) : Math.round(SIM_VIEWPORT.height * 0.5);
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(Math.max(60, activeTailMs));
    return;
  }
  const tapMs = Math.max(40, Math.round(activeKeyMs * 0.35));
  await page.keyboard.down("ArrowRight");
  try {
    await page.waitForTimeout(tapMs);
  } finally {
    await page.keyboard.up("ArrowRight").catch(() => {});
  }
  await page.waitForTimeout(Math.max(60, activeTailMs));
}

interface SimulationPageParams {
  browser: Browser;
  url: string;
  allowedOrigin: string;
  seedLabel: string;
  gameplayMode: GameplayVerificationMode;
  expectedSeed: number;
  expectedScene: string | undefined;
  consoleErrors: string[];
  pageErrors: string[];
  signal?: AbortSignal;
}

async function collectSimulationIdleCoverage(
  params: SimulationPageParams,
  targetTick: number,
): Promise<{ start: GameSnapshot; control: DrainedTrajectory } | null> {
  const budget = AbortSignal.timeout(GENERIC_IDLE_REPLAY_BUDGET_MS);
  const signal = params.signal ? AbortSignal.any([params.signal, budget]) : budget;
  const seedLabel = `${params.seedLabel}:idle-coverage`;
  const context = await createHardenedSimContext({
    browser: params.browser, allowedOrigin: params.allowedOrigin, consoleErrors: params.consoleErrors, seedLabel,
  });
  const onAbort = () => { void context.close().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const page = await openObservedSimPage({
      context, allowedOrigin: params.allowedOrigin, consoleErrors: params.consoleErrors, pageErrors: params.pageErrors, seedLabel,
    });
    await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: GENERIC_IDLE_REPLAY_BUDGET_MS });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__),
      undefined,
      { timeout: GENERIC_IDLE_REPLAY_BUDGET_MS },
    );
    await page.evaluate(inPageInstallRecorder(params.gameplayMode));
    await triggerSimStart(page);
    const first = await readSnapshotSafe(page);
    if (!first.ok) return null;
    await waitForRecordedTick(page, targetTick, GENERIC_IDLE_REPLAY_BUDGET_MS);
    const control = await drainSimTrajectory(page, params.gameplayMode);
    const last = await readSnapshotSafe(page);
    if (!last.ok || checkObservedScenario("Independent idle pass", params.expectedSeed, params.expectedScene,
      first.snapshot, last.snapshot, control)) return null;
    return { start: first.snapshot, control };
  } catch (err) {
    if (params.signal?.aborted) throw err;
    return null;
  } finally {
    signal.removeEventListener("abort", onAbort);
    await context.close().catch(() => {});
  }
}

async function runActiveStrategyPass(params: SimulationPageParams & {
  strategy: "reference" | "weak";
  activeKeyMs: number;
  activeTailMs: number;
  idleDrained: DrainedTrajectory;
  snapIdleStart: GameSnapshot | null;
  snapIdleEnd: GameSnapshot | null;
}): Promise<{
  start: GameSnapshot | null;
  end: GameSnapshot | null;
  drained: DrainedTrajectory;
  delivery: InputDeliveryBoundary | null;
  interactionError: string | undefined;
  comparison: { ok: boolean; reason?: string } | undefined;
  recoveredIdle: DrainedTrajectory | undefined;
  result: StrategySimulationResult;
}> {
  const passStartMs = Date.now();
  let start: GameSnapshot | null = null;
  let end: GameSnapshot | null = null;
  let drained: DrainedTrajectory = { points: [], violations: [] };
  let delivery: InputDeliveryBoundary | null = null;
  let interactionError: string | undefined;

  const ctx = await createHardenedSimContext({
    browser: params.browser,
    allowedOrigin: params.allowedOrigin,
    consoleErrors: params.consoleErrors,
    seedLabel: `${params.seedLabel}:${params.strategy}`,
  });
  try {
    const page = await openObservedSimPage({
      context: ctx,
      allowedOrigin: params.allowedOrigin,
      consoleErrors: params.consoleErrors,
      pageErrors: params.pageErrors,
      seedLabel: `${params.seedLabel}:${params.strategy}`,
    });

    await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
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
    start = startRes.ok ? startRes.snapshot : null;

    await page.evaluate(IN_PAGE_ARM_INPUT_DELIVERY_FN);
    if (params.strategy === "weak") {
      await performWeakAction(page, params.gameplayMode, params.activeKeyMs, params.activeTailMs);
    } else if (params.gameplayMode === "sandbox-pointer") {
      await performCanvasClickAndDrag(page);
      await page.waitForTimeout(params.activeKeyMs + params.activeTailMs);
    } else if (params.gameplayMode === "action") {
      await page.keyboard.down("Space");
      await page.keyboard.down("ArrowRight");
      try {
        await page.waitForTimeout(params.activeKeyMs + params.activeTailMs);
      } finally {
        await page.keyboard.up("ArrowRight").catch(() => {});
        await page.keyboard.up("Space").catch(() => {});
      }
    } else {
      await page.keyboard.down("Space");
      await page.keyboard.down("ArrowRight");
      await page.keyboard.down("KeyD");
      try {
        await page.waitForTimeout(params.activeKeyMs);
      } finally {
        await page.keyboard.up("KeyD").catch(() => {});
        await page.keyboard.up("ArrowRight").catch(() => {});
        await page.keyboard.up("Space").catch(() => {});
      }
      await performCanvasClickAndDrag(page);
      await page.waitForTimeout(params.activeTailMs);
    }

    delivery = await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN);
    const rawDrained = await drainSimTrajectory(page, params.gameplayMode);
    drained = {
      points: rawDrained.points,
      violations: [...drained.violations, ...rawDrained.violations],
    };

    const endRes = await readSnapshotSafe(page);
    end = endRes.ok ? endRes.snapshot : null;
  } catch (err) {
    interactionError = err instanceof Error ? err.message : String(err);
  } finally {
    await ctx.close().catch(() => {});
  }

  const scenarioError = checkObservedScenario(
    params.strategy === "reference" ? "Active pass" : "Weak pass",
    params.expectedSeed,
    params.expectedScene,
    start,
    end,
    drained,
  );
  const scenarioErrors = scenarioError ? [scenarioError] : [];
  let comparison: { ok: boolean; reason?: string; recoveredControl?: DrainedTrajectory } | undefined;
  if (!interactionError && scenarioErrors.length === 0 && start?.phase === "playing") {
    const diff = evaluateSameTickDifferential(
      params.idleDrained,
      drained,
      params.snapIdleStart,
      start,
      delivery,
      params.gameplayMode,
    );
    comparison = await recoverGenericControlCoverage(
      diff, params.gameplayMode, params.idleDrained, drained, params.snapIdleStart, start, delivery,
      targetTick => collectSimulationIdleCoverage(params, targetTick),
    );
  }
  const recoveredIdle = comparison?.recoveredControl;
  const metrics = extractNumericMetrics(scenarioErrors.length === 0 ? end ?? start : null);
  const score = typeof metrics.score === "number" ? metrics.score : null;
  const firstFeedbackTick = computeFirstFeedbackTick(
    drained.points,
    (recoveredIdle ?? params.idleDrained).points,
    start,
    delivery?.tick,
    end,
    params.snapIdleEnd,
  );

  return {
    start,
    end,
    drained,
    delivery,
    interactionError,
    comparison,
    recoveredIdle,
    result: {
      strategy: params.strategy,
      finalTick: end?.tick ?? start?.tick ?? 0,
      finalPhase: end?.phase ?? start?.phase ?? "unknown",
      score,
      numericMetrics: metrics,
      firstFeedbackTick,
      inputDiverged: comparison?.ok ?? false,
      scenarioErrors,
      durationMs: Math.max(0, Date.now() - passStartMs),
    },
  };
}

async function runSingleSeed(params: {
  browser: Browser;
  baseUrl: string;
  allowedOrigin: string;
  seed: number;
  sceneId?: string;
  durationMsPerSeed: number;
  gameplayMode: GameplayVerificationMode;
  strategies: readonly SimulationStrategy[];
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

  const expectedScene = params.sceneId ?? snapIdleStart?.sceneId;
  const idleScenarioError = checkObservedScenario(
    "Idle pass",
    params.seed,
    expectedScene,
    snapIdleStart,
    snapIdleEnd,
    idleDrained,
  );
  const idleMetrics = extractNumericMetrics(!idleScenarioError ? snapIdleEnd ?? snapIdleStart : null);
  const idleSummary: StrategySimulationResult = {
    strategy: "idle",
    finalTick: snapIdleEnd?.tick ?? snapIdleStart?.tick ?? 0,
    finalPhase: snapIdleEnd?.phase ?? snapIdleStart?.phase ?? "unknown",
    score: typeof idleMetrics.score === "number" ? idleMetrics.score : null,
    numericMetrics: idleMetrics,
    firstFeedbackTick: null,
    inputDiverged: false,
    scenarioErrors: idleScenarioError ? [idleScenarioError] : [],
    durationMs: Math.max(0, Date.now() - seedStartMs),
  };

  const wantReference = params.strategies.includes("reference");
  const wantWeak = params.strategies.includes("weak");

  // Cold-start the requested active strategies against the same idle baseline.
  let snapActiveStart: GameSnapshot | null = null;
  let snapActiveEnd: GameSnapshot | null = null;
  let activeDrained: DrainedTrajectory = { points: [], violations: [] };
  let inputDelivery: InputDeliveryBoundary | null = null;
  let activeInteractionError: string | undefined;
  let activeComparison: { ok: boolean; reason?: string } | undefined;
  let referenceResult: StrategySimulationResult | undefined;
  let weakResult: StrategySimulationResult | undefined;

  if (bootOk && hookDetected && startOk && wantReference) {
    const refPass = await runActiveStrategyPass({
      browser: params.browser,
      url,
      allowedOrigin: params.allowedOrigin,
      seedLabel,
      strategy: "reference",
      gameplayMode: params.gameplayMode,
      activeKeyMs,
      activeTailMs,
      expectedSeed: params.seed,
      expectedScene,
      idleDrained,
      snapIdleStart,
      snapIdleEnd,
      consoleErrors,
      pageErrors,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    snapActiveStart = refPass.start;
    snapActiveEnd = refPass.end;
    activeDrained = refPass.drained;
    inputDelivery = refPass.delivery;
    activeInteractionError = refPass.interactionError;
    activeComparison = refPass.comparison;
    idleDrained = refPass.recoveredIdle ?? idleDrained;
    referenceResult = refPass.result;
  }

  if (bootOk && hookDetected && startOk && wantWeak) {
    params.signal?.throwIfAborted();
    const weakPass = await runActiveStrategyPass({
      browser: params.browser,
      url,
      allowedOrigin: params.allowedOrigin,
      seedLabel,
      strategy: "weak",
      gameplayMode: params.gameplayMode,
      activeKeyMs,
      activeTailMs,
      expectedSeed: params.seed,
      expectedScene,
      idleDrained,
      snapIdleStart,
      snapIdleEnd,
      consoleErrors,
      pageErrors,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    weakResult = weakPass.result;
    if (!wantReference) {
      snapActiveStart = weakPass.start;
      snapActiveEnd = weakPass.end;
      activeDrained = weakPass.drained;
      inputDelivery = weakPass.delivery;
      activeInteractionError = weakPass.interactionError;
      activeComparison = weakPass.comparison;
      idleDrained = weakPass.recoveredIdle ?? idleDrained;
    }
  }

  // Re-check bootOk in case active passes triggered page/console errors
  bootOk = bootOk && pageErrors.length === 0 && consoleErrors.length === 0;

  const scenarioErrors = [
    idleScenarioError,
    ...(referenceResult ? referenceResult.scenarioErrors : []),
    ...(weakResult ? weakResult.scenarioErrors : []),
  ].filter((error): error is string => error !== undefined);
  const primaryRunActive = wantReference || wantWeak;
  startOk = startOk && (!primaryRunActive || snapActiveStart?.phase === "playing");

  let inputDiverged = false;
  let divergenceReason: string | undefined;
  if (!bootOk || !hookDetected || !startOk) {
    divergenceReason = !hookDetected
      ? "window.__PRESSMAKE__ hook not detected"
      : !startOk
        ? "Game did not transition to playing phase"
        : "Boot or runtime errors prevented active simulation";
  } else if (!primaryRunActive) {
    inputDiverged = false;
  } else if (activeInteractionError) {
    divergenceReason = `Active pass interaction failed: ${activeInteractionError}`;
  } else if (scenarioErrors.length > 0) {
    divergenceReason = scenarioErrors.join("; ");
  } else {
    inputDiverged = activeComparison?.ok ?? false;
    if (!inputDiverged) divergenceReason = activeComparison?.reason;
  }

  const finalSnap = snapActiveEnd ?? snapIdleEnd ?? snapActiveStart ?? snapIdleStart;
  const numericMetrics = extractNumericMetrics(scenarioErrors.length === 0 ? finalSnap : null);
  const score = typeof numericMetrics.score === "number" ? numericMetrics.score : null;
  const resolvedSceneId = finalSnap?.sceneId ?? expectedScene ?? "";
  const firstFeedbackTick = primaryRunActive
    ? computeFirstFeedbackTick(activeDrained.points, idleDrained.points, snapActiveStart, inputDelivery?.tick, snapActiveEnd, snapIdleEnd)
    : null;
  const idleDegradedOrFailed = didIdleDegradeOrFail(snapIdleStart, snapIdleEnd, idleDrained.points);
  const referenceOutperformsIdle = referenceResult !== undefined &&
    doesStrategyOutperformBaseline(referenceResult, idleSummary);
  const strategies: Partial<Record<SimulationStrategy, StrategySimulationResult>> = {
    ...(params.strategies.includes("idle") ? { idle: idleSummary } : {}),
    ...(referenceResult ? { reference: referenceResult } : {}),
    ...(weakResult ? { weak: weakResult } : {}),
  };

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
    firstFeedbackTick,
    idleDegradedOrFailed,
    referenceOutperformsIdle,
    strategies,
  };
}

export function evaluateMultiStrategyBalance(params: {
  strategiesEvaluated: readonly SimulationStrategy[];
  perSeed: readonly SeedSimulationResult[];
}): SimulationBalanceDiagnostics {
  const feedbackTicks = params.perSeed
    .map((s) => s.firstFeedbackTick)
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  const firstFeedbackTick = feedbackTicks.length > 0 ? Math.min(...feedbackTicks) : null;
  const idleDegradedOrFailed = params.perSeed.some((s) => s.idleDegradedOrFailed === true);
  const validSeeds = params.perSeed.filter((s) => s.scenarioErrors.length === 0 && s.startOk);
  const referenceOutperformsIdle = validSeeds.length > 0 && validSeeds.every((s) => s.referenceOutperformsIdle === true);

  const hasWeak = params.strategiesEvaluated.includes("weak");
  let weakBelowReference: boolean | undefined;
  let weakOutperformsIdle: boolean | undefined;
  if (hasWeak && validSeeds.length > 0) {
    const pairsWithReference = validSeeds.filter((s) => s.strategies?.weak && s.strategies?.reference);
    if (pairsWithReference.length > 0) {
      weakBelowReference = pairsWithReference.every((s) => doesStrategyOutperformBaseline(s.strategies!.reference!, s.strategies!.weak!));
    }
    const pairsWithIdle = validSeeds.filter((s) => s.strategies?.weak && s.strategies?.idle);
    if (pairsWithIdle.length > 0) {
      weakOutperformsIdle = pairsWithIdle.every((s) => doesStrategyOutperformBaseline(s.strategies!.weak!, s.strategies!.idle!));
    }
  }
  return {
    firstFeedbackTick,
    idleDegradedOrFailed,
    referenceOutperformsIdle,
    ...(weakBelowReference !== undefined ? { weakBelowReference } : {}),
    ...(weakOutperformsIdle !== undefined ? { weakOutperformsIdle } : {}),
    strategiesEvaluated: [...params.strategiesEvaluated],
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
  const strategies = params.strategies
    ? SimulationStrategySchema.array().min(1).max(3).refine((list) => new Set(list).size === list.length, "Simulation strategies must be unique").parse(params.strategies)
    : [...DEFAULT_STRATEGIES];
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
          ...chromiumPlatformArgs(),
          ...chromiumRenderingArgs(requiresWebGL),
        ],
      });
    } catch (err) {
      throw new PlaytestInfraError(
        "PLAYTEST_INFRA_ERROR",
        `Failed to launch sandboxed Chromium for multi-seed simulation: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    params.signal?.throwIfAborted();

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
        strategies,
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
      (strategies.every(strategy => strategy === "idle") || divergedCount === seedsRun) &&
      perSeed.every((r) => r.pageErrors.length === 0 && r.consoleErrors.length === 0);

    const balance = evaluateMultiStrategyBalance({ strategiesEvaluated: strategies, perSeed });
    const scoreSummary =
      meanScore !== null
        ? `, score=${minScore}..${maxScore} (mean ${meanScore})`
        : "";
    const unmatchedCount = seedsRun - matchedScenarios.length;
    const scenarioSummary = unmatchedCount > 0 ? `, scenario verification failed=${unmatchedCount}/${seedsRun}` : "";
    const balanceSummary = `, firstFeedbackTick=${balance.firstFeedbackTick ?? "none"}, idleDegraded=${balance.idleDegradedOrFailed}, refBeatsIdle=${balance.referenceOutperformsIdle}`;
    const summary = `Multi-seed simulation (${seedsRun} seeds, mode=${gameplayMode}, strategies=${strategies.join("+")}): boot=${bootPassed}/${seedsRun}, start=${startPassed}/${seedsRun}, divergence=${divergedCount}/${seedsRun}, meanTicks=${meanTicks}${scoreSummary}${balanceSummary}${scenarioSummary}`;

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
      firstFeedbackTick: balance.firstFeedbackTick,
      idleDegradedOrFailed: balance.idleDegradedOrFailed,
      referenceOutperformsIdle: balance.referenceOutperformsIdle,
      balance,
    };
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
  }
}
