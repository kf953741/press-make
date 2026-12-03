import { RuntimeEnvironmentInfoSchema } from "@pressmake/protocol";
import { describe, expect, it, vi } from "vitest";
import { armRepresentativeCadence, summarizeFrameCadence, summarizeRepresentativeCadence } from "./frame-cadence.js";
describe("opt-in frame cadence diagnostic", () => {
  it("reports p95 and long intervals, not an easy average FPS", () => {
    const times = [0];
    for (const gap of [...Array(18).fill(16), 40, 70]) times.push(times.at(-1)! + gap);
    expect(summarizeFrameCadence(times)).toEqual({
      mode: "idle-playing-raf", intervals: 20, measuredMs: 398,
      medianFrameIntervalMs: 16, p95FrameIntervalMs: 40, worstFrameIntervalMs: 70, over33ms: 2, over50ms: 1,
    });
  });
  it("exposes rare meaningful hitches hidden by a good-looking p95", () => {
    const times = [0];
    for (let i = 0; i < 1800; i++) times.push(times.at(-1)! + (i % 150 === 0 ? 100 : 16.67));
    expect(summarizeFrameCadence(times)).toMatchObject({
      intervals: 1800, p95FrameIntervalMs: 16.67, worstFrameIntervalMs: 100, over33ms: 12, over50ms: 12,
    });
  });
  it("does not fabricate cadence from insufficient or invalid measurements", () => {
    expect(summarizeFrameCadence([0, 16, 32])).toBeUndefined();
    expect(summarizeFrameCadence([0, 16, 32, 48, 48, 64, 80, 96, 112, 128, 144])).toBeUndefined();
    const subMs = Array.from({ length: 12 }, (_, i) => i * 0.001);
    const frameCadence = summarizeFrameCadence(subMs);
    const parsed = RuntimeEnvironmentInfoSchema.parse({
      browserName: "chromium", browserVersion: "1", gpuBackend: "webgl2", renderMode: "hardware",
      webgl2Available: true, viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720,
      frameCadence,
    });
    expect(parsed.frameCadence?.medianFrameIntervalMs).toBeGreaterThan(0);
    expect(parsed.frameCadence?.measuredMs).toBeGreaterThan(0);
  });

  it.each(["verified", "untrusted", "hidden", "stalled", "different-scene"])(
    "samples only a genuine same-run representative action: %s", mode => {
      const state = { phase: "playing", seed: 42, sceneId: "main", tick: 1 };
      const host = Object.assign(new EventTarget(), {
        __PRESSMAKE__: { getSnapshot: () => state },
        __pmTakeRepresentativeCadence: undefined as (() => number[] | null) | undefined,
      });
      const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
      let next: ((t: number) => void) | undefined;
      vi.stubGlobal("window", host);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("requestAnimationFrame", (callback: (t: number) => void) => { next = callback; return 1; });
      vi.stubGlobal("cancelAnimationFrame", () => { next = undefined; });
      try {
        armRepresentativeCadence();
        const event = new Event("pointerdown");
        Object.defineProperty(event, "isTrusted", { value: mode !== "untrusted" });
        host.dispatchEvent(event);
        for (let i = 0; i < 14; i++) {
          if (mode !== "stalled") state.tick++;
          if (i === 8 && mode === "hidden") {
            doc.visibilityState = "hidden";
            doc.dispatchEvent(new Event("visibilitychange"));
            doc.visibilityState = "visible";
          }
          next?.(i * 16);
        }
        if (mode === "different-scene") state.sceneId = "other";
        const cadence = summarizeRepresentativeCadence(host.__pmTakeRepresentativeCadence?.());
        if (mode === "verified") expect(cadence).toMatchObject({ mode: "representative-action-raf", intervals: 13, p95FrameIntervalMs: 16 });
        else expect(cadence).toBeUndefined();
        expect(next).toBeUndefined();
      } finally {
        host.__pmTakeRepresentativeCadence?.();
        vi.unstubAllGlobals();
      }
    },
  );
});
