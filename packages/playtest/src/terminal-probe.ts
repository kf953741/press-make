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
        buttons[0] ||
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

async function runSingleTerminalOutcomeProbe(params: {
  readonly viewport: ViewportPreset;
  readonly spec: TerminalOutcomeProbeSpec;
  readonly requireRestartAfterOutcome: boolean;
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
}): Promise<TerminalOutcomeRunEvidence> {
  const { viewport, spec, seed, startSceneId, requireRestartAfterOutcome } = params;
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
    params.signal?.throwIfAborted();
    await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: params.bootTimeoutMs });
    await params.hosts.waitForBootReady(page, params.bootTimeoutMs);
    await page.waitForTimeout(120);

    await params.hosts.triggerRealStart(context, page, viewport, params.trace);
    await page.waitForFunction(
      () => {
        const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => { phase?: string } | null } }).__PRESSMAKE__;
        return hook?.getSnapshot?.()?.phase === "playing";
      },
      undefined,
      { timeout: 2500, polling: 40 },
    ).catch(() => {});
    await page.waitForTimeout(80);

    const playingSnap = await readSnapshotSafe(page);
    if (!playingSnap || playingSnap.phase !== "playing") {
      failureReason = `Game did not enter playing phase before terminal probe (${playingSnap?.phase ?? "null"})`;
    } else if (playingSnap.seed !== seed || playingSnap.sceneId !== startSceneId) {
      failureReason = `Terminal probe seed/scene mismatch on start: got (${playingSnap.seed}, ${playingSnap.sceneId}), expected (${seed}, ${startSceneId})`;
    }

    // Controlled optional near-finish setup: ONLY positions the same active simulation BEFORE the final physical event!
    if (!failureReason && spec.setup) {
      const setupResult = await page.evaluate(
        ({ hookId, hookParams }: { hookId: string; hookParams?: Record<string, string | number | boolean> }) => {
          const win = window as unknown as {
            __PRESSMAKE__?: { prepareTerminalScenario?: (id: string, p?: Record<string, unknown>) => unknown };
            __PRESSMAKE_TERMINAL_SCENARIOS__?: Record<string, (p?: Record<string, unknown>) => unknown>;
          };
          const fn =
            typeof win.__PRESSMAKE__?.prepareTerminalScenario === "function"
              ? (id: string, p?: Record<string, unknown>) => win.__PRESSMAKE__!.prepareTerminalScenario!(id, p)
              : typeof win.__PRESSMAKE_TERMINAL_SCENARIOS__?.[hookId] === "function"
                ? (_id: string, p?: Record<string, unknown>) => win.__PRESSMAKE_TERMINAL_SCENARIOS__![hookId]!(p)
                : null;
          if (!fn) return { invoked: false, error: `Missing terminal setup hook "${hookId}"` };
          try {
            const ret = fn(hookId, hookParams);
            if (ret === false) return { invoked: false, error: `Terminal setup hook "${hookId}" returned false` };
            return { invoked: true };
          } catch (err) {
            return { invoked: false, error: err instanceof Error ? err.message : String(err) };
          }
        },
        { hookId: spec.setup.hookId, ...(spec.setup.params ? { hookParams: spec.setup.params } : {}) },
      );
      if (!setupResult.invoked) {
        failureReason = setupResult.error ?? `Failed to invoke terminal setup hook "${spec.setup.hookId}"`;
      } else {
        setupHookUsed = spec.setup.hookId;
        await page.waitForTimeout(40);
        const afterSetupSnap = await readSnapshotSafe(page);
        const uiAfterSetup = await inspectOutcomeUi(page);
        if (!afterSetupSnap || afterSetupSnap.phase !== "playing") {
          failureReason = `Terminal setup hook "${spec.setup.hookId}" directly changed phase to "${afterSetupSnap?.phase ?? "null"}" instead of preparing a pre-finish playing state`;
        } else if (afterSetupSnap.seed !== seed || afterSetupSnap.sceneId !== startSceneId) {
          failureReason = `Terminal setup hook "${spec.setup.hookId}" mutated seed/scene`;
        } else if (uiAfterSetup.visibleOutcomeDialogCount > 0) {
          failureReason = `Terminal setup hook "${spec.setup.hookId}" opened an outcome dialog before real input`;
        } else {
          baselineTick = afterSetupSnap.tick;
        }
      }
    } else if (!failureReason && playingSnap) {
      baselineTick = playingSnap.tick;
    }

    // Capture pre-input baseline screenshot
    if (!failureReason) {
      const beforePng = await page.screenshot({ path: beforeFile, scale: "css" });
      beforeScreenshotPath = formatStoredEvidencePath(beforeFile, params.evidenceBaseDir);
      beforeScreenshotSha256Hex = sha256Hex(beforePng);
    }

    // Dispatch real bounded keyboard (desktop) / CDP touch (mobile) inputs
    if (!failureReason) {
      const cdp = await context.newCDPSession(page);
      try {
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
            pause: (ms) => page.waitForTimeout(ms),
          },
          params.trace,
        );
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
    if (!failureReason && requireRestartAfterOutcome) {
      const { x, y, selectorHint } = uiInspection.restartButton;
      params.trace.push({ tick: transitionTick, action: "click_selector", selector: selectorHint || "#btn-restart" });
      if (viewport.hasTouch || viewport.isMobile) {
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
      } else if (resetSnap.tick >= transitionTick && transitionTick > 10) {
        failureReason = `Outcome restart did not reset simulation tick (before=${transitionTick}, after=${resetSnap.tick})`;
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
          } catch {
            // optional diagnostic capture
          }
        }
      }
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
      requireRestartAfterOutcome: params.terminalPlaytest.requireRestartAfterOutcome !== false,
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
