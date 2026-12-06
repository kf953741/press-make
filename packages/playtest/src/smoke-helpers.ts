import {
  PlaytestEvidenceSchema,
  evaluatePromotionGate,
  type AssertionResult,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RuntimeEnvironmentInfo,
  type ViewportPreset,
} from "@pressmake/protocol";
import { formatStoredEvidencePath } from "./core-assertions.js";
import {
  assessCanvasFrameHealth,
  buildDeliveryHealthReport,
  type CanvasFrameClassification,
  type CanvasHealthAssessment,
  type DeliveryFrameStats,
  type DeliveryHealthReport,
  type InPageDeliveryHealthSnapshot,
} from "./delivery-health-gate.js";

export const FAST_SMOKE_RENDER_ASSERTION_ID = "fast_smoke_render" as const;

export interface CanvasFrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
  backingWidth: number;
  backingHeight: number;
}

export interface NonBlankCanvasAssessment {
  nonBlank: boolean;
  distinctColorBins: number;
  channelSpread: number;
  sampledPixels: number;
  reason?: string;
  classification?: CanvasFrameClassification;
  isDarkScene?: boolean;
  webglContextLost?: boolean;
  stats?: DeliveryFrameStats;
}

/**
 * In-page expression evaluated in both Playwright and Electron playtest runners to locate
 * the primary rendered `<canvas>` bounding box and backing-store dimensions.
 */
export const IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN = `(() => {
  const canvases = Array.from(document.querySelectorAll("canvas"));
  let best = null;
  let bestArea = 0;
  for (const c of canvases) {
    if (typeof c.checkVisibility === "function" && !c.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const r = c.getBoundingClientRect();
    const area = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left)) *
      Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
    if (area > bestArea) {
      bestArea = area;
      best = {
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
        backingWidth: c.width,
        backingHeight: c.height,
      };
    }
  }
  return best;
})()`;

/**
 * Inspects a decoded RGBA PNG screenshot within the primary `<canvas>` region (plus optional
 * in-page WebGL/draw telemetry) to reject blank black/white/uniform/context-lost/never-drawn
 * frames during fast smoke verification while passing valid dark/nocturnal game scenes.
 */
export function assessNonBlankCanvasFrame(
  decoded: { width: number; height: number; channels: number; pixels: Uint8Array },
  canvasRect: CanvasFrameRect | null,
  viewport: Pick<ViewportPreset, "width" | "height">,
  runtimeHealth?: InPageDeliveryHealthSnapshot | null,
): CanvasHealthAssessment {
  return assessCanvasFrameHealth(decoded, canvasRect, viewport, runtimeHealth);
}

export interface FastSmokeAssertionInput {
  viewport: ViewportPreset;
  profile: PlaytestProfile;
  env: RuntimeEnvironmentInfo;
  hookDetected: boolean;
  hasCanvas: boolean;
  navigationError?: string | undefined;
  inputError?: string | undefined;
  startTransitionError?: string | undefined;
  seedSceneMismatch?: string | undefined;
  pageErrors: readonly string[];
  consoleErrors: readonly string[];
  missingAssets?: readonly string[] | undefined;
  nonBlockingWarnings?: readonly string[] | undefined;
  capturedSmoke: boolean;
  canvasCheck: NonBlankCanvasAssessment;
  storedFrame?: string | undefined;
  frameSha256Hex?: string | undefined;
  smokeTick?: number | undefined;
}

function toCanvasHealthAssessment(check: NonBlankCanvasAssessment): CanvasHealthAssessment {
  const stats: DeliveryFrameStats = check.stats ?? {
    sampledPixels: check.sampledPixels,
    distinctColorBins: check.distinctColorBins,
    channelSpread: check.channelSpread,
    maxChannelDelta: check.channelSpread,
    meanLuma: 0,
    lumaStdDev: 0,
    rgbStdDev: 0,
    dominantBinRatio: check.nonBlank ? 0.5 : 1,
    nonDominantPixels: check.nonBlank ? Math.max(2, check.distinctColorBins) : 0,
    meaningfulDiffPixels: check.nonBlank ? Math.max(2, check.distinctColorBins) : 0,
    brightAccentPixels: 0,
  };
  return {
    nonBlank: check.nonBlank,
    distinctColorBins: check.distinctColorBins,
    channelSpread: check.channelSpread,
    sampledPixels: check.sampledPixels,
    classification: check.classification ?? (check.nonBlank ? "rendered" : "uniform_solid"),
    isDarkScene: check.isDarkScene ?? false,
    webglContextLost: check.webglContextLost ?? false,
    stats,
    ...(check.reason ? { reason: check.reason } : {}),
  };
}

export function buildFastSmokeAssertions(input: FastSmokeAssertionInput): {
  bootPassed: boolean;
  renderPassed: boolean;
  assertions: AssertionResult[];
  healthReport: DeliveryHealthReport;
} {
  const {
    viewport,
    profile,
    env,
    hookDetected,
    hasCanvas,
    navigationError,
    inputError,
    startTransitionError,
    seedSceneMismatch,
    pageErrors,
    consoleErrors,
    capturedSmoke,
    canvasCheck,
    storedFrame,
    frameSha256Hex,
    smokeTick,
  } = input;
  const missingAssets = input.missingAssets ?? [];
  const fullCanvasCheck = toCanvasHealthAssessment(canvasCheck);

  const healthReport = buildDeliveryHealthReport({
    viewportId: viewport.id,
    canvasCheck: fullCanvasCheck,
    pageErrors,
    consoleErrors,
    missingAssets,
    ...(input.nonBlockingWarnings ? { nonBlockingWarnings: input.nonBlockingWarnings } : {}),
    navigationError,
    inputError,
    startTransitionError,
    seedSceneMismatch,
  });

  const bootPassed =
    !navigationError &&
    !inputError &&
    !startTransitionError &&
    !seedSceneMismatch &&
    pageErrors.length === 0 &&
    consoleErrors.length === 0 &&
    missingAssets.length === 0 &&
    hasCanvas &&
    (!profile.requiresPressMakeHook || hookDetected) &&
    (!profile.requiresWebGL || env.webgl2Available) &&
    (!profile.requireHardware3D || env.renderMode === "hardware");

  const bootFailureReasons: string[] = [];
  if (navigationError) bootFailureReasons.push(`[STARTUP_CRASH] Navigation failed: ${navigationError}`);
  if (inputError) bootFailureReasons.push(`[STARTUP_CRASH] Smoke input failed: ${inputError}`);
  if (startTransitionError) bootFailureReasons.push(startTransitionError);
  if (seedSceneMismatch) bootFailureReasons.push(seedSceneMismatch);
  if (!hasCanvas) bootFailureReasons.push("[BLANK_FRAME] No <canvas> element rendered on boot");
  if (profile.requiresPressMakeHook && !hookDetected) {
    bootFailureReasons.push("window.__PRESSMAKE__ hook not detected");
  }
  if (profile.requiresWebGL && !env.webgl2Available) {
    bootFailureReasons.push(`WebGL2 unavailable on smoke viewport "${viewport.id}"`);
  }
  if (profile.requireHardware3D && env.renderMode !== "hardware") {
    bootFailureReasons.push(`Hardware 3D unavailable on smoke viewport "${viewport.id}"`);
  }
  if (missingAssets.length > 0) {
    bootFailureReasons.push(`Missing/broken critical assets: ${missingAssets.join(" | ")}`);
  }
  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    bootFailureReasons.push(
      `[STARTUP_CRASH] Runtime errors: ${[...pageErrors, ...consoleErrors].join(" | ")}`,
    );
  }

  const renderPassed = capturedSmoke && fullCanvasCheck.nonBlank && !fullCanvasCheck.webglContextLost;
  const blankRepairLine = healthReport.repairLines.find((l) => l.startsWith("[BLANK_FRAME:"));
  const renderMessage = renderPassed
    ? fullCanvasCheck.isDarkScene
      ? `Canvas rendered valid dark scene (${fullCanvasCheck.distinctColorBins} color bins, spread=${fullCanvasCheck.channelSpread}, meanLuma=${fullCanvasCheck.stats.meanLuma}, lumaStdDev=${fullCanvasCheck.stats.lumaStdDev})`
      : `Canvas rendered non-blank (${fullCanvasCheck.distinctColorBins} color bins, spread=${fullCanvasCheck.channelSpread}, meanLuma=${fullCanvasCheck.stats.meanLuma})`
    : (blankRepairLine ?? fullCanvasCheck.reason ?? "Canvas appears blank or uniform");

  const assertions: AssertionResult[] = [
    {
      id: "boot_no_errors",
      viewportId: viewport.id,
      name: "Fast smoke boot cleanly without runtime errors and handle initial input",
      mandatory: true,
      passed: bootPassed,
      ...(storedFrame ? { screenshotPath: storedFrame } : {}),
      ...(smokeTick !== undefined ? { tick: smokeTick } : {}),
      ...(bootPassed ? {} : { message: bootFailureReasons.join("; ") }),
    },
    {
      id: FAST_SMOKE_RENDER_ASSERTION_ID,
      viewportId: viewport.id,
      name: "Smoke viewport canvas renders non-blank frame",
      mandatory: true,
      passed: renderPassed,
      ...(storedFrame ? { screenshotPath: storedFrame } : {}),
      ...(frameSha256Hex ? { screenshotSha256Hex: frameSha256Hex } : {}),
      ...(smokeTick !== undefined ? { tick: smokeTick } : {}),
      message: renderMessage,
    },
  ];

  return { bootPassed, renderPassed, assertions, healthReport };
}

export interface FinalizeFastSmokeEvidenceInput {
  evidenceId: string;
  artifactDigestHex: string;
  suiteVersion: string;
  profile: PlaytestProfile;
  seed: number;
  startSceneId: string;
  viewport: ViewportPreset;
  env: RuntimeEnvironmentInfo;
  hookDetected: boolean;
  hasCanvas: boolean;
  navigationError?: string | undefined;
  inputError?: string | undefined;
  startTransitionError?: string | undefined;
  seedSceneMismatch?: string | undefined;
  capturedSmoke: boolean;
  frameSmokePath: string;
  frameSha256Hex?: string | undefined;
  tracePath: string;
  evidenceBaseDir?: string | undefined;
  canvasCheck: NonBlankCanvasAssessment;
  smokeTick?: number | undefined;
  consoleErrors: string[];
  waivedConsoleErrors: string[];
  pageErrors: string[];
  missingAssets?: string[] | undefined;
  nonBlockingWarnings?: string[] | undefined;
  durationMs: number;
}

/**
 * Shared Playwright-free fast-smoke evidence assembly and authoritative promotion gate check
 * used by both `PlaywrightPlaytestRunner` and `ElectronPlaytestRunner`.
 */
export function finalizeFastSmokeEvidence(
  input: FinalizeFastSmokeEvidenceInput,
): PlaytestEvidence {
  const storedFrame = input.capturedSmoke
    ? formatStoredEvidencePath(input.frameSmokePath, input.evidenceBaseDir)
    : undefined;
  const storedTracePath = formatStoredEvidencePath(input.tracePath, input.evidenceBaseDir);
  const missingAssets = input.missingAssets ?? [];

  const { bootPassed, renderPassed, assertions } = buildFastSmokeAssertions({
    viewport: input.viewport,
    profile: input.profile,
    env: input.env,
    hookDetected: input.hookDetected,
    hasCanvas: input.hasCanvas,
    navigationError: input.navigationError,
    inputError: input.inputError,
    startTransitionError: input.startTransitionError,
    seedSceneMismatch: input.seedSceneMismatch,
    pageErrors: input.pageErrors,
    consoleErrors: input.consoleErrors,
    missingAssets,
    nonBlockingWarnings: input.nonBlockingWarnings,
    capturedSmoke: input.capturedSmoke,
    canvasCheck: input.canvasCheck,
    storedFrame,
    frameSha256Hex: input.frameSha256Hex,
    smokeTick: input.smokeTick,
  });

  // Merge critical missing-asset failures (deduplicated) into consoleErrors so every
  // downstream promotion gate & self-repair consumer receives explicit missing-asset paths.
  const effectiveConsoleErrors = [...input.consoleErrors];
  for (const assetErr of missingAssets) {
    if (!effectiveConsoleErrors.includes(assetErr)) {
      effectiveConsoleErrors.push(assetErr);
    }
  }

  const provisionalOk =
    bootPassed &&
    renderPassed &&
    input.pageErrors.length === 0 &&
    effectiveConsoleErrors.length === 0 &&
    missingAssets.length === 0;

  const candidateEvidence: PlaytestEvidence = {
    evidenceId: input.evidenceId,
    artifactDigestHex: input.artifactDigestHex,
    testSuiteVersion: input.suiteVersion,
    seed: input.seed,
    startSceneId: input.startSceneId,
    gameplayMode: input.profile.gameplayMode ?? "action",
    hookDetected: input.hookDetected,
    smokePromotionAuthorized: true,
    verificationLevel: provisionalOk ? "boot_smoke_only" : "failed",
    verificationTrack: "fast_tweak",
    needsFullShipCheck: true,
    promotable: provisionalOk,
    environments: [input.env],
    assertions,
    contactSheetPaths: storedFrame ? [storedFrame] : [],
    tracePath: storedTracePath,
    consoleErrors: effectiveConsoleErrors,
    waivedConsoleErrors: input.waivedConsoleErrors,
    pageErrors: input.pageErrors,
    durationMs: Math.max(0, input.durationMs),
    createdAt: new Date().toISOString(),
  };

  const gate = evaluatePromotionGate(candidateEvidence, input.profile, {
    artifactDigestHex: input.artifactDigestHex,
    testSuiteVersion: input.suiteVersion,
    seed: input.seed,
    startSceneId: input.startSceneId,
    allowFastTrackSmoke: true,
  });

  return PlaytestEvidenceSchema.parse({
    ...candidateEvidence,
    promotable: gate.promotable,
    verificationLevel: gate.promotable ? "boot_smoke_only" : "failed",
  });
}
