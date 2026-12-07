import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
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

it("waitForPlaytestBootReady respects both sync and async isReady() before allowing baseline capture (P0-1)", async () => {
  const mockWin: { __PRESSMAKE__?: { isReady?: () => boolean | Promise<boolean>; getSnapshot?: () => unknown } } = {};
  const mockDoc = { querySelector: () => ({}) };
  const evalPredicate = async (fn: (arg: boolean) => unknown, arg: boolean) => {
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = mockWin;
    (globalThis as Record<string, unknown>).document = mockDoc;
    try {
      return await fn(arg);
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  };

  let polls = 0;
  let readyFlag = false;
  mockWin.__PRESSMAKE__ = {
    isReady: async () => readyFlag,
    getSnapshot: () => ({ phase: "menu", tick: 0 }),
  };

  const fakePage = {
    async waitForFunction(fn: (arg: boolean) => unknown, arg: boolean) {
      while (polls < 5) {
        polls += 1;
        if (polls === 3) readyFlag = true;
        const ok = await evalPredicate(fn, arg);
        if (ok) return { dispose: () => Promise.resolve() };
      }
      throw new Error("timeout");
    },
  };

  await waitForPlaytestBootReady(fakePage as unknown as Parameters<typeof waitForPlaytestBootReady>[0], true, 2000);
  expect(polls).toBe(3);
  expect(readyFlag).toBe(true);
});

it("fails the readiness check when the boot budget expires", async () => {
  const cause = new Error("timeout");
  const page = { waitForFunction: async () => { throw cause; } };
  await expect(waitForPlaytestBootReady(page, true, 8000)).rejects.toMatchObject({
    message: "Game did not become ready within the 8000 ms boot budget",
    cause,
  });
});
