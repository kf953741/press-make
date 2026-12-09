/**
 * Pure benchmark aggregation, percentile math, outbound network audit,
 * software-rendering classification, regression gate evaluation, and
 * JSON/Markdown report formatting for the Round 4 Lane R4-A Packaged Desktop
 * Novice Journey harness.
 *
 * Intentionally free of Electron runtime imports so it can run inside Electron
 * Main, Node CLI runners (`run-smoke.mjs`), and Vitest unit tests.
 */

import net from "node:net";

export type OsFileCacheState = "cold" | "warm" | "mixed" | "unknown";

export type ClockworkJourneyPresetId = "puzzle-box" | "brass-clock";
export type HarborJourneyPresetId = "harbor-delivery";
export type NoviceJourneyPresetId = ClockworkJourneyPresetId | HarborJourneyPresetId;

export interface RenderBackendInfo {
  readonly backend: string;
  readonly renderer: string | null;
  readonly vendor: string | null;
  readonly softwareRendering: boolean;
  readonly gpuFeatureStatus?: Readonly<Record<string, string>>;
}

export interface OutboundRequestAttempt {
  readonly timestampMs: number;
  readonly phase: "boot" | "post_submit";
  readonly transport: "electron_session" | "node_fetch" | "node_net";
  readonly target: string;
  readonly blocked: boolean;
  readonly resourceType?: string;
}

export interface OutboundAuditSummary {
  readonly bootDiscoveryAttempts: readonly OutboundRequestAttempt[];
  readonly postSubmitAttempts: readonly OutboundRequestAttempt[];
  readonly totalBlockedCount: number;
  readonly bootDiscoveryCount: number;
  readonly postSubmitExternalCount: number;
  readonly unblockedCount: number;
  readonly allNonLoopbackRejected: boolean;
  readonly passed: boolean;
}

export interface ZeroCallAuditSummary {
  readonly builds: number | null;
  readonly agentCalls: number | null;
  readonly remoteMediaCalls: number | null;
  readonly modelCalls: number | null;
  readonly passed: boolean;
}

export interface MetricDistribution {
  readonly count: number;
  readonly minMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
  readonly meanMs: number | null;
  readonly samplesMs: readonly number[];
}

export interface StartupSampleRecord {
  readonly sampleIndex: number;
  readonly ok: boolean;
  readonly processStartToWelcomeInteractiveMs: number | null;
  readonly renderBackend?: RenderBackendInfo;
  readonly outboundAttempts?: readonly OutboundRequestAttempt[];
  readonly error?: string;
}

export interface CreateFlowSampleRecord {
  readonly sampleIndex: number;
  readonly presetId: NoviceJourneyPresetId;
  readonly prompt: string;
  readonly ok: boolean;
  readonly submitToPlanningMs: number | null;
  readonly submitToHostSealedV1Ms: number | null;
  readonly submitToFirstFrameMs: number | null;
  readonly submitToFirstEffectiveInputMs: number | null;
  readonly renderBackend?: RenderBackendInfo;
  readonly outboundAttempts?: readonly OutboundRequestAttempt[];
  readonly error?: string;
}

export interface WarmEditSampleRecord {
  readonly sampleIndex: number;
  readonly prompt: string;
  readonly entityId: string;
  readonly ok: boolean;
  readonly submitToHostAckMs: number | null;
  readonly documentRevision?: number;
  readonly operationId?: string;
  readonly renderBackend?: RenderBackendInfo;
  readonly error?: string;
}

export interface PointEditCheckResult {
  readonly kind: "color" | "scale" | "camera_zoom" | "camera_distance";
  readonly prompt: string;
  readonly targetEntityId: string;
  readonly expectedValue: string | number;
  readonly observedValue: string | number | null;
  readonly operationId: string | null;
  readonly documentRevision: number | null;
  readonly hostAckConfirmed: boolean;
  readonly pixelDeltaVerified: boolean;
  readonly siblingUntouched: boolean;
  readonly visibleFeedbackVerified: boolean;
  readonly latencyMs: number | null;
  readonly detail?: string;
}

export interface ReopenVerificationResult {
  readonly relaunchedProcess: boolean;
  readonly reopenedFromRecentProjects: boolean;
  readonly previousProjectSessionId: string;
  readonly reopenedProjectSessionId: string;
  readonly newSessionIdConfirmed: boolean;
  readonly previousV1DigestHex: string;
  readonly reopenedV1DigestHex: string;
  readonly sameV1Digest: boolean;
  readonly ledgerRevisionCount: number;
  readonly draftReplayedAllAcked: boolean;
  readonly activeRuntimeRevision: number;
  readonly lastStageAckRevision: number;
  readonly documentRevision: number;
  readonly editedPropsPreserved: boolean;
  readonly renderedPixelsVerified: boolean;
  readonly stillPlayableAfterReopen: boolean;
  readonly detail?: string;
}

export interface JourneyPresetVerification {
  readonly presetId: NoviceJourneyPresetId;
  readonly skeletonId?: string;
  readonly prompt: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly workspaceDir: string;
  readonly v1Revision: number;
  readonly ledgerRevisionCount: number;
  readonly v1ArtifactDigestHex: string;
  readonly seed: number;
  readonly sceneId: string;
  readonly bridgeMode: string;
  readonly frameReady: boolean;
  readonly dualViewportMandatoryGatesPassed: boolean;
  readonly playStartVerified: boolean;
  readonly gearInputChangedState: boolean;
  readonly buoysPassedVerified?: boolean;
  readonly deliveryVerified?: boolean;
  readonly pointEdits: readonly PointEditCheckResult[];
  readonly undoVerified: boolean;
  readonly redoVerified: boolean;
  readonly inGameRestartVerified: boolean;
  readonly staleSelectionRejected: boolean;
  readonly postSwitchLateAckRejected: boolean;
  readonly reopenVerification: ReopenVerificationResult | null;
  readonly zeroCallAudit: ZeroCallAuditSummary;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

export interface NoviceJourneyEnvironmentInfo {
  readonly platform: string;
  readonly arch: string;
  readonly osRelease?: string;
  readonly cpuModel?: string;
  readonly cpuCount?: number;
  readonly electronVersion: string;
  readonly nodeVersion: string;
  readonly appVersion?: string;
  readonly mode: "dev" | "packaged";
  readonly executablePath?: string;
}

export interface NoviceJourneyThresholds {
  readonly planningP95MaxMs: number;
  readonly warmEditP95MaxMs: number;
  readonly minWarmEditSamples: number;
  readonly startupRegressionPct: number;
  readonly startupRegressionFloorMs: number;
  readonly firstFrameRegressionPct: number;
  readonly firstFrameRegressionFloorMs: number;
  readonly firstInputRegressionPct: number;
  readonly firstInputRegressionFloorMs: number;
}

export const DEFAULT_NOVICE_JOURNEY_THRESHOLDS: NoviceJourneyThresholds = {
  planningP95MaxMs: 25,
  warmEditP95MaxMs: 100,
  minWarmEditSamples: 30,
  startupRegressionPct: 0.1,
  startupRegressionFloorMs: 150,
  firstFrameRegressionPct: 0.1,
  firstFrameRegressionFloorMs: 250,
  firstInputRegressionPct: 0.1,
  firstInputRegressionFloorMs: 250,
};

export interface BaselineRegressionCheck {
  readonly metric: "startup_welcome_interactive_p95" | "create_first_frame_p95" | "create_first_input_p95";
  readonly rendering: "hardware" | "software";
  readonly baselineP95Ms: number;
  readonly candidateP95Ms: number | null;
  readonly deltaMs: number | null;
  readonly allowedMaxP95Ms: number;
  readonly passed: boolean;
}

export interface HarborRelativeComparisonCheck {
  readonly metric: "harbor_first_frame_vs_clockwork_p95";
  readonly rendering: "hardware" | "software";
  readonly clockworkBaselineP95Ms: number;
  readonly harborP95Ms: number | null;
  readonly allowedMaxP95Ms: number;
  readonly passed: boolean;
}

export interface HarborJourneyBucket {
  readonly createFlow: {
    readonly requestedSamples: number;
    readonly succeededSamples: number;
    readonly failedSamples: number;
    readonly all: CreateFlowDistributions;
    readonly hardware: CreateFlowDistributions;
    readonly software: CreateFlowDistributions;
    readonly softwareSampleCount: number;
    readonly unclassifiedSampleCount: number;
  };
  readonly warmPointEdits: {
    readonly requestedSamples: number;
    readonly succeededSamples: number;
    readonly failedSamples: number;
    readonly submitToHostAck: MetricDistribution;
    readonly hardware: MetricDistribution;
    readonly software: MetricDistribution;
    readonly softwareSampleCount: number;
    readonly unclassifiedSampleCount: number;
  };
  readonly journeyVerification: JourneyPresetVerification | null;
  readonly journeyError?: string;
  readonly zeroCallAudit: ZeroCallAuditSummary;
  readonly relativeFirstFrameComparison: readonly HarborRelativeComparisonCheck[];
}

export interface NoviceJourneyGateVerdict {
  readonly id: string;
  readonly label: string;
  readonly status: "pass" | "fail" | "warn";
  readonly actual: string;
  readonly threshold: string;
  readonly detail: string;
}

export interface CreateFlowDistributions {
  readonly submitToPlanning: MetricDistribution;
  readonly submitToHostSealedV1: MetricDistribution;
  readonly submitToFirstFrame: MetricDistribution;
  readonly submitToFirstEffectiveInput: MetricDistribution;
}

export interface NoviceJourneyBenchmarkReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly environment: NoviceJourneyEnvironmentInfo;
  readonly osFileCacheState: OsFileCacheState;
  readonly renderBackend: RenderBackendInfo;
  readonly softwareRenderingDetected: boolean;
  readonly failedSamples: {
    readonly startup: number;
    readonly createFlow: number;
    readonly warmPointEdits: number;
    readonly total: number;
    readonly details: readonly string[];
  };
  readonly startup: {
    readonly requestedSamples: number;
    readonly succeededSamples: number;
    readonly failedSamples: number;
    readonly processStartToWelcomeInteractive: MetricDistribution;
    readonly hardware: MetricDistribution;
    readonly software: MetricDistribution;
    readonly softwareSampleCount: number;
    readonly unclassifiedSampleCount: number;
  };
  readonly createFlow: {
    readonly requestedSamples: number;
    readonly succeededSamples: number;
    readonly failedSamples: number;
    readonly all: CreateFlowDistributions;
    readonly hardware: CreateFlowDistributions;
    readonly software: CreateFlowDistributions;
    readonly softwareSampleCount: number;
    readonly unclassifiedSampleCount: number;
  };
  readonly warmPointEdits: {
    readonly requestedSamples: number;
    readonly succeededSamples: number;
    readonly failedSamples: number;
    readonly submitToHostAck: MetricDistribution;
    readonly hardware: MetricDistribution;
    readonly software: MetricDistribution;
    readonly softwareSampleCount: number;
    readonly unclassifiedSampleCount: number;
  };
  readonly journeyVerifications: readonly JourneyPresetVerification[];
  readonly journeyError?: string;
  readonly outboundAudit: OutboundAuditSummary;
  readonly zeroCallAudit: ZeroCallAuditSummary;
  readonly baselineComparison: readonly BaselineRegressionCheck[];
  readonly harbor?: HarborJourneyBucket;
  readonly thresholds: NoviceJourneyThresholds;
  readonly gates: readonly NoviceJourneyGateVerdict[];
  readonly ok: boolean;
}

export interface BuildNoviceJourneyReportInput {
  readonly generatedAt?: string;
  readonly environment: NoviceJourneyEnvironmentInfo;
  readonly osFileCacheState: OsFileCacheState;
  readonly renderBackend: RenderBackendInfo;
  readonly startupSamples: readonly StartupSampleRecord[];
  readonly createSamples: readonly CreateFlowSampleRecord[];
  readonly warmEditSamples: readonly WarmEditSampleRecord[];
  readonly journeyVerifications: readonly JourneyPresetVerification[];
  readonly journeyError?: string;
  readonly outboundAttempts: readonly OutboundRequestAttempt[];
  readonly zeroCallAudit: Omit<ZeroCallAuditSummary, "passed">;
  readonly baselineReport?: Pick<NoviceJourneyBenchmarkReport, "startup" | "createFlow"> | null;
  readonly thresholds?: Partial<NoviceJourneyThresholds>;
  readonly enforcePerformanceThresholds?: boolean;
  readonly includeHarbor?: boolean;
  readonly harborCreateSamples?: readonly CreateFlowSampleRecord[];
  readonly harborWarmEditSamples?: readonly WarmEditSampleRecord[];
  readonly harborJourneyVerification?: JourneyPresetVerification | null;
  readonly harborJourneyError?: string;
  readonly harborZeroCallAudit?: Omit<ZeroCallAuditSummary, "passed"> | null;
}

const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|software\s*rasterizer|microsoft\s*basic\s*render|warp|apple\s*software|mesa\s*offscreen|softpipe/i;

const SOFTWARE_GPU_STATUS_RE =
  /^(?:disabled_software|unavailable_software|software_only)$/i;

const LOCAL_SAFE_PROTOCOLS = new Set([
  "pressmake:",
  "data:",
  "blob:",
  "about:",
  "devtools:",
  "chrome-extension:",
]);

export function roundMs(value: number): number {
  return Math.abs(value) < Number.MAX_SAFE_INTEGER ? Math.round(value * 100) / 100 : value;
}

function isLatency(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Nearest-rank percentile (`ceil((p / 100) * n) - 1`), matching Press Make's
 * Phase 1 / Round 3 latency benchmark convention. Returns `null` when no finite
 * non-negative samples exist.
 */
export function computePercentile(samplesMs: readonly number[], percentile: number): number | null {
  if (!Number.isFinite(percentile) || percentile <= 0 || percentile > 100) {
    throw new RangeError(`Percentile must be in (0, 100], received ${String(percentile)}`);
  }
  const clean = samplesMs
    .filter(isLatency)
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil((percentile / 100) * clean.length) - 1));
  return roundMs(clean[idx]!);
}

export function summarizeLatencies(samplesMs: readonly number[]): MetricDistribution {
  const clean = samplesMs.filter(isLatency);
  if (clean.length === 0) {
    return {
      count: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
      meanMs: null,
      samplesMs: [],
    };
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const mean = clean.reduce((mean, value, index) => mean + (value - mean) / (index + 1), 0);
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0]!),
    p50Ms: computePercentile(sorted, 50),
    p95Ms: computePercentile(sorted, 95),
    maxMs: roundMs(sorted[sorted.length - 1]!),
    meanMs: roundMs(mean),
    samplesMs: clean.map(roundMs),
  };
}

export function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isLoopbackHostname(raw: string): boolean {
  const host = normalizeHostname(raw);
  if (host === "localhost") return true;
  if (net.isIPv4(host)) return host.startsWith("127.");
  if (!net.isIPv6(host) || host.includes("%")) return false;
  const canonical = new URL(`http://[${host}]/`).hostname;
  return canonical === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(canonical);
}

/**
 * Strictly classifies whether a URL or host string is loopback / local-only.
 * Rejects host spoofs such as `127.0.0.1.evil.test` or `localhost.evil.test`.
 */
export function isLoopbackHostOrUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (isLoopbackHostname(trimmed)) return true;
  if (trimmed.includes("://") || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }
    if (LOCAL_SAFE_PROTOCOLS.has(parsed.protocol)) {
      return true;
    }
    if (parsed.protocol === "file:") return parsed.hostname === "";
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ws:" &&
      parsed.protocol !== "wss:"
    ) {
      return false;
    }
    return isLoopbackHostname(parsed.hostname);
  }
  return false;
}

export function installNoviceNodeOfflineGuard(
  onBlocked: (transport: "node_fetch" | "node_net", target: string) => void,
): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!isLoopbackHostOrUrl(url)) {
      const target = URL.parse(url)?.origin ?? "invalid URL";
      onBlocked("node_fetch", target);
      throw new Error(`Offline novice journey blocked non-loopback fetch to ${target}`);
    }
    return originalFetch(input, init);
  };

  const originalConnect = net.Socket.prototype.connect;
  const connect = originalConnect as (...args: unknown[]) => net.Socket;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
    const [first, second] = args;
    // net.connect() passes a normalized [options, callback] tuple to Socket.connect().
    const rawOptions = Array.isArray(first) ? first[0] : first;
    const options: net.NetConnectOpts = rawOptions && typeof rawOptions === "object"
      ? rawOptions
      : typeof rawOptions === "string" && !(Number(rawOptions) >= 0)
        ? { path: rawOptions }
        : { port: rawOptions as number, ...(typeof second === "string" ? { host: second } : {}) };
    const pipe = "path" in options ? options.path : undefined;
    const host = "host" in options ? options.host : undefined;
    const blocked = pipe
      ? process.platform === "win32" && !/^\\\\[.?]\\pipe\\/i.test(pipe)
      : host && !isLoopbackHostname(host);
    if (blocked) {
      const target = pipe ? "non-local named pipe" : host!;
      onBlocked("node_net", target);
      queueMicrotask(() => this.destroy(new Error(`Offline novice journey blocked non-loopback socket to ${target}`)));
      return this;
    }
    if (!pipe && (!host || normalizeHostname(host) === "localhost")) {
      // Resolve localhost without using the OS resolver or a caller-provided DNS callback.
      const lookup: net.LookupFunction = (_hostname, lookupOptions, callback) => {
        const addresses = [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ].filter(({ family }) => !lookupOptions.family || lookupOptions.family === family);
        if (lookupOptions.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      };
      const callback = Array.isArray(first) ? first[1] : args.at(-1);
      return connect.call(this, { ...options, host: "localhost", lookup }, callback);
    }
    return connect.apply(this, args);
  };

  return () => {
    net.Socket.prototype.connect = originalConnect;
    globalThis.fetch = originalFetch;
  };
}

export function classifySoftwareRendering(input: {
  readonly backend?: string | null;
  readonly renderer?: string | null;
  readonly vendor?: string | null;
  readonly gpuFeatureStatus?: Readonly<Record<string, string>> | null;
}): boolean {
  const backend = input.backend?.trim().toLowerCase();
  if (backend === "canvas2d") return true;
  if (input.renderer && SOFTWARE_RENDERER_RE.test(input.renderer)) return true;
  if (input.vendor && SOFTWARE_RENDERER_RE.test(input.vendor)) return true;
  if (input.gpuFeatureStatus) {
    const featureKeys = backend === "webgl" || backend === "webgl2" ? [backend] : ["webgl", "webgl2", "gpu_compositing"];
    for (const key of featureKeys) {
      const value = input.gpuFeatureStatus[key];
      if (typeof value === "string" && SOFTWARE_GPU_STATUS_RE.test(value)) {
        return true;
      }
    }
  }
  return false;
}

export function buildRenderBackendInfo(input: {
  readonly backend: string;
  readonly renderer?: string | null;
  readonly vendor?: string | null;
  readonly gpuFeatureStatus?: Readonly<Record<string, string>> | null;
}): RenderBackendInfo {
  const renderer = input.renderer?.trim() || null;
  const vendor = input.vendor?.trim() || null;
  const gpuFeatureStatus = input.gpuFeatureStatus ? { ...input.gpuFeatureStatus } : undefined;
  return {
    backend: input.backend.trim() || "unknown",
    renderer,
    vendor,
    softwareRendering: classifySoftwareRendering({
      backend: input.backend,
      renderer,
      vendor,
      ...(gpuFeatureStatus ? { gpuFeatureStatus } : {}),
    }),
    ...(gpuFeatureStatus ? { gpuFeatureStatus } : {}),
  };
}

export function summarizeOutboundAudit(
  attempts: readonly OutboundRequestAttempt[],
): OutboundAuditSummary {
  const bootDiscoveryAttempts = attempts.filter((a) => a.phase === "boot");
  const postSubmitAttempts = attempts.filter((a) => a.phase === "post_submit");
  const totalBlockedCount = attempts.filter((a) => a.blocked).length;
  const unblockedCount = attempts.length - totalBlockedCount;
  const allNonLoopbackRejected = unblockedCount === 0;
  return {
    bootDiscoveryAttempts,
    postSubmitAttempts,
    totalBlockedCount,
    bootDiscoveryCount: bootDiscoveryAttempts.length,
    postSubmitExternalCount: postSubmitAttempts.length,
    unblockedCount,
    allNonLoopbackRejected,
    passed: postSubmitAttempts.length === 0 && allNonLoopbackRejected,
  };
}

export function summarizeZeroCallAudit(
  counts: Omit<ZeroCallAuditSummary, "passed">,
): ZeroCallAuditSummary {
  const validCount = (value: number | null): number | null =>
    value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const builds = validCount(counts.builds);
  const agentCalls = validCount(counts.agentCalls);
  const remoteMediaCalls = validCount(counts.remoteMediaCalls);
  const modelCalls = validCount(counts.modelCalls);
  return {
    builds,
    agentCalls,
    remoteMediaCalls,
    modelCalls,
    passed: builds === 0 && agentCalls === 0 && remoteMediaCalls === 0 && modelCalls === 0,
  };
}

export function computeRegressionAllowanceMs(
  baselineP95Ms: number,
  regressionPct: number,
  floorMs: number,
): number {
  if (![baselineP95Ms, regressionPct, floorMs].every(isLatency)) {
    throw new RangeError("Regression baseline, percentage and floor must be finite and non-negative");
  }
  return roundMs(Math.min(Number.MAX_VALUE, baselineP95Ms + Math.max(baselineP95Ms * regressionPct, floorMs)));
}

export function evaluateRegressionCheck(
  metric: BaselineRegressionCheck["metric"],
  candidateP95Ms: number | null,
  baselineP95Ms: number,
  regressionPct: number,
  floorMs: number,
  rendering: BaselineRegressionCheck["rendering"] = "hardware",
): BaselineRegressionCheck {
  const allowedMaxP95Ms = computeRegressionAllowanceMs(baselineP95Ms, regressionPct, floorMs);
  if (!isLatency(candidateP95Ms)) {
    return {
      metric,
      rendering,
      baselineP95Ms: roundMs(baselineP95Ms),
      candidateP95Ms: null,
      deltaMs: null,
      allowedMaxP95Ms,
      passed: false,
    };
  }
  const roundedCandidate = roundMs(candidateP95Ms);
  return {
    metric,
    rendering,
    baselineP95Ms: roundMs(baselineP95Ms),
    candidateP95Ms: roundedCandidate,
    deltaMs: roundMs(roundedCandidate - baselineP95Ms),
    allowedMaxP95Ms,
    passed: roundedCandidate <= allowedMaxP95Ms,
  };
}

function summarizeCreateFlowDistributions(
  samples: readonly CreateFlowSampleRecord[],
): CreateFlowDistributions {
  const valid = samples.filter((s) => s.ok);
  return {
    submitToPlanning: summarizeLatencies(
      valid.flatMap((s) => (s.submitToPlanningMs !== null ? [s.submitToPlanningMs] : [])),
    ),
    submitToHostSealedV1: summarizeLatencies(
      valid.flatMap((s) => (s.submitToHostSealedV1Ms !== null ? [s.submitToHostSealedV1Ms] : [])),
    ),
    submitToFirstFrame: summarizeLatencies(
      valid.flatMap((s) => (s.submitToFirstFrameMs !== null ? [s.submitToFirstFrameMs] : [])),
    ),
    submitToFirstEffectiveInput: summarizeLatencies(
      valid.flatMap((s) => (s.submitToFirstEffectiveInputMs !== null ? [s.submitToFirstEffectiveInputMs] : [])),
    ),
  };
}

function sampleRendering(
  sampleBackend: RenderBackendInfo | undefined,
  fallbackBackend: RenderBackendInfo,
): "hardware" | "software" | "unclassified" {
  const backend = sampleBackend ?? fallbackBackend;
  if (backend.softwareRendering) return "software";
  if (backend.renderer && (backend.backend === "webgl" || backend.backend === "webgl2")) return "hardware";
  return "unclassified";
}

export function buildNoviceJourneyReport(
  input: BuildNoviceJourneyReportInput,
): NoviceJourneyBenchmarkReport {
  const thresholds: NoviceJourneyThresholds = {
    ...DEFAULT_NOVICE_JOURNEY_THRESHOLDS,
    ...(input.thresholds ?? {}),
  };
  const enforcePerf = input.enforcePerformanceThresholds ?? true;
  if (!Object.values(thresholds).every(isLatency) || !Number.isSafeInteger(thresholds.minWarmEditSamples)) {
    throw new RangeError("Novice thresholds must be finite and non-negative with an integer sample minimum");
  }

  const validStartup = (s: StartupSampleRecord) => s.ok && isLatency(s.processStartToWelcomeInteractiveMs);
  const startupOk = input.startupSamples.filter(validStartup);
  const startupFailed = input.startupSamples.filter((s) => !validStartup(s));
  const startupHardware = startupOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "hardware");
  const startupSoftware = startupOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "software");

  const validCreate = (s: CreateFlowSampleRecord) => s.ok && [
    s.submitToPlanningMs, s.submitToHostSealedV1Ms, s.submitToFirstFrameMs, s.submitToFirstEffectiveInputMs,
  ].every(isLatency);
  const createOk = input.createSamples.filter(validCreate);
  const createFailed = input.createSamples.filter((s) => !validCreate(s));
  const createHardware = createOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "hardware");
  const createSoftware = createOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "software");

  const validWarmEdit = (s: WarmEditSampleRecord) => s.ok && isLatency(s.submitToHostAckMs);
  const warmOk = input.warmEditSamples.filter(validWarmEdit);
  const warmFailed = input.warmEditSamples.filter((s) => !validWarmEdit(s));
  const warmHardware = warmOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "hardware");
  const warmSoftware = warmOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "software");

  const includeHarbor = Boolean(
    input.includeHarbor ||
      (input.harborCreateSamples && input.harborCreateSamples.length > 0) ||
      (input.harborWarmEditSamples && input.harborWarmEditSamples.length > 0) ||
      input.harborJourneyVerification ||
      input.harborJourneyError,
  );
  const rawHarborCreate = input.harborCreateSamples ?? [];
  const rawHarborWarm = input.harborWarmEditSamples ?? [];
  const harborCreateOk = rawHarborCreate.filter(validCreate);
  const harborCreateFailed = rawHarborCreate.filter((s) => !validCreate(s));
  const harborCreateHardware = harborCreateOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "hardware");
  const harborCreateSoftware = harborCreateOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "software");
  const harborWarmOk = rawHarborWarm.filter(validWarmEdit);
  const harborWarmFailed = rawHarborWarm.filter((s) => !validWarmEdit(s));
  const harborWarmHardware = harborWarmOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "hardware");
  const harborWarmSoftware = harborWarmOk.filter((s) => sampleRendering(s.renderBackend, input.renderBackend) === "software");

  const allOutboundAttempts: OutboundRequestAttempt[] = [
    ...input.outboundAttempts,
    ...input.startupSamples.flatMap((s) => s.outboundAttempts ?? []),
    ...input.createSamples.flatMap((s) => s.outboundAttempts ?? []),
    ...rawHarborCreate.flatMap((s) => s.outboundAttempts ?? []),
  ];
  const outboundAudit = summarizeOutboundAudit(allOutboundAttempts);
  const zeroCallAudit = summarizeZeroCallAudit(input.zeroCallAudit);

  const startupDist = summarizeLatencies(startupOk.map((s) => s.processStartToWelcomeInteractiveMs!));
  const startupHwDist = summarizeLatencies(startupHardware.map((s) => s.processStartToWelcomeInteractiveMs!));
  const startupSwDist = summarizeLatencies(startupSoftware.map((s) => s.processStartToWelcomeInteractiveMs!));

  const createAllDist = summarizeCreateFlowDistributions(createOk);
  const createHwDist = summarizeCreateFlowDistributions(createHardware);
  const createSwDist = summarizeCreateFlowDistributions(createSoftware);

  const warmDist = summarizeLatencies(warmOk.map((s) => s.submitToHostAckMs!));
  const warmHwDist = summarizeLatencies(warmHardware.map((s) => s.submitToHostAckMs!));
  const warmSwDist = summarizeLatencies(warmSoftware.map((s) => s.submitToHostAckMs!));

  const softwareRenderingDetected =
    input.renderBackend.softwareRendering ||
    startupSoftware.length > 0 ||
    createSoftware.length > 0 ||
    warmSoftware.length > 0 ||
    harborCreateSoftware.length > 0 ||
    harborWarmSoftware.length > 0;

  const failureDetails: string[] = [
    ...startupFailed.map((s) => `startup#${s.sampleIndex}: ${s.error ?? "invalid or missing timing"}`),
    ...createFailed.map((s) => `create#${s.sampleIndex}(${s.presetId}): ${s.error ?? "invalid or missing timing"}`),
    ...warmFailed.map((s) => `warmEdit#${s.sampleIndex}: ${s.error ?? "invalid or missing timing"}`),
  ];

  const baselineComparison: BaselineRegressionCheck[] = [];
  const baseline = input.baselineReport;
  if (baseline) {
    for (const rendering of ["hardware", "software"] as const) {
      const startup = rendering === "hardware" ? startupHwDist : startupSwDist;
      const create = rendering === "hardware" ? createHwDist : createSwDist;
      const compare = (
        metric: BaselineRegressionCheck["metric"],
        candidate: MetricDistribution,
        baselineDist: MetricDistribution | undefined,
        pct: number,
        floor: number,
      ) => {
        if (baselineDist?.p95Ms === null) return;
        if (!isLatency(baselineDist?.p95Ms)) throw new Error(`Invalid ${rendering} baseline for ${metric}`);
        baselineComparison.push(evaluateRegressionCheck(metric, candidate.p95Ms, baselineDist.p95Ms, pct, floor, rendering));
      };
      compare("startup_welcome_interactive_p95", startup, baseline.startup?.[rendering],
        thresholds.startupRegressionPct, thresholds.startupRegressionFloorMs);
      compare("create_first_frame_p95", create.submitToFirstFrame, baseline.createFlow?.[rendering]?.submitToFirstFrame,
        thresholds.firstFrameRegressionPct, thresholds.firstFrameRegressionFloorMs);
      compare("create_first_input_p95", create.submitToFirstEffectiveInput, baseline.createFlow?.[rendering]?.submitToFirstEffectiveInput,
        thresholds.firstInputRegressionPct, thresholds.firstInputRegressionFloorMs);
    }
  }

  const gates: NoviceJourneyGateVerdict[] = [];

  // 1. Both Clockwork presets end-to-end journey verification
  const presetsCovered = new Set(input.journeyVerifications.map((j) => j.presetId));
  const allJourneysPassed =
    !input.journeyError &&
    presetsCovered.has("puzzle-box") &&
    presetsCovered.has("brass-clock") &&
    input.journeyVerifications.every((j) => j.passed && j.reopenVerification?.relaunchedProcess);
  gates.push({
    id: "e2e_clockwork_presets",
    label: "E2E Novice Journey (puzzle-box + brass-clock + reopen)",
    status: allJourneysPassed ? "pass" : "fail",
    actual: `${input.journeyVerifications.filter((j) => j.passed).length}/${input.journeyVerifications.length} passed (${[...presetsCovered].join(", ") || "none"})`,
    threshold: "Both puzzle-box and brass-clock journeys passed",
    detail: allJourneysPassed
      ? "Welcome -> sealed v1 -> play -> point-to-edit -> undo/redo -> restart -> quit/reopen verified for both presets"
      : input.journeyError || input.journeyVerifications
          .flatMap((j) => j.failures.map((f) => `${j.presetId}: ${f}`))
          .join("; ") || "Missing required preset verification",
  });

  // 2. Failed sample count
  const totalFailed = startupFailed.length + createFailed.length + warmFailed.length;
  gates.push({
    id: "zero_failed_samples",
    label: "Failed Benchmark Samples",
    status: totalFailed === 0 ? "pass" : "fail",
    actual: String(totalFailed),
    threshold: "0",
    detail: totalFailed === 0 ? "All benchmark samples succeeded" : failureDetails.join("; "),
  });

  // 3. Outbound network audit (0 external post-submit, all non-loopback rejected)
  gates.push({
    id: "outbound_network_audit",
    label: "Offline Isolation & Post-Submit Zero External Requests",
    status: outboundAudit.passed ? "pass" : "fail",
    actual: `postSubmit=${outboundAudit.postSubmitExternalCount}, bootProbesBlocked=${outboundAudit.bootDiscoveryCount}, unblocked=${outboundAudit.unblockedCount}`,
    threshold: "postSubmit=0, unblocked=0",
    detail: outboundAudit.passed
      ? `Rejected ${outboundAudit.bootDiscoveryCount} boot discovery probe(s); strictly 0 external requests post-submit`
      : `Post-submit attempts: ${outboundAudit.postSubmitAttempts.map((a) => a.target).join(", ") || "none"}; unblocked=${outboundAudit.unblockedCount}`,
  });

  // 4. Zero builds / agent / remote media / model calls during local point-edits
  gates.push({
    id: "zero_local_edit_side_calls",
    label: "Zero Builds / Agent / Remote Media / Model Calls During Local Point-Edits",
    status: zeroCallAudit.passed ? "pass" : "fail",
    actual: `builds=${zeroCallAudit.builds}, agent=${zeroCallAudit.agentCalls}, media=${zeroCallAudit.remoteMediaCalls}, model=${zeroCallAudit.modelCalls}`,
    threshold: "0 / 0 / 0 / 0",
    detail: zeroCallAudit.passed
      ? "Strictly zero builds, coding agent turns, remote media fetches, or LLM calls during local point-edits"
      : "Missing, invalid, or non-zero local edit call counts",
  });

  // 5. Planning latency p95 <= 25ms
  const planningP95 = createAllDist.submitToPlanning.p95Ms;
  const planningPassed = planningP95 !== null && planningP95 <= thresholds.planningP95MaxMs;
  gates.push({
    id: "planning_p95",
    label: "Submit -> Planning Complete p95",
    status: planningPassed ? "pass" : enforcePerf ? "fail" : "warn",
    actual: planningP95 !== null ? `${planningP95} ms (n=${createAllDist.submitToPlanning.count})` : "n/a",
    threshold: `<= ${thresholds.planningP95MaxMs} ms`,
    detail: planningP95 !== null
      ? `p50=${createAllDist.submitToPlanning.p50Ms} ms, p95=${planningP95} ms`
      : "No create flow planning samples recorded",
  });

  // 6. Warm 2nd-sentence Point-to-Edit submit -> Host ACK (>= 30 samples, p95 <= 100ms)
  const warmP95 = warmDist.p95Ms;
  const warmCountOk = warmDist.count >= thresholds.minWarmEditSamples;
  const warmLatencyOk = warmP95 !== null && warmP95 <= thresholds.warmEditP95MaxMs;
  const warmGateStatus = warmCountOk && warmLatencyOk ? "pass" : !warmCountOk || enforcePerf ? "fail" : "warn";
  gates.push({
    id: "warm_point_edit_ack_p95",
    label: `Warm 2nd-Sentence Point-to-Edit Submit -> Host ACK p95 (>= ${thresholds.minWarmEditSamples} runs)`,
    status: warmGateStatus,
    actual: warmP95 !== null ? `${warmP95} ms (n=${warmDist.count})` : `n/a (n=${warmDist.count})`,
    threshold: `n >= ${thresholds.minWarmEditSamples}, p95 <= ${thresholds.warmEditP95MaxMs} ms`,
    detail: warmP95 !== null
      ? `p50=${warmDist.p50Ms} ms, p95=${warmP95} ms, max=${warmDist.maxMs} ms`
      : "No warm point-to-edit samples recorded",
  });

  // 7. Optional baseline regression gates
  if (baseline && baselineComparison.length === 0) {
    gates.push({
      id: "baseline_regression_data",
      label: "Baseline Regression Data",
      status: "fail",
      actual: "No classified baseline timings",
      threshold: "At least one hardware or software baseline metric",
      detail: "The supplied baseline has no rendering-classified samples for regression comparison",
    });
  }
  for (const check of baselineComparison) {
    gates.push({
      id: `regression_${check.metric}${check.rendering === "software" ? "_software" : ""}`,
      label: `Baseline Regression Gate (${check.metric}, ${check.rendering})`,
      status: check.passed ? "pass" : "fail",
      actual: check.candidateP95Ms !== null ? `${check.candidateP95Ms} ms (delta ${check.deltaMs! >= 0 ? "+" : ""}${check.deltaMs} ms)` : "n/a",
      threshold: `<= ${check.allowedMaxP95Ms} ms (baseline ${check.baselineP95Ms} ms)`,
      detail: check.passed ? "Within allowed regression budget" : check.candidateP95Ms === null
        ? `No comparable ${check.rendering} sample` : "Exceeded allowed regression budget vs baseline",
    });
  }

  // 8. Opt-in Harbor Post bucket & gates (completely omitted when --novice-harbor is not active)
  let harborBucket: HarborJourneyBucket | undefined;
  if (includeHarbor) {
    const harborCreateAllDist = summarizeCreateFlowDistributions(harborCreateOk);
    const harborCreateHwDist = summarizeCreateFlowDistributions(harborCreateHardware);
    const harborCreateSwDist = summarizeCreateFlowDistributions(harborCreateSoftware);
    const harborWarmDist = summarizeLatencies(harborWarmOk.map((s) => s.submitToHostAckMs!));
    const harborWarmHwDist = summarizeLatencies(harborWarmHardware.map((s) => s.submitToHostAckMs!));
    const harborWarmSwDist = summarizeLatencies(harborWarmSoftware.map((s) => s.submitToHostAckMs!));
    const harborZeroAudit = summarizeZeroCallAudit(
      input.harborZeroCallAudit ??
        input.harborJourneyVerification?.zeroCallAudit ?? {
          builds: null,
          agentCalls: null,
          remoteMediaCalls: null,
          modelCalls: null,
        },
    );

    const relativeFirstFrameComparison: HarborRelativeComparisonCheck[] = [];
    for (const rendering of ["hardware", "software"] as const) {
      const clockworkRef =
        (rendering === "hardware"
          ? createHwDist.submitToFirstFrame.p95Ms
          : createSwDist.submitToFirstFrame.p95Ms) ??
        baseline?.createFlow?.[rendering]?.submitToFirstFrame.p95Ms ??
        null;
      const harborP95 =
        rendering === "hardware"
          ? harborCreateHwDist.submitToFirstFrame.p95Ms
          : harborCreateSwDist.submitToFirstFrame.p95Ms;
      if (isLatency(clockworkRef) && harborP95 !== null) {
        const allowedMaxP95Ms = roundMs(clockworkRef * 1.25 + 1000);
        relativeFirstFrameComparison.push({
          metric: "harbor_first_frame_vs_clockwork_p95",
          rendering,
          clockworkBaselineP95Ms: roundMs(clockworkRef),
          harborP95Ms: roundMs(harborP95),
          allowedMaxP95Ms,
          passed: roundMs(harborP95) <= allowedMaxP95Ms,
        });
      }
    }

    const harborVerification = input.harborJourneyVerification ?? null;
    const harborJourneyPassed = Boolean(
      !input.harborJourneyError &&
        harborVerification &&
        harborVerification.presetId === "harbor-delivery" &&
        harborVerification.passed &&
        harborVerification.reopenVerification?.relaunchedProcess,
    );
    gates.push({
      id: "e2e_harbor_preset",
      label: "E2E Harbor Post Journey (harbor-delivery + reopen)",
      status: harborJourneyPassed ? "pass" : "fail",
      actual: harborVerification ? `${harborVerification.passed ? "1" : "0"}/1 passed (harbor-delivery)` : "0/1 (missing)",
      threshold: "harbor-delivery journey + reopen passed",
      detail: harborJourneyPassed
        ? "Welcome -> sealed v1 -> boat launch/buoys/delivery -> hull color & camera chaseDistance edits -> undo/redo -> restart -> quit/reopen verified"
        : input.harborJourneyError || harborVerification?.failures.join("; ") || "Missing harbor-delivery journey verification",
    });

    const harborFailedCount = harborCreateFailed.length + harborWarmFailed.length;
    gates.push({
      id: "harbor_zero_failed_samples",
      label: "Harbor Failed Benchmark Samples",
      status: harborFailedCount === 0 ? "pass" : "fail",
      actual: String(harborFailedCount),
      threshold: "0",
      detail:
        harborFailedCount === 0
          ? "All harbor benchmark samples succeeded"
          : [
              ...harborCreateFailed.map((s) => `harbor-create#${s.sampleIndex}: ${s.error ?? "invalid"}`),
              ...harborWarmFailed.map((s) => `harbor-warmEdit#${s.sampleIndex}: ${s.error ?? "invalid"}`),
            ].join("; "),
    });

    gates.push({
      id: "harbor_zero_local_edit_side_calls",
      label: "Harbor Zero Builds / Agent / Remote Media / Model Calls During Point-Edits",
      status: harborZeroAudit.passed ? "pass" : "fail",
      actual: `builds=${harborZeroAudit.builds}, agent=${harborZeroAudit.agentCalls}, media=${harborZeroAudit.remoteMediaCalls}, model=${harborZeroAudit.modelCalls}`,
      threshold: "0 / 0 / 0 / 0",
      detail: harborZeroAudit.passed
        ? "Strictly zero builds, coding agent turns, remote media fetches, or LLM calls during harbor point-edits"
        : "Missing, invalid, or non-zero harbor local edit call counts",
    });

    const harborPlanP95 = harborCreateAllDist.submitToPlanning.p95Ms;
    const harborPlanPassed = harborPlanP95 !== null && harborPlanP95 <= thresholds.planningP95MaxMs;
    gates.push({
      id: "harbor_planning_p95",
      label: "Harbor Submit -> Planning Complete p95",
      status: harborPlanPassed ? "pass" : enforcePerf ? "fail" : "warn",
      actual: harborPlanP95 !== null ? `${harborPlanP95} ms (n=${harborCreateAllDist.submitToPlanning.count})` : "n/a",
      threshold: `<= ${thresholds.planningP95MaxMs} ms`,
      detail:
        harborPlanP95 !== null
          ? `p50=${harborCreateAllDist.submitToPlanning.p50Ms} ms, p95=${harborPlanP95} ms`
          : "No harbor create flow planning samples recorded",
    });

    const harborWarmP95 = harborWarmDist.p95Ms;
    const harborWarmCountOk = harborWarmDist.count >= thresholds.minWarmEditSamples;
    const harborWarmLatencyOk = harborWarmP95 !== null && harborWarmP95 <= thresholds.warmEditP95MaxMs;
    gates.push({
      id: "harbor_warm_point_edit_ack_p95",
      label: `Harbor Warm 2nd-Sentence Point-to-Edit -> Host ACK p95 (>= ${thresholds.minWarmEditSamples} runs)`,
      status: harborWarmCountOk && harborWarmLatencyOk ? "pass" : !harborWarmCountOk || enforcePerf ? "fail" : "warn",
      actual: harborWarmP95 !== null ? `${harborWarmP95} ms (n=${harborWarmDist.count})` : `n/a (n=${harborWarmDist.count})`,
      threshold: `n >= ${thresholds.minWarmEditSamples}, p95 <= ${thresholds.warmEditP95MaxMs} ms`,
      detail:
        harborWarmP95 !== null
          ? `p50=${harborWarmDist.p50Ms} ms, p95=${harborWarmP95} ms, max=${harborWarmDist.maxMs} ms`
          : "No harbor warm point-to-edit samples recorded",
    });

    for (const rel of relativeFirstFrameComparison) {
      gates.push({
        id: `harbor_first_frame_vs_clockwork${rel.rendering === "software" ? "_software" : ""}`,
        label: `Harbor First-Frame p95 vs Same-Machine Clockwork (${rel.rendering})`,
        status: rel.passed ? "pass" : enforcePerf ? "fail" : "warn",
        actual: rel.harborP95Ms !== null ? `${rel.harborP95Ms} ms` : "n/a",
        threshold: `<= ${rel.allowedMaxP95Ms} ms (1.25x ${rel.clockworkBaselineP95Ms} ms + 1000 ms)`,
        detail: rel.passed
          ? "Harbor first-frame latency within 1.25x Clockwork + 1s budget"
          : "Harbor first-frame latency exceeded 1.25x Clockwork + 1s budget",
      });
    }

    harborBucket = {
      createFlow: {
        requestedSamples: rawHarborCreate.length,
        succeededSamples: harborCreateOk.length,
        failedSamples: harborCreateFailed.length,
        all: harborCreateAllDist,
        hardware: harborCreateHwDist,
        software: harborCreateSwDist,
        softwareSampleCount: harborCreateSoftware.length,
        unclassifiedSampleCount: harborCreateOk.length - harborCreateHardware.length - harborCreateSoftware.length,
      },
      warmPointEdits: {
        requestedSamples: rawHarborWarm.length,
        succeededSamples: harborWarmOk.length,
        failedSamples: harborWarmFailed.length,
        submitToHostAck: harborWarmDist,
        hardware: harborWarmHwDist,
        software: harborWarmSwDist,
        softwareSampleCount: harborWarmSoftware.length,
        unclassifiedSampleCount: harborWarmOk.length - harborWarmHardware.length - harborWarmSoftware.length,
      },
      journeyVerification: harborVerification,
      ...(input.harborJourneyError ? { journeyError: input.harborJourneyError } : {}),
      zeroCallAudit: harborZeroAudit,
      relativeFirstFrameComparison,
    };
  }

  // 9. Software rendering advisory flag
  if (softwareRenderingDetected) {
    gates.push({
      id: "software_rendering_flagged",
      label: "Rendering Backend Classification",
      status: "warn",
      actual: `${input.renderBackend.backend} / ${input.renderBackend.renderer ?? "software"}`,
      threshold: "Hardware GPU recommended for release benchmarks",
      detail: "Software rendering detected; software samples are segregated from hardware metrics in this report",
    });
  }

  const ok = gates.every((gate) => gate.status !== "fail");

  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    environment: input.environment,
    osFileCacheState: input.osFileCacheState,
    renderBackend: input.renderBackend,
    softwareRenderingDetected,
    failedSamples: {
      startup: startupFailed.length,
      createFlow: createFailed.length,
      warmPointEdits: warmFailed.length,
      total: totalFailed,
      details: failureDetails,
    },
    startup: {
      requestedSamples: input.startupSamples.length,
      succeededSamples: startupOk.length,
      failedSamples: startupFailed.length,
      processStartToWelcomeInteractive: startupDist,
      hardware: startupHwDist,
      software: startupSwDist,
      softwareSampleCount: startupSoftware.length,
      unclassifiedSampleCount: startupOk.length - startupHardware.length - startupSoftware.length,
    },
    createFlow: {
      requestedSamples: input.createSamples.length,
      succeededSamples: createOk.length,
      failedSamples: createFailed.length,
      all: createAllDist,
      hardware: createHwDist,
      software: createSwDist,
      softwareSampleCount: createSoftware.length,
      unclassifiedSampleCount: createOk.length - createHardware.length - createSoftware.length,
    },
    warmPointEdits: {
      requestedSamples: input.warmEditSamples.length,
      succeededSamples: warmOk.length,
      failedSamples: warmFailed.length,
      submitToHostAck: warmDist,
      hardware: warmHwDist,
      software: warmSwDist,
      softwareSampleCount: warmSoftware.length,
      unclassifiedSampleCount: warmOk.length - warmHardware.length - warmSoftware.length,
    },
    journeyVerifications: input.journeyVerifications,
    ...(input.journeyError ? { journeyError: input.journeyError } : {}),
    outboundAudit,
    zeroCallAudit,
    baselineComparison,
    ...(harborBucket ? { harbor: harborBucket } : {}),
    thresholds,
    gates,
    ok,
  };
}

function fmtMs(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)} ms`;
}

function markdownText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]|~]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

function distRow(label: string, dist: MetricDistribution): string {
  return `| ${label} | ${dist.count} | ${fmtMs(dist.p50Ms)} | ${fmtMs(dist.p95Ms)} | ${fmtMs(dist.minMs)} | ${fmtMs(dist.maxMs)} |`;
}

export function formatNoviceJourneyMarkdown(report: NoviceJourneyBenchmarkReport): string {
  const lines: string[] = [];
  lines.push(`# Press Make Packaged Desktop Novice Journey Report`);
  lines.push("");
  lines.push(`- **Overall Verdict**: ${report.ok ? "PASS" : "FAIL"}`);
  lines.push(`- **Generated At**: ${report.generatedAt}`);
  lines.push(`- **Mode**: \`${report.environment.mode}\` (${report.environment.platform}/${report.environment.arch})`);
  lines.push(`- **Electron / Node**: Electron ${report.environment.electronVersion} / Node ${report.environment.nodeVersion}`);
  if (report.environment.appVersion) lines.push(`- **App Version**: ${report.environment.appVersion}`);
  if (report.environment.executablePath) lines.push(`- **Executable**: ${markdownText(report.environment.executablePath)}`);
  if (report.environment.cpuModel) {
    lines.push(`- **CPU**: ${markdownText(report.environment.cpuModel)} (${report.environment.cpuCount ?? "?"} cores)`);
  }
  lines.push(`- **OS File Cache State**: \`${report.osFileCacheState}\``);
  lines.push(
    `- **Rendering Backend**: ${markdownText(report.renderBackend.backend)} — ${markdownText(report.renderBackend.renderer ?? "unknown")}` +
      (report.softwareRenderingDetected ? " **[SOFTWARE RENDERING DETECTED — SEGREGATED]**" : ""),
  );
  lines.push(
    `- **Failed Samples**: ${report.failedSamples.total} (startup=${report.failedSamples.startup}, create=${report.failedSamples.createFlow}, warmEdits=${report.failedSamples.warmPointEdits})`,
  );
  lines.push("");

  if (report.failedSamples.details.length > 0) {
    for (const detail of report.failedSamples.details) lines.push(`- ${markdownText(detail)}`);
    lines.push("");
  }

  if (report.softwareRenderingDetected) {
    lines.push("> **WARNING**: Software rendering was detected in one or more samples. Software-rendered metrics are listed separately below and must not be compared directly against hardware GPU baselines.");
    lines.push("");
  }
  const { startup, createFlow, warmPointEdits } = report;
  if (startup.unclassifiedSampleCount || createFlow.unclassifiedSampleCount || warmPointEdits.unclassifiedSampleCount) {
    lines.push(`Rendering unclassified for ${startup.unclassifiedSampleCount} startup, ${createFlow.unclassifiedSampleCount} create, and ${warmPointEdits.unclassifiedSampleCount} warm edit samples.`);
    lines.push("");
  }

  lines.push("## Latency Benchmarks (All Samples)");
  lines.push("");
  lines.push("| Metric | Samples | p50 | p95 | min | max |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  lines.push(distRow("Process Start -> Welcome Interactive", report.startup.processStartToWelcomeInteractive));
  lines.push(distRow("Submit -> Planning Complete", report.createFlow.all.submitToPlanning));
  lines.push(distRow("Submit -> Host Sealed v1", report.createFlow.all.submitToHostSealedV1));
  lines.push(distRow("Submit -> Real First Frame", report.createFlow.all.submitToFirstFrame));
  lines.push(distRow("Submit -> First Effective Game Input", report.createFlow.all.submitToFirstEffectiveInput));
  lines.push(distRow("Warm 2nd-Sentence Point-to-Edit -> Host ACK", report.warmPointEdits.submitToHostAck));
  lines.push("");

  if (report.softwareRenderingDetected) {
    lines.push("## Hardware vs Software Rendering Breakdown");
    lines.push("");
    lines.push("| Bucket | Metric | Samples | p50 | p95 | min | max |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    const pushBucket = (bucket: string, label: string, dist: MetricDistribution) => {
      lines.push(`| ${bucket} | ${label} | ${dist.count} | ${fmtMs(dist.p50Ms)} | ${fmtMs(dist.p95Ms)} | ${fmtMs(dist.minMs)} | ${fmtMs(dist.maxMs)} |`);
    };
    pushBucket("Hardware", "Welcome Interactive", report.startup.hardware);
    pushBucket("Software", "Welcome Interactive", report.startup.software);
    pushBucket("Hardware", "First Frame", report.createFlow.hardware.submitToFirstFrame);
    pushBucket("Software", "First Frame", report.createFlow.software.submitToFirstFrame);
    pushBucket("Hardware", "First Effective Input", report.createFlow.hardware.submitToFirstEffectiveInput);
    pushBucket("Software", "First Effective Input", report.createFlow.software.submitToFirstEffectiveInput);
    pushBucket("Hardware", "Warm Point-to-Edit ACK", report.warmPointEdits.hardware);
    pushBucket("Software", "Warm Point-to-Edit ACK", report.warmPointEdits.software);
    lines.push("");
  }

  if (report.baselineComparison.length > 0) {
    lines.push("## Baseline Regression Comparison");
    lines.push("");
    lines.push("| Metric | Rendering | Baseline p95 | Candidate p95 | Delta | Allowed Max p95 | Verdict |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- |");
    for (const c of report.baselineComparison) {
      const delta = c.deltaMs === null ? "—" : `${c.deltaMs >= 0 ? "+" : ""}${c.deltaMs.toFixed(2)} ms`;
      lines.push(`| ${c.metric} | ${c.rendering} | ${fmtMs(c.baselineP95Ms)} | ${fmtMs(c.candidateP95Ms)} | ${delta} | ${fmtMs(c.allowedMaxP95Ms)} | ${c.passed ? "PASS" : "FAIL"} |`);
    }
    lines.push("");
  }

  lines.push("## End-to-End Clockwork Journey Verification");
  lines.push("");
  if (report.journeyError) {
    lines.push(`- ${markdownText(report.journeyError)}`);
    lines.push("");
  }
  for (const j of report.journeyVerifications) {
    lines.push(`### Preset \`${j.presetId}\` — ${j.passed ? "PASS" : "FAIL"}`);
    lines.push(`- Prompt: ${markdownText(j.prompt)}`);
    lines.push(`- Sealed v1: rev=${j.v1Revision}, ledgerCount=${j.ledgerRevisionCount}, seed=${j.seed}, scene=\`${j.sceneId}\`, bridge=\`${j.bridgeMode}\`, frameReady=${j.frameReady}, dualViewportMandatoryGates=${j.dualViewportMandatoryGatesPassed}`);
    lines.push(`- Digest: \`${j.v1ArtifactDigestHex}\``);
    lines.push(`- Playtest: start=${j.playStartVerified}, gearInput=${j.gearInputChangedState}, undo=${j.undoVerified}, redo=${j.redoVerified}, inGameRestart=${j.inGameRestartVerified}`);
    lines.push(`- Guards: staleSelectionRejected=${j.staleSelectionRejected}, postSwitchLateAckRejected=${j.postSwitchLateAckRejected}`);
    lines.push(`- Local Edit Side Calls: builds=${j.zeroCallAudit.builds}, agent=${j.zeroCallAudit.agentCalls}, remoteMedia=${j.zeroCallAudit.remoteMediaCalls}, model=${j.zeroCallAudit.modelCalls}`);
    if (j.pointEdits.length > 0) {
      lines.push("");
      lines.push("| Point-Edit | Prompt | Target | Observed | Host ACK | Pixel Delta | Sibling Untouched | Feedback | Latency |");
      lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | ---: |");
      for (const e of j.pointEdits) {
        lines.push(`| ${e.kind} | ${markdownText(e.prompt)} | ${markdownText(e.targetEntityId)} | ${markdownText(String(e.observedValue))} | ${e.hostAckConfirmed ? "YES" : "NO"} | ${e.pixelDeltaVerified ? "YES" : "NO"} | ${e.siblingUntouched ? "YES" : "NO"} | ${e.visibleFeedbackVerified ? "YES" : "NO"} | ${fmtMs(e.latencyMs)} |`);
      }
    }
    if (j.reopenVerification) {
      const r = j.reopenVerification;
      lines.push("");
      lines.push(`- Reopen After Full Process Quit: recentProjects=${r.reopenedFromRecentProjects}, newSession=${r.newSessionIdConfirmed}, sameV1Digest=${r.sameV1Digest}, ledgerCount=${r.ledgerRevisionCount}, draftReplayedAllAcked=${r.draftReplayedAllAcked} (rev ${r.activeRuntimeRevision}/${r.documentRevision}), editedPropsPreserved=${r.editedPropsPreserved}, pixelsVerified=${r.renderedPixelsVerified}, playable=${r.stillPlayableAfterReopen}`);
    }
    if (j.failures.length > 0) {
      lines.push(`- Failures: ${markdownText(j.failures.join(" / "))}`);
    }
    lines.push("");
  }

  if (report.harbor) {
    lines.push("## Harbor Post Pilot Bucket (`--novice-harbor`)");
    lines.push("");
    lines.push("| Metric | Samples | p50 | p95 | min | max |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
    lines.push(distRow("Harbor Submit -> Planning Complete", report.harbor.createFlow.all.submitToPlanning));
    lines.push(distRow("Harbor Submit -> Host Sealed v1", report.harbor.createFlow.all.submitToHostSealedV1));
    lines.push(distRow("Harbor Submit -> Real First Frame", report.harbor.createFlow.all.submitToFirstFrame));
    lines.push(distRow("Harbor Submit -> First Effective Game Input", report.harbor.createFlow.all.submitToFirstEffectiveInput));
    lines.push(distRow("Harbor Warm Point-to-Edit -> Host ACK", report.harbor.warmPointEdits.submitToHostAck));
    lines.push("");
    if (report.harbor.relativeFirstFrameComparison.length > 0) {
      lines.push("| Metric | Rendering | Clockwork Baseline p95 | Harbor p95 | Allowed Max p95 | Verdict |");
      lines.push("| --- | --- | ---: | ---: | ---: | --- |");
      for (const rel of report.harbor.relativeFirstFrameComparison) {
        lines.push(`| ${rel.metric} | ${rel.rendering} | ${fmtMs(rel.clockworkBaselineP95Ms)} | ${fmtMs(rel.harborP95Ms)} | ${fmtMs(rel.allowedMaxP95Ms)} | ${rel.passed ? "PASS" : "FAIL"} |`);
      }
      lines.push("");
    }
    if (report.harbor.journeyError) {
      lines.push(`- ${markdownText(report.harbor.journeyError)}`);
      lines.push("");
    }
    if (report.harbor.journeyVerification) {
      const hj = report.harbor.journeyVerification;
      lines.push(`### Preset \`${hj.presetId}\` — ${hj.passed ? "PASS" : "FAIL"}`);
      lines.push(`- Prompt: ${markdownText(hj.prompt)}`);
      lines.push(`- Sealed v1: rev=${hj.v1Revision}, ledgerCount=${hj.ledgerRevisionCount}, seed=${hj.seed}, scene=\`${hj.sceneId}\`, bridge=\`${hj.bridgeMode}\`, frameReady=${hj.frameReady}, dualViewportMandatoryGates=${hj.dualViewportMandatoryGatesPassed}`);
      lines.push(`- Digest: \`${hj.v1ArtifactDigestHex}\``);
      lines.push(`- Playtest: start=${hj.playStartVerified}, launchInput=${hj.gearInputChangedState}, buoysPassed=${hj.buoysPassedVerified ?? false}, delivered=${hj.deliveryVerified ?? false}, undo=${hj.undoVerified}, redo=${hj.redoVerified}, inGameRestart=${hj.inGameRestartVerified}`);
      lines.push(`- Guards: staleSelectionRejected=${hj.staleSelectionRejected}, postSwitchLateAckRejected=${hj.postSwitchLateAckRejected}`);
      if (hj.pointEdits.length > 0) {
        lines.push("");
        lines.push("| Point-Edit | Prompt | Target | Observed | Host ACK | Pixel Delta | Sibling Untouched | Feedback | Latency |");
        lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | ---: |");
        for (const e of hj.pointEdits) {
          lines.push(`| ${e.kind} | ${markdownText(e.prompt)} | ${markdownText(e.targetEntityId)} | ${markdownText(String(e.observedValue))} | ${e.hostAckConfirmed ? "YES" : "NO"} | ${e.pixelDeltaVerified ? "YES" : "NO"} | ${e.siblingUntouched ? "YES" : "NO"} | ${e.visibleFeedbackVerified ? "YES" : "NO"} | ${fmtMs(e.latencyMs)} |`);
        }
      }
      if (hj.reopenVerification) {
        const r = hj.reopenVerification;
        lines.push("");
        lines.push(`- Reopen After Full Process Quit: recentProjects=${r.reopenedFromRecentProjects}, newSession=${r.newSessionIdConfirmed}, sameV1Digest=${r.sameV1Digest}, ledgerCount=${r.ledgerRevisionCount}, draftReplayedAllAcked=${r.draftReplayedAllAcked} (rev ${r.activeRuntimeRevision}/${r.documentRevision}), editedPropsPreserved=${r.editedPropsPreserved}, pixelsVerified=${r.renderedPixelsVerified}, playable=${r.stillPlayableAfterReopen}`);
      }
      if (hj.failures.length > 0) {
        lines.push(`- Failures: ${markdownText(hj.failures.join(" / "))}`);
      }
      lines.push("");
    }
  }

  lines.push("## Outbound Network & Zero-Call Audits");
  lines.push("");
  lines.push(`- **Boot Discovery Probes Blocked**: ${report.outboundAudit.bootDiscoveryCount}`);
  lines.push(`- **Post-Submit External Requests**: ${report.outboundAudit.postSubmitExternalCount} (required: \`0\`)`);
  lines.push(`- **All Non-Loopback Rejected**: ${report.outboundAudit.allNonLoopbackRejected}`);
  lines.push(`- **Local Point-Edit Side Calls**: builds=${report.zeroCallAudit.builds}, agent=${report.zeroCallAudit.agentCalls}, remoteMedia=${report.zeroCallAudit.remoteMediaCalls}, model=${report.zeroCallAudit.modelCalls}`);
  lines.push("");

  lines.push("## Gate Summary");
  lines.push("");
  lines.push("| Gate | Status | Actual | Threshold | Detail |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const g of report.gates) {
    lines.push(`| ${markdownText(g.label)} | **${g.status.toUpperCase()}** | ${markdownText(g.actual)} | ${markdownText(g.threshold)} | ${markdownText(g.detail)} |`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}
