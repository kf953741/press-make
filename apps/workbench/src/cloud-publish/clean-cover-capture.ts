import {
  CLOUD_CLEAN_COVER_BRIDGE_EVENTS,
  CLOUD_COVER_CAPTURE_SPEC,
  CLOUD_LIMITS,
  type CloudCleanCoverBridgeReadyMessage,
  type CloudCleanCoverBridgeRequestMessage,
  type CloudCleanCoverBridgeRestoreMessage,
  type CloudCoverCaptureMode,
  type CloudDesktopSaveCoverRequest,
  type CloudDesktopSaveCoverResult,
} from "@pressmake/cloud-contract";

export interface StageCaptureRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CleanCoverCanvasContextLike {
  imageSmoothingEnabled?: boolean;
  imageSmoothingQuality?: ImageSmoothingQuality;
  drawImage(
    image: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

export interface CleanCoverCanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): CleanCoverCanvasContextLike | null;
  toDataURL(type?: string, quality?: number): string;
}

export interface CleanCoverImageLike {
  readonly width: number;
  readonly height: number;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
}

export interface CleanCoverMessageEventLike {
  readonly origin: string;
  readonly source: unknown;
  readonly data: unknown;
}

export interface CleanCoverMessageTargetLike {
  addEventListener(type: "message", listener: (ev: CleanCoverMessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (ev: CleanCoverMessageEventLike) => void): void;
}

export interface CleanCoverIframeWindowLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface CleanCoverIframeLike {
  readonly contentWindow?: CleanCoverIframeWindowLike | null;
  readonly src?: string;
}

export interface CleanCoverStageBoxLike {
  getBoundingClientRect(): {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  querySelector?(selector: string): unknown;
}

export interface CleanCoverOccludingElementLike {
  readonly style: {
    visibility: string;
    pointerEvents: string;
  };
}

export interface CaptureCleanCloudCoverOptions {
  readonly projectId: string;
  readonly projectSessionId?: string;
  readonly stageFrameBox: CleanCoverStageBoxLike | null | undefined;
  readonly iframe?: CleanCoverIframeLike | null;
  readonly previewOrigin?: string | null;
  /** Optional modal/overlay element temporarily hidden for the single capture frame (without closing modal state). */
  readonly occludingElement?: CleanCoverOccludingElementLike | null;
  readonly captureStageFrame: (req: { readonly rect: StageCaptureRect }) => Promise<{ readonly dataUrl: string | null }>;
  readonly saveCloudCover: (req: CloudDesktopSaveCoverRequest) => Promise<CloudDesktopSaveCoverResult>;
  /** Override ack timeout for deterministic tests (defaults to `CLOUD_COVER_CAPTURE_SPEC.cleanCaptureAckTimeoutMs`). */
  readonly ackTimeoutMs?: number;
  readonly createRequestId?: () => string;
  readonly messageTarget?: CleanCoverMessageTargetLike | null;
  readonly loadImage?: (dataUrl: string) => Promise<CleanCoverImageLike>;
  readonly createCanvas?: () => CleanCoverCanvasLike | null;
  readonly waitForRepaint?: () => Promise<void>;
}

export interface CropAndScale16x9Plan {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly outWidth: number;
  readonly outHeight: number;
}

let cleanCoverReqSeq = 0;

function defaultCreateRequestId(): string {
  cleanCoverReqSeq += 1;
  return `pmcover-${Date.now().toString(36)}-${cleanCoverReqSeq}`;
}

/**
 * Strictly locks the target origin for clean-cover `postMessage` to an exact local
 * preview origin (never `"*"`, never arbitrary external hosts).
 */
export function resolveLockedLocalPreviewOrigin(
  rawOrigin: string | null | undefined,
  iframeSrc?: string,
): string | null {
  const parseLocalOrigin = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) return null;
      const host = parsed.hostname;
      return host === "127.0.0.1" || host === "localhost" || host.endsWith(".localhost") || host === "[::1]"
        ? parsed.origin
        : null;
    } catch {
      return null;
    }
  };
  const frameOrigin = parseLocalOrigin(iframeSrc);
  if (!rawOrigin) return frameOrigin;
  const expectedOrigin = parseLocalOrigin(rawOrigin);
  return iframeSrc && expectedOrigin !== frameOrigin ? null : expectedOrigin;
}

/**
 * Computes a centered 16:9 crop rectangle and output dimensions capped at 1280x720
 * (and bounded above `CLOUD_LIMITS.minCoverWidth` x `minCoverHeight`).
 */
export function computeCentered16x9CropPlan(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth: number = CLOUD_COVER_CAPTURE_SPEC.targetWidth,
  maxHeight: number = CLOUD_COVER_CAPTURE_SPEC.targetHeight,
): CropAndScale16x9Plan {
  const srcW = Math.max(1, Math.round(sourceWidth));
  const srcH = Math.max(1, Math.round(sourceHeight));
  const targetAspect = maxWidth / maxHeight;
  const srcAspect = srcW / srcH;

  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;

  if (srcAspect > targetAspect) {
    sh = srcH;
    sw = Math.max(1, Math.min(srcW, Math.round(srcH * targetAspect)));
    sx = Math.max(0, Math.floor((srcW - sw) / 2));
  } else if (srcAspect < targetAspect) {
    sw = srcW;
    sh = Math.max(1, Math.min(srcH, Math.round(srcW / targetAspect)));
    sy = Math.max(0, Math.floor((srcH - sh) / 2));
  }

  let outWidth: number;
  let outHeight: number;
  if (sw >= maxWidth || sh >= maxHeight) {
    outWidth = maxWidth;
    outHeight = maxHeight;
  } else {
    outWidth = Math.max(CLOUD_LIMITS.minCoverWidth, sw);
    outHeight = Math.max(CLOUD_LIMITS.minCoverHeight, Math.round(outWidth / targetAspect));
    if (outWidth > maxWidth) outWidth = maxWidth;
    if (outHeight > maxHeight) outHeight = maxHeight;
  }

  return { sx, sy, sw, sh, outWidth, outHeight };
}

export function estimateBase64DataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return Number.POSITIVE_INFINITY;
  const b64 = dataUrl.slice(commaIdx + 1).trim();
  if (!b64) return 0;
  let padding = 0;
  if (b64.endsWith("==")) padding = 2;
  else if (b64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function defaultLoadImage(dataUrl: string): Promise<CleanCoverImageLike> {
  return new Promise((resolve, reject) => {
    if (typeof Image === "undefined") {
      reject(new Error("Image decoder is unavailable in this environment"));
      return;
    }
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode captured stage frame"));
    img.src = dataUrl;
  });
}

function defaultCreateCanvas(): CleanCoverCanvasLike | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return null;
  }
  const node = document.createElement("canvas") as unknown as Partial<CleanCoverCanvasLike>;
  if (typeof node.getContext !== "function" || typeof node.toDataURL !== "function") {
    return null;
  }
  return node as CleanCoverCanvasLike;
}

async function defaultWaitForRepaint(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return;
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

function isCleanCoverReadyMessage(
  data: unknown,
  expectedRequestId: string,
): data is CloudCleanCoverBridgeReadyMessage {
  if (!data || typeof data !== "object") return false;
  const rec = data as Record<string, unknown>;
  return (
    rec.type === CLOUD_CLEAN_COVER_BRIDGE_EVENTS.ackHudHidden &&
    rec.requestId === expectedRequestId &&
    typeof rec.hudHidden === "boolean"
  );
}

function waitForCleanCoverAck(params: {
  readonly messageTarget: CleanCoverMessageTargetLike;
  readonly expectedSource: CleanCoverIframeWindowLike;
  readonly expectedOrigin: string;
  readonly requestId: string;
  readonly timeoutMs: number;
}): Promise<CloudCleanCoverBridgeReadyMessage | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (value: CloudCleanCoverBridgeReadyMessage | null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      params.messageTarget.removeEventListener("message", onMessage);
      resolve(value);
    };

    const onMessage = (ev: CleanCoverMessageEventLike) => {
      if (ev.source !== params.expectedSource) return;
      if (ev.origin !== params.expectedOrigin) return;
      if (!isCleanCoverReadyMessage(ev.data, params.requestId)) return;
      finish(ev.data);
    };

    params.messageTarget.addEventListener("message", onMessage);
    timer = setTimeout(() => finish(null), Math.max(0, params.timeoutMs));
  });
}

/**
 * Center-crops and scales a captured stage frame to 16:9 (up to 1280x720) on an offscreen
 * canvas, preferring WebP (`image/webp`) and falling back to PNG (`image/png`) while staying
 * strictly within `CLOUD_COVER_CAPTURE_SPEC.maxBytes` (2 MiB).
 */
export async function encodeHd16x9CoverDataUrl(params: {
  readonly rawDataUrl: string;
  readonly loadImage?: (dataUrl: string) => Promise<CleanCoverImageLike>;
  readonly createCanvas?: () => CleanCoverCanvasLike | null;
}): Promise<string> {
  const maxBytes = CLOUD_COVER_CAPTURE_SPEC.maxBytes;
  const loadImageFn = params.loadImage ?? defaultLoadImage;
  const createCanvasFn = params.createCanvas ?? defaultCreateCanvas;

  const canvas = createCanvasFn();
  if (!canvas) {
    if (
      /^data:image\/(?:webp|png|jpeg);base64,/i.test(params.rawDataUrl) &&
      estimateBase64DataUrlBytes(params.rawDataUrl) <= maxBytes
    ) {
      return params.rawDataUrl;
    }
    throw new Error("Offscreen canvas is unavailable for 16:9 cover encoding");
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    if (
      /^data:image\/(?:webp|png|jpeg);base64,/i.test(params.rawDataUrl) &&
      estimateBase64DataUrlBytes(params.rawDataUrl) <= maxBytes
    ) {
      return params.rawDataUrl;
    }
    throw new Error("2D canvas context is unavailable for 16:9 cover encoding");
  }

  const image = await loadImageFn(params.rawDataUrl);
  const srcW = image.naturalWidth ?? image.width;
  const srcH = image.naturalHeight ?? image.height;
  if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) {
    throw new Error("Captured stage frame has invalid image dimensions");
  }

  const plan = computeCentered16x9CropPlan(srcW, srcH);

  const attemptSizes: ReadonlyArray<readonly [number, number]> = [
    [plan.outWidth, plan.outHeight],
    [
      Math.min(plan.outWidth, 960),
      Math.min(plan.outHeight, 540),
    ],
    [
      Math.min(plan.outWidth, CLOUD_COVER_CAPTURE_SPEC.recommendedMinWidth),
      Math.min(plan.outHeight, CLOUD_COVER_CAPTURE_SPEC.recommendedMinHeight),
    ],
  ];

  let lastFallback: string | null = null;

  for (const [w, h] of attemptSizes) {
    canvas.width = w;
    canvas.height = h;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, w, h);

    // 1. Prefer WebP (quality 0.9, then 0.78 if large)
    for (const quality of [0.9, 0.78]) {
      try {
        const webpUrl = canvas.toDataURL("image/webp", quality);
        if (
          webpUrl.startsWith("data:image/webp;base64,") &&
          estimateBase64DataUrlBytes(webpUrl) <= maxBytes
        ) {
          return webpUrl;
        }
      } catch {
        // Fallback to PNG below
      }
    }

    // 2. Fallback to PNG
    const pngUrl = canvas.toDataURL("image/png");
    if (pngUrl.startsWith("data:image/png;base64,")) {
      lastFallback = pngUrl;
      if (estimateBase64DataUrlBytes(pngUrl) <= maxBytes) {
        return pngUrl;
      }
    }
  }

  if (lastFallback && estimateBase64DataUrlBytes(lastFallback) <= maxBytes) {
    return lastFallback;
  }
  throw new Error("Encoded cover image exceeds 2 MiB limit");
}

/**
 * Executes the Phase 2 clean HUD-less HD 16:9 cover capture handshake:
 * 1. Resolves stage rect and locked local preview origin.
 * 2. Sends `pressmake:capture-clean-cover` to the preview iframe and waits up to 350ms
 *    for `pressmake:capture-clean-cover:ready` (gracefully falling back to `stage_fallback`).
 * 3. Captures the stage frame (temporarily hiding any occluding modal without closing it)
 *    and UNCONDITIONALLY sends `pressmake:capture-clean-cover:restore` in `finally`.
 * 4. Center-crops & scales to 16:9 HD (up to 1280x720, WebP preferred with PNG fallback).
 * 5. Persists via `cloudSaveCloudCover`.
 */
export async function captureCleanCloudCover(
  opts: CaptureCleanCloudCoverOptions,
): Promise<CloudDesktopSaveCoverResult> {
  const stageBox = opts.stageFrameBox;
  if (!stageBox) {
    throw new Error("Stage container is unavailable for cover capture");
  }
  const rect = stageBox.getBoundingClientRect();
  if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width < 16 || rect.height < 16) {
    throw new Error("Stage preview is not visible; switch to the Play tab and try again");
  }

  const iframe: CleanCoverIframeLike | null =
    opts.iframe ??
    ((stageBox.querySelector?.("iframe") as CleanCoverIframeLike | null | undefined) ?? null);
  const iframeWindow = iframe?.contentWindow ?? null;
  const lockedOrigin = resolveLockedLocalPreviewOrigin(opts.previewOrigin, iframe?.src);
  const messageTarget: CleanCoverMessageTargetLike | null =
    opts.messageTarget !== undefined
      ? opts.messageTarget
      : typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? (window as unknown as CleanCoverMessageTargetLike)
        : null;

  const requestId = (opts.createRequestId ?? defaultCreateRequestId)();
  const ackTimeoutMs = opts.ackTimeoutMs ?? CLOUD_COVER_CAPTURE_SPEC.cleanCaptureAckTimeoutMs;

  let captureMode: CloudCoverCaptureMode = "stage_fallback";
  let hideRequested = false;
  let prevOccludingVisibility = "";
  let prevOccludingPointerEvents = "";
  let occludingHidden = false;
  let rawDataUrl: string | null = null;

  try {
    if (iframeWindow && lockedOrigin && messageTarget) {
      const ackPromise = waitForCleanCoverAck({
        messageTarget,
        expectedSource: iframeWindow,
        expectedOrigin: lockedOrigin,
        requestId,
        timeoutMs: ackTimeoutMs,
      });

      const reqMsg: CloudCleanCoverBridgeRequestMessage = {
        type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud,
        requestId,
        targetWidth: CLOUD_COVER_CAPTURE_SPEC.targetWidth,
        targetHeight: CLOUD_COVER_CAPTURE_SPEC.targetHeight,
      };
      hideRequested = true;
      iframeWindow.postMessage(reqMsg, lockedOrigin);

      const ack = await ackPromise;
      if (ack?.hudHidden === true) {
        captureMode = "clean_hudless";
      }
    }

    if (opts.occludingElement) {
      prevOccludingVisibility = opts.occludingElement.style.visibility;
      prevOccludingPointerEvents = opts.occludingElement.style.pointerEvents;
      opts.occludingElement.style.visibility = "hidden";
      opts.occludingElement.style.pointerEvents = "none";
      occludingHidden = true;
      await (opts.waitForRepaint ?? defaultWaitForRepaint)();
    }

    const captureRes = await opts.captureStageFrame({
      rect: {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      },
    });
    rawDataUrl = captureRes?.dataUrl ?? null;
  } finally {
    if (occludingHidden && opts.occludingElement) {
      opts.occludingElement.style.visibility = prevOccludingVisibility;
      opts.occludingElement.style.pointerEvents = prevOccludingPointerEvents;
    }
    if (hideRequested && iframeWindow && lockedOrigin) {
      const restoreMsg: CloudCleanCoverBridgeRestoreMessage = {
        type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.restoreHud,
        requestId,
      };
      try {
        iframeWindow.postMessage(restoreMsg, lockedOrigin);
      } catch {
        // Ignore post-capture iframe disposal errors while ensuring restore was attempted
      }
    }
  }

  if (!rawDataUrl) {
    throw new Error("Could not capture stage frame; make sure the game is running on the Play tab");
  }

  const encodedDataUrl = await encodeHd16x9CoverDataUrl({
    rawDataUrl,
    ...(opts.loadImage ? { loadImage: opts.loadImage } : {}),
    ...(opts.createCanvas ? { createCanvas: opts.createCanvas } : {}),
  });

  return opts.saveCloudCover({
    projectId: opts.projectId,
    ...(opts.projectSessionId ? { projectSessionId: opts.projectSessionId } : {}),
    imageDataUrl: encodedDataUrl,
    captureMode,
  });
}
