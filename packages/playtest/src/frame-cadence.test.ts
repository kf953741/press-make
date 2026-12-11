import { RuntimeEnvironmentInfoSchema } from "@pressmake/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  armRepresentativeCadence,
  auditFixedStepPresentation,
  inspectFixedStepInterpolationSource,
  summarizeFixedStepMotionJitter,
  summarizeFrameCadence,
  summarizeRepresentativeCadence,
} from "./frame-cadence.js";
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

describe("fixed-step anti-pattern guard & 120Hz cadence jitter diagnostics", () => {
  it("flags uninterpolated fixed-step rAF loops and accepts interpolated implementations", () => {
    const uninterpolated = [
      "const FIXED_DT = 1 / 60;",
      "let accumulator = 0;",
      "function animate(now: number) {",
      "  requestAnimationFrame(animate);",
      "  accumulator += 1 / 120;",
      "  while (accumulator >= FIXED_DT) {",
      "    stepFixedTick();",
      "    accumulator -= FIXED_DT;",
      "  }",
      "  renderVisuals(raceSim.player.pos);",
      "}",
    ].join("\n");
    const diagnostic = inspectFixedStepInterpolationSource(uninterpolated, "src/main.ts");
    expect(diagnostic).toMatchObject({
      severity: "warning",
      code: "UNINTERPOLATED_FIXED_STEP_LOOP",
      file: "src/main.ts",
      line: 6,
    });
    expect(diagnostic?.message).toContain("createFixedStepPresentation");

    const withSdk = uninterpolated.replace(
      "renderVisuals(raceSim.player.pos);",
      "const pose = presentation.sample(accumulator, FIXED_DT);\n  renderVisuals(pose);",
    );
    expect(inspectFixedStepInterpolationSource(`import { createFixedStepPresentation } from "@pressmake/game-sdk";\n${withSdk}`)).toBeNull();

    const withAlphaRatio = uninterpolated.replace(
      "renderVisuals(raceSim.player.pos);",
      "const alpha = accumulator / FIXED_DT;\n  renderVisuals(lerpPose(prev, curr, alpha));",
    );
    expect(inspectFixedStepInterpolationSource(withAlphaRatio)).toBeNull();

    const withRuntimeSession = uninterpolated.replace(
      "renderVisuals(raceSim.player.pos);",
      "runtimeSession.present(accumulator / FIXED_DT);",
    );
    expect(inspectFixedStepInterpolationSource(withRuntimeSession)).toBeNull();

    // Split-file loop (loop in simLoop.ts, rAF in main.ts) with zero interpolation anywhere is also caught.
    const splitIssues = auditFixedStepPresentation({
      "src/main.ts": "function loop() { requestAnimationFrame(loop); render(); }\nrequestAnimationFrame(loop);",
      "src/simLoop.ts": "const STEP = 1/60; export function tick(accumulator: number) { while (accumulator >= STEP) { accumulator -= STEP; } }",
    });
    expect(splitIssues).toHaveLength(1);
    expect(splitIssues[0]).toMatchObject({ code: "UNINTERPOLATED_FIXED_STEP_LOOP", file: "src/simLoop.ts" });
  });

  it.each([
    { label: "120Hz (8.333ms)", frameDt: 1 / 120 },
    { label: "non-aligned 11ms (~91Hz)", frameDt: 0.011 },
  ])("quantifies sawtooth camera-actor jitter without interpolation and zero jitter with alpha sampling at $label", ({ frameDt }) => {
    const FIXED_DT = 1 / 60;
    const speedMps = 70; // ~252 km/h racing speed -> ~1.167m per 60Hz tick
    const desiredOffset = -6.15;
    const camResponse = 9.5;

    const runSimulation = (interpolate: boolean) => {
      let simX = 0;
      let prevSimX = 0;
      let accumulator = 0;
      let camX = desiredOffset;
      const samples: Array<{ actorX: number; cameraX: number }> = [];

      // Warm up camera steady-state tracking first (first 180 frames), then measure 120 frames
      for (let frame = 0; frame < 300; frame++) {
        accumulator += frameDt;
        while (accumulator >= FIXED_DT) {
          prevSimX = simX;
          simX += speedMps * FIXED_DT;
          accumulator -= FIXED_DT;
        }
        const alpha = interpolate ? accumulator / FIXED_DT : 1;
        const renderActorX = prevSimX + (simX - prevSimX) * alpha;
        const k = 1 - Math.exp(-frameDt * camResponse);
        camX += (renderActorX + desiredOffset - camX) * k;
        if (frame >= 180) {
          samples.push({ actorX: renderActorX, cameraX: camX });
        }
      }
      return summarizeFixedStepMotionJitter(samples)!;
    };

    const uninterpolated = runSimulation(false);
    const interpolated = runSimulation(true);

    // Without interpolation: alternating zero-advance frames & ~1.167m jumps cause severe sawtooth camera gap jitter.
    expect(uninterpolated.jittery).toBe(true);
    expect(uninterpolated.zeroAdvanceFrames).toBeGreaterThan(25);
    expect(uninterpolated.actorStepSawtoothMeters).toBeGreaterThan(1.0);
    expect(uninterpolated.maxCameraGapDeltaMeters).toBeGreaterThan(0.5);

    // With fixed-step interpolation: every rendered frame advances smoothly with near-zero camera gap jitter.
    expect(interpolated.jittery).toBe(false);
    expect(interpolated.zeroAdvanceFrames).toBe(0);
    expect(interpolated.actorStepSawtoothMeters).toBeLessThan(1e-5);
    expect(interpolated.maxCameraGapDeltaMeters).toBeLessThan(1e-4);
  });
});
