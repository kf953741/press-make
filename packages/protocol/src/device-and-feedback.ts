import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { isValidSha256Hex } from "./codec.js";
import { ReplayBookmarkSchema, ReplayMilestoneKindSchema } from "./runtime-module.js";

// ============================================================================
// 1. Minimum Supported Target Device Profiles & Provisional Budgets (ADR-004)
// ============================================================================

export const TARGET_DEVICE_PROFILE_IDS = [
  "desktop_baseline",
  "ios_safari_min",
  "android_chrome_min",
] as const;

export const TargetDeviceProfileIdSchema = z.enum(TARGET_DEVICE_PROFILE_IDS);
export type TargetDeviceProfileId = z.infer<typeof TargetDeviceProfileIdSchema>;

export const DeviceBudgetCalibrationStatusSchema = z.enum([
  "provisional_pending_device_calibration",
  "calibrated",
]);
export type DeviceBudgetCalibrationStatus = z.infer<typeof DeviceBudgetCalibrationStatusSchema>;

export const DevicePerformanceBudgetSchema = z
  .object({
    budgetStatus: DeviceBudgetCalibrationStatusSchema,
    targetHz: z.number().int().positive().max(240),
    maxRafP95Ms: z.number().finite().positive().max(100),
    /** Strictly less-than threshold (`frameOver50msRatio < maxFrameOver50msRatio`, default 0.01 = 1%). */
    maxFrameOver50msRatio: z.number().finite().positive().max(1),
    sustainedPlaytestMinMinutes: z.number().finite().positive().max(120),
    maxHeapGrowthMbOverSession: z.number().finite().nonnegative().max(1024),
    forbidMonotonicHeapLeak: z.literal(true),
    requireZeroInputAudioLifecycleBlocking: z.literal(true),
  })
  .strict();
export type DevicePerformanceBudget = z.infer<typeof DevicePerformanceBudgetSchema>;

export const TargetDeviceProfileSpecSchema = z
  .object({
    id: TargetDeviceProfileIdSchema,
    displayName: z.string().trim().min(1).max(120),
    platformFamily: z.enum(["desktop", "ios_safari", "android_chrome"]),
    minimumHardwareBaseline: z.string().trim().min(1).max(200),
    inputModalities: z.array(z.enum(["keyboard_mouse", "touch", "gamepad"])).min(1),
    budget: DevicePerformanceBudgetSchema,
    metricSeparationNotice: z.string().trim().min(1).max(400),
  })
  .strict();
export type TargetDeviceProfileSpec = z.infer<typeof TargetDeviceProfileSpecSchema>;

const SHARED_METRIC_SEPARATION_NOTICE =
  "Provisional budget uses rAF callback cadence (p95 <= 25ms, >50ms ratio < 1%) alongside 10-minute sustained memory and input/audio/pause-resume integrity. rAF cadence is NOT GPU presentation FPS and NOT end-to-end physical input latency.";

const RAW_DEVICE_PROFILES: Readonly<Record<TargetDeviceProfileId, TargetDeviceProfileSpec>> = {
  desktop_baseline: TargetDeviceProfileSpecSchema.parse({
    id: "desktop_baseline",
    displayName: "Desktop Baseline (Chrome / Edge / Safari)",
    platformFamily: "desktop",
    minimumHardwareBaseline: "Integrated GPU laptop (1280x720+, 60 Hz display)",
    inputModalities: ["keyboard_mouse", "gamepad"],
    budget: {
      budgetStatus: "provisional_pending_device_calibration",
      targetHz: 60,
      maxRafP95Ms: 25,
      maxFrameOver50msRatio: 0.01,
      sustainedPlaytestMinMinutes: 10,
      maxHeapGrowthMbOverSession: 32,
      forbidMonotonicHeapLeak: true,
      requireZeroInputAudioLifecycleBlocking: true,
    },
    metricSeparationNotice: SHARED_METRIC_SEPARATION_NOTICE,
  }),
  ios_safari_min: TargetDeviceProfileSpecSchema.parse({
    id: "ios_safari_min",
    displayName: "iOS Safari Minimum Supported Tier",
    platformFamily: "ios_safari",
    minimumHardwareBaseline: "Real iPhone A14-class (iOS Safari WebKit, touch + WebAudio unlock + background resume)",
    inputModalities: ["touch"],
    budget: {
      budgetStatus: "provisional_pending_device_calibration",
      targetHz: 60,
      maxRafP95Ms: 25,
      maxFrameOver50msRatio: 0.01,
      sustainedPlaytestMinMinutes: 10,
      maxHeapGrowthMbOverSession: 24,
      forbidMonotonicHeapLeak: true,
      requireZeroInputAudioLifecycleBlocking: true,
    },
    metricSeparationNotice: SHARED_METRIC_SEPARATION_NOTICE,
  }),
  android_chrome_min: TargetDeviceProfileSpecSchema.parse({
    id: "android_chrome_min",
    displayName: "Android Chrome Minimum Supported Tier",
    platformFamily: "android_chrome",
    minimumHardwareBaseline: "Real mid-range Android phone (Snapdragon 6xx/7xx Chrome Mobile, touch + lifecycle resume)",
    inputModalities: ["touch"],
    budget: {
      budgetStatus: "provisional_pending_device_calibration",
      targetHz: 60,
      maxRafP95Ms: 25,
      maxFrameOver50msRatio: 0.01,
      sustainedPlaytestMinMinutes: 10,
      maxHeapGrowthMbOverSession: 24,
      forbidMonotonicHeapLeak: true,
      requireZeroInputAudioLifecycleBlocking: true,
    },
    metricSeparationNotice: SHARED_METRIC_SEPARATION_NOTICE,
  }),
};

function deepFreeze<T>(obj: T): T {
  if (!obj || typeof obj !== "object") return obj;
  for (const val of Object.values(obj as Record<string, unknown>)) {
    deepFreeze(val);
  }
  return Object.freeze(obj);
}

export const MINIMUM_SUPPORTED_DEVICE_PROFILES: Readonly<
  Record<TargetDeviceProfileId, TargetDeviceProfileSpec>
> = deepFreeze(RAW_DEVICE_PROFILES);

export function getTargetDeviceProfile(profileId: TargetDeviceProfileId): TargetDeviceProfileSpec {
  return MINIMUM_SUPPORTED_DEVICE_PROFILES[profileId];
}

// ============================================================================
// 2. Honest Device Telemetry Schemas (Strict Separation of rAF vs GPU vs Input)
// ============================================================================

export const RafCadenceMeasurementSchema = z
  .object({
    metricKind: z.literal("raf_callback_cadence").default("raf_callback_cadence"),
    isGpuFps: z.literal(false).default(false),
    isEndToEndInputLatency: z.literal(false).default(false),
    intervals: z.number().int().min(10).max(1_000_000),
    measuredMs: z.number().finite().positive(),
    medianMs: z.number().finite().positive().max(2000),
    p95Ms: z.number().finite().positive().max(2000),
    worstMs: z.number().finite().positive().max(10_000),
    over50msCount: SafeNonNegativeIntSchema,
    frameOver50msRatio: z.number().finite().min(0).max(1),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.over50msCount > m.intervals) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "over50msCount cannot exceed total intervals",
      });
    }
    const expectedRatio = m.over50msCount / m.intervals;
    if (Math.abs(m.frameOver50msRatio - expectedRatio) > 0.000001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `frameOver50msRatio (${m.frameOver50msRatio}) is inconsistent with over50msCount/intervals (${expectedRatio.toFixed(6)})`,
      });
    }
    if (m.p95Ms > m.worstMs + 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "p95Ms cannot exceed worstMs",
      });
    }
  });
export type RafCadenceMeasurement = z.infer<typeof RafCadenceMeasurementSchema>;
export type RafCadenceMeasurementInput = z.input<typeof RafCadenceMeasurementSchema>;

/** Separate GPU presentation rate measurement (NEVER inferred from rAF callback cadence). */
export const GpuFpsMeasurementSchema = z
  .object({
    metricKind: z.literal("gpu_presentation_fps").default("gpu_presentation_fps"),
    measurementMethod: z.enum([
      "metal_hud",
      "android_gpu_profiler",
      "external_high_speed_camera",
    ]),
    averageGpuFps: z.number().finite().positive().max(240),
    p05GpuFps: z.number().finite().positive().max(240),
    renderMode: z.enum(["hardware", "software", "unknown"]),
  })
  .strict();
export type GpuFpsMeasurement = z.infer<typeof GpuFpsMeasurementSchema>;

/** Separate physical/platform input-to-photon latency measurement (NEVER inferred from rAF cadence). */
export const EndToEndInputLatencyMeasurementSchema = z
  .object({
    metricKind: z.literal("end_to_end_input_latency").default("end_to_end_input_latency"),
    measurementMethod: z.enum([
      "high_speed_camera",
      "hardware_probe",
    ]),
    medianMs: z.number().finite().nonnegative().max(5000),
    p95Ms: z.number().finite().nonnegative().max(5000),
  })
  .strict();
export type EndToEndInputLatencyMeasurement = z.infer<typeof EndToEndInputLatencyMeasurementSchema>;

export const HeapMemorySamplePointSchema = z
  .object({
    minute: z.number().finite().nonnegative().max(240),
    usedHeapMb: z.number().finite().nonnegative().max(16_384),
  })
  .strict();
export type HeapMemorySamplePoint = z.infer<typeof HeapMemorySamplePointSchema>;

export const SustainedPlaytestMemorySampleSchema = z
  .object({
    durationMinutes: z.number().finite().nonnegative().max(240),
    heapSnapshotsMb: z.array(HeapMemorySamplePointSchema).min(2).max(240),
    monotonicGrowthDetected: z.boolean(),
  })
  .strict()
  .superRefine((sample, ctx) => {
    for (let i = 1; i < sample.heapSnapshotsMb.length; i += 1) {
      if (sample.heapSnapshotsMb[i]!.minute <= sample.heapSnapshotsMb[i - 1]!.minute) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "heapSnapshotsMb must have strictly increasing minute timestamps",
        });
        break;
      }
    }
    if (sample.heapSnapshotsMb.at(-1)!.minute > sample.durationMinutes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Heap sample occurs after the session ended" });
    }
  });
export type SustainedPlaytestMemorySample = z.infer<typeof SustainedPlaytestMemorySampleSchema>;

export const LifecycleIntegritySampleSchema = z
  .object({
    inputActionsTested: SafeNonNegativeIntSchema.optional(),
    inputBlockedCount: SafeNonNegativeIntSchema,
    initialLoadSucceeded: z.boolean().optional(),
    audioUnlockSucceeded: z.boolean(),
    audioBlockedCount: SafeNonNegativeIntSchema,
    pauseResumeCyclesTested: SafeNonNegativeIntSchema,
    pauseResumeBlockedCount: SafeNonNegativeIntSchema,
  })
  .strict();
export type LifecycleIntegritySample = z.infer<typeof LifecycleIntegritySampleSchema>;

export const TelemetryCaptureEnvironmentSchema = z
  .object({
    kind: z.enum([
      "real_target_device",
      "desktop_browser_viewport_emulation",
      "desktop_dual_viewport",
      "headless_ci",
    ]),
    deviceModel: z.string().trim().min(1).max(120),
    osName: z.string().trim().min(1).max(64),
    osVersion: z.string().trim().min(1).max(64),
    browserName: z.string().trim().min(1).max(64),
    browserVersion: z.string().trim().min(1).max(64),
    viewportWidth: z.number().int().positive().max(16_384),
    viewportHeight: z.number().int().positive().max(16_384),
    isTouchCapable: z.boolean(),
    gpuRenderer: z.string().trim().min(1).max(160).optional(),
    renderMode: z.enum(["hardware", "software", "unknown"]).default("unknown"),
  })
  .strict();
export type TelemetryCaptureEnvironment = z.infer<typeof TelemetryCaptureEnvironmentSchema>;

export const DevicePerformanceTelemetryReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    profileId: TargetDeviceProfileIdSchema,
    captureEnvironment: TelemetryCaptureEnvironmentSchema,
    rafCadence: RafCadenceMeasurementSchema,
    gpuFps: GpuFpsMeasurementSchema.optional(),
    endToEndInputLatencyMs: EndToEndInputLatencyMeasurementSchema.optional(),
    sustainedMemory: SustainedPlaytestMemorySampleSchema,
    lifecycle: LifecycleIntegritySampleSchema,
    capturedAt: z.string().datetime(),
  })
  .strict();
export type DevicePerformanceTelemetryReport = z.infer<typeof DevicePerformanceTelemetryReportSchema>;
export type DevicePerformanceTelemetryReportInput = z.input<typeof DevicePerformanceTelemetryReportSchema>;

export interface DevicePerformanceBudgetEvaluation {
  readonly profileId: TargetDeviceProfileId;
  readonly verdict: "passed" | "failed" | "unverified_on_target_device";
  readonly passed: boolean;
  readonly budgetCalibrationStatus: DeviceBudgetCalibrationStatus;
  readonly isRealTargetDevice: boolean;
  readonly rafCadencePassed: boolean;
  readonly gpuFpsMeasured: boolean;
  readonly endToEndInputLatencyMeasured: boolean;
  readonly sustainedMemoryPassed: boolean;
  readonly monotonicHeapLeakDetected: boolean;
  readonly netHeapDeltaMb: number;
  readonly memoryBudgetExceeded: boolean;
  readonly lifecycleZeroBlockingPassed: boolean;
  readonly reasons: readonly string[];
  readonly metricSeparationDisclaimers: readonly string[];
}

/**
 * Independently checks whether heap snapshots show sustained monotonic growth across a playtest session
 * (prevents false `monotonicGrowthDetected: false` flags from hiding a real memory leak).
 */
export function detectMonotonicHeapLeak(
  snapshots: readonly HeapMemorySamplePoint[],
  maxAllowedGrowthMb: number,
): { readonly monotonicLeak: boolean; readonly netDeltaMb: number } {
  if (snapshots.length < 2) {
    return { monotonicLeak: false, netDeltaMb: 0 };
  }
  const first = snapshots[0]!.usedHeapMb;
  const last = snapshots[snapshots.length - 1]!.usedHeapMb;
  const netDeltaMb = last - first;
  let nonDecreasingSteps = 0;
  let strictIncreaseSteps = 0;
  for (let i = 1; i < snapshots.length; i += 1) {
    const delta = snapshots[i]!.usedHeapMb - snapshots[i - 1]!.usedHeapMb;
    if (delta >= -0.05) nonDecreasingSteps += 1;
    if (delta > 0.25) strictIncreaseSteps += 1;
  }
  const totalSteps = snapshots.length - 1;
  const monotonicUpward =
    totalSteps >= 3 &&
    nonDecreasingSteps === totalSteps &&
    strictIncreaseSteps >= Math.ceil(totalSteps * 0.75) &&
    netDeltaMb > maxAllowedGrowthMb;
  return { monotonicLeak: monotonicUpward || netDeltaMb > maxAllowedGrowthMb * 2, netDeltaMb };
}

/**
 * Evaluates a device performance telemetry report honestly against the profile's provisional budget.
 * Desktop viewport emulation ALWAYS yields `unverified_on_target_device` and NEVER passes target-device checks.
 */
export function evaluateDevicePerformanceBudget(
  rawReport: DevicePerformanceTelemetryReportInput,
): DevicePerformanceBudgetEvaluation {
  const report = DevicePerformanceTelemetryReportSchema.parse(rawReport);
  const profile = getTargetDeviceProfile(report.profileId);
  const budget = profile.budget;
  const disclaimers = [
    "rafCadence measures requestAnimationFrame callback intervals only; it is NOT GPU presentation FPS and NOT end-to-end physical input latency.",
    report.gpuFps
      ? `Separate GPU presentation FPS recorded via ${report.gpuFps.measurementMethod} (avg=${report.gpuFps.averageGpuFps}, p05=${report.gpuFps.p05GpuFps}).`
      : "GPU presentation FPS was not separately measured on device.",
    report.endToEndInputLatencyMs
      ? `Separate end-to-end input latency recorded via ${report.endToEndInputLatencyMs.measurementMethod} (p95=${report.endToEndInputLatencyMs.p95Ms}ms).`
      : "End-to-end physical input latency was not separately measured on device.",
  ];

  const { monotonicLeak: computedLeak, netDeltaMb } = detectMonotonicHeapLeak(
    report.sustainedMemory.heapSnapshotsMb,
    budget.maxHeapGrowthMbOverSession,
  );
  const monotonicHeapLeakDetected = report.sustainedMemory.monotonicGrowthDetected || computedLeak;
  const memoryBudgetExceeded = netDeltaMb > budget.maxHeapGrowthMbOverSession;
  const memorySampleSpan = report.sustainedMemory.heapSnapshotsMb.at(-1)!.minute - report.sustainedMemory.heapSnapshotsMb[0]!.minute;

  const rafCadencePassed =
    report.rafCadence.p95Ms <= budget.maxRafP95Ms &&
    report.rafCadence.over50msCount / report.rafCadence.intervals < budget.maxFrameOver50msRatio;
  const sustainedMemoryPassed =
    memorySampleSpan >= budget.sustainedPlaytestMinMinutes && !memoryBudgetExceeded &&
    !monotonicHeapLeakDetected;
  const lifecycleZeroBlockingPassed =
    (report.lifecycle.inputActionsTested ?? 0) > 0 && report.lifecycle.initialLoadSucceeded === true &&
    report.lifecycle.inputBlockedCount === 0 &&
    report.lifecycle.audioUnlockSucceeded &&
    report.lifecycle.audioBlockedCount === 0 &&
    report.lifecycle.pauseResumeCyclesTested >= 1 &&
    report.lifecycle.pauseResumeBlockedCount === 0;

  const capture = report.captureEnvironment;
  const os = capture.osName.toLowerCase();
  const browser = capture.browserName.toLowerCase();
  const compatible = profile.platformFamily === "ios_safari"
    ? os === "ios" && browser === "safari" && capture.isTouchCapable
    : profile.platformFamily === "android_chrome"
      ? os === "android" && browser === "chrome" && capture.isTouchCapable
      : ["macos", "windows", "linux"].includes(os) && ["chrome", "edge", "safari"].includes(browser);
  if (capture.kind !== "real_target_device" || !compatible) {
    return {
      profileId: report.profileId,
      verdict: "unverified_on_target_device",
      passed: false,
      budgetCalibrationStatus: budget.budgetStatus,
      isRealTargetDevice: false,
      rafCadencePassed,
      gpuFpsMeasured: Boolean(report.gpuFps),
      endToEndInputLatencyMeasured: Boolean(report.endToEndInputLatencyMs),
      sustainedMemoryPassed,
      monotonicHeapLeakDetected,
      netHeapDeltaMb: netDeltaMb,
      memoryBudgetExceeded,
      lifecycleZeroBlockingPassed,
      reasons: [
        `Capture environment "${report.captureEnvironment.kind}" cannot certify real target device "${report.profileId}".`,
      ],
      metricSeparationDisclaimers: disclaimers,
    };
  }

  const reasons: string[] = [];
  if (report.rafCadence.p95Ms > budget.maxRafP95Ms) {
    reasons.push(`rAF p95 (${report.rafCadence.p95Ms}ms) exceeds budget (${budget.maxRafP95Ms}ms).`);
  }
  if (report.rafCadence.over50msCount / report.rafCadence.intervals >= budget.maxFrameOver50msRatio) {
    reasons.push(
      `frameOver50msRatio (${report.rafCadence.frameOver50msRatio}) must be strictly < ${budget.maxFrameOver50msRatio}.`,
    );
  }
  if (memorySampleSpan < budget.sustainedPlaytestMinMinutes) {
    reasons.push(
      `Sustained playtest memory sample span (${memorySampleSpan} min) < required ${budget.sustainedPlaytestMinMinutes} min.`,
    );
  }
  if (monotonicHeapLeakDetected) {
    reasons.push(`Monotonic heap growth detected (netDeltaMb=${netDeltaMb} MB).`);
  }
  if (memoryBudgetExceeded) reasons.push(`Net heap growth (${netDeltaMb} MB) exceeds budget (${budget.maxHeapGrowthMbOverSession} MB).`);
  if (!report.lifecycle.audioUnlockSucceeded) {
    reasons.push("Audio unlock did not succeed on target device.");
  }
  if (!(report.lifecycle.inputActionsTested && report.lifecycle.inputActionsTested > 0)) reasons.push("No target-device input action was tested.");
  if (report.lifecycle.initialLoadSucceeded !== true) reasons.push("Target-device load was unsuccessful or unmeasured.");
  if (report.lifecycle.pauseResumeCyclesTested < 1) {
    reasons.push("Pause/resume lifecycle recovery was not tested.");
  }
  if (
    report.lifecycle.inputBlockedCount > 0 ||
    report.lifecycle.audioBlockedCount > 0 ||
    report.lifecycle.pauseResumeBlockedCount > 0
  ) {
    reasons.push(
      `Zero-blocking lifecycle requirement violated (input=${report.lifecycle.inputBlockedCount}, audio=${report.lifecycle.audioBlockedCount}, pauseResume=${report.lifecycle.pauseResumeBlockedCount}).`,
    );
  }

  const passed = reasons.length === 0;
  return {
    profileId: report.profileId,
    verdict: passed ? "passed" : "failed",
    passed,
    budgetCalibrationStatus: budget.budgetStatus,
    isRealTargetDevice: true,
    rafCadencePassed,
    gpuFpsMeasured: Boolean(report.gpuFps),
    endToEndInputLatencyMeasured: Boolean(report.endToEndInputLatencyMs),
    sustainedMemoryPassed,
    monotonicHeapLeakDetected,
    netHeapDeltaMb: netDeltaMb,
    memoryBudgetExceeded,
    lifecycleZeroBlockingPassed,
    reasons,
    metricSeparationDisclaimers: disclaimers,
  };
}

// ============================================================================
// 3. Fixed-Checkpoint Share Payload & Stateful Playtest Feedback Schemas
// ============================================================================

export const ShareDistributionChannelSchema = z.enum(["lan_qr", "public_static"]);
export type ShareDistributionChannel = z.infer<typeof ShareDistributionChannelSchema>;

function isPrivateShareHost(host: string): boolean {
  const [first, second] = host.split(".").map(Number);
  return host.endsWith(".local") || host.endsWith(".localhost") || host === "localhost" ||
    first === 0 || first === 10 || first === 127 || (first === 169 && second === 254) ||
    (first === 192 && second === 168) || (first === 172 && second! >= 16 && second! <= 31) ||
    /^\[(?:::|f[cd]|fe[89ab])/i.test(host);
}

export const FixedVersionSharePayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    shareId: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128),
    projectTitle: z.string().trim().min(1).max(160),
    channel: ShareDistributionChannelSchema,
    requiresCredentials: z.boolean(),
    hostingProvider: z.enum(["lan-preview", "cloudflare-pages", "github-pages", "s3-r2"]),
    isPubliclyReachable: z.boolean(),
    shareCheckpointId: z.string().trim().min(1).max(128),
    documentRevision: SafeNonNegativeIntSchema,
    artifactDigest: z.string().refine(isValidSha256Hex, "artifactDigest must be 64-char SHA-256 hex"),
    shareUrl: z
      .string()
      .trim()
      .url()
      .refine((u) => u.startsWith("http://") || u.startsWith("https://"), "shareUrl must be http(s)"),
    qrSvg: z.string().min(1).optional(),
    targetDeviceProfile: TargetDeviceProfileIdSchema,
    deploymentId: z.string().trim().min(1).max(128).optional(),
    publishedAt: z.string().datetime().optional(),
    expiresAt: z.string().datetime().optional(),
    honestChannelNotice: z.string().trim().min(1).max(400),
    createdAt: z.string().datetime(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    const url = URL.canParse(payload.shareUrl) ? new URL(payload.shareUrl) : null;
    if (!url || url.username || url.password || url.searchParams.getAll("pm_share_chk").length !== 1 ||
        url.searchParams.get("pm_share_chk") !== payload.shareCheckpointId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Share URL must bind exactly one matching checkpoint and omit URL credentials" });
    }
    if (payload.channel === "lan_qr") {
      if (payload.requiresCredentials !== false) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "lan_qr must have requiresCredentials=false" });
      }
      if (payload.isPubliclyReachable !== false) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "lan_qr cannot claim isPubliclyReachable=true (LAN cannot impersonate remote public share)",
        });
      }
      if (payload.hostingProvider !== "lan-preview") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'lan_qr must use hostingProvider="lan-preview"' });
      }
      if (payload.deploymentId || payload.publishedAt) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "LAN share cannot carry a public deployment receipt" });
      }
      if (url && (!isPrivateShareHost(url.hostname) || /^(?:localhost|0\.|127\.|\[::)/i.test(url.hostname))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "LAN QR requires a LAN-reachable address" });
      }
    } else if (payload.channel === "public_static") {
      if (payload.requiresCredentials !== true) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "public_static must honestly declare requiresCredentials=true (no fake zero-config public cloud)",
        });
      }
      if (payload.hostingProvider === "lan-preview") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "public_static cannot use lan-preview as hostingProvider",
        });
      }
      if (!payload.deploymentId || !payload.publishedAt || !payload.isPubliclyReachable) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "public_static requires verified deploymentId and publishedAt receipt metadata",
        });
      }
      if (url && (isPrivateShareHost(url.hostname) || !url.hostname.includes("."))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Public static share requires a public host" });
      }
    }
  });
export type FixedVersionSharePayload = z.infer<typeof FixedVersionSharePayloadSchema>;

export const PlaytestFeedbackCategorySchema = z.enum([
  "too_hard",
  "camera_blocked",
  "feel_issue",
  "visual_note",
  "bug",
]);
export type PlaytestFeedbackCategory = z.infer<typeof PlaytestFeedbackCategorySchema>;

export const PlaytestShareFeedbackSchema = z
  .object({
    schemaVersion: z.literal(1),
    feedbackId: z.string().trim().min(1).max(128),
    shareId: z.string().trim().min(1).max(128),
    shareCheckpointId: z.string().trim().min(1).max(128),
    artifactDigest: z.string().refine(isValidSha256Hex, "artifactDigest must be 64-char SHA-256 hex"),
    sceneId: z.string().trim().min(1).max(128),
    entityId: z.string().trim().min(1).max(128).optional(),
    replayBookmark: ReplayBookmarkSchema,
    reportedPlayState: z.object({
      tick: SafeNonNegativeIntSchema.optional(),
      elapsedSec: z.number().finite().nonnegative().max(86_400).optional(),
      milestone: ReplayMilestoneKindSchema.optional(),
      phase: z.string().trim().min(1).max(64).optional(),
    }).strict().optional(),
    deviceProfile: TargetDeviceProfileIdSchema,
    category: PlaytestFeedbackCategorySchema,
    note: z.string().trim().min(1).max(1000),
    telemetrySample: DevicePerformanceTelemetryReportSchema.optional(),
    submittedBy: z.string().trim().min(1).max(80).optional(),
    submittedAt: z.string().datetime(),
  })
  .strict()
  .refine((feedback) => !feedback.telemetrySample || feedback.telemetrySample.profileId === feedback.deviceProfile,
    "Feedback device profile must match attached telemetry");
export type PlaytestShareFeedback = z.infer<typeof PlaytestShareFeedbackSchema>;
export type PlaytestShareFeedbackInput = z.input<typeof PlaytestShareFeedbackSchema>;
