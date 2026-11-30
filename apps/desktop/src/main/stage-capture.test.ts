import { describe, expect, it, vi } from "vitest";
import {
  StageFrameCaptureSession,
  computePhysicalCropRect,
  type FrameRect,
  type FrameSubscriptionNativeImage,
  type FrameSubscriptionWebContents,
  type StageCapturedFrame,
} from "./stage-capture.js";

function createMockNativeImage(
  width: number,
  height: number,
  opts?: {
    empty?: boolean;
    jpegBytes?: Uint8Array;
    pngBytes?: Uint8Array;
    onCrop?: (rect: FrameRect) => void;
    onToJpeg?: (quality: number) => void;
    onToPng?: () => void;
  },
): FrameSubscriptionNativeImage {
  const image: FrameSubscriptionNativeImage = {
    isEmpty: () => opts?.empty ?? false,
    getSize: () => ({ width, height }),
    crop: (rect) => {
      opts?.onCrop?.(rect);
      return createMockNativeImage(rect.width, rect.height, opts);
    },
    resize: ({ width, height }) => createMockNativeImage(width, height, opts),
    toJPEG: (quality) => {
      opts?.onToJpeg?.(quality);
      return opts?.jpegBytes ?? new Uint8Array([0xff, 0xd8, 0xff, 0xe0, quality]);
    },
    toPNG: () => {
      opts?.onToPng?.();
      return opts?.pngBytes ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
  };
  return image;
}

function createMockWebContents(opts?: {
  zoomFactor?: number;
  contentSize?: readonly [number, number];
}) {
  let destroyed = false;
  let subscriber: ((image: FrameSubscriptionNativeImage, dirtyRect: FrameRect) => void) | null = null;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const beginFrameSubscription = vi.fn(
    (_onlyDirty: boolean, cb: (image: FrameSubscriptionNativeImage, dirtyRect: FrameRect) => void) => {
      subscriber = cb;
    },
  );
  const endFrameSubscription = vi.fn(() => {
    subscriber = null;
  });

  const webContents: FrameSubscriptionWebContents = {
    beginFrameSubscription,
    endFrameSubscription,
    isDestroyed: () => destroyed,
    getZoomFactor: () => opts?.zoomFactor ?? 1,
    getContentSize: () => opts?.contentSize ?? [1200, 800],
    on: (event, listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
  };

  return {
    webContents,
    beginFrameSubscription,
    endFrameSubscription,
    pushFrame: (image: FrameSubscriptionNativeImage, dirtyRect: FrameRect = { x: 0, y: 0, width: 100, height: 100 }) => {
      subscriber?.(image, dirtyRect);
    },
    emit: (event: string, ...args: unknown[]) => {
      if (event === "destroyed") destroyed = true;
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
    setDestroyed: (val: boolean) => {
      destroyed = val;
    },
    listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
  };
}

describe("stage-capture", () => {
  it("computes exact HiDPI 2x + 1.25x zoom crop rect clamped to even dimensions >= 2", () => {
    // 1200x800 DIP window on 2x display -> 2400x1600 physical backing image; 1.25x CSS zoom -> total scale 2.5x
    const rect = computePhysicalCropRect({
      imageSize: { width: 2400, height: 1600 },
      contentSize: [1200, 800],
      zoomFactor: 1.25,
      rect: { x: 100, y: 50, width: 400, height: 300 },
    });
    expect(rect).toEqual({ x: 250, y: 125, width: 1000, height: 750 });

    // Odd dimensions forced even >= 2
    const oddRect = computePhysicalCropRect({
      imageSize: { width: 800, height: 600 },
      contentSize: { width: 800, height: 600 },
      zoomFactor: 1,
      rect: { x: 10, y: 10, width: 101, height: 51 },
    });
    expect(oddRect).toEqual({ x: 10, y: 10, width: 100, height: 50 });

    // Out-of-bounds clamped inside backing image
    const clamped = computePhysicalCropRect({
      imageSize: { width: 801, height: 601 },
      contentSize: [801, 601],
      zoomFactor: 1,
      rect: { x: -40, y: -20, width: 1200, height: 900 },
    });
    expect(clamped).toEqual({ x: 0, y: 0, width: 800, height: 600 });

    // Full-frame capture with odd backing size rounds to even >= 2
    expect(computePhysicalCropRect({ imageSize: { width: 641, height: 361 } })).toEqual({
      x: 0,
      y: 0,
      width: 640,
      height: 360,
    });

    // Too small backing image returns null
    expect(computePhysicalCropRect({ imageSize: { width: 1, height: 1 } })).toBeNull();

    // Requested rect completely outside [0, imgW] x [0, imgH] returns null (no 2x2 edge sliver)
    expect(
      computePhysicalCropRect({
        imageSize: { width: 800, height: 600 },
        contentSize: [800, 600],
        rect: { x: -200, y: 10, width: 150, height: 100 },
      }),
    ).toBeNull();
    expect(
      computePhysicalCropRect({
        imageSize: { width: 800, height: 600 },
        contentSize: [800, 600],
        rect: { x: 800, y: 10, width: 100, height: 100 },
      }),
    ).toBeNull();
    expect(
      computePhysicalCropRect({
        imageSize: { width: 800, height: 600 },
        contentSize: [800, 600],
        rect: { x: 10, y: -100, width: 100, height: 100 },
      }),
    ).toBeNull();
    expect(
      computePhysicalCropRect({
        imageSize: { width: 800, height: 600 },
        contentSize: [800, 600],
        rect: { x: 10, y: 600, width: 100, height: 100 },
      }),
    ).toBeNull();
  });

  it("throttles frames to 30fps default and applies JPEG q=82 or PNG binary encoding", () => {
    let nowMs = 1000;
    const mock = createMockWebContents({ zoomFactor: 1.25, contentSize: [1200, 800] });
    const frames: StageCapturedFrame[] = [];
    const croppedRects: FrameRect[] = [];
    const jpegQualities: number[] = [];

    const session = new StageFrameCaptureSession({
      webContents: mock.webContents,
      rect: { x: 100, y: 50, width: 400, height: 300 },
      onFrame: (frame) => {
        frames.push(frame);
      },
      now: () => nowMs,
    });

    expect(session.start()).toBe(true);
    const img = createMockNativeImage(2400, 1600, {
      onCrop: (r) => croppedRects.push(r),
      onToJpeg: (q) => jpegQualities.push(q),
    });

    mock.pushFrame(img); // t=1000 -> accepted
    nowMs = 1010;
    mock.pushFrame(img); // t=1010 -> dropped (rate limit, < 33.33ms)
    nowMs = 1025;
    mock.pushFrame(img); // t=1025 -> dropped
    nowMs = 1034;
    mock.pushFrame(img); // t=1034 -> accepted

    expect(frames).toHaveLength(2);
    expect(frames[0]?.width).toBe(1000);
    expect(frames[0]?.height).toBe(750);
    expect(frames[0]?.format).toBe("jpeg");
    expect(frames[0]?.mimeType).toBe("image/jpeg");
    expect(frames[0]?.bytes).toBeInstanceOf(Uint8Array);
    expect(jpegQualities).toEqual([82, 82]);
    expect(croppedRects[0]).toEqual({ x: 250, y: 125, width: 1000, height: 750 });

    const stats = session.getStats();
    expect(stats.fps).toBe(30);
    expect(stats.receivedFrames).toBe(4);
    expect(stats.deliveredFrames).toBe(2);
    expect(stats.droppedRateLimit).toBe(2);

    // Idempotent stop calls endFrameSubscription exactly once
    session.stop();
    session.stop();
    session.stop();
    expect(mock.endFrameSubscription).toHaveBeenCalledTimes(1);
    expect(mock.listenerCount("destroyed")).toBe(0);
    expect(mock.listenerCount("render-process-gone")).toBe(0);

    // PNG mode + FPS clamping (1..30)
    const pngMock = createMockWebContents();
    const pngFrames: StageCapturedFrame[] = [];
    const pngSession = new StageFrameCaptureSession({
      webContents: pngMock.webContents,
      fps: 240,
      format: "png",
      onFrame: (f) => {
        pngFrames.push(f);
      },
      now: () => 5000,
    });
    pngSession.start();
    pngMock.pushFrame(createMockNativeImage(640, 360));
    expect(pngSession.getStats().fps).toBe(30);
    expect(pngFrames[0]?.mimeType).toBe("image/png");
    expect(Array.from(pngFrames[0]?.bytes ?? [])).toEqual([0x89, 0x50, 0x4e, 0x47]);
    pngSession.stop();
  });

  it("drops excess frames under bounded backpressure for both async Promises and manualAck", async () => {
    let nowMs = 0;
    const mock = createMockWebContents();
    const resolvers: Array<() => void> = [];

    const session = new StageFrameCaptureSession({
      webContents: mock.webContents,
      fps: 30,
      maxInFlight: 2,
      onFrame: () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
      now: () => nowMs,
    });

    session.start();
    const img = createMockNativeImage(640, 360);

    mock.pushFrame(img); // accepted (inFlight=1)
    nowMs += 40;
    mock.pushFrame(img); // accepted (inFlight=2)
    nowMs += 40;
    mock.pushFrame(img); // dropped (backpressure)
    nowMs += 40;
    mock.pushFrame(img); // dropped (backpressure)

    expect(session.getStats().deliveredFrames).toBe(2);
    expect(session.getStats().droppedBackpressure).toBe(2);
    expect(session.getStats().inFlight).toBe(2);

    // Resolve one in-flight frame -> next frame accepted
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    nowMs += 40;
    mock.pushFrame(img);
    expect(session.getStats().deliveredFrames).toBe(3);
    expect(session.getStats().inFlight).toBe(2);
    session.stop();

    // Manual ack mode
    let manualNow = 0;
    const manualMock = createMockWebContents();
    const manualSession = new StageFrameCaptureSession({
      webContents: manualMock.webContents,
      maxInFlight: 1,
      manualAck: true,
      onFrame: () => {},
      now: () => manualNow,
    });
    manualSession.start();
    manualMock.pushFrame(img);
    manualNow += 50;
    manualMock.pushFrame(img); // dropped until ackFrame()
    expect(manualSession.getStats().deliveredFrames).toBe(1);
    expect(manualSession.getStats().droppedBackpressure).toBe(1);

    expect(manualSession.ackFrame(100)).toBe(false);
    expect(manualSession.ackFrame(1)).toBe(true);
    manualNow += 50;
    manualMock.pushFrame(img);
    expect(manualSession.getStats().deliveredFrames).toBe(2);
    expect(manualSession.ackFrame(1)).toBe(false);
    expect(manualSession.getStats().inFlight).toBe(1);
    expect(manualSession.ackFrame(2)).toBe(true);
    manualSession.stop();
    expect(manualSession.ackFrame(2)).toBe(false);
  });

  it("delivers 24fps from 30Hz and discards accumulated deadlines after an idle gap", () => {
    let now = 0;
    const mock = createMockWebContents();
    const session = new StageFrameCaptureSession({
      webContents: mock.webContents, fps: 24, onFrame: () => {}, now: () => now,
    });
    const image = createMockNativeImage(640, 360);
    session.start();
    for (let tick = 0; tick <= 300; tick++) {
      now = tick * (1000 / 30);
      mock.pushFrame(image);
    }
    expect(session.getStats()).toMatchObject({ deliveredFrames: 241, measuredFps: 24 });
    now += 1000;
    mock.pushFrame(image);
    now += 1;
    mock.pushFrame(image);
    expect(session.getStats().deliveredFrames).toBe(242);
    session.stop();
  });

  it("recovers a crop without an ACK and limits physical dimensions and encoded bytes", () => {
    const mock = createMockWebContents({ contentSize: [1920, 1080] });
    const onFrame = vi.fn();
    const session = new StageFrameCaptureSession({
      webContents: mock.webContents,
      rect: { x: -1920, y: 0, width: 1920, height: 1080 },
      onFrame,
      now: () => 0,
    });
    session.start();
    mock.pushFrame(createMockNativeImage(3840, 2160));
    expect(onFrame).not.toHaveBeenCalled();
    session.updateRect({ x: 0, y: 0, width: 1920, height: 1080 });
    mock.pushFrame(createMockNativeImage(3840, 2160, { jpegBytes: new Uint8Array(2 * 1024 * 1024 + 1) }));
    expect(onFrame).not.toHaveBeenCalled();
    mock.pushFrame(createMockNativeImage(3840, 2160));
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ width: 1920, height: 1080 }));
    expect(session.getStats()).toMatchObject({ droppedEmpty: 1, droppedOversize: 1, deliveredFrames: 1 });
    session.stop();
  });

  it("stops on main-frame document navigation and leaves same-document and iframe changes alone", () => {
    for (const event of ["did-start-navigation", "did-navigate"]) {
      const mock = createMockWebContents();
      const session = new StageFrameCaptureSession({ webContents: mock.webContents, onFrame: () => {} });
      session.start();
      mock.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      mock.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      expect(session.isRunning()).toBe(true);
      mock.emit(event, { isMainFrame: true, isSameDocument: false });
      expect(session.getStats()).toMatchObject({ running: false, stopReason: "navigation" });
      expect(mock.endFrameSubscription).toHaveBeenCalledOnce();
      expect(mock.listenerCount("did-start-navigation")).toBe(0);
      expect(mock.listenerCount("did-navigate")).toBe(0);
    }
  });

  it("auto-tears down cleanly on render-process-gone, destroyed, and callback errors", async () => {
    // 1) render-process-gone calls endFrameSubscription once; later stop() is a no-op
    const goneMock = createMockWebContents();
    const onStopGone = vi.fn();
    const goneSession = new StageFrameCaptureSession({
      webContents: goneMock.webContents,
      onFrame: () => {},
      onStop: onStopGone,
    });
    goneSession.start();
    goneMock.emit("render-process-gone");
    goneSession.stop();
    expect(goneMock.endFrameSubscription).toHaveBeenCalledTimes(1);
    expect(onStopGone).toHaveBeenCalledTimes(1);
    expect(goneSession.getStats().stopReason).toBe("render-process-gone");

    // 2) destroyed respects isDestroyed() guard and never calls endFrameSubscription on dead target
    const destroyedMock = createMockWebContents();
    const onStopDestroyed = vi.fn();
    const destroyedSession = new StageFrameCaptureSession({
      webContents: destroyedMock.webContents,
      onFrame: () => {},
      onStop: onStopDestroyed,
    });
    destroyedSession.start();
    destroyedMock.emit("destroyed");
    destroyedSession.stop();
    expect(destroyedMock.endFrameSubscription).toHaveBeenCalledTimes(0);
    expect(onStopDestroyed).toHaveBeenCalledTimes(1);
    expect(destroyedSession.getStats().stopReason).toBe("destroyed");

    // 3) Sync callback throw triggers onError + single endFrameSubscription cleanup
    const errMock = createMockWebContents();
    const onErrorSync = vi.fn();
    const syncErrSession = new StageFrameCaptureSession({
      webContents: errMock.webContents,
      onFrame: () => {
        throw new Error("consumer crashed");
      },
      onError: onErrorSync,
    });
    syncErrSession.start();
    errMock.pushFrame(createMockNativeImage(640, 360));
    syncErrSession.stop();
    expect(onErrorSync).toHaveBeenCalledTimes(1);
    expect(errMock.endFrameSubscription).toHaveBeenCalledTimes(1);
    expect(syncErrSession.getStats().stopReason).toBe("callback-error");

    // 4) Async callback rejection triggers onError + single endFrameSubscription cleanup
    const asyncErrMock = createMockWebContents();
    const onErrorAsync = vi.fn();
    const asyncErrSession = new StageFrameCaptureSession({
      webContents: asyncErrMock.webContents,
      onFrame: async () => {
        throw new Error("async IPC failure");
      },
      onError: onErrorAsync,
    });
    asyncErrSession.start();
    asyncErrMock.pushFrame(createMockNativeImage(640, 360));
    await Promise.resolve();
    await Promise.resolve();
    asyncErrSession.stop();
    expect(onErrorAsync).toHaveBeenCalledTimes(1);
    expect(asyncErrMock.endFrameSubscription).toHaveBeenCalledTimes(1);
    expect(asyncErrSession.getStats().stopReason).toBe("callback-error");
  });
});
