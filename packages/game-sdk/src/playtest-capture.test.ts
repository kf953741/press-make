import { afterEach, expect, it, vi } from "vitest";
import { samplePlaytestSimulationTick } from "./playtest-capture.js";

afterEach(() => vi.unstubAllGlobals());

it("takes no action in normal play and samples once per explicit simulation step in QA", () => {
  vi.stubGlobal("__pmSampleNow", undefined);
  expect(() => samplePlaytestSimulationTick()).not.toThrow();
  const capture = vi.fn();
  vi.stubGlobal("__pmSampleNow", capture);
  samplePlaytestSimulationTick();
  samplePlaytestSimulationTick();
  expect(capture).toHaveBeenCalledTimes(2);
});
