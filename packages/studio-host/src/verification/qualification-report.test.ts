import { describe, expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  VERIFICATION_MILESTONE_KINDS,
  buildFourLayerQualificationReport,
  computeActionTraceHash,
  computeEvidenceDigest,
  computeVerificationCacheKey,
  type VerificationEvidenceRecord,
} from "./index.js";
import { sealVerificationEvidence } from "./evidence-auth.js";

function makeValidEvidence(params: {
  projectId?: string;
  contentIdentity: {
    documentHash: string;
    codeHash: string;
    runtimePackVersion: string;
    assetSetHash: string;
  };
  driverKind: "simulation" | "browser_playwright";
  taskScope: "simulation_replay" | "full_integration";
  passed?: boolean;
  requirementIds?: readonly string[];
}): VerificationEvidenceRecord {
  const passed = params.passed ?? true;
  const reqIds = params.requirementIds ?? ["req-1"];
  const actionTraceHash = computeActionTraceHash({
    schemaVersion: 1,
    seed: 42,
    fixedDt: 1 / 60,
    totalTicks: 5,
    events: [],
  });
  const { cacheKey, normalizedInput } = computeVerificationCacheKey({
    projectId: params.projectId ?? "proj-honest",
    ...params.contentIdentity,
    testVersion: `suite@1.0+${params.driverKind}@1.0`,
    seed: 42,
    actionTraceHash,
    environmentProfile: {
      driverKind: params.driverKind,
      os: "darwin",
      browserVersion: params.driverKind === "simulation" ? "node" : "Chromium 135",
      deviceClass: params.driverKind === "simulation" ? "simulation_headless" : "desktop_viewport_emulation",
      viewport: params.driverKind === "simulation" ? "none" : "desktop_and_mobile",
      renderMode: params.driverKind === "simulation" ? "none" : "hardware",
      gpuRenderer: params.driverKind === "simulation" ? "none" : "ANGLE Metal",
      inputMode: params.driverKind === "simulation" ? "semantic_trace" : "keyboard_mouse_and_touch",
      isRealTargetDevice: false,
    },
    taskScope: params.taskScope,
    milestones: [...VERIFICATION_MILESTONE_KINDS],
  });

  const milestoneResults = VERIFICATION_MILESTONE_KINDS.map((milestone) => ({
    milestone,
    label: `Milestone ${milestone}`,
    applicable: true,
    status: passed ? ("passed" as const) : ("failed" as const),
    driverKind: params.driverKind,
    tick: 10,
    elapsedSec: 0.16,
    requirementIds: [...reqIds],
    assertionResults: [
      {
        assertionId: `a-${milestone}`,
        milestone,
        label: `Check ${milestone}`,
        severity: "requirement" as const,
        passed,
        requirementId: reqIds[0],
        actual: passed,
        expected: true,
        message: passed ? "ok" : "failed",
      },
    ],
    hardDefects: passed ? [] : [`defect-${milestone}`],
    eventCount: 1,
  }));

  const createdAt = "2026-12-06T00:00:00.000Z";
  const evidenceId = sha256Hex(`${cacheKey}:${createdAt}`);
  const base = {
    schemaVersion: 1 as const,
    evidenceId,
    cacheKey,
    keyInput: normalizedInput,
    taskScope: params.taskScope,
    driverKind: params.driverKind,
    milestoneResults,
    assertionResults: milestoneResults.flatMap((m) => m.assertionResults),
    hardDefects: passed ? [] : ["defect-core"],
    missingCoverage: [],
    passed,
    createdAt,
  };
  const evidenceDigest = computeEvidenceDigest(base);
  return {
    ...base,
    reusedFromCache: false,
    durationMs: 12,
    evidenceDigest,
    evidenceSeal: sealVerificationEvidence(evidenceDigest),
  };
}

describe("Four-Layer Independent Qualification Report (ADR-004)", () => {
  const contentIdentity = {
    documentHash: sha256Hex("doc-v1"),
    codeHash: sha256Hex("code-v1"),
    runtimePackVersion: "three-runtime@2.0.0",
    assetSetHash: sha256Hex("assets-v1"),
  };

  it("never certifies target_device_budget from desktop dual-viewport emulation and never lets craft diagnostics impersonate human_preference", () => {
    const browserEv = makeValidEvidence({
      contentIdentity,
      driverKind: "browser_playwright",
      taskScope: "full_integration",
      passed: true,
      requirementIds: ["req-drift"],
    });

    const report = buildFourLayerQualificationReport({
      projectId: "proj-honest",
      checkpointId: "chk-1",
      contentIdentity,
      engineering: {
        buildSucceeded: true,
        assetIntegrityOk: true,
        offlineCompliant: true,
        evidenceRecords: [browserEv],
      },
      explicitRequirements: {
        requirements: [{ requirementId: "req-drift", text: "Drift and boost", mustPreserve: true }],
        evidenceRecords: [browserEv],
      },
      targetDeviceBudget: {
        measurements: [
          {
            profileId: "desktop_baseline",
            captureEnvironment: "desktop_dual_viewport",
            isRealTargetDevice: false,
            rafCadence: { p95Ms: 16.5, frameOver50msRatio: 0, intervals: 600 },
            sustainedPlaytestMinutes: 10,
            memoryMonotonicLeakDetected: false,
            inputBlockedCount: 0,
            audioBlockedCount: 0,
            pauseResumeBlockedCount: 0,
          },
          {
            profileId: "ios_safari_min",
            captureEnvironment: "desktop_browser_viewport_emulation",
            isRealTargetDevice: false,
            rafCadence: { p95Ms: 17.0, frameOver50msRatio: 0, intervals: 600 },
            sustainedPlaytestMinutes: 10,
            memoryMonotonicLeakDetected: false,
            inputBlockedCount: 0,
            audioBlockedCount: 0,
            pauseResumeBlockedCount: 0,
          },
          {
            profileId: "android_chrome_min",
            captureEnvironment: "desktop_dual_viewport",
            isRealTargetDevice: false,
            rafCadence: { p95Ms: 17.0, frameOver50msRatio: 0, intervals: 600 },
            sustainedPlaytestMinutes: 10,
            memoryMonotonicLeakDetected: false,
            inputBlockedCount: 0,
            audioBlockedCount: 0,
            pauseResumeBlockedCount: 0,
          },
        ],
      },
      humanPreference: null,
      creatorArtisticChoices: ["low_contrast", "no_bloom"],
      craftDiagnostics: [
        {
          diagnosticId: "diag-contrast",
          category: "contrast",
          observedValue: 0.28,
          advisoryMessage: "Low luminance variance detected",
          relatedArtisticChoiceTag: "low_contrast",
        },
        {
          diagnosticId: "diag-bloom",
          category: "bloom",
          observedValue: false,
          advisoryMessage: "Post-process bloom is disabled",
          relatedArtisticChoiceTag: "no_bloom",
        },
      ],
    });

    expect(report.layers.engineering_runnable.status).toBe("passed");
    expect(report.layers.explicit_requirements.status).toBe("passed");
    expect(report.layers.target_device_budget.status).toBe("unverified_on_target_device");
    expect(report.layers.target_device_budget.unverifiedProfiles).toEqual([
      "desktop_baseline",
      "ios_safari_min",
      "android_chrome_min",
    ]);
    expect(report.layers.human_preference.status).toBe("unverified");

    // Craft diagnostics are separated, cannot impersonate human_preference, and respect creator artistic choices!
    expect(report.craftDiagnostics.isHumanPreferenceSubstitute).toBe(false);
    expect(report.craftDiagnostics.grantsShipAuthority).toBe(false);
    expect(report.craftDiagnostics.diagnostics.every((d) => d.respectedCreatorChoice)).toBe(true);
    expect(report.craftDiagnostics.diagnostics.every((d) => d.advisoryStatus === "suppressed_by_creator_choice")).toBe(true);

    // High-Quality badge MUST NOT be granted!
    expect(report.highQualityBadge.eligible).toBe(false);
    expect(report.highQualityBadge.blockingLayers).toContain("target_device_budget(unverified_on_target_device)");
    expect(report.highQualityBadge.blockingLayers).toContain("human_preference(unverified)");
  });

  it("grants High-Quality Work badge ONLY when all 4 independent layers pass with real device & blind human evidence", () => {
    const browserEv = makeValidEvidence({
      contentIdentity,
      driverKind: "browser_playwright",
      taskScope: "full_integration",
      passed: true,
      requirementIds: ["req-1"],
    });

    const realDeviceMeasure = (profileId: "desktop_baseline" | "ios_safari_min" | "android_chrome_min") => ({
      profileId,
      contentIdentity,
      captureEnvironment: "real_target_device" as const,
      isRealTargetDevice: true,
      rafCadence: { p95Ms: 18.2, frameOver50msRatio: 0.002, intervals: 1200 },
      gpuFps: { averageFps: 59.4, p05Fps: 55.1, measurementMethod: "metal_hud" },
      endToEndInputLatencyMs: { medianMs: 28, p95Ms: 41, measurementMethod: "high_speed_camera" },
      sustainedPlaytestMinutes: 10.5,
      memoryMonotonicLeakDetected: false,
      memoryBudgetExceeded: false,
      audioUnlockSucceeded: true,
      initialLoadSucceeded: true,
      inputActionsTested: 20,
      pauseResumeCyclesTested: 2,
      inputBlockedCount: 0,
      audioBlockedCount: 0,
      pauseResumeBlockedCount: 0,
    });

    const report = buildFourLayerQualificationReport({
      projectId: "proj-honest",
      checkpointId: "chk-final",
      contentIdentity,
      engineering: {
        buildSucceeded: true,
        assetIntegrityOk: true,
        offlineCompliant: true,
        evidenceRecords: [browserEv],
      },
      explicitRequirements: {
        requirements: [{ requirementId: "req-1", text: "Core puzzle loop", mustPreserve: true }],
        evidenceRecords: [browserEv],
      },
      targetDeviceBudget: {
        measurements: [
          realDeviceMeasure("desktop_baseline"),
          realDeviceMeasure("ios_safari_min"),
          realDeviceMeasure("android_chrome_min"),
        ],
      },
      humanPreference: {
        contentIdentity,
        pairedSamePlayState: true,
        evaluationProtocolId: "blind-eval-2026-12",
        blindProtocol: true,
        includedFullCoreLoopPlaytest: true,
        participantCount: 14,
        comprehensionPassRate: 0.93,
        visualPreferenceRate: 0.79,
        replayIntentRate: 0.86,
        disagreements: [
          {
            topic: "camera_fov_in_tight_turns",
            dissentingParticipants: 2,
            notes: "Two testers preferred a wider FOV by 4 deg.",
          },
        ],
        preregisteredThresholds: {
          minParticipants: 12,
          minComprehensionRate: 0.8,
          minVisualPreferenceRate: 0.65,
          minReplayIntentRate: 0.7,
        },
      },
    });

    expect(report.layers.engineering_runnable.status).toBe("passed");
    expect(report.layers.explicit_requirements.status).toBe("passed");
    expect(report.layers.target_device_budget.status).toBe("passed");
    expect(report.layers.human_preference.status).toBe("passed");
    expect(report.layers.human_preference.disagreements).toHaveLength(1);
    expect(report.highQualityBadge.eligible).toBe(true);
    expect(report.highQualityBadge.label).toBe("high_quality_verified");
  });

  it("rejects stale cross-version evidence, tampered evidence, and agent self-reports", () => {
    const staleEv = makeValidEvidence({
      contentIdentity: { ...contentIdentity, documentHash: sha256Hex("old-doc") },
      driverKind: "browser_playwright",
      taskScope: "full_integration",
      passed: true,
      requirementIds: ["req-1"],
    });

    const report = buildFourLayerQualificationReport({
      projectId: "proj-stale",
      contentIdentity,
      engineering: {
        buildSucceeded: true,
        assetIntegrityOk: true,
        offlineCompliant: true,
        evidenceRecords: [staleEv],
      },
      explicitRequirements: {
        requirements: [
          {
            requirementId: "req-1",
            text: "Player can complete level",
            mustPreserve: true,
            source: "agent_self_report",
          },
        ],
        evidenceRecords: [staleEv],
      },
      targetDeviceBudget: { measurements: [] },
    });

    expect(report.layers.engineering_runnable.status).toBe("unverified");
    expect(report.layers.engineering_runnable.rejectedEvidenceReasons).toHaveLength(1);
    expect(report.layers.explicit_requirements.status).toBe("unverified");
    expect(report.layers.explicit_requirements.rejectedSelfReportClaims).toHaveLength(1);
    expect(report.highQualityBadge.eligible).toBe(false);
  });
});
