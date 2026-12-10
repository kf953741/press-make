import { runInNewContext } from "node:vm";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { inPageBootReady } from "./core-assertions.js";
import { waitForPlaytestBootReady } from "./runner.js";

it("does not confuse an early HUD canvas with an initialized game", async () => {
  const state = { window: {} as { __PRESSMAKE__?: unknown }, document: { querySelector: () => ({}) } };
  const ready = (requireHook: boolean) => runInNewContext(inPageBootReady(requireHook), state) as Promise<boolean>;
  expect(await ready(true)).toBe(false);
  expect(await ready(false)).toBe(true);
  state.window.__PRESSMAKE__ = { isReady: async () => false, getSnapshot: () => ({}) };
  expect(await ready(true)).toBe(false);
  state.window.__PRESSMAKE__ = { isReady: async () => true };
  expect(await ready(true)).toBe(false);
  state.window.__PRESSMAKE__ = { isReady: async () => true, getSnapshot: () => ({}) };
  expect(await ready(true)).toBe(true);
});

it("waitForPlaytestBootReady passes a synchronous boolean predicate to waitForFunction and supports both sync and async isReady()", async () => {
  const mockWin: { __PRESSMAKE__?: { isReady?: () => unknown; getSnapshot?: () => unknown } } = {};
  const mockDoc = { querySelector: () => ({}) };
  // Mirror real Playwright waitForFunctionExpression semantics: predicate() is evaluated synchronously
  // and checked with `if (success)` WITHOUT awaiting a returned Promise.
  const evalPredicateSync = (fn: (arg: unknown) => unknown, arg: unknown) => {
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = mockWin;
    (globalThis as Record<string, unknown>).document = mockDoc;
    try {
      return fn(arg);
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  };

  // 1. Synchronous isReady() returning false and non-boolean truthy values must never pass until strictly === true.
  let syncPolls = 0;
  const syncSequence: unknown[] = [false, "loading", 1, {}, true];
  mockWin.__PRESSMAKE__ = {
    isReady: () => syncSequence[Math.min(syncPolls - 1, syncSequence.length - 1)],
    getSnapshot: () => ({ phase: "menu", tick: 0 }),
  };

  const syncPage = {
    async waitForFunction(fn: (arg: unknown) => unknown, arg: unknown) {
      while (syncPolls < 10) {
        syncPolls += 1;
        const ok = evalPredicateSync(fn, arg);
        expect(typeof ok).toBe("boolean");
        if (ok) return { dispose: () => Promise.resolve() };
        await Promise.resolve();
      }
      throw new Error("timeout");
    },
  };

  await waitForPlaytestBootReady(syncPage as unknown as Parameters<typeof waitForPlaytestBootReady>[0], true, 2000);
  expect(syncPolls).toBe(5);

  // 2. Legacy async isReady() returning Promise<boolean> must not treat the Promise object as truthy.
  let asyncPolls = 0;
  let readyFlag: unknown = false;
  mockWin.__PRESSMAKE__ = {
    isReady: async () => readyFlag,
    getSnapshot: () => ({ phase: "menu", tick: 0 }),
  };

  const asyncPage = {
    async waitForFunction(fn: (arg: unknown) => unknown, arg: unknown) {
      while (asyncPolls < 10) {
        asyncPolls += 1;
        if (asyncPolls === 2) readyFlag = "still-not-boolean-true";
        if (asyncPolls === 3) readyFlag = true;
        const ok = evalPredicateSync(fn, arg);
        expect(typeof ok).toBe("boolean");
        if (ok) return { dispose: () => Promise.resolve() };
        // Flush microtasks between simulated RAF frames so resolved Promises update probe state.
        await Promise.resolve();
        await Promise.resolve();
      }
      throw new Error("timeout");
    },
  };

  await waitForPlaytestBootReady(asyncPage as unknown as Parameters<typeof waitForPlaytestBootReady>[0], true, 2000);
  expect(asyncPolls).toBe(4);
  expect(readyFlag).toBe(true);
});

it("waitForPlaytestBootReady genuinely waits in real Chromium until delayed 600ms isReady() flips true (sync & async)", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    // Sync boolean isReady() delayed 600ms (standard OriginalThreeGameHandle / awaitAssetsReady path)
    const syncPage = await browser.newPage();
    await syncPage.setContent(`<!doctype html><html><body><canvas id="c"></canvas><script>
      window.__pmReady = false;
      window.__pmReadyAt = 0;
      let timerStarted = false;
      window.__PRESSMAKE__ = {
        isReady: () => {
          // Start the fixture delay on the first poll so navigation and IPC
          // scheduling before waitForPlaytestBootReady cannot spend its budget.
          if (!timerStarted) {
            timerStarted = true;
            setTimeout(() => {
              window.__pmReady = true;
              window.__pmReadyAt = performance.now();
            }, 600);
          }
          return window.__pmReady;
        },
        getSnapshot: () => ({ phase: "menu", tick: 0 }),
      };
    </script></body></html>`);

    const syncStart = performance.now();
    await waitForPlaytestBootReady(syncPage, true, 5_000);
    const syncElapsedMs = performance.now() - syncStart;
    const syncState = await syncPage.evaluate(() => ({
      isReady: (window as unknown as { __PRESSMAKE__: { isReady: () => boolean } }).__PRESSMAKE__.isReady(),
      readyAt: (window as unknown as { __pmReadyAt: number }).__pmReadyAt,
      now: performance.now(),
    }));
    expect(syncElapsedMs).toBeGreaterThanOrEqual(550);
    expect(syncState.isReady).toBe(true);
    expect(syncState.readyAt).toBeGreaterThan(0);
    expect(syncState.now).toBeGreaterThanOrEqual(syncState.readyAt);
    await syncPage.close();

    // Legacy async Promise<boolean> isReady() delayed 600ms must also wait without treating Promise as truthy
    const asyncPage = await browser.newPage();
    await asyncPage.setContent(`<!doctype html><html><body><canvas id="c"></canvas><script>
      window.__pmAsyncResolved = false;
      window.__pmAsyncReadyAt = 0;
      let pendingReady;
      window.__PRESSMAKE__ = {
        isReady: () => pendingReady ??= new Promise((resolve) => {
          setTimeout(() => {
            window.__pmAsyncResolved = true;
            window.__pmAsyncReadyAt = performance.now();
            resolve(true);
          }, 600);
        }),
        getSnapshot: () => ({ phase: "menu", tick: 0 }),
      };
    </script></body></html>`);

    const asyncStart = performance.now();
    await waitForPlaytestBootReady(asyncPage, true, 5_000);
    const asyncElapsedMs = performance.now() - asyncStart;
    const asyncState = await asyncPage.evaluate(() => ({
      resolved: (window as unknown as { __pmAsyncResolved: boolean }).__pmAsyncResolved,
      readyAt: (window as unknown as { __pmAsyncReadyAt: number }).__pmAsyncReadyAt,
      now: performance.now(),
    }));
    expect(asyncElapsedMs).toBeGreaterThanOrEqual(550);
    expect(asyncState.resolved).toBe(true);
    expect(asyncState.readyAt).toBeGreaterThan(0);
    expect(asyncState.now).toBeGreaterThanOrEqual(asyncState.readyAt);
    await asyncPage.close();
  } finally {
    await browser.close();
  }
}, 20_000);

it("fails the readiness check when the boot budget expires", async () => {
  const cause = new Error("timeout");
  const page = { waitForFunction: async () => { throw cause; } };
  await expect(waitForPlaytestBootReady(page, true, 8000)).rejects.toMatchObject({
    message: "Game did not become ready within the 8000 ms boot budget",
    cause,
  });
});
