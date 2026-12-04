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
 * Inspects a decoded RGBA PNG screenshot within the primary `<canvas>` region to reject
 * blank, unrendered, or uniform solid-color frames during fast smoke verification.
 */
export function assessNonBlankCanvasFrame(
  decoded: { width: number; height: number; channels: number; pixels: Uint8Array },
  canvasRect: CanvasFrameRect | null,
  viewport: Pick<ViewportPreset, "width" | "height">,
): NonBlankCanvasAssessment {
  if (!canvasRect || canvasRect.width <= 0 || canvasRect.height <= 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      reason: "No visible <canvas> element with positive CSS dimensions",
    };
  }
  if (canvasRect.backingWidth <= 0 || canvasRect.backingHeight <= 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      reason: "<canvas> backing store has zero dimensions",
    };
  }
  if (decoded.width <= 0 || decoded.height <= 0 || decoded.channels < 3) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      reason: "Decoded screenshot image has invalid dimensions",
    };
  }

  const scaleX = viewport.width > 0 ? decoded.width / viewport.width : 1;
  const scaleY = viewport.height > 0 ? decoded.height / viewport.height : 1;
  const minX = Math.max(0, Math.floor(canvasRect.x * scaleX));
  const minY = Math.max(0, Math.floor(canvasRect.y * scaleY));
  const maxX = Math.min(decoded.width - 1, Math.ceil((canvasRect.x + canvasRect.width) * scaleX) - 1);
  const maxY = Math.min(decoded.height - 1, Math.ceil((canvasRect.y + canvasRect.height) * scaleY) - 1);

  const regionW = maxX - minX + 1;
  const regionH = maxY - minY + 1;
  if (regionW <= 0 || regionH <= 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      reason: "<canvas> region falls completely outside the captured viewport",
    };
  }

  const stepX = Math.max(1, Math.floor(regionW / 48));
  const stepY = Math.max(1, Math.floor(regionH / 48));
  const bins = new Set<number>();
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  let sampledPixels = 0;

  for (let y = minY; y <= maxY; y += stepY) {
    for (let x = minX; x <= maxX; x += stepX) {
      const idx = (y * decoded.width + x) * decoded.channels;
      const r = decoded.pixels[idx] ?? 0;
      const g = decoded.pixels[idx + 1] ?? 0;
      const b = decoded.pixels[idx + 2] ?? 0;
      sampledPixels += 1;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (g < minG) minG = g;
      if (g > maxG) maxG = g;
      if (b < minB) minB = b;
      if (b > maxB) maxB = b;
      bins.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
    }
  }

  const channelSpread = maxR - minR + (maxG - minG) + (maxB - minB);
  const nonBlank = sampledPixels > 0 && (bins.size >= 2 || channelSpread >= 12);
  return {
    nonBlank,
    distinctColorBins: bins.size,
    channelSpread,
    sampledPixels,
    ...(nonBlank
      ? {}
      : {
          reason: `Canvas appears blank or uniform (distinctColorBins=${bins.size}, channelSpread=${channelSpread})`,
        }),
  };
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
  capturedSmoke: boolean;
  canvasCheck: NonBlankCanvasAssessment;
  storedFrame?: string | undefined;
  frameSha256Hex?: string | undefined;
  smokeTick?: number | undefined;
}

export function buildFastSmokeAssertions(input: FastSmokeAssertionInput): {
  bootPassed: boolean;
  renderPassed: boolean;
  assertions: AssertionResult[];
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

  const bootPassed =
    !navigationError &&
    !inputError &&
    !startTransitionError &&
    !seedSceneMismatch &&
    pageErrors.length === 0 &&
    consoleErrors.length === 0 &&
    hasCanvas &&
    (!profile.requiresPressMakeHook || hookDetected) &&
    (!profile.requiresWebGL || env.webgl2Available) &&
    (!profile.requireHardware3D || env.renderMode === "hardware");

  const bootFailureReasons: string[] = [];
  if (navigationError) bootFailureReasons.push(`Navigation failed: ${navigationError}`);
  if (inputError) bootFailureReasons.push(`Smoke input failed: ${inputError}`);
  if (startTransitionError) bootFailureReasons.push(startTransitionError);
  if (seedSceneMismatch) bootFailureReasons.push(seedSceneMismatch);
  if (!hasCanvas) bootFailureReasons.push("No <canvas> element rendered on boot");
  if (profile.requiresPressMakeHook && !hookDetected) {
    bootFailureReasons.push("window.__PRESSMAKE__ hook not detected");
  }
  if (profile.requiresWebGL && !env.webgl2Available) {
    bootFailureReasons.push(`WebGL2 unavailable on smoke viewport "${viewport.id}"`);
  }
  if (profile.requireHardware3D && env.renderMode !== "hardware") {
    bootFailureReasons.push(`Hardware 3D unavailable on smoke viewport "${viewport.id}"`);
  }
  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    bootFailureReasons.push(`Runtime errors: ${[...pageErrors, ...consoleErrors].join(" | ")}`);
  }

  const renderPassed = capturedSmoke && canvasCheck.nonBlank;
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
      message: renderPassed
        ? `Canvas rendered non-blank (${canvasCheck.distinctColorBins} color bins, spread=${canvasCheck.channelSpread})`
        : (canvasCheck.reason ?? "Canvas appears blank or uniform"),
    },
  ];

  return { bootPassed, renderPassed, assertions };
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
    capturedSmoke: input.capturedSmoke,
    canvasCheck: input.canvasCheck,
    storedFrame,
    frameSha256Hex: input.frameSha256Hex,
    smokeTick: input.smokeTick,
  });

  const provisionalOk =
    bootPassed &&
    renderPassed &&
    input.pageErrors.length === 0 &&
    input.consoleErrors.length === 0;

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
    consoleErrors: input.consoleErrors,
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
