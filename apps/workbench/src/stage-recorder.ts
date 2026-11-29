/**
 * Records the stage across engine types by drawing captured Electron frames
 * onto an offscreen canvas. The canvas stream needs no screen-capture permission.
 */
export interface StageClip {
  bytesBase64: string;
  durationSec: number;
  mimeType: string;
}

export interface StageClipRecorderOptions {
  captureFrame: () => Promise<string | null>;
  fps?: number;
  maxDurationSec?: number;
  onTick?: (elapsedSec: number) => void;
  onAutoStop?: () => void;
}

export class StageClipRecorder {
  private phase: "idle" | "starting" | "recording" | "stopping" | "finished" = "idle";
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private timerId: number | null = null;
  private startedAtMs = 0;
  private stopPromise: Promise<StageClip | null> | null = null;
  private stopResolve: ((clip: StageClip | null) => void) | null = null;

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

      const fps = Math.max(6, Math.min(20, this.opts.fps ?? 12));
      const stream = canvas.captureStream(fps);
      this.stream = stream;
      const preferred = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
      const mimeType = preferred.find((m) => MediaRecorder.isTypeSupported(m)) ?? "video/webm";
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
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
      recorder.start(250);
      this.phase = "recording";
      this.startedAtMs = Date.now();

      const maxDuration = Math.max(5, Math.min(60, this.opts.maxDurationSec ?? 30));
      const isRecording = () => this.recorder === recorder && this.phase === "recording";
      let sampling = false;
      this.timerId = window.setInterval(() => {
        if (!isRecording()) return;
        const elapsed = Math.floor((Date.now() - this.startedAtMs) / 1000);
        this.opts.onTick?.(elapsed);
        if (!isRecording()) return;
        if (elapsed >= maxDuration) {
          void this.stop();
          this.opts.onAutoStop?.();
          return;
        }
        if (sampling) return;
        sampling = true;
        void this.opts.captureFrame()
          .then((url) => url && isRecording() ? loadImage(url) : null)
          .then((frame) => {
            if (frame && isRecording()) ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          })
          .catch(() => {})
          .finally(() => { sampling = false; });
      }, Math.round(1000 / fps));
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
    const durationSec = Math.max(1, Math.round((Date.now() - this.startedAtMs) / 1000));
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
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (this.recorder !== recorder) return;
      if (bytes.byteLength >= 16 && bytes[0] === 0x1a && bytes[1] === 0x45 &&
          bytes[2] === 0xdf && bytes[3] === 0xa3) {
        const chunks: string[] = [];
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
        }
        clip = { bytesBase64: btoa(chunks.join("")), durationSec, mimeType };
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

  private finish(clip: StageClip | null): void {
    this.phase = "finished";
    this.clearTimer();
    if (this.recorder) {
      this.recorder.onstop = null;
      this.recorder.ondataavailable = null;
      this.recorder.onerror = null;
    }
    this.recorder = null;
    for (const track of this.stream?.getTracks() ?? []) {
      try {
        track.stop();
      } catch {
        // A released track cannot affect the current recording.
      }
    }
    this.stream = null;
    this.chunks = [];
    this.stopResolve?.(clip);
    this.stopResolve = null;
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
