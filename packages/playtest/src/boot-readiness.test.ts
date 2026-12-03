import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { inPageBootReady } from "./core-assertions.js";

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
