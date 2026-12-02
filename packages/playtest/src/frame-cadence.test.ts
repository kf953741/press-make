import { describe, expect, it } from "vitest";
import { summarizeFrameCadence } from "./frame-cadence.js";
describe("opt-in frame cadence diagnostic", () => {
  it("reports p95 and long intervals, not an easy average FPS", () => {
    const times = [0];
    for (const gap of [...Array(18).fill(16), 40, 70]) times.push(times.at(-1)! + gap);
    expect(summarizeFrameCadence(times)).toEqual({
      mode: "idle-playing-raf", intervals: 20, measuredMs: 398,
      medianFrameIntervalMs: 16, p95FrameIntervalMs: 40, over33ms: 2,
    });
  });
  it("does not fabricate cadence from insufficient or invalid measurements", () => {
    expect(summarizeFrameCadence([0, 16, 32])).toBeUndefined();
    expect(summarizeFrameCadence([0, 16, 32, 48, 48, 64, 80, 96, 112, 128, 144])).toBeUndefined();
  });
});
