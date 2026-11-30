/**
 * Records the stage across engine types by drawing captured Electron frames
 * onto an offscreen canvas. The canvas stream needs no screen-capture permission.
 */
export interface StageClip {
  blob: Blob;
  durationSec: number;
  mimeType: string;
}

export interface StageFramePushInput {
  captureId: string;
  projectSessionId: string;
  seq: number;
  timestampMs: number;
  width: number;
  height: number;
  format: "jpeg" | "png";
  mimeType: "image/jpeg" | "image/png";
  bytes: Uint8Array;
}

export interface StageClipFrameSessionAdapter {
  projectSessionId: string;
  start: (captureId: string, fps: number) => Promise<boolean>;
  stop: (captureId: string) => Promise<void>;
  ack: (captureId: string, seq: number) => Promise<void>;
  onFrame: (cb: (frame: StageFramePushInput) => void) => () => void;
  watchRect: (captureId: string) => () => void;
}

const NATIVE_STALL_MS = 1500;
const MAX_POLL_FPS = 12;

export interface StageClipRecorderOptions {
  captureFrame: () => Promise<string | null>;
  frameSession?: StageClipFrameSessionAdapter;
  audioStream?: MediaStream | null;
  fps?: number;
  maxDurationSec?: number;
  onTick?: (elapsedSec: number) => void;
  onAutoStop?: () => void;
}

export class StageClipRecorder {
  private phase: "idle" | "starting" | "recording" | "stopping" | "finished" = "idle";
  private stream: MediaStream | null = null;
  private ownedTracks: MediaStreamTrack[] = [];
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private timerId: number | null = null;
  private startedAtMs = 0;
  private stopPromise: Promise<StageClip | null> | null = null;
  private stopResolve: ((clip: StageClip | null) => void) | null = null;
  private nativeCapture: {
    id: string;
    lastDrawAtMs: number;
    lastDrawnSeq: number;
    unsubscribe: (() => void) | null;
    unwatchRect: (() => void) | null;
  } | null = null;
  private pollingBlockedUntilMs = 0;

  constructor(private readonly opts: StageClipRecorderOptions) {}

  async start(): Promise<boolean> {
    if (this.phase !== "idle") return false;
    this.phase = "starting";
    try {
      if (typeof MediaRecorder === "undefined") {
        throw new Error("当前运行环境不支持 MediaRecorder 录屏");
      }
      const firstFrame = await this.opts.captureFrame();
      if (this.phase !== "starting") return false;
      if (!firstFrame) {
        throw new Error("无法截取当前舞台画面，请确保游戏正在试玩页运行");
      }
      const image = await loadImage(firstFrame);
      if (this.phase !== "starting") return false;

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(2, image.naturalWidth - (image.naturalWidth % 2));
      canvas.height = Math.max(2, image.naturalHeight - (image.naturalHeight % 2));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法创建录制画布上下文");
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

      const defaultFps = this.opts.frameSession ? 24 : 12;
      const fps = Math.max(6, Math.min(30, this.opts.fps ?? defaultFps));
      const videoStream = canvas.captureStream(fps);
      const clonedAudioTracks: MediaStreamTrack[] = [];
      if (this.opts.audioStream && typeof this.opts.audioStream.getAudioTracks === "function") {
        for (const track of this.opts.audioStream.getAudioTracks()) {
          if (track.readyState === "live") {
            if (typeof track.clone === "function") clonedAudioTracks.push(track.clone());
          }
        }
      }
      const videoTracks =
        typeof videoStream.getVideoTracks === "function"
          ? videoStream.getVideoTracks()
          : typeof videoStream.getTracks === "function"
            ? videoStream.getTracks()
            : [];
      const combinedTracks = [...videoTracks, ...clonedAudioTracks];
      this.ownedTracks = combinedTracks;
      const stream =
        clonedAudioTracks.length > 0 && typeof MediaStream === "function"
          ? new MediaStream(combinedTracks)
          : videoStream;
      this.stream = stream;

      const preferred =
        clonedAudioTracks.length > 0
          ? [
              "video/webm;codecs=vp9,opus",
              "video/webm;codecs=vp8,opus",
              "video/webm;codecs=vp9",
              "video/webm;codecs=vp8",
              "video/webm",
            ]
          : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
      const mimeType = preferred.find((m) => MediaRecorder.isTypeSupported(m)) ?? "video/webm";
      const recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: fps >= 24 ? 4_000_000 : 2_500_000,
      });
      this.recorder = recorder;
      recorder.ondataavailable = ({ data }) => {
        if (this.recorder === recorder && data.size > 0) this.chunks.push(data);
      };
      recorder.onerror = () => {
        if (this.recorder !== recorder) return;
        const wasRecording = this.phase === "recording";
        this.cancel();
        if (wasRecording) this.opts.onAutoStop?.();
      };

      const isRecording = () => this.recorder === recorder && this.phase === "recording";
      recorder.start(250);
      this.phase = "recording";
      this.startedAtMs = Date.now();
      if (this.opts.frameSession) this.startNativeSubscription(this.opts.frameSession, fps, ctx);

      const maxDuration = Math.max(5, Math.min(60, this.opts.maxDurationSec ?? 30));
      let sampling = false;
      let lastElapsed = -1;
      const tickIntervalMs = Math.ceil(1000 / Math.min(fps, MAX_POLL_FPS));
      this.timerId = window.setInterval(() => {
        if (!isRecording()) return;
        const nowMs = performance.now();
        const elapsed = Math.floor((Date.now() - this.startedAtMs) / 1000);
        if (elapsed !== lastElapsed) {
          lastElapsed = elapsed;
          this.opts.onTick?.(elapsed);
        }
        if (!isRecording()) return;
        if (elapsed >= maxDuration) {
          void this.stop();
          this.opts.onAutoStop?.();
          return;
        }
        if (this.nativeCapture && nowMs - this.nativeCapture.lastDrawAtMs >= NATIVE_STALL_MS) {
          this.stopNativeSubscription();
        }
        if (this.nativeCapture || sampling || nowMs < this.pollingBlockedUntilMs) return;
        sampling = true;
        void this.opts.captureFrame()
          .then((url) => url && isRecording() ? loadImage(url) : null)
          .then((frame) => {
            if (frame && isRecording()) ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          })
          .catch(() => {})
          .finally(() => { sampling = false; });
      }, tickIntervalMs);
      return true;
    } catch (err) {
      this.cancel();
      throw err;
    }
  }

  stop(): Promise<StageClip | null> {
    if (this.stopPromise) return this.stopPromise;
    const recorder = this.recorder;
    if (!recorder || this.phase !== "recording") return Promise.resolve(null);
    this.phase = "stopping";
    this.clearTimer();
    this.stopNativeSubscription();
    const durationSec = Math.max(0.1, (Date.now() - this.startedAtMs) / 1000);
    this.stopPromise = new Promise((resolve) => { this.stopResolve = resolve; });

    recorder.onstop = () => { void this.encodeClip(recorder, durationSec); };
    try {
      if (recorder.state === "inactive") this.finish(null);
      else recorder.stop();
    } catch {
      this.cancel();
    }
    return this.stopPromise;
  }

  cancel(): void {
    const recorder = this.recorder;
    if (recorder) {
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // Releasing the tracks also stops capture.
      }
    }
    this.finish(null);
  }

  private async encodeClip(recorder: MediaRecorder, durationSec: number): Promise<void> {
    if (this.recorder !== recorder) return;
    let clip: StageClip | null = null;
    try {
      const mimeType = recorder.mimeType || "video/webm";
      const blob = new Blob(this.chunks, { type: mimeType });
      const bytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
      if (this.recorder !== recorder) return;
      if (bytes.byteLength >= 16 && bytes[0] === 0x1a && bytes[1] === 0x45 &&
          bytes[2] === 0xdf && bytes[3] === 0xa3) {
        clip = { blob, durationSec, mimeType };
      }
    } catch {
      // The caller receives null for unusable or cancelled recordings.
    } finally {
      if (this.recorder === recorder) this.finish(clip);
    }
  }

  private clearTimer(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private startNativeSubscription(adapter: StageClipFrameSessionAdapter, fps: number, ctx: CanvasRenderingContext2D): void {
    try {
      const capture = {
        id: crypto.randomUUID(),
        lastDrawAtMs: performance.now(),
        lastDrawnSeq: 0,
        unsubscribe: null as (() => void) | null,
        unwatchRect: null as (() => void) | null,
      };
      this.nativeCapture = capture;
      const isRecording = () => this.phase === "recording" && this.nativeCapture === capture;
      capture.unsubscribe = adapter.onFrame((frame) => {
        if (!isRecording() || frame.captureId !== capture.id || frame.projectSessionId !== adapter.projectSessionId) return;
        void drawFramePushToCanvas(ctx, frame, () => {
          if (!isRecording() || !(frame.seq > capture.lastDrawnSeq)) return false;
          capture.lastDrawnSeq = frame.seq;
          return true;
        })
          .then((drawn) => {
            if (drawn) capture.lastDrawAtMs = performance.now();
          })
          .catch(() => {})
          .finally(() => {
            if (isRecording()) void adapter.ack(capture.id, frame.seq).catch(() => {});
          });
      });
      void adapter.start(capture.id, fps).then((started) => {
        if (!isRecording()) {
          if (started) void adapter.stop(capture.id).catch(() => {});
          return;
        }
        if (started) capture.unwatchRect = adapter.watchRect(capture.id);
        else this.stopNativeSubscription();
      }).catch(() => {
        if (isRecording()) this.stopNativeSubscription();
      });
    } catch {
      this.stopNativeSubscription();
    }
  }

  private stopNativeSubscription(): void {
    const capture = this.nativeCapture;
    if (!capture) return;
    this.nativeCapture = null;
    capture.unsubscribe?.();
    capture.unwatchRect?.();
    // Give the stop IPC time to release the native subscription before polling.
    this.pollingBlockedUntilMs = performance.now() + 500;
    void this.opts.frameSession?.stop(capture.id).catch(() => {}).finally(() => {
      this.pollingBlockedUntilMs = 0;
    });
  }

  private finish(clip: StageClip | null): void {
    this.phase = "finished";
    this.clearTimer();
    this.stopNativeSubscription();
    if (this.recorder) {
      this.recorder.onstop = null;
      this.recorder.ondataavailable = null;
      this.recorder.onerror = null;
    }
    this.recorder = null;
    const tracksToStop = new Set<MediaStreamTrack>([
      ...this.ownedTracks,
      ...(this.stream?.getTracks?.() ?? []),
    ]);
    for (const track of tracksToStop) {
      try {
        track.stop();
      } catch {
        // A released track cannot affect the current recording.
      }
    }
    this.ownedTracks = [];
    this.stream = null;
    this.chunks = [];
    this.stopResolve?.(clip);
    this.stopResolve = null;
  }
}

async function drawFramePushToCanvas(
  ctx: CanvasRenderingContext2D,
  frame: StageFramePushInput,
  acceptFrame: () => boolean,
): Promise<boolean> {
  if (!frame.bytes || frame.bytes.byteLength === 0) return false;
  const copy = new Uint8Array(frame.bytes.byteLength);
  copy.set(frame.bytes);
  const blob = new Blob([copy], { type: frame.mimeType });
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    try {
      if (!acceptFrame()) return false;
      ctx.drawImage(bitmap, 0, 0, ctx.canvas.width, ctx.canvas.height);
      return true;
    } finally {
      bitmap.close();
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    if (!acceptFrame()) return false;
    ctx.drawImage(img, 0, 0, ctx.canvas.width, ctx.canvas.height);
    return true;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Frame image decode failed"));
    img.src = dataUrl;
  });
}
