import { afterEach, describe, expect, it, vi } from "vitest";
import { StageClipRecorder, type StageClipFrameSessionAdapter, type StageFramePushInput } from "./stage-recorder.js";

function recorderHarness() {
  vi.useFakeTimers();
  const drawImage = vi.fn();
  const stopTrack = vi.fn();
  const track = { stop: stopTrack };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage, canvas }),
    captureStream: () => ({ getTracks: () => [track] }),
  };
  vi.stubGlobal("window", { setInterval, clearInterval });
  vi.stubGlobal("document", { createElement: () => canvas });
  vi.stubGlobal("Image", class {
    naturalWidth = 640;
    naturalHeight = 360;
    onload: (() => void) | null = null;
    set src(_value: string) { this.onload?.(); }
  });
  vi.stubGlobal("MediaRecorder", class {
    static isTypeSupported() { return true; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; }
  });
  return { drawImage, stopTrack };
}

describe("stage-recorder native frames", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("subscribes before start, acks each decoded frame by key and discards stale decoded bitmaps", async () => {
    const { drawImage, stopTrack } = recorderHarness();
    const onFrame = vi.fn();
    const ack = vi.fn(async () => {});
    const stop = vi.fn(async () => {});
    const unsubscribe = vi.fn();
    const unwatch = vi.fn();
    let deliver: ((frame: StageFramePushInput) => void) | undefined;
    const pending: Array<(bitmap: { close: () => void; seq: number }) => void> = [];
    vi.stubGlobal("createImageBitmap", () => new Promise((resolve) => pending.push(resolve)));
    const frame = (captureId: string, seq: number, projectSessionId = "active"): StageFramePushInput => ({
      captureId, projectSessionId, seq,
      timestampMs: seq * 34, width: 640, height: 360,
      format: "jpeg", mimeType: "image/jpeg", bytes: new Uint8Array([1]),
    });
    const start = vi.fn(async (captureId: string) => {
      expect(onFrame).toHaveBeenCalledOnce();
      deliver!(frame("foreign-capture", 9));
      deliver!(frame(captureId, 9, "foreign-project"));
      deliver!(frame(captureId, 1));
      deliver!(frame(captureId, 2));
      return true;
    });
    const session: StageClipFrameSessionAdapter = {
      projectSessionId: "active", start, stop, ack,
      onFrame: (listen) => { onFrame(); deliver = listen; return unsubscribe; },
      watchRect: () => unwatch,
    };
    const recorder = new StageClipRecorder({ captureFrame: async () => "data:image/png,frame", frameSession: session });
    await recorder.start();
    const captureId = start.mock.calls[0]![0];
    expect(pending).toHaveLength(2);
    const bitmap2 = { close: vi.fn(), seq: 2 };
    pending[1]!(bitmap2);
    await vi.advanceTimersByTimeAsync(0);
    const bitmap1 = { close: vi.fn(), seq: 1 };
    pending[0]!(bitmap1);
    await vi.advanceTimersByTimeAsync(0);
    expect(drawImage).toHaveBeenCalledTimes(2); // The initial freeze frame and seq 2.
    expect(drawImage).toHaveBeenLastCalledWith(bitmap2, 0, 0, 640, 360);
    expect(ack.mock.calls).toEqual([[captureId, 2], [captureId, 1]]);
    expect(bitmap1.close).toHaveBeenCalledOnce();

    deliver!(frame(captureId, 3));
    recorder.cancel();
    const bitmap3 = { close: vi.fn(), seq: 3 };
    pending[2]!(bitmap3);
    await vi.advanceTimersByTimeAsync(0);
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(ack).toHaveBeenCalledTimes(2);
    expect(bitmap3.close).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(unwatch).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("stops stalled native frames and samples through single-flight polling", async () => {
    recorderHarness();
    const order: string[] = [];
    let releasePoll: ((value: null) => void) | undefined;
    const captureFrame = vi.fn()
      .mockResolvedValueOnce("data:image/png,frame")
      .mockImplementation(() => {
        order.push("poll");
        return new Promise((resolve) => { releasePoll = resolve; });
      });
    const recorder = new StageClipRecorder({
      captureFrame,
      frameSession: {
        projectSessionId: "active",
        start: async () => true,
        stop: async () => { order.push("stop"); },
        ack: async () => {},
        onFrame: () => () => {},
        watchRect: () => () => {},
      },
    });
    await recorder.start();
    await vi.advanceTimersByTimeAsync(1499);
    expect(captureFrame).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toEqual(["stop", "poll"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(captureFrame).toHaveBeenCalledTimes(2);
    releasePoll!(null);
    await vi.advanceTimersByTimeAsync(100);
    expect(captureFrame).toHaveBeenCalledTimes(3);
    recorder.cancel();
  });
});
