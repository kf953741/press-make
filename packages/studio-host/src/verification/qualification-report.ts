import { z } from "zod";
import {
  SafeNonNegativeIntSchema,
  isValidSha256Hex,
} from "@pressmake/protocol";
import type { IntentRecord } from "../director/fast-first-playable-director.js";
import {
  VERIFICATION_MILESTONE_KINDS,
  verifyEvidenceIntegrity,
  type VerificationEvidenceRecord,
  type VerificationMilestoneKind,
  type VerificationMilestoneResult,
} from "./verification-contract.js";
import type { VerificationContentIdentity } from "./verification-scheduler.js";

// --- Four-Layer Independent Qualification Model (ADR-004) ---

export const QualificationLayerStatusSchema = z.enum([
  "passed",
  "failed",
  "unverified",
  "unverified_on_target_device",
]);
export type QualificationLayerStatus = z.infer<typeof QualificationLayerStatusSchema>;

export const QualificationDeviceProfileIdSchema = z.enum([
  "desktop_baseline",
  "ios_safari_min",
  "android_chrome_min",
]);
export type QualificationDeviceProfileId = z.infer<typeof QualificationDeviceProfileIdSchema>;

export const DEFAULT_REQUIRED_DEVICE_PROFILES: readonly QualificationDeviceProfileId[] = [
  "desktop_baseline",
  "ios_safari_min",
  "android_chrome_min",
];

// --- Layer 1: Engineering Runnable ---

export interface EngineeringRunnableInput {
  readonly buildSucceeded: boolean;
  readonly assetIntegrityOk: boolean;
  readonly offlineCompliant: boolean;
  readonly hardDefects?: readonly string[];
  readonly evidenceRecords: readonly VerificationEvidenceRecord[];
}

export interface EngineeringRunnableLayerReport {
  readonly layer: "engineering_runnable";
  readonly status: "passed" | "failed" | "unverified";
  readonly coverageScope:
    | "full_browser_and_simulation"
    | "browser_integration"
    | "boot_smoke_only"
    | "simulation_only"
    | "unverified";
  readonly fullBrowserIntegrationVerified: boolean;
  readonly buildSucceeded: boolean;
  readonly assetIntegrityOk: boolean;
  readonly offlineCompliant: boolean;
  readonly hardDefects: readonly string[];
  readonly verifiedEvidenceIds: readonly string[];
  readonly rejectedEvidenceReasons: readonly string[];
  readonly summary: string;
}

// --- Layer 2: Explicit Requirements ---

export interface ExplicitRequirementEvidenceItem {
  readonly requirementId: string;
  readonly text: string;
  readonly mustPreserve: true;
  readonly deferredStaged?: boolean;
  readonly source?: "verification_evidence" | "human_confirmation" | "agent_self_report";
  readonly verifiedByEvidenceId?: string;
  readonly humanConfirmed?: boolean;
}

export interface ExplicitRequirementsInput {
  readonly intentRecord?: IntentRecord;
  readonly requirements?: readonly ExplicitRequirementEvidenceItem[];
  readonly evidenceRecords: readonly VerificationEvidenceRecord[];
  readonly applicableMilestones?: readonly VerificationMilestoneKind[];
}

export interface RequirementCoverageEntry {
  readonly requirementId: string;
  readonly text: string;
  readonly status: "verified" | "failed" | "unverified" | "deferred_staged";
  readonly reason: string;
}

export interface ExplicitRequirementsLayerReport {
  readonly layer: "explicit_requirements";
  readonly status: "passed" | "failed" | "unverified";
  readonly requirements: readonly RequirementCoverageEntry[];
  readonly milestonesCovered: readonly VerificationMilestoneKind[];
  readonly milestonesFailed: readonly VerificationMilestoneKind[];
  readonly milestonesMissing: readonly VerificationMilestoneKind[];
  readonly inferredChoicesSeparatedCount: number;
  readonly rejectedSelfReportClaims: readonly string[];
  readonly summary: string;
}

// --- Layer 3: Target Device Budget ---

export const DeviceCaptureEnvironmentKindSchema = z.enum([
  "real_target_device",
  "desktop_browser_viewport_emulation",
  "desktop_dual_viewport",
  "headless_ci",
]);
export type DeviceCaptureEnvironmentKind = z.infer<typeof DeviceCaptureEnvironmentKindSchema>;

export interface DeviceBudgetEvidenceInput {
  readonly profileId: QualificationDeviceProfileId;
  readonly captureEnvironment: DeviceCaptureEnvironmentKind;
  readonly isRealTargetDevice: boolean;
  readonly contentIdentity?: VerificationContentIdentity;
  readonly targetHz?: number;
  readonly rafCadence?: {
    readonly p95Ms: number;
    readonly frameOver50msRatio: number;
    readonly intervals: number;
  };
  /** Separate physical/profiler GPU FPS measurement (NEVER conflated with rafCadence). */
  readonly gpuFps?: {
    readonly averageFps: number;
    readonly p05Fps: number;
    readonly measurementMethod: string;
  };
  /** Separate physical/platform end-to-end input latency (NEVER conflated with rafCadence). */
  readonly endToEndInputLatencyMs?: {
    readonly medianMs: number;
    readonly p95Ms: number;
    readonly measurementMethod: string;
  };
  readonly sustainedPlaytestMinutes: number;
  readonly memoryMonotonicLeakDetected: boolean;
  readonly memoryBudgetExceeded?: boolean;
  readonly audioUnlockSucceeded?: boolean;
  readonly initialLoadSucceeded?: boolean;
  readonly inputActionsTested?: number;
  readonly pauseResumeCyclesTested?: number;
  readonly inputBlockedCount: number;
  readonly audioBlockedCount: number;
  readonly pauseResumeBlockedCount: number;
  readonly deviceLabel?: string;
}

export interface PerDeviceBudgetVerdict {
  readonly profileId: QualificationDeviceProfileId;
  readonly status: QualificationLayerStatus;
  readonly isRealTargetDevice: boolean;
  readonly captureEnvironment: DeviceCaptureEnvironmentKind | "none";
  readonly rafCadencePassed: boolean | null;
  readonly gpuFpsMeasured: boolean;
  readonly endToEndInputLatencyMeasured: boolean;
  readonly sustainedMemoryPassed: boolean | null;
  readonly lifecycleZeroBlockingPassed: boolean | null;
  readonly reasons: readonly string[];
}

export interface TargetDeviceBudgetInput {
  readonly requiredProfiles?: readonly QualificationDeviceProfileId[];
  readonly measurements: readonly DeviceBudgetEvidenceInput[];
  readonly maxRafP95Ms?: number;
  readonly maxFrameOver50msRatio?: number;
  readonly minSustainedPlaytestMinutes?: number;
}

export interface TargetDeviceBudgetLayerReport {
  readonly layer: "target_device_budget";
  readonly status: QualificationLayerStatus;
  readonly budgetCalibrationStatus: "provisional_pending_device_calibration";
  readonly perDevice: readonly PerDeviceBudgetVerdict[];
  readonly unverifiedProfiles: readonly QualificationDeviceProfileId[];
  readonly failedProfiles: readonly QualificationDeviceProfileId[];
  readonly metricSeparationDisclaimers: readonly string[];
  readonly summary: string;
}

// --- Layer 4: Human Preference + Separate Craft Diagnostics ---

export interface HumanPreferenceDisagreement {
  readonly topic: string;
  readonly dissentingParticipants: number;
  readonly notes: string;
}

export interface HumanPreferenceThresholds {
  readonly minParticipants: number;
  readonly minComprehensionRate: number;
  readonly minVisualPreferenceRate: number;
  readonly minReplayIntentRate: number;
}

export interface HumanPreferenceEvaluationInput {
  readonly evaluationProtocolId: string;
  readonly blindProtocol: boolean;
  readonly includedFullCoreLoopPlaytest: boolean;
  readonly contentIdentity?: VerificationContentIdentity;
  readonly pairedSamePlayState?: boolean;
  readonly participantCount: number;
  readonly comprehensionPassRate: number;
  readonly visualPreferenceRate: number;
  readonly replayIntentRate: number;
  readonly disagreements: readonly HumanPreferenceDisagreement[];
  readonly preregisteredThresholds: HumanPreferenceThresholds;
  readonly budgetUsd?: number;
}

export interface CraftHeuristicDiagnosticInput {
  readonly diagnosticId: string;
  readonly category: "silhouette" | "contrast" | "bloom" | "lighting" | "palette" | "composition" | "motion";
  readonly observedValue: number | string | boolean;
  readonly advisoryMessage: string;
  /** Optional artistic choice tags that intentionally override this heuristic (e.g. "low_contrast", "no_bloom", "minimalist"). */
  readonly relatedArtisticChoiceTag?: string;
}

export interface CraftDiagnosticEntry {
  readonly diagnosticId: string;
  readonly category: CraftHeuristicDiagnosticInput["category"];
  readonly observedValue: number | string | boolean;
  readonly advisoryMessage: string;
  readonly respectedCreatorChoice: boolean;
  readonly advisoryStatus: "suggestion" | "suppressed_by_creator_choice";
}

export interface CraftDiagnosticsReport {
  /** Explicitly never substitutes for human preference or grants ship/promotion authority. */
  readonly isHumanPreferenceSubstitute: false;
  readonly grantsShipAuthority: false;
  readonly creatorArtisticChoices: readonly string[];
  readonly diagnostics: readonly CraftDiagnosticEntry[];
}

export interface HumanPreferenceLayerReport {
  readonly layer: "human_preference";
  readonly status: "passed" | "failed" | "unverified";
  readonly verificationState?: "pending_human_eval";
  readonly evaluationProtocolId: string | null;
  readonly blindProtocolVerified: boolean;
  readonly includedFullCoreLoopPlaytest: boolean;
  readonly participantCount: number;
  readonly disagreements: readonly HumanPreferenceDisagreement[];
  readonly thresholdsMet: boolean;
  readonly reasons: readonly string[];
  readonly summary: string;
}

// --- Combined Four-Layer Qualification Report & High-Quality Badge ---

export interface HighQualityWorkBadge {
  readonly eligible: boolean;
  readonly label: "high_quality_verified" | "not_eligible";
  readonly blockingLayers: readonly string[];
  readonly honestSummary: string;
}

export interface FourLayerQualificationReport {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly checkpointId?: string;
  readonly contentIdentity: VerificationContentIdentity;
  readonly layers: {
    readonly engineering_runnable: EngineeringRunnableLayerReport;
    readonly explicit_requirements: ExplicitRequirementsLayerReport;
    readonly target_device_budget: TargetDeviceBudgetLayerReport;
    readonly human_preference: HumanPreferenceLayerReport;
  };
  /** Visual heuristics kept strictly separate from human_preference and respecting creator artistic choices. */
  readonly craftDiagnostics: CraftDiagnosticsReport;
  readonly highQualityBadge: HighQualityWorkBadge;
  readonly generatedAt: string;
}

export interface BuildFourLayerQualificationInput {
  readonly projectId: string;
  readonly checkpointId?: string;
  readonly contentIdentity: VerificationContentIdentity;
  readonly engineering: EngineeringRunnableInput;
  readonly explicitRequirements: ExplicitRequirementsInput;
  readonly targetDeviceBudget: TargetDeviceBudgetInput;
  readonly humanPreference?: HumanPreferenceEvaluationInput | null;
  readonly craftDiagnostics?: readonly CraftHeuristicDiagnosticInput[];
  readonly creatorArtisticChoices?: readonly string[];
}

function validateBoundEvidenceRecords(
  records: readonly VerificationEvidenceRecord[],
  expectedContent: VerificationContentIdentity,
  projectId: string,
): { readonly valid: readonly VerificationEvidenceRecord[]; readonly rejectedReasons: readonly string[] } {
  const valid: VerificationEvidenceRecord[] = [];
  const rejectedReasons: string[] = [];

  for (const record of records) {
    const integrity = verifyEvidenceIntegrity(record);
    if (!integrity.valid) {
      rejectedReasons.push(`Evidence ${record.evidenceId}: ${integrity.reason ?? "invalid"}`);
      continue;
    }
    const id = record.keyInput;
    if (
      id.projectId !== projectId ||
      id.documentHash !== expectedContent.documentHash ||
      id.codeHash !== expectedContent.codeHash ||
      id.assetSetHash !== expectedContent.assetSetHash ||
      id.runtimePackVersion !== expectedContent.runtimePackVersion ||
      (expectedContent.artifactDigest !== undefined && id.artifactDigest !== expectedContent.artifactDigest) ||
      (expectedContent.requirementVersion !== undefined && id.requirementVersion !== expectedContent.requirementVersion) ||
      (expectedContent.compilationReceiptId !== undefined && id.compilationReceiptId !== expectedContent.compilationReceiptId) ||
      (expectedContent.sourceRev !== undefined && id.sourceRev !== expectedContent.sourceRev)
    ) {
      rejectedReasons.push(
        `Evidence ${record.evidenceId}: content identity mismatch (stale or cross-version evidence cannot be reused)`,
      );
      continue;
    }
    valid.push(record);
  }
  return { valid, rejectedReasons };
}

function evaluateEngineeringLayer(
  input: EngineeringRunnableInput,
  expectedContent: VerificationContentIdentity,
  projectId: string,
): { readonly report: EngineeringRunnableLayerReport; readonly validEvidence: readonly VerificationEvidenceRecord[] } {
  const { valid, rejectedReasons } = validateBoundEvidenceRecords(input.evidenceRecords, expectedContent, projectId);
  const hardDefects: string[] = [...(input.hardDefects ?? [])];
  if (!input.buildSucceeded) hardDefects.push("build_failed");
  if (!input.assetIntegrityOk) hardDefects.push("asset_integrity_failed");
  if (!input.offlineCompliant) hardDefects.push("offline_compliance_failed");

  for (const ev of valid) {
    hardDefects.push(...ev.hardDefects);
  }

  const hasBrowser = valid.some(
    (ev) =>
      (ev.driverKind === "browser_playwright" || ev.driverKind === "browser_electron") &&
      (ev.taskScope === "browser_integration" || ev.taskScope === "full_integration"),
  );
  const hasSimulation = valid.some((ev) => ev.driverKind === "simulation");
  const hasBootSmoke = valid.some((ev) => ev.taskScope === "instant_schema");

  let coverageScope: EngineeringRunnableLayerReport["coverageScope"] = "unverified";
  if (hasBrowser && hasSimulation) coverageScope = "full_browser_and_simulation";
  else if (hasBrowser) coverageScope = "browser_integration";
  else if (hasSimulation) coverageScope = "simulation_only";
  else if (hasBootSmoke) coverageScope = "boot_smoke_only";

  const anyEvidenceFailed = valid.some((ev) => ev.assertionResults.some((assertion) => assertion.severity === "hard_defect" && !assertion.passed));

  let status: "passed" | "failed" | "unverified";
  if (hardDefects.length > 0 || anyEvidenceFailed) {
    status = "failed";
  } else if (valid.length === 0) {
    status = "unverified";
  } else {
    status = "passed";
  }

  const fullBrowserIntegrationVerified = status === "passed" && valid.some((ev) =>
    ev.taskScope === "full_integration" && ev.driverKind !== "simulation" &&
    ev.passed && !ev.missingCoverage.includes("instant_schema_check_not_executed") &&
    ev.keyInput.environmentProfile.viewport === "desktop_and_mobile" &&
    VERIFICATION_MILESTONE_KINDS.every((m) => ev.keyInput.milestones.includes(m)),
  );
  const summary =
    status === "failed"
      ? `Engineering verification failed (${hardDefects.length} hard defect(s)).`
      : status === "unverified"
        ? "No valid content-bound engineering verification evidence recorded."
        : fullBrowserIntegrationVerified
          ? `Engineering checks passed with ${coverageScope} coverage.`
          : `Engineering checks passed only with ${coverageScope} coverage (real browser integration not yet run).`;

  return {
    validEvidence: valid,
    report: {
      layer: "engineering_runnable",
      status,
      coverageScope,
      fullBrowserIntegrationVerified,
      buildSucceeded: input.buildSucceeded,
      assetIntegrityOk: input.assetIntegrityOk,
      offlineCompliant: input.offlineCompliant,
      hardDefects: Array.from(new Set(hardDefects)),
      verifiedEvidenceIds: valid.map((e) => e.evidenceId),
      rejectedEvidenceReasons: rejectedReasons,
      summary,
    },
  };
}

function evaluateExplicitRequirementsLayer(
  input: ExplicitRequirementsInput,
  expectedContent: VerificationContentIdentity,
  projectId: string,
  fallbackValidEvidence: readonly VerificationEvidenceRecord[],
): ExplicitRequirementsLayerReport {
  const ownValidated = validateBoundEvidenceRecords(input.evidenceRecords, expectedContent, projectId).valid;
  const byId = new Map<string, VerificationEvidenceRecord>();
  for (const ev of fallbackValidEvidence) byId.set(ev.evidenceId, ev);
  for (const ev of ownValidated) byId.set(ev.evidenceId, ev);
  const validEvidence = [...byId.values()];

  const milestoneMap = new Map<VerificationMilestoneKind, VerificationMilestoneResult[]>();
  for (const ev of validEvidence) {
    for (const mr of ev.milestoneResults) {
      const list = milestoneMap.get(mr.milestone) ?? [];
      list.push(mr);
      milestoneMap.set(mr.milestone, list);
    }
  }

  const applicableMilestones =
    input.applicableMilestones && input.applicableMilestones.length > 0
      ? input.applicableMilestones
      : VERIFICATION_MILESTONE_KINDS;

  const milestonesCovered: VerificationMilestoneKind[] = [];
  const milestonesFailed: VerificationMilestoneKind[] = [];
  const milestonesMissing: VerificationMilestoneKind[] = [];

  for (const m of applicableMilestones) {
    const runs = milestoneMap.get(m);
    if (!runs || runs.length === 0) {
      milestonesMissing.push(m);
      continue;
    }
    if (runs.some((r) => r.status === "failed")) {
      milestonesFailed.push(m);
    } else if (runs.some((r) => r.status === "passed" && r.assertionResults.some((a) => a.severity !== "diagnostic"))) {
      milestonesCovered.push(m);
    } else {
      milestonesMissing.push(m);
    }
  }

  const rejectedSelfReportClaims: string[] = [];

  const requirementItems: ExplicitRequirementEvidenceItem[] = input.requirements
    ? [...input.requirements]
    : (input.intentRecord?.explicitRequirements ?? []).map((req) => ({
        requirementId: req.id,
        text: req.text,
        mustPreserve: true as const,
        deferredStaged: !req.deliveredInFirstPlayable,
      }));

  const requirements: RequirementCoverageEntry[] = [];
  for (const req of requirementItems) {
    if (req.deferredStaged) {
      requirements.push({
        requirementId: req.requirementId,
        text: req.text,
        status: "deferred_staged",
        reason: "Explicitly scheduled for a later staged delivery phase (preserved, not silently dropped).",
      });
      continue;
    }
    if (req.source === "agent_self_report") {
      rejectedSelfReportClaims.push(
        `Requirement "${req.requirementId}": agent self-report rejected; replayable evidence or human confirmation required.`,
      );
      requirements.push({
        requirementId: req.requirementId,
        text: req.text,
        status: "unverified",
        reason: "Agent self-report cannot substitute for replayable verification evidence.",
      });
      continue;
    }

    const requirementEvidence = req.verifiedByEvidenceId ? validEvidence.filter((ev) => ev.evidenceId === req.verifiedByEvidenceId) : validEvidence;
    const linkedAssertions = requirementEvidence.flatMap((ev) => ev.assertionResults)
      .filter((a) => a.severity !== "diagnostic" && a.requirementId === req.requirementId);
    const linkedMilestoneRuns = requirementEvidence
      .flatMap((ev) => ev.milestoneResults)
      .filter((mr) => mr.requirementIds.includes(req.requirementId));

    if (linkedAssertions.some((a) => !a.passed) || linkedMilestoneRuns.some((m) => m.status === "failed")) {
      requirements.push({
        requirementId: req.requirementId,
        text: req.text,
        status: "failed",
        reason: "One or more replayable assertions linked to this requirement failed.",
      });
    } else if (
      (linkedAssertions.length > 0 && linkedAssertions.every((a) => a.passed)) ||
      (req.source === "human_confirmation" && req.humanConfirmed === true)
    ) {
      requirements.push({
        requirementId: req.requirementId,
        text: req.text,
        status: "verified",
        reason: req.humanConfirmed
          ? "Confirmed via explicit human verification."
          : `Verified by ${Math.max(linkedAssertions.length, linkedMilestoneRuns.length)} replayable assertion/milestone check(s).`,
      });
    } else {
      requirements.push({
        requirementId: req.requirementId,
        text: req.text,
        status: "unverified",
        reason: "No replayable assertion or milestone result bound to this requirement yet.",
      });
    }
  }

  const hasFailed =
    milestonesFailed.length > 0 || requirements.some((r) => r.status === "failed");
  const hasUnverified =
    milestonesMissing.length > 0 || requirements.some((r) => r.status === "unverified");

  const status: "passed" | "failed" | "unverified" = hasFailed
    ? "failed"
    : hasUnverified || (requirements.length === 0 && milestonesCovered.length === 0)
      ? "unverified"
      : "passed";

  return {
    layer: "explicit_requirements",
    status,
    requirements,
    milestonesCovered,
    milestonesFailed,
    milestonesMissing,
    inferredChoicesSeparatedCount: input.intentRecord?.inferredChoices.length ?? 0,
    rejectedSelfReportClaims,
    summary:
      status === "passed"
        ? `All active explicit requirements and ${milestonesCovered.length} milestone(s) verified.`
        : status === "failed"
          ? `Explicit requirements failed (${milestonesFailed.length} failed milestone(s)).`
          : `Explicit requirements incomplete (${milestonesMissing.length} missing milestone(s), ${requirements.filter((r) => r.status === "unverified").length} unverified requirement(s)).`,
  };
}

function evaluateTargetDeviceBudgetLayer(
  input: TargetDeviceBudgetInput,
  expectedContent: VerificationContentIdentity,
): TargetDeviceBudgetLayerReport {
  const requiredProfiles =
    input.requiredProfiles && input.requiredProfiles.length > 0
      ? input.requiredProfiles
      : DEFAULT_REQUIRED_DEVICE_PROFILES;
  const maxRafP95Ms = input.maxRafP95Ms ?? 25;
  const maxFrameOver50msRatio = input.maxFrameOver50msRatio ?? 0.01;
  const minSustainedMinutes = input.minSustainedPlaytestMinutes ?? 10;

  const perDevice: PerDeviceBudgetVerdict[] = [];
  const unverifiedProfiles: QualificationDeviceProfileId[] = [];
  const failedProfiles: QualificationDeviceProfileId[] = [];

  for (const profileId of requiredProfiles) {
    const candidates = input.measurements.filter((m) => m.profileId === profileId);
    if (candidates.length === 0) {
      unverifiedProfiles.push(profileId);
      perDevice.push({
        profileId,
        status: "unverified_on_target_device",
        isRealTargetDevice: false,
        captureEnvironment: "none",
        rafCadencePassed: null,
        gpuFpsMeasured: false,
        endToEndInputLatencyMeasured: false,
        sustainedMemoryPassed: null,
        lifecycleZeroBlockingPassed: null,
        reasons: [`No real-device measurement recorded for "${profileId}".`],
      });
      continue;
    }

    // Prefer the latest real_target_device entry; desktop dual-viewport emulation NEVER certifies real target devices!
    const realMeasurements = candidates.filter(
      (m) => m.isRealTargetDevice && m.captureEnvironment === "real_target_device" && contentMatches(m.contentIdentity, expectedContent),
    );
    const realMeasurement = realMeasurements.at(-1);
    if (!realMeasurement) {
      const emulated = candidates[0]!;
      unverifiedProfiles.push(profileId);
      perDevice.push({
        profileId,
        status: "unverified_on_target_device",
        isRealTargetDevice: false,
        captureEnvironment: emulated.captureEnvironment,
        rafCadencePassed: null,
        gpuFpsMeasured: Boolean(emulated.gpuFps),
        endToEndInputLatencyMeasured: Boolean(emulated.endToEndInputLatencyMs),
        sustainedMemoryPassed: null,
        lifecycleZeroBlockingPassed: null,
        reasons: [
          `No content-bound real-device capture for "${profileId}". Capture environment: "${emulated.captureEnvironment}".`,
        ],
      });
      continue;
    }

    const reasons: string[] = [];
    const rafCadencePassed = Boolean(
      realMeasurement.rafCadence &&
        Number.isFinite(realMeasurement.rafCadence.p95Ms) &&
        realMeasurement.rafCadence.p95Ms > 0 &&
        Number.isFinite(realMeasurement.rafCadence.frameOver50msRatio) &&
        realMeasurement.rafCadence.frameOver50msRatio >= 0 &&
        realMeasurement.rafCadence.frameOver50msRatio <= 1 &&
        realMeasurement.rafCadence.intervals >= 10 &&
        realMeasurement.rafCadence.p95Ms <= maxRafP95Ms &&
        realMeasurement.rafCadence.frameOver50msRatio < maxFrameOver50msRatio,
    );
    if (!realMeasurement.rafCadence) {
      reasons.push("Missing rAF cadence sample.");
    } else {
      if (realMeasurement.rafCadence.p95Ms > maxRafP95Ms) {
        reasons.push(
          `rAF cadence p95 (${realMeasurement.rafCadence.p95Ms}ms) exceeds provisional budget (${maxRafP95Ms}ms).`,
        );
      }
      if (realMeasurement.rafCadence.frameOver50msRatio >= maxFrameOver50msRatio) {
        reasons.push(
          `rAF frame >50ms ratio (${realMeasurement.rafCadence.frameOver50msRatio}) must be strictly < ${maxFrameOver50msRatio}.`,
        );
      }
    }

    const sustainedMemoryPassed =
      Number.isFinite(realMeasurement.sustainedPlaytestMinutes) &&
      realMeasurement.sustainedPlaytestMinutes >= minSustainedMinutes &&
      !realMeasurement.memoryMonotonicLeakDetected && realMeasurement.memoryBudgetExceeded === false;
    if (realMeasurement.sustainedPlaytestMinutes < minSustainedMinutes) {
      reasons.push(
        `Sustained playtest duration (${realMeasurement.sustainedPlaytestMinutes} min) < required ${minSustainedMinutes} min.`,
      );
    }
    if (realMeasurement.memoryMonotonicLeakDetected) {
      reasons.push("Monotonic heap memory growth detected during sustained playtest.");
    }
    if (realMeasurement.memoryBudgetExceeded !== false) reasons.push("Sustained memory budget failed or was not measured.");

    const lifecycleZeroBlockingPassed =
      realMeasurement.inputBlockedCount === 0 &&
      realMeasurement.initialLoadSucceeded === true &&
      Number.isSafeInteger(realMeasurement.inputActionsTested) && realMeasurement.inputActionsTested! > 0 &&
      realMeasurement.audioUnlockSucceeded === true &&
      Number.isSafeInteger(realMeasurement.pauseResumeCyclesTested) && realMeasurement.pauseResumeCyclesTested! > 0 &&
      realMeasurement.audioBlockedCount === 0 &&
      realMeasurement.pauseResumeBlockedCount === 0;
    if (!lifecycleZeroBlockingPassed) {
      reasons.push(
        `Lifecycle blocking detected (input=${realMeasurement.inputBlockedCount}, audio=${realMeasurement.audioBlockedCount}, pauseResume=${realMeasurement.pauseResumeBlockedCount}).`,
      );
    }

    const devicePassed = rafCadencePassed && sustainedMemoryPassed && lifecycleZeroBlockingPassed;
    if (!devicePassed) failedProfiles.push(profileId);

    perDevice.push({
      profileId,
      status: devicePassed ? "passed" : "failed",
      isRealTargetDevice: true,
      captureEnvironment: "real_target_device",
      rafCadencePassed,
      gpuFpsMeasured: Boolean(realMeasurement.gpuFps),
      endToEndInputLatencyMeasured: Boolean(realMeasurement.endToEndInputLatencyMs),
      sustainedMemoryPassed,
      lifecycleZeroBlockingPassed,
      reasons,
    });
  }

  let status: QualificationLayerStatus;
  if (failedProfiles.length > 0) status = "failed";
  else if (unverifiedProfiles.length > 0) status = "unverified_on_target_device";
  else status = "passed";

  return {
    layer: "target_device_budget",
    status,
    budgetCalibrationStatus: "provisional_pending_device_calibration",
    perDevice,
    unverifiedProfiles,
    failedProfiles,
    metricSeparationDisclaimers: [
      "rAF callback cadence is explicitly distinct from GPU presentation FPS and end-to-end input latency.",
      "Desktop browser dual-viewport emulation is NEVER treated as real mobile target-device certification.",
    ],
    summary:
      status === "passed"
        ? `Real target device budgets satisfied across ${requiredProfiles.join(", ")}.`
        : status === "failed"
          ? `Target device budget failed on: ${failedProfiles.join(", ")}.`
          : `Target device performance unverified on real hardware for: ${unverifiedProfiles.join(", ")}.`,
  };
}

function contentMatches(identity: VerificationContentIdentity | undefined, expected: VerificationContentIdentity): boolean {
  return identity?.documentHash === expected.documentHash && identity.codeHash === expected.codeHash &&
    identity.assetSetHash === expected.assetSetHash && identity.runtimePackVersion === expected.runtimePackVersion;
}

function evaluateHumanPreferenceLayer(
  expectedContent: VerificationContentIdentity,
  input?: HumanPreferenceEvaluationInput | null,
): HumanPreferenceLayerReport {
  if (!input) {
    return {
      layer: "human_preference",
      status: "unverified",
      verificationState: "pending_human_eval",
      evaluationProtocolId: null,
      blindProtocolVerified: false,
      includedFullCoreLoopPlaytest: false,
      participantCount: 0,
      disagreements: [],
      thresholdsMet: false,
      reasons: [
        "No blind human playtest/preference evaluation recorded. Automated visual heuristics cannot substitute for human aesthetic or replay preference.",
      ],
      summary: "Human player/art preference is unverified (blind human evaluation required).",
    };
  }

  const reasons: string[] = [];
  const thresholds = input.preregisteredThresholds;
  const validProtocol = Boolean(input.evaluationProtocolId.trim()) &&
    input.pairedSamePlayState === true && contentMatches(input.contentIdentity, expectedContent) &&
    Number.isSafeInteger(input.participantCount) && Number.isSafeInteger(thresholds.minParticipants) && thresholds.minParticipants >= 1 &&
    [input.comprehensionPassRate, input.visualPreferenceRate, input.replayIntentRate, thresholds.minComprehensionRate,
      thresholds.minVisualPreferenceRate, thresholds.minReplayIntentRate].every((rate) => Number.isFinite(rate) && rate >= 0 && rate <= 1);
  if (!validProtocol) reasons.push("Missing or invalid content-bound evaluation protocol, paired play state or sample data.");
  if (!input.blindProtocol) {
    reasons.push("Evaluation was not run under a blind protocol.");
  }
  if (!input.includedFullCoreLoopPlaytest) {
    reasons.push("Evaluation did not include full core-loop playtesting (paired screenshots alone are insufficient).");
  }
  if (input.participantCount < input.preregisteredThresholds.minParticipants) {
    reasons.push(
      `Participant count (${input.participantCount}) is below pre-registered minimum (${input.preregisteredThresholds.minParticipants}).`,
    );
  }
  if (input.comprehensionPassRate < input.preregisteredThresholds.minComprehensionRate) {
    reasons.push(
      `Comprehension rate (${input.comprehensionPassRate}) < threshold (${input.preregisteredThresholds.minComprehensionRate}).`,
    );
  }
  if (input.visualPreferenceRate < input.preregisteredThresholds.minVisualPreferenceRate) {
    reasons.push(
      `Visual preference rate (${input.visualPreferenceRate}) < threshold (${input.preregisteredThresholds.minVisualPreferenceRate}).`,
    );
  }
  if (input.replayIntentRate < input.preregisteredThresholds.minReplayIntentRate) {
    reasons.push(
      `Replay intent rate (${input.replayIntentRate}) < threshold (${input.preregisteredThresholds.minReplayIntentRate}).`,
    );
  }

  const sufficientProtocol =
    validProtocol &&
    input.blindProtocol &&
    input.includedFullCoreLoopPlaytest &&
    input.participantCount >= input.preregisteredThresholds.minParticipants;
  const thresholdsMet = reasons.length === 0;

  let status: "passed" | "failed" | "unverified";
  if (thresholdsMet) status = "passed";
  else if (!sufficientProtocol) status = "unverified";
  else status = "failed";

  return {
    layer: "human_preference",
    status,
    evaluationProtocolId: input.evaluationProtocolId,
    blindProtocolVerified: input.blindProtocol,
    includedFullCoreLoopPlaytest: input.includedFullCoreLoopPlaytest,
    participantCount: input.participantCount,
    disagreements: structuredClone([...input.disagreements]),
    thresholdsMet,
    reasons,
    summary:
      status === "passed"
        ? `Blind human evaluation passed (n=${input.participantCount}, ${input.disagreements.length} disagreement note(s) preserved).`
        : status === "failed"
          ? `Blind human evaluation did not meet pre-registered preference thresholds (n=${input.participantCount}).`
          : `Human preference evaluation incomplete or below minimum blind protocol requirements.`,
  };
}

function buildCraftDiagnostics(
  diagnostics: readonly CraftHeuristicDiagnosticInput[] | undefined,
  creatorArtisticChoices: readonly string[] | undefined,
): CraftDiagnosticsReport {
  const choiceSet = new Set((creatorArtisticChoices ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean));
  const entries: CraftDiagnosticEntry[] = (diagnostics ?? []).map((d) => {
    const tag = d.relatedArtisticChoiceTag?.trim().toLowerCase();
    const respectedCreatorChoice = Boolean(tag && choiceSet.has(tag));
    return {
      diagnosticId: d.diagnosticId,
      category: d.category,
      observedValue: d.observedValue,
      advisoryMessage: d.advisoryMessage,
      respectedCreatorChoice,
      advisoryStatus: respectedCreatorChoice ? "suppressed_by_creator_choice" : "suggestion",
    };
  });
  return {
    isHumanPreferenceSubstitute: false,
    grantsShipAuthority: false,
    creatorArtisticChoices: [...(creatorArtisticChoices ?? [])],
    diagnostics: entries,
  };
}

/**
 * Builds the ADR-004 Four-Layer Independent Qualification Report.
 *
 * Strictly prevents cross-layer impersonation:
 * - No universal "100 = ship" score;
 * - Visual heuristics live in `craftDiagnostics` and respect creator artistic choices;
 * - Desktop dual-viewport emulation maps to `unverified_on_target_device`;
 * - `highQualityBadge.eligible` becomes `true` ONLY when all 4 layers independently pass
 *   with valid, content-bound evidence (including real browser integration + real target device + blind human eval).
 */
export function buildFourLayerQualificationReport(
  input: BuildFourLayerQualificationInput,
): FourLayerQualificationReport {
  if (
    !isValidSha256Hex(input.contentIdentity.documentHash) ||
    !isValidSha256Hex(input.contentIdentity.codeHash) ||
    !isValidSha256Hex(input.contentIdentity.assetSetHash)
  ) {
    throw new Error("contentIdentity hashes must be valid 64-char SHA-256 hex strings");
  }

  const { report: engineering_runnable, validEvidence } = evaluateEngineeringLayer(
    input.engineering,
    input.contentIdentity,
    input.projectId,
  );
  const explicit_requirements = evaluateExplicitRequirementsLayer(
    input.explicitRequirements,
    input.contentIdentity,
    input.projectId,
    validEvidence,
  );
  const target_device_budget = evaluateTargetDeviceBudgetLayer(input.targetDeviceBudget, input.contentIdentity);
  const human_preference = evaluateHumanPreferenceLayer(input.contentIdentity, input.humanPreference);
  const craftDiagnostics = buildCraftDiagnostics(input.craftDiagnostics, input.creatorArtisticChoices);

  const blockingLayers: string[] = [];
  if (engineering_runnable.status !== "passed" || !engineering_runnable.fullBrowserIntegrationVerified) {
    blockingLayers.push(
      engineering_runnable.status === "passed"
        ? "engineering_runnable(browser_integration_missing)"
        : `engineering_runnable(${engineering_runnable.status})`,
    );
  }
  if (explicit_requirements.status !== "passed") {
    blockingLayers.push(`explicit_requirements(${explicit_requirements.status})`);
  }
  if (target_device_budget.status === "passed" && !DEFAULT_REQUIRED_DEVICE_PROFILES.every((profile) =>
    target_device_budget.perDevice.some((device) => device.profileId === profile && device.status === "passed"))) {
    blockingLayers.push("target_device_budget(incomplete_minimum_profile_coverage)");
  } else if (target_device_budget.status !== "passed") {
    blockingLayers.push(`target_device_budget(${target_device_budget.status})`);
  }
  if (human_preference.status !== "passed") {
    blockingLayers.push(`human_preference(${human_preference.status})`);
  }

  const eligible = blockingLayers.length === 0;

  return {
    schemaVersion: 1,
    projectId: input.projectId,
    ...(input.checkpointId ? { checkpointId: input.checkpointId } : {}),
    contentIdentity: structuredClone(input.contentIdentity),
    layers: {
      engineering_runnable,
      explicit_requirements,
      target_device_budget,
      human_preference,
    },
    craftDiagnostics,
    highQualityBadge: {
      eligible,
      label: eligible ? "high_quality_verified" : "not_eligible",
      blockingLayers,
      honestSummary: eligible
        ? "All four independent qualification layers passed with valid content-bound evidence."
        : `Not eligible for High-Quality Work badge; blocking layers: ${blockingLayers.join(", ")}.`,
    },
    generatedAt: new Date().toISOString(),
  };
}

export const QualificationSummaryCheckSchema = z
  .object({
    schemaVersion: z.literal(1),
    eligible: z.boolean(),
    blockingCount: SafeNonNegativeIntSchema,
  })
  .strict();
