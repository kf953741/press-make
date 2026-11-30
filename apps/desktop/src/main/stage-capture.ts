export interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameSubscriptionNativeImage {
  isEmpty?(): boolean;
  getSize(): { width: number; height: number };
  crop(rect: FrameRect): FrameSubscriptionNativeImage;
  resize(options: { width: number; height: number; quality: "good" }): FrameSubscriptionNativeImage;
  toJPEG(quality: number): Uint8Array;
  toPNG(): Uint8Array;
}

export interface FrameSubscriptionWebContents {
  beginFrameSubscription(
    onlyDirty: boolean,
    callback: (image: FrameSubscriptionNativeImage, dirtyRect: FrameRect) => void,
  ): void;
  endFrameSubscription(): void;
  isDestroyed(): boolean;
  getZoomFactor?(): number;
  getContentSize?(): readonly [number, number] | { width: number; height: number };
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type StageFrameFormat = "jpeg" | "png";

export type StageCaptureStopReason =
  | "stopped"
  | "destroyed"
  | "render-process-gone"
  | "navigation"
  | "callback-error";

export interface StageCapturedFrame {
  seq: number;
  timestampMs: number;
  width: number;
  height: number;
  format: StageFrameFormat;
  mimeType: "image/jpeg" | "image/png";
  bytes: Uint8Array;
}

export interface StageFrameCaptureOptions {
  webContents: FrameSubscriptionWebContents;
  fps?: number;
  format?: StageFrameFormat;
  jpegQuality?: number;
  onlyDirty?: boolean;
  maxInFlight?: number;
  manualAck?: boolean;
  rect?: FrameRect;
  getRect?: () => FrameRect | null;
  getContentSize?: () => readonly [number, number] | { width: number; height: number } | null;
  onFrame: (frame: StageCapturedFrame) => void | Promise<void>;
  onError?: (error: Error) => void;
  onStop?: (reason: StageCaptureStopReason, stats: StageFrameCaptureStats) => void;
  now?: () => number;
}

export interface StageFrameCaptureStats {
  running: boolean;
  fps: number;
  maxInFlight: number;
  inFlight: number;
  receivedFrames: number;
  deliveredFrames: number;
  measuredFps: number;
  droppedRateLimit: number;
  droppedBackpressure: number;
  droppedEmpty: number;
  droppedOversize: number;
  stopReason: StageCaptureStopReason | null;
}

export interface ComputePhysicalCropRectParams {
  imageSize: { width: number; height: number };
  rect?: FrameRect | null;
  contentSize?: readonly [number, number] | { width: number; height: number } | null;
  zoomFactor?: number;
  deviceScaleFactor?: number;
}

export const DEFAULT_CAPTURE_FPS = 30;
export const MIN_CAPTURE_FPS = 1;
export const MAX_CAPTURE_FPS = 30;
export const DEFAULT_MAX_IN_FLIGHT = 2;
export const DEFAULT_JPEG_QUALITY = 82;
const MAX_FRAME_WIDTH = 1920;
const MAX_FRAME_HEIGHT = 1080;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

function normalizeContentSize(
  raw: readonly [number, number] | { width: number; height: number } | null | undefined,
): { width: number; height: number } | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const w = raw[0];
    const h = raw[1];
    if (typeof w === "number" && typeof h === "number" && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: w, height: h };
    }
    return null;
  }
  const obj = raw as { width: number; height: number };
  if (
    typeof obj.width === "number" &&
    typeof obj.height === "number" &&
    Number.isFinite(obj.width) &&
    Number.isFinite(obj.height) &&
    obj.width > 0 &&
    obj.height > 0
  ) {
    return { width: obj.width, height: obj.height };
  }
  return null;
}

function toPureUint8Array(bytes: Uint8Array): Uint8Array {
  if (bytes.constructor === Uint8Array) return bytes;
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Reconciles renderer CSS stage rect, BrowserWindow/WebContents DIP content size,
 * renderer zoom factor, and captured NativeImage physical dimensions into an integer
 * crop rectangle clamped to image bounds with even width/height >= 2.
 */
export function computePhysicalCropRect(params: ComputePhysicalCropRectParams): FrameRect | null {
  const imgW = Math.floor(params.imageSize.width);
  const imgH = Math.floor(params.imageSize.height);
  if (!Number.isFinite(imgW) || !Number.isFinite(imgH) || imgW < 2 || imgH < 2) {
    return null;
  }

  if (!params.rect) {
    return {
      x: 0,
      y: 0,
      width: Math.max(2, imgW - (imgW % 2)),
      height: Math.max(2, imgH - (imgH % 2)),
    };
  }

  const r = params.rect;
  if (
    !Number.isFinite(r.x) ||
    !Number.isFinite(r.y) ||
    !Number.isFinite(r.width) ||
    !Number.isFinite(r.height) ||
    r.width <= 0 ||
    r.height <= 0
  ) {
    return null;
  }

  const zoom =
    typeof params.zoomFactor === "number" && Number.isFinite(params.zoomFactor) && params.zoomFactor > 0
      ? params.zoomFactor
      : 1;
  const content = normalizeContentSize(params.contentSize);
  const fallbackDpr =
    typeof params.deviceScaleFactor === "number" &&
    Number.isFinite(params.deviceScaleFactor) &&
    params.deviceScaleFactor > 0
      ? params.deviceScaleFactor
      : 1;

  const scaleX = (content ? imgW / content.width : fallbackDpr) * zoom;
  const scaleY = (content ? imgH / content.height : fallbackDpr) * zoom;

  const rawLeft = Math.floor(r.x * scaleX);
  const rawTop = Math.floor(r.y * scaleY);
  const rawRight = Math.round((r.x + r.width) * scaleX);
  const rawBottom = Math.round((r.y + r.height) * scaleY);

  if (rawRight <= 0 || rawBottom <= 0 || rawLeft >= imgW || rawTop >= imgH) {
    return null;
  }

  let x = Math.max(0, Math.min(imgW - 2, rawLeft));
  let y = Math.max(0, Math.min(imgH - 2, rawTop));
  const clampedRight = Math.max(x + 2, Math.min(imgW, rawRight));
  const clampedBottom = Math.max(y + 2, Math.min(imgH, rawBottom));

  let width = clampedRight - x;
  let height = clampedBottom - y;

  width = Math.max(2, width - (width % 2));
  height = Math.max(2, height - (height % 2));

  if (x + width > imgW) {
    x = Math.max(0, imgW - width);
  }
  if (y + height > imgH) {
    y = Math.max(0, imgH - height);
  }

  return { x, y, width, height };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export class StageFrameCaptureSession {
  private readonly webContents: FrameSubscriptionWebContents;
  private readonly fps: number;
  private readonly minIntervalMs: number;
  private readonly format: StageFrameFormat;
  private readonly jpegQuality: number;
  private readonly onlyDirty: boolean;
  private readonly maxInFlight: number;
  private readonly manualAck: boolean;
  private readonly nowFn: () => number;

  private rect: FrameRect | null | undefined;
  private running = false;
  private subscribed = false;
  private listenersAttached = false;
  private seq = 0;
  private readonly pendingSeqs = new Set<number>();
  private nextFrameAtMs: number | null = null;
  private firstDeliveryAtMs = 0;
  private lastDeliveryAtMs = 0;
  private receivedFrames = 0;
  private deliveredFrames = 0;
  private droppedRateLimit = 0;
  private droppedBackpressure = 0;
  private droppedEmpty = 0;
  private droppedOversize = 0;
  private stopReason: StageCaptureStopReason | null = null;

  private readonly onDestroyedListener = () => {
    this.teardown("destroyed");
  };

  private readonly onRenderProcessGoneListener = () => {
    this.teardown("render-process-gone");
  };

  private readonly onMainNavigationListener = () => {
    this.teardown("navigation");
  };

  private readonly onNavigationStartListener = (details: unknown) => {
    const navigation = details as { isMainFrame?: boolean; isSameDocument?: boolean } | undefined;
    if (navigation?.isMainFrame && !navigation.isSameDocument) this.onMainNavigationListener();
  };

  private readonly opts: StageFrameCaptureOptions;

  constructor(opts: StageFrameCaptureOptions) {
    this.opts = opts;
    this.webContents = opts.webContents;
    const rawFps = opts.fps ?? DEFAULT_CAPTURE_FPS;
    this.fps = Math.max(
      MIN_CAPTURE_FPS,
      Math.min(MAX_CAPTURE_FPS, Number.isFinite(rawFps) ? rawFps : DEFAULT_CAPTURE_FPS),
    );
    this.minIntervalMs = 1000 / this.fps;
    this.format = opts.format ?? "jpeg";
    const rawQuality = opts.jpegQuality ?? DEFAULT_JPEG_QUALITY;
    this.jpegQuality = Math.max(
      1,
      Math.min(100, Number.isFinite(rawQuality) ? Math.round(rawQuality) : DEFAULT_JPEG_QUALITY),
    );
    this.onlyDirty = opts.onlyDirty ?? false;
    const rawMaxInFlight = opts.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.maxInFlight = Math.max(
      1,
      Number.isFinite(rawMaxInFlight) ? Math.floor(rawMaxInFlight) : DEFAULT_MAX_IN_FLIGHT,
    );
    this.manualAck = opts.manualAck ?? false;
    this.rect = opts.rect ? { ...opts.rect } : undefined;
    this.nowFn = opts.now ?? (() => performance.now());
  }

  start(): boolean {
    if (this.running || this.stopReason !== null) return false;
    if (this.webContents.isDestroyed()) {
      this.stopReason = "destroyed";
      return false;
    }

    this.attachListeners();
    try {
      this.running = true;
      this.subscribed = true;
      this.webContents.beginFrameSubscription(this.onlyDirty, (image, dirtyRect) => {
        this.handleNativeFrame(image, dirtyRect);
      });
      return this.running;
    } catch (err) {
      this.handleCallbackError(err);
      return false;
    }
  }

  stop(): void {
    this.teardown("stopped");
  }

  ackFrame(seq: number): boolean {
    return this.running && this.pendingSeqs.delete(seq);
  }

  updateRect(rect: FrameRect | null): void {
    this.rect = rect ? { ...rect } : null;
  }

  isRunning(): boolean {
    return this.running;
  }

  getStats(): StageFrameCaptureStats {
    return {
      running: this.running,
      fps: this.fps,
      maxInFlight: this.maxInFlight,
      inFlight: this.pendingSeqs.size,
      receivedFrames: this.receivedFrames,
      deliveredFrames: this.deliveredFrames,
      measuredFps: this.lastDeliveryAtMs > this.firstDeliveryAtMs
        ? ((this.deliveredFrames - 1) * 1000) / (this.lastDeliveryAtMs - this.firstDeliveryAtMs)
        : 0,
      droppedRateLimit: this.droppedRateLimit,
      droppedBackpressure: this.droppedBackpressure,
      droppedEmpty: this.droppedEmpty,
      droppedOversize: this.droppedOversize,
      stopReason: this.stopReason,
    };
  }

  private handleNativeFrame(image: FrameSubscriptionNativeImage, _dirtyRect: FrameRect): void {
    if (!this.running) return;
    if (this.webContents.isDestroyed()) {
      this.teardown("destroyed");
      return;
    }

    this.receivedFrames++;
    const nowMs = this.nowFn();
    if (this.nextFrameAtMs !== null && nowMs + 0.01 < this.nextFrameAtMs) {
      this.droppedRateLimit++;
      return;
    }

    if (this.pendingSeqs.size >= this.maxInFlight) {
      this.droppedBackpressure++;
      return;
    }

    try {
      if (image.isEmpty?.()) {
        this.droppedEmpty++;
        return;
      }

      const imageSize = image.getSize();
      const activeRect = this.opts.getRect ? this.opts.getRect() : this.rect;
      if (activeRect === null) {
        this.droppedEmpty++;
        return;
      }
      const contentSize = this.opts.getContentSize
        ? this.opts.getContentSize()
        : (this.webContents.getContentSize?.() ?? null);
      const zoomFactor = this.webContents.getZoomFactor?.() ?? 1;

      const cropRect = computePhysicalCropRect({
        imageSize,
        ...(activeRect ? { rect: activeRect } : {}),
        contentSize,
        zoomFactor,
      });
      if (!cropRect) {
        this.droppedEmpty++;
        return;
      }

      const needsCrop =
        cropRect.x !== 0 ||
        cropRect.y !== 0 ||
        cropRect.width !== imageSize.width ||
        cropRect.height !== imageSize.height;
      let targetImage = needsCrop ? image.crop(cropRect) : image;
      const scale = Math.min(1, MAX_FRAME_WIDTH / cropRect.width, MAX_FRAME_HEIGHT / cropRect.height);
      if (scale < 1) {
        targetImage = targetImage.resize({
          width: Math.max(2, Math.floor(cropRect.width * scale / 2) * 2),
          height: Math.max(2, Math.floor(cropRect.height * scale / 2) * 2),
          quality: "good",
        });
      }
      if (targetImage.isEmpty?.()) {
        this.droppedEmpty++;
        return;
      }

      const { width, height } = targetImage.getSize();
      if (width > MAX_FRAME_WIDTH || height > MAX_FRAME_HEIGHT) {
        this.droppedOversize++;
        return;
      }
      const rawBytes =
        this.format === "png" ? targetImage.toPNG() : targetImage.toJPEG(this.jpegQuality);
      const bytes = toPureUint8Array(rawBytes);
      if (bytes.byteLength === 0) {
        this.droppedEmpty++;
        return;
      }
      if (bytes.byteLength > MAX_FRAME_BYTES) {
        this.droppedOversize++;
        return;
      }

      // Keep the fractional deadline across source ticks. Reset after a gap
      // instead of sending several frames in quick succession to catch up.
      const deadline = this.nextFrameAtMs ?? nowMs;
      this.nextFrameAtMs = (nowMs - deadline >= this.minIntervalMs ? nowMs : deadline) + this.minIntervalMs;
      const seq = ++this.seq;
      this.pendingSeqs.add(seq);
      const frame: StageCapturedFrame = {
        seq,
        timestampMs: nowMs,
        width,
        height,
        format: this.format,
        mimeType: this.format === "png" ? "image/png" : "image/jpeg",
        bytes,
      };

      const maybePromise = this.opts.onFrame(frame);
      if (this.deliveredFrames++ === 0) this.firstDeliveryAtMs = nowMs;
      this.lastDeliveryAtMs = nowMs;
      if (isThenable(maybePromise)) {
        Promise.resolve(maybePromise).then(
          () => {
            if (!this.manualAck) this.ackFrame(seq);
          },
          (err: unknown) => {
            this.ackFrame(seq);
            this.handleCallbackError(err);
          },
        );
      } else if (!this.manualAck) {
        this.ackFrame(seq);
      }
    } catch (err) {
      this.handleCallbackError(err);
    }
  }

  private handleCallbackError(err: unknown): void {
    if (!this.running) return;
    const error = err instanceof Error ? err : new Error(String(err));
    this.opts.onError?.(error);
    this.teardown("callback-error");
  }

  private attachListeners(): void {
    if (this.listenersAttached) return;
    this.listenersAttached = true;
    this.webContents.on("destroyed", this.onDestroyedListener);
    this.webContents.on("render-process-gone", this.onRenderProcessGoneListener);
    this.webContents.on("did-start-navigation", this.onNavigationStartListener);
    this.webContents.on("did-navigate", this.onMainNavigationListener);
  }

  private detachListeners(): void {
    if (!this.listenersAttached) return;
    this.listenersAttached = false;
    const remove = this.webContents.off
      ? (ev: string, fn: (...args: unknown[]) => void) => this.webContents.off!(ev, fn)
      : this.webContents.removeListener
        ? (ev: string, fn: (...args: unknown[]) => void) => this.webContents.removeListener!(ev, fn)
        : null;
    if (!remove) return;
    try {
      remove("destroyed", this.onDestroyedListener);
      remove("render-process-gone", this.onRenderProcessGoneListener);
      remove("did-start-navigation", this.onNavigationStartListener);
      remove("did-navigate", this.onMainNavigationListener);
    } catch {
      // Ignore cleanup errors on already-disposed emitters.
    }
  }

  private teardown(reason: StageCaptureStopReason): void {
    if (!this.running && !this.subscribed) return;
    this.running = false;
    this.stopReason = reason;
    this.pendingSeqs.clear();
    this.detachListeners();

    if (this.subscribed) {
      this.subscribed = false;
      if (!this.webContents.isDestroyed()) {
        try {
          this.webContents.endFrameSubscription();
        } catch {
          // Ignore teardown errors if the target closed mid-frame.
        }
      }
    }

    this.opts.onStop?.(reason, this.getStats());
  }
}
