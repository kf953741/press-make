import { afterEach, describe, expect, it, vi } from "vitest";
import type { StageClip } from "./stage-recorder.js";
import {
  ClipTrimmerController,
  MIN_TRIM_SECONDS,
  clampTrimRange,
  composeTrailerWebm,
  drawContainedVideo,
  probeClipMetadata,
  sampleFilmstripTimestamps,
  verifyWebmEbmlHeader,
  type ComposerCanvasContextLike,
  type ComposerCanvasLike,
  type ComposerMediaRecorderFactory,
  type ComposerMediaRecorderLike,
  type ComposerVideoPlayerLike,
} from "./clip-composer.js";

const VALID_WEBM_BYTES = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81,
  0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81,
  0x04, 0x42, 0xf3, 0x81, 0x08,
]);

function makeSampleClip(durationSec = 10): StageClip {
  return {
    blob: new Blob([VALID_WEBM_BYTES], { type: "video/webm" }),
    durationSec,
    mimeType: "video/webm;codecs=vp9",
  };
}

function createMockComposerHarness(outputBytes: Uint8Array = VALID_WEBM_BYTES) {
  const fillTexts: string[] = [];
  const drawnTimes: number[] = [];
  const stoppedTracks = vi.fn();
  const disposedPlayers = vi.fn();
  const recorderStarted = vi.fn();
  const recorderStopped = vi.fn();
  const chosenMimeTypes: string[] = [];

  const ctx: ComposerCanvasContextLike = {
    fillStyle: "#000",
    font: "16px sans-serif",
    fillRect: () => {},
    fillText: (text) => {
      fillTexts.push(text);
    },
    drawImage: () => {},
    save: () => {},
    restore: () => {},
  };

  const createCanvas = (width: number, height: number): ComposerCanvasLike => ({
    width,
    height,
    getContext: () => ctx,
    captureStream: () => ({
      getTracks: () => [{ stop: stoppedTracks }],
    }),
  });

  const mediaRecorderFactory: ComposerMediaRecorderFactory = {
    isTypeSupported: (mime) => mime === "video/webm;codecs=vp9",
    create: (_stream, opts) => {
      chosenMimeTypes.push(opts.mimeType);
      let state: "inactive" | "recording" | "paused" = "inactive";
      const rec: ComposerMediaRecorderLike = {
        get state() {
          return state;
        },
        mimeType: opts.mimeType,
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start: () => {
          state = "recording";
          recorderStarted();
        },
        stop: () => {
          if (state === "inactive") return;
          state = "inactive";
          recorderStopped();
          rec.ondataavailable?.({ data: new Blob([new Uint8Array(outputBytes)], { type: opts.mimeType }) });
          rec.onstop?.();
        },
      };
      return rec;
    },
  };

  const loadSegmentPlayer = async (): Promise<ComposerVideoPlayerLike> => ({
    drawFrameAt: (_ctx, timeSec) => {
      drawnTimes.push(Math.round(timeSec * 1000) / 1000);
    },
    dispose: () => {
      disposedPlayers();
    },
  });

  let now = 0;
  return {
    fillTexts,
    drawnTimes,
    stoppedTracks,
    disposedPlayers,
    recorderStarted,
    recorderStopped,
    chosenMimeTypes,
    createCanvas,
    mediaRecorderFactory,
    loadSegmentPlayer,
    now: () => now,
    waitFrame: async (delayMs: number) => { now += delayMs; },
  };
}

describe("clip-composer", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("clamps trim ranges strictly honoring MIN_TRIM_SECONDS = 0.1", () => {
    expect(MIN_TRIM_SECONDS).toBe(0.1);
    expect(clampTrimRange(1.5, 6.25, 10)).toEqual({ startSec: 1.5, endSec: 6.25 });
    expect(clampTrimRange(-3, 99, 10)).toEqual({ startSec: 0, endSec: 10 });
    expect(clampTrimRange(5, 5, 10)).toEqual({ startSec: 5, endSec: 5.1 });
    expect(clampTrimRange(5, 5.03, 10)).toEqual({ startSec: 5, endSec: 5.1 });
    expect(clampTrimRange(7, 3, 10)).toEqual({ startSec: 7, endSec: 7.1 });
    expect(clampTrimRange(9.98, 10, 10)).toEqual({ startSec: 9.9, endSec: 10 });
    expect(clampTrimRange(10, 10, 10)).toEqual({ startSec: 9.9, endSec: 10 });
    expect(clampTrimRange(0, 0.05, 0.05)).toEqual({ startSec: 0, endSec: 0.05 });

    const ctrl = new ClipTrimmerController();
    ctrl.loadClip(makeSampleClip(10));
    expect(ctrl.setRange(2, 2.02)).toEqual({ startSec: 2, endSec: 2.1 });
    expect(ctrl.getRange()).toEqual({ startSec: 2, endSec: 2.1 });
    expect(ctrl.getSnapshot().trimmedDurationSec).toBe(0.1);
  });

  it("handles keyboard Space play/pause and ArrowLeft/ArrowRight 1s / 0.1s stepping", () => {
    const ctrl = new ClipTrimmerController();
    ctrl.loadClip(makeSampleClip(10));
    ctrl.setRange(2, 8);
    expect(ctrl.getSnapshot().playheadSec).toBe(2);

    expect(ctrl.handleKeydown(" ", false)).toBe(true);
    expect(ctrl.getSnapshot().playing).toBe(true);
    expect(ctrl.handleKeydown("Space", false)).toBe(true);
    expect(ctrl.getSnapshot().playing).toBe(false);

    expect(ctrl.handleKeydown("ArrowRight", false)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(3);

    expect(ctrl.handleKeydown("ArrowRight", true)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(3.1);

    expect(ctrl.handleKeydown("ArrowLeft", true)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(3);

    expect(ctrl.handleKeydown("ArrowLeft", false)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(2);

    // Clamped at range.startSec
    expect(ctrl.handleKeydown("ArrowLeft", false)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(2);

    // Jump to end and clamp at range.endSec
    expect(ctrl.handleKeydown("End", false)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(8);
    expect(ctrl.handleKeydown("ArrowRight", false)).toBe(true);
    expect(ctrl.getSnapshot().playheadSec).toBe(8);

    // Unhandled key
    expect(ctrl.handleKeydown("KeyX", false)).toBe(false);
  });

  it("samples evenly spaced filmstrip timestamps", () => {
    const ctrl = new ClipTrimmerController();
    expect(ctrl.sampleFilmstripTimestamps()).toEqual([]);

    ctrl.loadClip(makeSampleClip(10));
    const stamps = ctrl.sampleFilmstripTimestamps(10);
    expect(stamps).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5]);
    expect(sampleFilmstripTimestamps(4, 4)).toEqual([0.5, 1.5, 2.5, 3.5]);
    expect(sampleFilmstripTimestamps(10, 0)).toEqual([]);
  });

  it("verifies WebM EBML header magic 1A 45 DF A3", () => {
    expect(verifyWebmEbmlHeader(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
    expect(verifyWebmEbmlHeader(VALID_WEBM_BYTES)).toBe(true);
    expect(verifyWebmEbmlHeader(new Uint8Array([0x1a, 0x45, 0xdf]))).toBe(false);
    expect(verifyWebmEbmlHeader(new Uint8Array([0x00, 0x00, 0x00, 0x18]))).toBe(false);
    expect(verifyWebmEbmlHeader(new Uint8Array([]))).toBe(false);
  });

  it("composes Title -> trimmed Gameplay segments with captions -> End Card and verifies EBML", async () => {
    const harness = createMockComposerHarness(VALID_WEBM_BYTES);
    const clipA = makeSampleClip(6);
    const clipB = makeSampleClip(4);
    const phases: string[] = [];

    const composed = await composeTrailerWebm({
      titleCard: { title: "Sunlit Cove", subtitle: "Play Now", durationSec: 0.4 },
      segments: [
        { clip: clipA, startSec: 1.0, endSec: 1.4, caption: "Drift through rings" },
        { clip: clipB, startSec: 0.5, endSec: 0.9 },
      ],
      endCard: { title: "Made with PressMake", durationSec: 0.4 },
      width: 641,
      height: 361,
      fps: 5,
      onProgress: (p) => phases.push(p.phase),
      createCanvas: harness.createCanvas,
      mediaRecorderFactory: harness.mediaRecorderFactory,
      loadSegmentPlayer: harness.loadSegmentPlayer,
      now: harness.now,
      waitFrame: harness.waitFrame,
    });

    expect(composed.width).toBe(640);
    expect(composed.height).toBe(360);
    expect(composed.fps).toBe(5);
    expect(composed.segmentCount).toBe(2);
    expect(composed.durationSec).toBe(1.6);
    expect(composed.mimeType).toBe("video/webm;codecs=vp9");
    expect(verifyWebmEbmlHeader(composed.bytes)).toBe(true);

    expect(harness.chosenMimeTypes).toEqual(["video/webm;codecs=vp9"]);
    expect(harness.fillTexts).toContain("Sunlit Cove");
    expect(harness.fillTexts).toContain("Play Now");
    expect(harness.fillTexts).toContain("Drift through rings");
    expect(harness.fillTexts).toContain("Made with PressMake");
    expect(harness.drawnTimes).toEqual([1, 1.2, 0.5, 0.7]);
    expect(phases).toContain("title");
    expect(phases).toContain("segment");
    expect(phases).toContain("end");
    expect(phases).toContain("encoding");
    expect(harness.disposedPlayers).toHaveBeenCalledTimes(2);
    expect(harness.stoppedTracks).toHaveBeenCalledTimes(1);

    // Rejects invalid EBML output while still cleaning up tracks
    const badHarness = createMockComposerHarness(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]));
    await expect(
      composeTrailerWebm({
        segments: [{ clip: clipA, startSec: 0, endSec: 0.4 }],
        fps: 5,
        createCanvas: badHarness.createCanvas,
        mediaRecorderFactory: badHarness.mediaRecorderFactory,
        loadSegmentPlayer: badHarness.loadSegmentPlayer,
        now: badHarness.now,
        waitFrame: badHarness.waitFrame,
      }),
    ).rejects.toThrow(/EBML/i);
    expect(badHarness.stoppedTracks).toHaveBeenCalledTimes(1);
  });

  it("aborts composition cleanly on AbortSignal and ClipTrimmerController.dispose()", async () => {
    const harness = createMockComposerHarness(VALID_WEBM_BYTES);
    const ac = new AbortController();
    let frameTick = 0;

    await expect(
      composeTrailerWebm({
        segments: [{ clip: makeSampleClip(5), startSec: 0, endSec: 2 }],
        fps: 5,
        signal: ac.signal,
        createCanvas: harness.createCanvas,
        mediaRecorderFactory: harness.mediaRecorderFactory,
        loadSegmentPlayer: harness.loadSegmentPlayer,
      now: harness.now,
      waitFrame: async (delayMs) => {
        await harness.waitFrame(delayMs);
          frameTick++;
          if (frameTick === 2) ac.abort();
        },
      }),
    ).rejects.toThrow(/aborted/i);

    expect(harness.disposedPlayers).toHaveBeenCalledTimes(1);
    expect(harness.recorderStopped).toHaveBeenCalledTimes(1);
    expect(harness.stoppedTracks).toHaveBeenCalledTimes(1);

    // Pre-aborted signal never even creates recorder
    const preAborted = new AbortController();
    preAborted.abort();
    const preHarness = createMockComposerHarness(VALID_WEBM_BYTES);
    await expect(
      composeTrailerWebm({
        segments: [{ clip: makeSampleClip(2) }],
        signal: preAborted.signal,
        createCanvas: preHarness.createCanvas,
        mediaRecorderFactory: preHarness.mediaRecorderFactory,
        loadSegmentPlayer: preHarness.loadSegmentPlayer,
        waitFrame: async () => {},
      }),
    ).rejects.toThrow(/aborted/i);
    expect(preHarness.recorderStarted).not.toHaveBeenCalled();

    // ClipTrimmerController.exportTrimmedWebm + dispose() aborts in-flight export
    const trimHarness = createMockComposerHarness(VALID_WEBM_BYTES);
    const ctrl = new ClipTrimmerController();
    ctrl.loadClip(makeSampleClip(5));
    ctrl.setRange(1, 2);

    const exportPromise = ctrl.exportTrimmedWebm({
      fps: 5,
      createCanvas: trimHarness.createCanvas,
      mediaRecorderFactory: trimHarness.mediaRecorderFactory,
      loadSegmentPlayer: trimHarness.loadSegmentPlayer,
      now: trimHarness.now,
      waitFrame: async () => {
        ctrl.dispose();
      },
    });
    await expect(exportPromise).rejects.toThrow(/aborted/i);
    expect(trimHarness.stoppedTracks).toHaveBeenCalledTimes(1);
    expect(trimHarness.disposedPlayers).toHaveBeenCalledTimes(1);
  });

  it("uses absolute frame deadlines despite processing overhead and contains portrait media", async () => {
    const harness = createMockComposerHarness();
    const ctx = harness.createCanvas(640, 360).getContext("2d")!;
    const draw = vi.spyOn(ctx, "drawImage");
    const fill = vi.spyOn(ctx, "fillRect");
    const source = {};
    drawContainedVideo(ctx, source, 180, 360, 640, 360);
    expect(fill).toHaveBeenCalledWith(0, 0, 640, 360);
    expect(draw).toHaveBeenCalledWith(source, 230, 0, 180, 360);

    let encodedAt = 0;
    const result = await composeTrailerWebm({
      ...harness,
      segments: [{ clip: makeSampleClip(5), startSec: 1, endSec: 3 }],
      fps: 20,
      onProgress: ({ phase }) => {
        if (phase === "encoding") encodedAt = harness.now();
        else void harness.waitFrame(23); // Rendering and progress handling consume time in each tick.
      },
    });
    expect(encodedAt).toBe(2000);
    expect(result.durationSec).toBe(2);
    expect(harness.drawnTimes.at(-1)).toBe(2.95);
  });

  it("releases preloaded players and canvas tracks if MediaRecorder construction fails", async () => {
    const harness = createMockComposerHarness();
    await expect(composeTrailerWebm({
      ...harness,
      segments: [{ clip: makeSampleClip() }],
      mediaRecorderFactory: {
        isTypeSupported: () => true,
        create: () => { throw new Error("encoder unavailable"); },
      },
    })).rejects.toThrow("encoder unavailable");
    expect(harness.disposedPlayers).toHaveBeenCalledOnce();
    expect(harness.stoppedTracks).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "abort"])("cleans up a recorder that never emits stop after %s", async (mode) => {
    vi.useFakeTimers();
    const harness = createMockComposerHarness();
    const abort = new AbortController();
    const stop = vi.fn();
    const result = composeTrailerWebm({
      ...harness,
      segments: [{ clip: makeSampleClip(0.2) }],
      signal: abort.signal,
      mediaRecorderFactory: {
        isTypeSupported: () => true,
        create: () => ({
          state: "recording", mimeType: "video/webm",
          ondataavailable: null, onerror: null, onstop: null,
          start() {}, stop,
        }),
      },
    });
    const completed = expect(result).rejects.toThrow(mode === "timeout" ? /timed out finalizing/i : /aborted/i);
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledOnce();
    if (mode === "abort") abort.abort();
    else await vi.advanceTimersByTimeAsync(5000);
    await completed;
    expect(harness.stoppedTracks).toHaveBeenCalledOnce();
    expect(harness.disposedPlayers).toHaveBeenCalledOnce();
  });

  it("aborts an unresolved player load and disposes a late player", async () => {
    const harness = createMockComposerHarness();
    const abort = new AbortController();
    let release!: (player: ComposerVideoPlayerLike) => void;
    const pending = new Promise<ComposerVideoPlayerLike>((resolve) => { release = resolve; });
    const exporting = composeTrailerWebm({
      ...harness,
      segments: [{ clip: makeSampleClip() }],
      signal: abort.signal,
      loadSegmentPlayer: () => pending,
    });
    abort.abort();
    await expect(exporting).rejects.toMatchObject({ name: "AbortError" });
    release(await harness.loadSegmentPlayer());
    await Promise.resolve();
    expect(harness.disposedPlayers).toHaveBeenCalledOnce();
    expect(harness.recorderStarted).not.toHaveBeenCalled();
  });

  it("fails a timed-out seek before starting the encoder", async () => {
    vi.useFakeTimers();
    const harness = createMockComposerHarness();
    const video = Object.assign(new EventTarget(), {
      duration: 5, videoWidth: 160, videoHeight: 120, readyState: 2, error: null,
      seeking: false, pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(),
    });
    Object.defineProperty(video, "currentTime", {
      get: () => 0, set: () => { video.seeking = true; },
    });
    vi.stubGlobal("document", { createElement: () => video });
    const result = composeTrailerWebm({
      createCanvas: harness.createCanvas,
      mediaRecorderFactory: harness.mediaRecorderFactory,
      segments: [{ clip: makeSampleClip(), startSec: 1, endSec: 3 }],
    });
    const rejected = expect(result).rejects.toThrow(/timed out seeking/i);
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(video.pause).toHaveBeenCalledOnce();
    expect(harness.recorderStarted).not.toHaveBeenCalled();
  });

  it.each(["infinite", "decode error", "oversized", "abort"])("validates probe metadata and always releases the Blob URL (%s)", async (mode) => {
    const input = makeSampleClip().blob;
    const create = vi.spyOn(URL, "createObjectURL");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const video = Object.assign(new EventTarget(), {
      duration: Infinity, videoWidth: mode === "oversized" ? 8000 : 180, videoHeight: 360,
      readyState: mode === "abort" ? 0 : 2, seeking: false, error: null,
      load: vi.fn(), pause: vi.fn(), removeAttribute: vi.fn(),
    });
    const seek = vi.fn((_time: number) => {
      queueMicrotask(() => {
        video.duration = 2.25;
        video.dispatchEvent(new Event("durationchange"));
      });
    });
    Object.defineProperty(video, "currentTime", { set: seek });
    Object.defineProperty(video, "src", { set: () => {
      if (mode === "decode error") video.dispatchEvent(new Event("error"));
    } });
    vi.stubGlobal("document", { createElement: () => video });
    const abort = new AbortController();
    const metadata = probeClipMetadata(input, abort.signal);
    if (mode === "abort") {
      await Promise.resolve();
      abort.abort();
      await expect(metadata).rejects.toMatchObject({ name: "AbortError" });
    } else if (mode === "infinite") {
      await expect(metadata).resolves.toEqual({ durationSec: 2.25, width: 180, height: 360 });
      expect(seek).toHaveBeenCalledWith(1e7);
    } else {
      await expect(metadata).rejects.toThrow(mode === "oversized" ? /dimensions/ : /decode/);
      expect(seek).not.toHaveBeenCalled();
    }
    expect(create).toHaveBeenCalledWith(input);
    expect(revoke).toHaveBeenCalledWith(create.mock.results[0]?.value);
    expect(video.pause).toHaveBeenCalledOnce();
  });
});
