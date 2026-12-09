import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import {
  GameSnapshotSchema,
  type AssertionResult,
  type GameSnapshot,
  type InputTraceStep,
  type TerminalOutcomeProbeSpec,
  type TerminalOutcomeRunEvidence,
  type TerminalPlaytest,
  type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { replayExperience } from "./experience-replay.js";
import { formatStoredEvidencePath } from "./core-assertions.js";

export interface InspectedOutcomeDialog {
  readonly visibleOutcomeDialogCount: number;
  readonly outcomeOwner: "shell" | "custom" | "unknown";
  readonly visibleErrorOverlay: boolean;
  readonly restartButton: {
    readonly found: boolean;
    readonly clickable: boolean;
    readonly x: number;
    readonly y: number;
    readonly selectorHint: string;
    readonly reason?: string;
  };
  readonly dialogTags: readonly string[];
}

/**
 * Inspects visible top-level outcome dialogs and the real restart button inside the single visible dialog.
 * Counts top-level visible outcome roots (ignoring descendants nested inside an already counted root) so
 * shell `.pm-orig-outcome` + a separate visible custom finish modal counts as 2 (duplicate UI rejection).
 */
export const IN_PAGE_INSPECT_OUTCOME_UI_FN = `(() => {
  const isVis = (el) => {
    if (!el || el.hidden) return false;
    let cur = el;
    while (cur && cur !== document.documentElement) {
      if (cur.hidden || cur.getAttribute?.("aria-hidden") === "true") return false;
      const st = window.getComputedStyle?.(cur);
      if (st && (st.display === "none" || st.visibility === "hidden" || Number.parseFloat(st.opacity || "1") <= 0.05)) {
        return false;
      }
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect?.();
    if (!r || r.width < 32 || r.height < 32) return false;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 720;
    return r.right > 4 && r.left < vw - 4 && r.bottom > 4 && r.top < vh - 4;
  };

  const errorEls = Array.from(document.querySelectorAll('[data-pm-error="true"], [data-pm-shell-error="true"], .pm-orig-error'));
  const visibleErrorOverlay = errorEls.some((el) => isVis(el));

  const selector = [
    '[data-pm-outcome="true"]',
    '[data-pm-outcome-owner]',
    '.pm-orig-outcome',
    'dialog[open]',
    '[role="dialog"]',
    '[aria-modal="true"]',
    '#end',
    '#result',
    '.outcome-modal',
    '.result-modal',
    '.victory-modal',
    '.game-over-modal',
  ].join(', ');

  const rawMatches = Array.from(document.querySelectorAll(selector)).filter((el) => {
    if (!isVis(el)) return false;
    if (el.matches?.('[data-pm-menu="true"], .pm-orig-menu, #menu, [data-pm-error="true"], .pm-orig-error')) return false;
    // Skip hidden/unrelated menu containers that reuse role=dialog before terminal phase.
    if (el.querySelector?.('#btn-start, [data-pressmake-start="true"]') && !el.matches?.('[data-pm-outcome="true"], [data-pm-outcome-owner], .pm-orig-outcome')) {
      return false;
    }
    return true;
  });

  // Deduplicate nested descendants inside an already matched visible dialog root.
  const topRoots = rawMatches.filter((el) => !rawMatches.some((other) => other !== el && other.contains(el)));

  let outcomeOwner = "unknown";
  if (topRoots.length === 1) {
    const ownerAttr = topRoots[0].getAttribute?.("data-pm-outcome-owner");
    if (ownerAttr === "shell" || ownerAttr === "custom") {
      outcomeOwner = ownerAttr;
    } else if (topRoots[0].classList?.contains("pm-orig-outcome")) {
      outcomeOwner = "shell";
    } else {
      outcomeOwner = "custom";
    }
  }

  let restartButton = { found: false, clickable: false, x: 0, y: 0, selectorHint: "", reason: "no single outcome dialog" };
  if (topRoots.length === 1) {
    const dialogRoot = topRoots[0];
    const preferredSelectors = [
      '#btn-restart',
      '[data-pm-control="restart"]',
      '[data-pressmake-restart]',
      '[data-pm-action="restart"]',
    ];
    let btn = null;
    for (const sel of preferredSelectors) {
      const candidate = dialogRoot.querySelector(sel);
      if (candidate && isVis(candidate)) {
        btn = candidate;
        break;
      }
    }
    if (!btn) {
      const buttons = Array.from(dialogRoot.querySelectorAll('button, [role="button"]')).filter((el) => isVis(el));
      btn =
        buttons.find((el) => /restart|replay|again|retry|重开|再来|重新开始|再玩/i.test((el.textContent || "") + " " + (el.id || ""))) ||
          null;
    }
    if (!btn) {
      restartButton = { found: false, clickable: false, x: 0, y: 0, selectorHint: "", reason: "no visible restart button inside outcome dialog" };
    } else {
      const disabled = Boolean(btn.disabled || btn.getAttribute?.("aria-disabled") === "true");
      const r = btn.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : btn;
      const unobstructed = Boolean(hit && (hit === btn || btn.contains(hit)));
      const selectorHint = btn.id ? "#" + btn.id : (btn.getAttribute?.("data-pm-control") ? '[data-pm-control="' + btn.getAttribute("data-pm-control") + '"]' : "dialog button");
      restartButton = {
        found: true,
        clickable: !disabled && unobstructed && r.width >= 20 && r.height >= 20,
        x,
        y,
        selectorHint,
        ...(!unobstructed ? { reason: "restart button obstructed at (" + x + "," + y + ")" } : disabled ? { reason: "restart button disabled" } : {}),
      };
    }
  }

  return {
    visibleOutcomeDialogCount: topRoots.length,
    outcomeOwner,
    visibleErrorOverlay,
    restartButton,
    dialogTags: topRoots.map((el) => (el.id ? "#" + el.id : el.className ? "." + String(el.className).trim().split(/\\s+/).slice(0, 2).join(".") : el.tagName.toLowerCase())),
  };
})()`;

export interface TerminalProbeHostHooks {
  readonly openIsolatedPage: (viewport: ViewportPreset) => Promise<{
    readonly context: BrowserContext;
    readonly page: Page;
    readonly consoleErrors: string[];
    readonly waivedConsoleErrors: string[];
    readonly pageErrors: string[];
    readonly close: () => Promise<void>;
  }>;
  readonly triggerRealStart: (context: BrowserContext, page: Page, vp: ViewportPreset, trace: InputTraceStep[]) => Promise<void>;
  readonly tapPoint: (context: BrowserContext, page: Page, x: number, y: number) => Promise<void>;
  readonly waitForBootReady: (page: Page, timeoutMs: number) => Promise<void>;
}

async function readSnapshotSafe(page: Page): Promise<GameSnapshot | null> {
  try {
    const raw = await page.evaluate(() => {
      const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } }).__PRESSMAKE__;
      return hook?.getSnapshot ? hook.getSnapshot() : null;
    });
    if (!raw) return null;
    const parsed = GameSnapshotSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function inspectOutcomeUi(page: Page): Promise<InspectedOutcomeDialog> {
  try {
    const raw = await page.evaluate(IN_PAGE_INSPECT_OUTCOME_UI_FN);
    if (raw && typeof raw === "object") {
      return raw as InspectedOutcomeDialog;
    }
  } catch {
    // Fall through to empty result
  }
  return {
    visibleOutcomeDialogCount: 0,
    outcomeOwner: "unknown",
    visibleErrorOverlay: false,
    restartButton: { found: false, clickable: false, x: 0, y: 0, selectorHint: "", reason: "DOM inspection failed" },
    dialogTags: [],
  };
}

interface TerminalProbeParams {
  readonly viewport: ViewportPreset;
  readonly spec: TerminalOutcomeProbeSpec;
  readonly url: string;
  readonly seed: number;
  readonly startSceneId: string;
  readonly bootTimeoutMs: number;
  readonly framesDir: string;
  readonly evidenceBaseDir?: string;
  readonly frames: string[];
  readonly trace: InputTraceStep[];
  readonly parentConsoleErrors: string[];
  readonly parentWaivedConsoleErrors: string[];
  readonly parentPageErrors: string[];
  readonly hosts: TerminalProbeHostHooks;
  readonly signal?: AbortSignal;
}

async function prepareTerminalRun(
  session: Awaited<ReturnType<TerminalProbeHostHooks["openIsolatedPage"]>>,
  params: TerminalProbeParams,
  trace: InputTraceStep[],
): Promise<GameSnapshot> {
  const { viewport, spec, seed, startSceneId, bootTimeoutMs } = params;
  const { page, context } = session;
  params.signal?.throwIfAborted();
  await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: bootTimeoutMs });
  await params.hosts.waitForBootReady(page, bootTimeoutMs);
  if ((await readSnapshotSafe(page))?.phase !== "menu") {
    throw new Error("Terminal probe requires a menu state before sending real Start input");
  }
  await params.hosts.triggerRealStart(context, page, viewport, trace);
  await page.waitForFunction(
    () => {
      const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => { phase?: string } | null } }).__PRESSMAKE__;
      return hook?.getSnapshot?.()?.phase === "playing";
    },
    undefined,
    { timeout: 2500, polling: 40 },
  );
  const playing = await readSnapshotSafe(page);
  if (!playing || playing.phase !== "playing" || playing.seed !== seed || playing.sceneId !== startSceneId) {
    throw new Error("Terminal probe could not start the requested seed and scene");
  }
  let baseline: GameSnapshot | null = playing;
  if (spec.setup) {
    const prepared = await page.evaluate(async ({ hookId, params: hookParams }) => {
      const win = window as unknown as {
        __PRESSMAKE__?: {
          prepareTerminalScenario?: (id: string, p?: Record<string, unknown>) => unknown;
          getSnapshot?: () => unknown;
        };
        __PRESSMAKE_TERMINAL_SCENARIOS__?: Record<string, (p?: Record<string, unknown>) => unknown>;
      };
      let result: unknown;
      if (typeof win.__PRESSMAKE__?.prepareTerminalScenario === "function") {
        result = await win.__PRESSMAKE__.prepareTerminalScenario(hookId, hookParams);
      } else {
        const fn = win.__PRESSMAKE_TERMINAL_SCENARIOS__?.[hookId];
        if (typeof fn !== "function") return { invoked: false };
        result = await fn(hookParams);
      }
      // Read the origin tick in the same browser turn as setup. A separate
      // CDP call can land several frames later under SwiftShader.
      return { invoked: result !== false, snapshot: win.__PRESSMAKE__?.getSnapshot?.() };
    }, spec.setup);
    if (!prepared.invoked) throw new Error(`Missing or failed terminal setup hook "${spec.setup.hookId}"`);
    const parsed = GameSnapshotSchema.safeParse(prepared.snapshot);
    baseline = parsed.success ? parsed.data : null;
  }
  const ui = await inspectOutcomeUi(page);
  if (ui.visibleOutcomeDialogCount > 0 && baseline?.phase === "playing") {
    throw new Error("Terminal outcome UI appeared without real gameplay input");
  }
  if (!baseline || baseline.phase !== "playing" || baseline.seed !== seed ||
    baseline.sceneId !== startSceneId || baseline.tick < playing.tick ||
    ui.visibleOutcomeDialogCount > 0 || ui.visibleErrorOverlay) {
    throw new Error("Terminal setup must leave the same simulation playing before input and without an outcome dialog");
  }
  return baseline;
}

async function verifyIdleControl(
  params: TerminalProbeParams,
  elapsedTicks: number,
): Promise<number> {
  const control = await params.hosts.openIsolatedPage(params.viewport);
  try {
    const baseline = await prepareTerminalRun(control, params, []);
    const originTick = params.spec.setup ? baseline.tick : 0;
    let current = baseline;
    const deadline = Date.now() + params.bootTimeoutMs;
    do {
      params.signal?.throwIfAborted();
      if (current.phase !== "playing" || current.seed !== params.seed || current.sceneId !== params.startSceneId) {
        throw new Error("Terminal outcome or scene change occurred without real gameplay input");
      }
      if (params.spec.metric && current.metrics[params.spec.metric.name] === params.spec.metric.equals) {
        throw new Error("Terminal gameplay metric also changed without input");
      }
      if (current.tick >= originTick + elapsedTicks) {
        const ui = await inspectOutcomeUi(control.page);
        const atComparison = await readSnapshotSafe(control.page);
        if (atComparison?.phase !== "playing" || ui.visibleOutcomeDialogCount || ui.visibleErrorOverlay) {
          throw new Error("Terminal UI appeared without real gameplay input");
        }
        return current.tick - originTick;
      }
      await control.page.waitForTimeout(25);
      const next = await readSnapshotSafe(control.page);
      if (!next || next.tick < current.tick) throw new Error("Idle terminal control lost simulation state");
      current = next;
    } while (Date.now() < deadline);
    throw new Error("Idle terminal control could not advance to the active run’s transition tick");
  } finally {
    await control.close();
    params.parentConsoleErrors.push(...control.consoleErrors);
    params.parentWaivedConsoleErrors.push(...control.waivedConsoleErrors);
    params.parentPageErrors.push(...control.pageErrors);
    if (!params.signal?.aborted && (control.consoleErrors.length || control.pageErrors.length)) {
      throw new Error("Runtime errors in idle terminal control");
    }
  }
}

async function runSingleTerminalOutcomeProbe(params: TerminalProbeParams): Promise<TerminalOutcomeRunEvidence> {
  const { viewport, spec, seed, startSceneId } = params;
  const session = await params.hosts.openIsolatedPage(viewport);
  const { context, page, consoleErrors, waivedConsoleErrors, pageErrors } = session;

  const beforeFile = path.join(params.framesDir, `06-${viewport.id}-terminal-${spec.outcome}-before.png`);
  const outcomeFile = path.join(params.framesDir, `06-${viewport.id}-terminal-${spec.outcome}-outcome.png`);
  const restartFile = path.join(params.framesDir, `06-${viewport.id}-terminal-${spec.outcome}-restart.png`);

  let beforeScreenshotPath: string | undefined;
  let beforeScreenshotSha256Hex: string | undefined;
  let outcomeScreenshotPath: string | undefined;
  let outcomeScreenshotSha256Hex: string | undefined;
  let postRestartScreenshotPath: string | undefined;
  let postRestartScreenshotSha256Hex: string | undefined;
  let baselineTick = 0;
  let idleComparedTicks: number | undefined;
  let transitionTick = 0;
  let reachedPhase: "cleared" | "failed" = spec.outcome;
  let visibleOutcomeDialogCount = 0;
  let outcomeOwner: "shell" | "custom" | "unknown" = "unknown";
  let outcomeRestartClickable = false;
  let restartedCleanly = false;
  let postRestartSeed: number | undefined;
  let postRestartTickAfterReset: number | undefined;
  let postRestartAdvancedTick: number | undefined;
  let setupHookUsed: string | undefined;
  let observableDetail: string | undefined;
  let failureReason: string | undefined;

  try {
    const baseline = await prepareTerminalRun(session, params, params.trace);
    baselineTick = baseline.tick;
    setupHookUsed = spec.setup?.hookId;
    const beforePng = await page.screenshot({ path: beforeFile, scale: "css" });
    beforeScreenshotPath = formatStoredEvidencePath(beforeFile, params.evidenceBaseDir);
    beforeScreenshotSha256Hex = sha256Hex(beforePng);
    params.frames.push(beforeFile);

    // Dispatch real bounded keyboard (desktop) / CDP touch (mobile) inputs
    if (!failureReason) {
      const cdp = await context.newCDPSession(page);
      try {
        const firstInput = params.trace.length;
        observableDetail = await replayExperience(
          {
            action: spec.action,
            expected: spec.expected,
            ...(spec.metric ? { metric: spec.metric } : {}),
            ...(spec.settleMs !== undefined ? { settleMs: spec.settleMs } : {}),
            desktop: spec.desktop,
            mobile: spec.mobile,
            ...(spec["mobile-landscape"] ? { "mobile-landscape": spec["mobile-landscape"] } : {}),
          },
          viewport,
          {
            send: (method, args) => cdp.send(method, args),
            evaluate: (script) => page.evaluate(script),
            readSnapshot: () => readSnapshotSafe(page),
            pause: (ms) => {
              params.signal?.throwIfAborted();
              return page.waitForTimeout(ms);
            },
          },
          params.trace,
        );
        if (!params.trace.slice(firstInput).some((step) =>
          step.action === "key_down" || step.action === "pointer_tap" || step.action === "pointer_drag"
        )) {
          throw new Error("Terminal probe did not deliver any gameplay input");
        }
      } catch (err) {
        if (params.signal?.aborted) throw err;
        failureReason = `Terminal real input replay failed: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        await cdp.detach().catch(() => {});
      }
    }

    // Wait briefly for simulation to settle into target terminal outcome
    let endSnap = await readSnapshotSafe(page);
    if (!failureReason && endSnap && endSnap.phase === "playing") {
      const deadline = Date.now() + Math.max(500, spec.settleMs ?? 600);
      while (Date.now() < deadline && endSnap && endSnap.phase === "playing") {
        await page.waitForTimeout(40);
        endSnap = await readSnapshotSafe(page);
      }
    }

    // Capture outcome screenshot even on failure for visual diagnosis
    try {
      const outcomePng = await page.screenshot({ path: outcomeFile, scale: "css" });
      outcomeScreenshotPath = formatStoredEvidencePath(outcomeFile, params.evidenceBaseDir);
      outcomeScreenshotSha256Hex = sha256Hex(outcomePng);
      params.frames.push(outcomeFile);
    } catch {
      // ignore screenshot failure if page crashed
    }

    if (!failureReason) {
      if (!endSnap) {
        failureReason = "Snapshot unavailable after terminal input replay";
      } else if (endSnap.seed !== seed || endSnap.sceneId !== startSceneId) {
        failureReason = `Terminal outcome switched seed/scene: got (${endSnap.seed}, ${endSnap.sceneId}), expected (${seed}, ${startSceneId})`;
      } else if (endSnap.phase !== spec.outcome) {
        failureReason = `Expected terminal phase "${spec.outcome}", observed "${endSnap.phase}" at tick ${endSnap.tick}`;
      } else if (endSnap.tick <= baselineTick) {
        failureReason = `Terminal phase "${spec.outcome}" did not advance simulation tick (baseline=${baselineTick}, end=${endSnap.tick})`;
      } else {
        reachedPhase = endSnap.phase;
        transitionTick = endSnap.tick;
        if (!spec.metric) {
          const events = endSnap.recentEvents.filter((event) => !baseline.recentEvents.includes(event));
          if (events.length) {
            observableDetail = `Gameplay events: ${events.join(", ")}`;
          } else if (spec.setup) {
            failureReason = "A near-finish probe requires a changed gameplay metric or a new gameplay event";
          }
        }
      }
    }

    // Inspect outcome DOM: require EXACTLY 1 visible top-level outcome dialog & clickable real restart button
    const uiInspection = await inspectOutcomeUi(page);
    visibleOutcomeDialogCount = uiInspection.visibleOutcomeDialogCount;
    outcomeOwner = uiInspection.outcomeOwner;
    outcomeRestartClickable = uiInspection.restartButton.clickable;

    if (!failureReason) {
      if (uiInspection.visibleErrorOverlay) {
        failureReason = "Shell error overlay appeared during terminal outcome";
      } else if (uiInspection.visibleOutcomeDialogCount === 0) {
        failureReason = `Reached phase "${spec.outcome}" but no visible outcome dialog was rendered`;
      } else if (uiInspection.visibleOutcomeDialogCount > 1) {
        failureReason = `Duplicate visible outcome dialogs detected (${uiInspection.visibleOutcomeDialogCount}: ${uiInspection.dialogTags.join(", ")}); single outcome owner required`;
      } else if (!uiInspection.restartButton.found || !uiInspection.restartButton.clickable) {
        failureReason = `Outcome dialog restart button is not clickable (${uiInspection.restartButton.reason ?? "unavailable"})`;
      }
    }

    // Click/tap the dialog's own real restart button and verify clean reset + forward tick advancement
    if (!failureReason) {
      const { x, y, selectorHint } = uiInspection.restartButton;
      params.trace.push({ tick: transitionTick, action: "click_selector", selector: selectorHint || "#btn-restart" });
      if (viewport.hasTouch) {
        await params.hosts.tapPoint(context, page, x, y);
      } else {
        await page.mouse.click(x, y);
      }

      const resetDeadline = Date.now() + 2200;
      let resetSnap = await readSnapshotSafe(page);
      while (
        Date.now() < resetDeadline &&
        (!resetSnap || resetSnap.phase !== "playing" || resetSnap.tick >= transitionTick)
      ) {
        await page.waitForTimeout(35);
        resetSnap = await readSnapshotSafe(page);
      }

      const uiAfterRestart = await inspectOutcomeUi(page);
      if (!resetSnap || resetSnap.phase !== "playing") {
        failureReason = `Clicking outcome restart button did not return to playing phase (got "${resetSnap?.phase ?? "null"}")`;
      } else if (resetSnap.seed !== seed || resetSnap.sceneId !== startSceneId) {
        failureReason = `Outcome restart changed seed/scene: got (${resetSnap.seed}, ${resetSnap.sceneId}), expected (${seed}, ${startSceneId})`;
      } else if (resetSnap.tick >= transitionTick || resetSnap.tick > 12 ||
        (resetSnap.elapsedSec !== undefined && resetSnap.elapsedSec > 0.25)) {
        failureReason = `Outcome restart did not reset simulation tick (before=${transitionTick}, after=${resetSnap.tick})`;
      } else if (spec.metric && resetSnap.metrics[spec.metric.name] === spec.metric.equals) {
        failureReason = `Outcome restart retained terminal gameplay metric "${spec.metric.name}"`;
      } else if (uiAfterRestart.visibleOutcomeDialogCount > 0) {
        failureReason = `Stale outcome dialog remained visible after restart (${uiAfterRestart.dialogTags.join(", ")})`;
      } else if (uiAfterRestart.visibleErrorOverlay) {
        failureReason = "Shell error overlay appeared after clicking outcome restart";
      } else {
        postRestartSeed = resetSnap.seed;
        postRestartTickAfterReset = resetSnap.tick;

        // Confirm simulation advances forward cleanly after dialog closes
        const advanceDeadline = Date.now() + 1800;
        let advSnap = resetSnap;
        while (Date.now() < advanceDeadline && advSnap && advSnap.phase === "playing" && advSnap.tick <= resetSnap.tick + 2) {
          await page.waitForTimeout(45);
          advSnap = (await readSnapshotSafe(page)) ?? advSnap;
        }
        if (!advSnap || advSnap.phase !== "playing" || advSnap.tick <= resetSnap.tick) {
          failureReason = `Simulation ticks did not advance after outcome restart (resetTick=${resetSnap.tick}, laterTick=${advSnap?.tick ?? "null"})`;
        } else {
          postRestartAdvancedTick = advSnap.tick;
          restartedCleanly = true;
          try {
            const restartPng = await page.screenshot({ path: restartFile, scale: "css" });
            postRestartScreenshotPath = formatStoredEvidencePath(restartFile, params.evidenceBaseDir);
            postRestartScreenshotSha256Hex = sha256Hex(restartPng);
            params.frames.push(restartFile);
          } catch {
            // optional diagnostic capture
          }
        }
      }
    }

    if (!failureReason && (!outcomeScreenshotSha256Hex || !postRestartScreenshotSha256Hex)) {
      failureReason = "Missing terminal outcome or restart screenshot";
    }
    if (!failureReason) {
      idleComparedTicks = await verifyIdleControl(params, transitionTick - (spec.setup ? baselineTick : 0));
    }

    // Drain any trailing error events
    await page.waitForTimeout(60);
    if (!failureReason && (pageErrors.length > 0 || consoleErrors.length > 0)) {
      const sample = pageErrors[0] ?? consoleErrors[0] ?? "runtime error";
      failureReason = `Runtime errors during terminal outcome window (pageErrors=${pageErrors.length}, consoleErrors=${consoleErrors.length}): ${sample.slice(0, 180)}`;
    }
  } catch (err) {
    if (params.signal?.aborted) throw err;
    failureReason = failureReason ?? (err instanceof Error ? err.message : String(err));
  } finally {
    await session.close();
  }

  // Fold errors from the terminal window into the main runner so shell/page faults can NEVER be washed away.
  params.parentConsoleErrors.push(...consoleErrors);
  params.parentWaivedConsoleErrors.push(...waivedConsoleErrors);
  params.parentPageErrors.push(...pageErrors);

  const passed = !failureReason && pageErrors.length === 0 && consoleErrors.length === 0;
  return {
    viewportId: viewport.id,
    outcome: spec.outcome,
    seed,
    sceneId: startSceneId,
    ...(setupHookUsed ? { setupHookUsed } : {}),
    baselineTick,
    ...(idleComparedTicks !== undefined ? { idleComparedTicks } : {}),
    transitionTick,
    reachedPhase,
    visibleOutcomeDialogCount,
    outcomeOwner,
    outcomeRestartClickable,
    restartedCleanly,
    ...(postRestartSeed !== undefined ? { postRestartSeed } : {}),
    ...(postRestartTickAfterReset !== undefined ? { postRestartTickAfterReset } : {}),
    ...(postRestartAdvancedTick !== undefined ? { postRestartAdvancedTick } : {}),
    ...(beforeScreenshotPath ? { beforeScreenshotPath } : {}),
    ...(beforeScreenshotSha256Hex ? { beforeScreenshotSha256Hex } : {}),
    ...(outcomeScreenshotPath ? { outcomeScreenshotPath } : {}),
    ...(outcomeScreenshotSha256Hex ? { outcomeScreenshotSha256Hex } : {}),
    ...(postRestartScreenshotPath ? { postRestartScreenshotPath } : {}),
    ...(postRestartScreenshotSha256Hex ? { postRestartScreenshotSha256Hex } : {}),
    consoleErrorCount: consoleErrors.length,
    pageErrorCount: pageErrors.length,
    ...(observableDetail ? { observableDetail: observableDetail.slice(0, 320) } : {}),
    passed,
    ...(failureReason ? { failureReason: failureReason.slice(0, 400) } : {}),
  };
}

/**
 * Executes the `terminalPlaytest` contract for one viewport.
 * - `endless`: cleanly skips terminal assertion (returns null assertion + empty runs).
 * - `finite`: executes every required outcome in an isolated browser context, returning a mandatory
 *   digest-bound `terminal_outcome_reachable` assertion and structured `TerminalOutcomeRunEvidence[]`.
 */
export async function runTerminalPlaytestForViewport(params: {
  readonly terminalPlaytest: TerminalPlaytest;
  readonly viewport: ViewportPreset;
  readonly url: string;
  readonly seed: number;
  readonly startSceneId: string;
  readonly bootTimeoutMs: number;
  readonly framesDir: string;
  readonly evidenceBaseDir?: string;
  readonly frames: string[];
  readonly trace: InputTraceStep[];
  readonly parentConsoleErrors: string[];
  readonly parentWaivedConsoleErrors: string[];
  readonly parentPageErrors: string[];
  readonly hosts: TerminalProbeHostHooks;
  readonly signal?: AbortSignal;
}): Promise<{ assertion: AssertionResult | null; runs: TerminalOutcomeRunEvidence[] }> {
  if (params.terminalPlaytest.kind === "endless") {
    return { assertion: null, runs: [] };
  }

  const runs: TerminalOutcomeRunEvidence[] = [];
  for (const spec of params.terminalPlaytest.outcomes) {
    params.signal?.throwIfAborted();
    const run = await runSingleTerminalOutcomeProbe({
      viewport: params.viewport,
      spec,
      url: params.url,
      seed: params.seed,
      startSceneId: params.startSceneId,
      bootTimeoutMs: params.bootTimeoutMs,
      framesDir: params.framesDir,
      ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
      frames: params.frames,
      trace: params.trace,
      parentConsoleErrors: params.parentConsoleErrors,
      parentWaivedConsoleErrors: params.parentWaivedConsoleErrors,
      parentPageErrors: params.parentPageErrors,
      hosts: params.hosts,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    runs.push(run);
  }

  const failedRuns = runs.filter((r) => !r.passed);
  const allPassed = failedRuns.length === 0 && runs.length === params.terminalPlaytest.outcomes.length;
  const primaryRun = failedRuns[0] ?? runs[0];
  const message = allPassed
    ? `${runs.length}/${runs.length} finite terminal outcome(s) reached with single dialog, clean restart, and 0 errors (${runs.map((r) => `${r.outcome}@t${r.transitionTick}`).join(", ")})`
    : failedRuns.map((r) => `[${r.outcome}] ${r.failureReason ?? "failed"}`).join(" | ");

  const assertion: AssertionResult = {
    id: "terminal_outcome_reachable",
    viewportId: params.viewport.id,
    name: "Finite game reaches terminal outcome via real input, shows single outcome dialog, and restarts cleanly",
    mandatory: true,
    passed: allPassed,
    message,
    ...(primaryRun?.outcomeScreenshotPath
      ? { screenshotPath: path.join(params.framesDir, `06-${params.viewport.id}-terminal-${primaryRun.outcome}-outcome.png`) }
      : {}),
    ...(primaryRun?.outcomeScreenshotSha256Hex ? { screenshotSha256Hex: primaryRun.outcomeScreenshotSha256Hex } : {}),
    ...(primaryRun ? { tick: primaryRun.transitionTick } : {}),
  };

  return { assertion, runs };
}
