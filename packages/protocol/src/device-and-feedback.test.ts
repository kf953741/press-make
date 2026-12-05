import { describe, expect, it } from "vitest";
import {
  DevicePerformanceTelemetryReportSchema,
  EndToEndInputLatencyMeasurementSchema,
  GpuFpsMeasurementSchema,
  FixedVersionSharePayloadSchema,
  MINIMUM_SUPPORTED_DEVICE_PROFILES,
  PlaytestShareFeedbackSchema,
  TARGET_DEVICE_PROFILE_IDS,
  evaluateDevicePerformanceBudget,
} from "./device-and-feedback.js";

const VALID_DIGEST = "a".repeat(64);

function makeRealDeviceReport(overrides?: Partial<Parameters<typeof evaluateDevicePerformanceBudget>[0]>) {
  return {
    schemaVersion: 1 as const,
    profileId: "ios_safari_min" as const,
    captureEnvironment: {
      kind: "real_target_device" as const,
      deviceModel: "iPhone 12",
      osName: "iOS",
      osVersion: "18.2",
      browserName: "Safari",
      browserVersion: "18.2",
      viewportWidth: 390,
      viewportHeight: 844,
      isTouchCapable: true,
      gpuRenderer: "Apple GPU",
      renderMode: "hardware" as const,
    },
    rafCadence: {
      metricKind: "raf_callback_cadence" as const,
      isGpuFps: false as const,
      isEndToEndInputLatency: false as const,
      intervals: 1000,
      measuredMs: 16_670,
      medianMs: 16.67,
      p95Ms: 19.4,
      worstMs: 38.2,
      over50msCount: 3,
      frameOver50msRatio: 0.003,
    },
    sustainedMemory: {
      durationMinutes: 10.2,
      heapSnapshotsMb: [
        { minute: 0, usedHeapMb: 42 },
        { minute: 3, usedHeapMb: 44 },
        { minute: 6, usedHeapMb: 43.5 },
        { minute: 10, usedHeapMb: 44.2 },
      ],
      monotonicGrowthDetected: false,
    },
    lifecycle: {
      inputActionsTested: 20,
      initialLoadSucceeded: true,
      inputBlockedCount: 0,
      audioUnlockSucceeded: true,
      audioBlockedCount: 0,
      pauseResumeCyclesTested: 2,
      pauseResumeBlockedCount: 0,
    },
    capturedAt: "2026-12-06T00:00:00.000Z",
    ...overrides,
  };
}

describe("protocol/device-and-feedback", () => {
  it("defines the 3 minimum supported device profiles with provisional 60Hz/rAF/10-min budgets", () => {
    expect(TARGET_DEVICE_PROFILE_IDS).toEqual([
      "desktop_baseline",
      "ios_safari_min",
      "android_chrome_min",
    ]);
    for (const id of TARGET_DEVICE_PROFILE_IDS) {
      const profile = MINIMUM_SUPPORTED_DEVICE_PROFILES[id];
      expect(profile.budget.targetHz).toBe(60);
      expect(profile.budget.maxRafP95Ms).toBe(25);
      expect(profile.budget.maxFrameOver50msRatio).toBe(0.01);
      expect(profile.budget.sustainedPlaytestMinMinutes).toBe(10);
      expect(profile.budget.budgetStatus).toBe("provisional_pending_device_calibration");
      expect(profile.metricSeparationNotice).toContain("NOT GPU presentation FPS");
    }
  });

  it("evaluates real target device telemetry honestly and clearly separates rAF cadence from GPU FPS and input latency", () => {
    const passed = evaluateDevicePerformanceBudget(makeRealDeviceReport());
    expect(passed.verdict).toBe("passed");
    expect(passed.passed).toBe(true);
    expect(passed.rafCadencePassed).toBe(true);
    expect(passed.gpuFpsMeasured).toBe(false);
    expect(passed.endToEndInputLatencyMeasured).toBe(false);
    expect(passed.metricSeparationDisclaimers[0]).toContain("NOT GPU presentation FPS");

    // Desktop dual-viewport emulation NEVER passes real-device certification
    const emulated = evaluateDevicePerformanceBudget(
      makeRealDeviceReport({
        captureEnvironment: {
          kind: "desktop_dual_viewport",
          deviceModel: "MacBook Pro",
          osName: "macOS",
          osVersion: "15.2",
          browserName: "Chromium",
          browserVersion: "135",
          viewportWidth: 390,
          viewportHeight: 844,
          isTouchCapable: true,
          renderMode: "hardware",
        },
      }),
    );
    expect(emulated.verdict).toBe("unverified_on_target_device");
    expect(emulated.passed).toBe(false);

    // Strict < 0.01 check on frameOver50msRatio (0.01 exact must fail!)
    const ratioAtBoundary = evaluateDevicePerformanceBudget(
      makeRealDeviceReport({
        rafCadence: {
          metricKind: "raf_callback_cadence",
          isGpuFps: false,
          isEndToEndInputLatency: false,
          intervals: 1000,
          measuredMs: 17_000,
          medianMs: 16.7,
          p95Ms: 22.0,
          worstMs: 65.0,
          over50msCount: 10,
          frameOver50msRatio: 0.01,
        },
      }),
    );
    expect(ratioAtBoundary.verdict).toBe("failed");
    expect(ratioAtBoundary.rafCadencePassed).toBe(false);

    // Independent monotonic heap leak detection catches leaks even if monotonicGrowthDetected=false
    const leaky = evaluateDevicePerformanceBudget(
      makeRealDeviceReport({
        sustainedMemory: {
          durationMinutes: 10.5,
          heapSnapshotsMb: [
            { minute: 0, usedHeapMb: 40 },
            { minute: 2, usedHeapMb: 52 },
            { minute: 4, usedHeapMb: 64 },
            { minute: 6, usedHeapMb: 78 },
            { minute: 10, usedHeapMb: 96 },
          ],
          monotonicGrowthDetected: false,
        },
      }),
    );
    expect(leaky.verdict).toBe("failed");
    expect(leaky.monotonicHeapLeakDetected).toBe(true);
    expect(leaky.sustainedMemoryPassed).toBe(false);

    // Reject forged frameOver50msRatio inconsistent with over50msCount/intervals
    expect(() =>
      DevicePerformanceTelemetryReportSchema.parse(
        makeRealDeviceReport({
          rafCadence: {
            metricKind: "raf_callback_cadence",
            isGpuFps: false,
            isEndToEndInputLatency: false,
            intervals: 100,
            measuredMs: 1700,
            medianMs: 16.7,
            p95Ms: 20,
            worstMs: 60,
            over50msCount: 20,
            frameOver50msRatio: 0.001,
          },
        }),
      ),
    ).toThrow(/inconsistent/);
  });

  it("enforces honest lan_qr vs public_static share channel constraints and validates PlaytestShareFeedback", () => {
    // Reject fake zero-config public_static
    expect(() =>
      FixedVersionSharePayloadSchema.parse({
        schemaVersion: 1,
        shareId: "share-fake",
        projectId: "proj-1",
        projectTitle: "Demo",
        channel: "public_static",
        requiresCredentials: false,
        hostingProvider: "cloudflare-pages",
        isPubliclyReachable: true,
        shareCheckpointId: "chk-1",
        documentRevision: 3,
        artifactDigest: VALID_DIGEST,
        shareUrl: "https://demo.pages.dev",
        targetDeviceProfile: "ios_safari_min",
        honestChannelNotice: "fake zero config",
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toThrow(/requiresCredentials=true/);

    // Reject lan_qr claiming public reachability
    expect(() =>
      FixedVersionSharePayloadSchema.parse({
        schemaVersion: 1,
        shareId: "share-lan-lie",
        projectId: "proj-1",
        projectTitle: "Demo",
        channel: "lan_qr",
        requiresCredentials: false,
        hostingProvider: "lan-preview",
        isPubliclyReachable: true,
        shareCheckpointId: "chk-1",
        documentRevision: 3,
        artifactDigest: VALID_DIGEST,
        shareUrl: "http://192.168.1.8:41234/s/abc",
        targetDeviceProfile: "ios_safari_min",
        honestChannelNotice: "lan",
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toThrow(/isPubliclyReachable=true/);

    const fb = PlaytestShareFeedbackSchema.parse({
      schemaVersion: 1,
      feedbackId: "fb-1",
      shareId: "share-lan-1",
      shareCheckpointId: "chk-1",
      artifactDigest: VALID_DIGEST,
      sceneId: "circuit-main",
      entityId: "main-camera",
      replayBookmark: {
        schemaVersion: 1,
        bookmarkId: "bm-turn-2",
        label: "Turn 2 Apex",
        milestone: "core_action",
        seed: 101,
        rngState: 999,
        tick: 45,
        elapsedSec: 0.75,
        documentRevision: 3,
        paramValues: { chaseDistance: 5.8 },
        entityProps: { "main-camera": { chaseDistance: 5.8 } },
        moduleSnapshots: {},
      },
      deviceProfile: "ios_safari_min",
      category: "camera_blocked",
      note: "Camera clips slightly behind the arch at turn 2.",
      submittedAt: "2026-12-06T00:05:00.000Z",
    });
    expect(fb.category).toBe("camera_blocked");
    expect(fb.entityId).toBe("main-camera");
  });

  it("rejects desktop-labelled-as-mobile, incomplete memory/lifecycle tests and rendering/input proxies", () => {
    const report = makeRealDeviceReport();
    expect(evaluateDevicePerformanceBudget({ ...report, captureEnvironment: { ...report.captureEnvironment, osName: "Windows", browserName: "Chrome" } }).verdict).toBe("unverified_on_target_device");
    expect(evaluateDevicePerformanceBudget({ ...report, sustainedMemory: {
      ...report.sustainedMemory, heapSnapshotsMb: [{ minute: 8, usedHeapMb: 40 }, { minute: 9, usedHeapMb: 41 }],
    } }).sustainedMemoryPassed).toBe(false);
    expect(evaluateDevicePerformanceBudget({ ...report, sustainedMemory: {
      ...report.sustainedMemory, heapSnapshotsMb: [{ minute: 0, usedHeapMb: 40 }, { minute: 10, usedHeapMb: 67 }],
    } }).memoryBudgetExceeded).toBe(true);
    expect(evaluateDevicePerformanceBudget({ ...report, lifecycle: {
      ...report.lifecycle, audioUnlockSucceeded: false, pauseResumeCyclesTested: 0,
    } }).lifecycleZeroBlockingPassed).toBe(false);
    expect(GpuFpsMeasurementSchema.safeParse({ measurementMethod: "webgl_timer_query", averageGpuFps: 60, p05GpuFps: 50, renderMode: "hardware" }).success).toBe(false);
    expect(EndToEndInputLatencyMeasurementSchema.safeParse({ measurementMethod: "platform_event_timing", medianMs: 10, p95Ms: 20 }).success).toBe(false);
  });
});
