import type { StageClip } from "./stage-recorder.js";

export const MIN_TRIM_SECONDS = 0.1;
export const DEFAULT_FILMSTRIP_FRAME_COUNT = 10;
export const MAX_CLIP_IMPORT_BYTES = 40 * 1024 * 1024;
const MAX_CLIP_EDGE = 4096;
const MAX_CLIP_PIXELS = 4096 * 2160;
const MEDIA_TIMEOUT_MS = 5000;
const END_OF_MEDIA_PROBE_SEC = 1e7;
export const PREFERRED_WEBM_MIME_TYPES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
] as const;

export interface ClipTrimRange {
  startSec: number;
  endSec: number;
}

export interface ClipTrimmerSnapshot {
  loaded: boolean;
  durationSec: number;
  mimeType: string;
  range: ClipTrimRange;
  trimmedDurationSec: number;
  playheadSec: number;
  playing: boolean;
  filmstripTimestamps: number[];
}

export interface TrailerTitleCard {
  title: string;
  subtitle?: string;
  durationSec?: number;
  backgroundColor?: string;
  accentColor?: string;
  textColor?: string;
}

export interface TrailerClipSegment {
  clip: StageClip;
  startSec?: number;
  endSec?: number;
  caption?: string;
}

export interface ComposerCanvasContextLike {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle?: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign?: CanvasTextAlign;
  textBaseline?: CanvasTextBaseline;
  globalAlpha?: number;
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect?(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  drawImage(source: unknown, dx: number, dy: number, dw: number, dh: number): void;
  save?(): void;
  restore?(): void;
}

export interface ComposerMediaStreamTrackLike {
  stop(): void;
}

export interface ComposerMediaStreamLike {
  getTracks(): readonly ComposerMediaStreamTrackLike[];
}

export interface ComposerCanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): ComposerCanvasContextLike | null;
  captureStream(fps?: number): ComposerMediaStreamLike;
}

export interface ComposerMediaRecorderLike {
  readonly state: "inactive" | "recording" | "paused";
  readonly mimeType: string;
  ondataavailable: ((ev: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface ComposerMediaRecorderFactory {
  isTypeSupported(mimeType: string): boolean;
  create(
    stream: ComposerMediaStreamLike,
    opts: { mimeType: string; videoBitsPerSecond?: number },
  ): ComposerMediaRecorderLike;
}

export interface ComposerVideoPlayerLike {
  durationSec?: number;
  audioElement?: HTMLVideoElement;
  play?(): Promise<void>;
  pause?(): void;
  drawFrameAt(
    ctx: ComposerCanvasContextLike,
    timeSec: number,
    width: number,
    height: number,
  ): void;
  dispose(): void;
}

export interface TrailerComposerProgress {
  phase: "title" | "segment" | "end" | "encoding";
  progress01: number;
  segmentIndex?: number;
}

export interface TrailerComposerOptions {
  segments: readonly TrailerClipSegment[];
  titleCard?: TrailerTitleCard;
  endCard?: TrailerTitleCard;
  width?: number;
  height?: number;
  fps?: number;
  videoBitsPerSecond?: number;
  signal?: AbortSignal;
  onProgress?: (progress: TrailerComposerProgress) => void;
  createCanvas?: (width: number, height: number) => ComposerCanvasLike;
  mediaRecorderFactory?: ComposerMediaRecorderFactory;
  loadSegmentPlayer?: (segment: TrailerClipSegment, signal: AbortSignal) => Promise<ComposerVideoPlayerLike>;
  now?: () => number;
  waitFrame?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

export interface ComposedTrailerWebm {
  bytes: Uint8Array;
  mimeType: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  segmentCount: number;
}

export type ExportTrimmedWebmOptions = Omit<TrailerComposerOptions, "segments"> & {
  caption?: string;
};

function roundMs(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function createAbortError(message = "Trailer composition aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Verifies the 4-byte WebM / Matroska EBML header signature: 1A 45 DF A3.
 */
export function verifyWebmEbmlHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

export function clampTrimRange(
  startSec: number,
  endSec: number,
  durationSec: number,
): ClipTrimRange {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { startSec: 0, endSec: 0 };
  }
  const safeDuration = roundMs(durationSec);
  if (safeDuration <= MIN_TRIM_SECONDS) {
    return { startSec: 0, endSec: safeDuration };
  }

  let start = clamp(Number.isFinite(startSec) ? startSec : 0, 0, safeDuration);
  let end = clamp(Number.isFinite(endSec) ? endSec : safeDuration, 0, safeDuration);

  if (end - start < MIN_TRIM_SECONDS) {
    if (start > safeDuration - MIN_TRIM_SECONDS) {
      start = safeDuration - MIN_TRIM_SECONDS;
      end = safeDuration;
    } else {
      end = Math.min(safeDuration, start + MIN_TRIM_SECONDS);
      if (end - start < MIN_TRIM_SECONDS) {
        start = Math.max(0, end - MIN_TRIM_SECONDS);
      }
    }
  }

  return {
    startSec: roundMs(start),
    endSec: roundMs(end),
  };
}

export function sampleFilmstripTimestamps(
  durationSec: number,
  count = DEFAULT_FILMSTRIP_FRAME_COUNT,
  range?: ClipTrimRange,
): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [];
  const safeCount = Math.max(0, Math.min(60, Number.isFinite(count) ? Math.floor(count) : DEFAULT_FILMSTRIP_FRAME_COUNT));
  if (safeCount === 0) return [];

  const fromSec = range ? clamp(range.startSec, 0, durationSec) : 0;
  const toSec = range ? clamp(range.endSec, fromSec, durationSec) : durationSec;
  const span = Math.max(0, toSec - fromSec);
  const out: number[] = [];
  for (let i = 0; i < safeCount; i++) {
    const t = fromSec + ((i + 0.5) / safeCount) * span;
    out.push(roundMs(clamp(t, fromSec, toSec)));
  }
  return out;
}

export function encodeUint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    const chunks: string[] = [];
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
    }
    return btoa(chunks.join(""));
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  throw new Error("Base64 encoding is unavailable in this runtime");
}

function defaultCreateCanvas(width: number, height: number): ComposerCanvasLike {
  if (typeof document === "undefined") {
    throw new Error("Offscreen canvas requires a browser DOM or createCanvas override");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas as unknown as ComposerCanvasLike;
}

function defaultMediaRecorderFactory(): ComposerMediaRecorderFactory {
  if (typeof MediaRecorder === "undefined") {
    throw new Error("MediaRecorder is unavailable in this runtime");
  }
  return {
    isTypeSupported: (mimeType) => MediaRecorder.isTypeSupported(mimeType),
    create: (stream, opts) =>
      new MediaRecorder(stream as unknown as MediaStream, opts) as unknown as ComposerMediaRecorderLike,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

function defaultWaitFrame(delayMs: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, delayMs));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withMediaDeadline<T>(
  signal: AbortSignal,
  timeoutMessage: string,
  start: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      finish();
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error(timeoutMessage));
    }, MEDIA_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => {
      throwIfAborted(signal);
      return start();
    }).then(
      (value) => { finish(); resolve(value); },
      (err: unknown) => { finish(); reject(err); },
    );
  });
}

async function waitForVideo<T>(
  video: HTMLVideoElement,
  events: readonly string[],
  read: (event?: Event) => T | undefined,
  signal: AbortSignal,
  timeoutMessage: string,
  begin?: () => void,
): Promise<T> {
  let onEvent: ((event?: Event) => void) | undefined;
  try {
    return await withMediaDeadline(signal, timeoutMessage, () => new Promise<T>((resolve, reject) => {
      onEvent = (event) => {
        if (video.error || event?.type === "error") {
          reject(new Error("Failed to decode WebM video"));
          return;
        }
        const result = read(event);
        if (result !== undefined) resolve(result);
      };
      for (const name of events) video.addEventListener(name, onEvent);
      video.addEventListener("error", onEvent);
      begin?.();
      onEvent();
    }));
  } finally {
    if (onEvent) {
      for (const name of events) video.removeEventListener(name, onEvent);
      video.removeEventListener("error", onEvent);
    }
  }
}

function createClipVideo(blob: Blob) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const url = URL.createObjectURL(blob);
  return {
    video,
    url,
    dispose() {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } finally {
        URL.revokeObjectURL(url);
      }
    },
  };
}

async function readVideoMetadata(video: HTMLVideoElement, url: string, signal: AbortSignal) {
  await waitForVideo(video, ["loadedmetadata"], () => video.readyState >= 1 ? true : undefined,
    signal, "Timed out reading WebM metadata", () => { video.src = url; });
  const { videoWidth: width, videoHeight: height } = video;
  if (width <= 0 || height <= 0) throw new Error("WebM has no decodable video track");
  if (width > MAX_CLIP_EDGE || height > MAX_CLIP_EDGE || width * height > MAX_CLIP_PIXELS) {
    throw new Error("WebM video dimensions exceed the Clip Studio limit");
  }
  await waitForVideo(video, ["loadeddata"], () => video.readyState >= 2 ? true : undefined,
    signal, "Timed out decoding the first WebM frame");

  let durationSec = video.duration;
  if (durationSec === Infinity) {
    // MediaRecorder can omit the WebM Duration element. Let the demuxer find
    // the final timestamp by seeking past the end of the local Blob.
    durationSec = await waitForVideo(video, ["durationchange", "seeked", "timeupdate"], (event) => {
      if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
      if (event?.type === "seeked" && !video.seeking &&
          video.currentTime > 0 && video.currentTime < END_OF_MEDIA_PROBE_SEC) {
        return video.currentTime;
      }
      return undefined;
    }, signal, "Could not determine the WebM duration", () => { video.currentTime = END_OF_MEDIA_PROBE_SEC; });
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("WebM duration must be finite and positive");
  }
  return { durationSec, width, height };
}

export async function probeClipMetadata(blob: Blob, signal: AbortSignal) {
  throwIfAborted(signal);
  const { video, url, dispose } = createClipVideo(blob);
  try {
    return await readVideoMetadata(video, url, signal);
  } finally {
    dispose();
  }
}

export function drawContainedVideo(
  ctx: ComposerCanvasContextLike,
  source: unknown,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): void {
  const scale = Math.min(width / sourceWidth, height / sourceHeight);
  const fittedWidth = sourceWidth * scale;
  const fittedHeight = sourceHeight * scale;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, (width - fittedWidth) / 2, (height - fittedHeight) / 2, fittedWidth, fittedHeight);
}

function segmentRange(segment: TrailerClipSegment, durationSec = segment.clip.durationSec): ClipTrimRange {
  return clampTrimRange(segment.startSec ?? 0, segment.endSec ?? durationSec, durationSec);
}

function hasVideoAudio(video: HTMLVideoElement): boolean {
  const media = video as HTMLVideoElement & {
    captureStream?: () => MediaStream;
    webkitAudioDecodedByteCount?: number;
  };
  try {
    const probeStream = media.captureStream?.();
    if (probeStream) {
      const tracks = probeStream.getTracks();
      try {
        return tracks.some((track) => track.kind === "audio");
      } finally {
        for (const track of tracks) track.stop();
      }
    }
  } catch {
    // A headless or mocked media element may not support stream capture.
  }
  return (media.webkitAudioDecodedByteCount ?? 0) > 0;
}

async function defaultLoadSegmentPlayer(
  segment: TrailerClipSegment,
  signal: AbortSignal,
): Promise<ComposerVideoPlayerLike> {
  const { video, url, dispose } = createClipVideo(segment.clip.blob);
  try {
    const { durationSec, width, height } = await readVideoMetadata(video, url, signal);
    const { startSec } = segmentRange(segment, durationSec);
    if (video.seeking || Math.abs(video.currentTime - startSec) > 0.001) {
      await waitForVideo(video, ["seeked", "loadeddata"], () =>
        !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - startSec) < 0.01
          ? true : undefined,
      signal, "Timed out seeking to the selected WebM frame", () => { video.currentTime = startSec; });
    }
    return {
      durationSec,
      ...(hasVideoAudio(video) ? { audioElement: video } : {}),
      play: () => video.play(),
      pause: () => video.pause(),
      drawFrameAt: (ctx, _timeSec, outputWidth, outputHeight) => {
        if (video.error) throw new Error("Failed to decode a WebM frame during export");
        drawContainedVideo(ctx, video, width, height, outputWidth, outputHeight);
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

function renderCardFrame(
  ctx: ComposerCanvasContextLike,
  card: TrailerTitleCard,
  width: number,
  height: number,
): void {
  ctx.save?.();
  ctx.fillStyle = card.backgroundColor?.trim() || "#0f172a";
  ctx.fillRect(0, 0, width, height);

  const accent = card.accentColor?.trim() || "#38bdf8";
  const barW = Math.round(width * 0.16);
  const barH = Math.max(4, Math.round(height * 0.008));
  ctx.fillStyle = accent;
  ctx.fillRect(Math.round((width - barW) / 2), Math.round(height * 0.41), barW, barH);

  ctx.fillStyle = card.textColor?.trim() || "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const titleSize = Math.max(24, Math.round(height * 0.075));
  ctx.font = `700 ${titleSize}px system-ui, -apple-system, sans-serif`;
  ctx.fillText(card.title.trim(), width / 2, height * 0.49, width * 0.86);

  if (card.subtitle && card.subtitle.trim().length > 0) {
    const subSize = Math.max(16, Math.round(height * 0.036));
    ctx.font = `500 ${subSize}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = "rgba(248, 250, 252, 0.82)";
    ctx.fillText(card.subtitle.trim(), width / 2, height * 0.59, width * 0.82);
  }
  ctx.restore?.();
}

function renderCaptionOverlay(
  ctx: ComposerCanvasContextLike,
  caption: string,
  width: number,
  height: number,
): void {
  const text = caption.trim();
  if (!text) return;
  ctx.save?.();
  const barH = Math.max(36, Math.round(height * 0.095));
  const y = height - barH - Math.round(height * 0.04);
  const marginX = Math.round(width * 0.08);
  ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
  ctx.fillRect(marginX, y, width - marginX * 2, barH);
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const fontSize = Math.max(16, Math.round(height * 0.035));
  ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.fillText(text, width / 2, y + barH / 2, width - marginX * 2 - 24);
  ctx.restore?.();
}

type TrailerSpan = { startMs: number; endMs: number } & (
  | { phase: "title" | "end"; card: TrailerTitleCard }
  | { phase: "segment"; index: number; player: ComposerVideoPlayerLike; range: ClipTrimRange; caption?: string }
);

export async function composeTrailerWebm(opts: TrailerComposerOptions): Promise<ComposedTrailerWebm> {
  throwIfAborted(opts.signal);
  const evenDimension = (value: number, max: number) => Math.floor(clamp(value, 2, max) / 2) * 2;
  const width = evenDimension(opts.width ?? 1280, 1920);
  const height = evenDimension(opts.height ?? 720, 1080);
  const fps = clamp(opts.fps ?? 30, 1, 60);
  const frameIntervalMs = 1000 / fps;
  const now = opts.now ?? (() => performance.now());
  const waitFrame = opts.waitFrame ?? defaultWaitFrame;

  const cancellation = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, cancellation.signal]) : cancellation.signal;
  const players: ComposerVideoPlayerLike[] = [];
  const tracks = new Set<ComposerMediaStreamTrackLike>();
  let recorder: ComposerMediaRecorderLike | undefined;
  let audioContext: AudioContext | undefined;
  let playbackError: Error | undefined;

  const failPlayback = (error: unknown) => {
    playbackError ??= error instanceof Error ? error : new Error(String(error));
    cancellation.abort();
  };

  try {
    let audioReady: Promise<boolean> | undefined;
    if (!opts.loadSegmentPlayer && opts.segments.length > 0 && typeof AudioContext === "function") {
      try {
        // Resume while the export button's activation is still available.
        audioContext = new AudioContext();
        audioReady = audioContext.resume().then(() => true, () => false);
      } catch {
        // Media playback is still available in environments without Web Audio.
      }
    }

    const timeline: TrailerSpan[] = [];
    let totalMs = 0;
    let segmentCount = 0;
    const addCard = (phase: "title" | "end", card: TrailerTitleCard | undefined) => {
      if (!card) return;
      const endMs = totalMs + Math.round(clamp(card.durationSec ?? 2, 0.2, 10) * 1000);
      timeline.push({ phase, card, startMs: totalMs, endMs });
      totalMs = endMs;
    };

    addCard("title", opts.titleCard);
    for (const [index, segment] of opts.segments.entries()) {
      throwIfAborted(signal);
      if (segmentRange(segment).endSec <= 0) continue;

      let player: ComposerVideoPlayerLike;
      if (opts.loadSegmentPlayer) {
        const pending = opts.loadSegmentPlayer(segment, signal);
        try {
          player = await withMediaDeadline(signal, "Timed out preparing WebM segment", () => pending);
        } catch (error) {
          void pending.then((latePlayer) => latePlayer.dispose()).catch(() => {});
          throw error;
        }
      } else {
        player = await defaultLoadSegmentPlayer(segment, signal);
      }
      players.push(player);
      const range = segmentRange(segment, player.durationSec);
      const endMs = totalMs + Math.round((range.endSec - range.startSec) * 1000);
      if (endMs <= totalMs) continue;
      timeline.push({
        phase: "segment", index, player, range, startMs: totalMs, endMs,
        ...(segment.caption !== undefined ? { caption: segment.caption } : {}),
      });
      totalMs = endMs;
      segmentCount++;
    }
    addCard("end", opts.endCard);
    const first = timeline[0];
    if (!first) throw new Error("Composed trailer has zero total duration");
    throwIfAborted(signal);

    let audioTracks: MediaStreamTrack[] = [];
    const audioElements = players.flatMap((player) => player.audioElement ? [player.audioElement] : []);
    if (audioContext && audioReady && audioElements.length > 0) {
      const ready = audioReady;
      const resumed = await withMediaDeadline(signal, "Timed out starting Web Audio", () => ready)
        .catch((error: unknown) => {
          throwIfAborted(signal);
          if (error instanceof Error) return false;
          throw error;
        });
      if (resumed) {
        const destination = audioContext.createMediaStreamDestination();
        audioTracks = destination.stream.getAudioTracks();
        for (const track of audioTracks) tracks.add(track);
        for (const video of audioElements) {
          audioContext.createMediaElementSource(video).connect(destination);
          video.muted = false;
        }
      }
    }

    const canvas = (opts.createCanvas ?? defaultCreateCanvas)(width, height);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to create 2D canvas context for trailer composition");

    const drawSpan = (span: TrailerSpan, elapsedMs: number) => {
      if (span.phase === "segment") {
        span.player.drawFrameAt(ctx, span.range.startSec + (elapsedMs - span.startMs) / 1000, width, height);
        if (span.caption) renderCaptionOverlay(ctx, span.caption, width, height);
      } else {
        renderCardFrame(ctx, span.card, width, height);
      }
    };

    // Prime the canvas with a decoded frame or card before starting the encoder.
    drawSpan(first, 0);
    const videoStream = canvas.captureStream(fps);
    const videoTracks = videoStream.getTracks();
    for (const track of videoTracks) tracks.add(track);
    const stream = audioTracks.length > 0
      ? new MediaStream([...(videoTracks as MediaStreamTrack[]), ...audioTracks])
      : videoStream;
    const factory = opts.mediaRecorderFactory ?? defaultMediaRecorderFactory();
    const preferred = audioTracks.length > 0
      ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
      : PREFERRED_WEBM_MIME_TYPES;
    const mimeType = preferred.find((candidate) => factory.isTypeSupported(candidate)) ?? "video/webm";
    recorder = factory.create(stream, { mimeType, videoBitsPerSecond: opts.videoBitsPerSecond ?? 3_000_000 });

    const chunks: Blob[] = [];
    recorder.ondataavailable = ({ data }) => {
      if (data.size > 0) chunks.push(data);
    };
    recorder.onerror = () => failPlayback(new Error("MediaRecorder encountered an encoding error"));

    recorder.start();
    const startedAt = now();
    let spanIndex = 0;
    let activeSpan: TrailerSpan | null = null;
    for (let elapsedMs = 0; elapsedMs < totalMs; elapsedMs = now() - startedAt) {
      throwIfAborted(signal);
      while (elapsedMs >= timeline[spanIndex]!.endMs) spanIndex++;
      const span = timeline[spanIndex]!;
      if (span !== activeSpan) {
        if (activeSpan?.phase === "segment") activeSpan.player.pause?.();
        activeSpan = span;
        if (span.phase === "segment") void span.player.play?.().catch(failPlayback);
      }
      drawSpan(span, elapsedMs);
      opts.onProgress?.({
        phase: span.phase,
        progress01: elapsedMs / totalMs,
        ...(span.phase === "segment" ? { segmentIndex: span.index } : {}),
      });
      // Seeking and loading happened before recording. Each wakeup uses the
      // original clock so decode, drawing and late timers cannot extend a clip.
      const frameIndex = Math.floor(elapsedMs / frameIntervalMs + 1e-9) + 1;
      const nextMs = Math.min(span.endMs, frameIndex * frameIntervalMs);
      await waitFrame(Math.max(0, startedAt + nextMs - now()), signal);
    }
    if (activeSpan?.phase === "segment") activeSpan.player.pause?.();
    throwIfAborted(signal);
    opts.onProgress?.({ phase: "encoding", progress01: 1 });

    const finalRecorder = recorder;
    await withMediaDeadline(signal, "Timed out finalizing the WebM recording", () => new Promise<void>((resolve, reject) => {
      finalRecorder.onstop = resolve;
      if (finalRecorder.state === "inactive") reject(new Error("MediaRecorder stopped before export completed"));
      else finalRecorder.stop();
    }));

    const finalMimeType = recorder.mimeType || mimeType;
    const bytes = new Uint8Array(await new Blob(chunks, { type: finalMimeType }).arrayBuffer());
    throwIfAborted(signal);
    if (!verifyWebmEbmlHeader(bytes)) throw new Error("Exported clip is missing a valid WebM EBML header");

    return { bytes, mimeType: finalMimeType, durationSec: totalMs / 1000, width, height, fps, segmentCount };
  } catch (error) {
    throw playbackError ?? error;
  } finally {
    cancellation.abort();
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // Releasing the tracks also stops the encoder.
      }
    }
    for (const track of tracks) {
      try { track.stop(); } catch { /* already released */ }
    }
    for (const player of players) {
      try { player.dispose(); } catch { /* already released */ }
    }
    void audioContext?.close().catch(() => {});
  }
}

export class ClipTrimmerController {
  private clip: StageClip | null = null;
  private range: ClipTrimRange = { startSec: 0, endSec: 0 };
  private playheadSec = 0;
  private playing = false;
  private disposed = false;
  private activeExportAbort: AbortController | null = null;
  private readonly onChange: ((snapshot: ClipTrimmerSnapshot) => void) | undefined;

  constructor(opts?: { onChange?: (snapshot: ClipTrimmerSnapshot) => void }) {
    this.onChange = opts?.onChange;
  }

  loadClip(clip: StageClip): ClipTrimmerSnapshot {
    if (this.disposed) {
      throw new Error("ClipTrimmerController has been disposed");
    }
    this.abortActiveExport();
    const durationSec =
      Number.isFinite(clip.durationSec) && clip.durationSec > 0 ? roundMs(clip.durationSec) : 0;
    this.clip = {
      blob: clip.blob,
      durationSec,
      mimeType: clip.mimeType || "video/webm",
    };
    this.range = clampTrimRange(0, durationSec, durationSec);
    this.playheadSec = this.range.startSec;
    this.playing = false;
    const snap = this.getSnapshot();
    this.onChange?.(snap);
    return snap;
  }

  setRange(startSec: number, endSec: number): ClipTrimRange {
    if (!this.clip) {
      this.range = { startSec: 0, endSec: 0 };
      return { ...this.range };
    }
    this.range = clampTrimRange(startSec, endSec, this.clip.durationSec);
    this.playheadSec = roundMs(clamp(this.playheadSec, this.range.startSec, this.range.endSec));
    this.onChange?.(this.getSnapshot());
    return { ...this.range };
  }

  setPlayhead(sec: number): number {
    if (!this.clip) {
      this.playheadSec = 0;
      return 0;
    }
    this.playheadSec = roundMs(clamp(sec, this.range.startSec, this.range.endSec));
    this.onChange?.(this.getSnapshot());
    return this.playheadSec;
  }

  handleKeydown(key: string, shiftKey = false): boolean {
    if (this.disposed || !this.clip) return false;
    if (key === " " || key === "Space" || key === "Spacebar") {
      this.playing = !this.playing;
      this.onChange?.(this.getSnapshot());
      return true;
    }
    const step = shiftKey ? 0.1 : 1;
    if (key === "ArrowLeft") {
      this.setPlayhead(this.playheadSec - step);
      return true;
    }
    if (key === "ArrowRight") {
      this.setPlayhead(this.playheadSec + step);
      return true;
    }
    if (key === "Home") {
      this.setPlayhead(this.range.startSec);
      return true;
    }
    if (key === "End") {
      this.setPlayhead(this.range.endSec);
      return true;
    }
    return false;
  }

  getRange(): ClipTrimRange {
    return { ...this.range };
  }

  sampleFilmstripTimestamps(count = DEFAULT_FILMSTRIP_FRAME_COUNT): number[] {
    if (!this.clip) return [];
    return sampleFilmstripTimestamps(this.clip.durationSec, count);
  }

  getSnapshot(): ClipTrimmerSnapshot {
    const durationSec = this.clip?.durationSec ?? 0;
    return {
      loaded: this.clip !== null,
      durationSec,
      mimeType: this.clip?.mimeType ?? "video/webm",
      range: { ...this.range },
      trimmedDurationSec: roundMs(Math.max(0, this.range.endSec - this.range.startSec)),
      playheadSec: this.playheadSec,
      playing: this.playing,
      filmstripTimestamps: this.sampleFilmstripTimestamps(DEFAULT_FILMSTRIP_FRAME_COUNT),
    };
  }

  async exportTrimmedWebm(opts?: ExportTrimmedWebmOptions): Promise<ComposedTrailerWebm> {
    if (this.disposed) {
      throw new Error("ClipTrimmerController has been disposed");
    }
    if (!this.clip) {
      throw new Error("No clip loaded for trimmed WebM export");
    }

    this.abortActiveExport();
    const internalAbort = new AbortController();
    this.activeExportAbort = internalAbort;

    const { caption, signal: externalSignal, ...composeOptions } = opts ?? {};
    const signal = externalSignal
      ? AbortSignal.any([internalAbort.signal, externalSignal])
      : internalAbort.signal;
    const segment: TrailerClipSegment = {
      clip: this.clip,
      startSec: this.range.startSec,
      endSec: this.range.endSec,
      ...(caption !== undefined ? { caption } : {}),
    };

    try {
      return await composeTrailerWebm({ ...composeOptions, segments: [segment], signal });
    } finally {
      if (this.activeExportAbort === internalAbort) {
        this.activeExportAbort = null;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.playing = false;
    this.abortActiveExport();
    this.clip = null;
    this.range = { startSec: 0, endSec: 0 };
    this.playheadSec = 0;
  }

  private abortActiveExport(): void {
    if (this.activeExportAbort) {
      this.activeExportAbort.abort();
      this.activeExportAbort = null;
    }
  }
}
