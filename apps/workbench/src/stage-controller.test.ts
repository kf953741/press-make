import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SingleStageController } from "./stage-controller.js";
import type { PreviewSessionInfo } from "./types.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8nAAAAAASUVORK5CYII=";

function makePreview(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    projectSessionId: "sess-1",
    baseUrl: "http://127.0.0.1:4120",
    origin: "http://127.0.0.1:4120",
    revision: 1,
    isPrebuiltSample: false,
    artifactDigestHex: "a".repeat(64),
    artifactDigestLabel: "aaaaaaaaaaaa",
    bridgeNonce: "nonce-base",
    frameAncestorsOrigin: "pressmake://workbench",
    seed: 42,
    sceneId: "main",
    ...overrides,
  };
}

interface FakeIframeHarness {
  frame: HTMLIFrameElement;
  navigations: string[];
  checkFrameCount: number;
  target: { postMessage: ReturnType<typeof vi.fn> };
  emitLoad: () => void;
  emitFrameReady: (preview: PreviewSessionInfo) => void;
  emitRuntimeError: (preview: PreviewSessionInfo, message: string) => void;
  setAutoLoad: (auto: boolean) => void;
  setAutoFrameReady: (fn: ((previewOrigin: string, nonce: string) => PreviewSessionInfo | null) | null) => void;
}

function createFakeIframeHarness(fakeWindow: EventTarget): FakeIframeHarness {
  const navigations: string[] = [];
  let autoLoad = true;
  let autoFrameReady: ((origin: string, nonce: string) => PreviewSessionInfo | null) | null = null;
  let checkFrameCount = 0;

  const target = {
    postMessage: vi.fn((data: { type?: string; nonce?: string }, origin?: string) => {
      if (data?.type !== "pm:preview:checkFrame") return;
      checkFrameCount += 1;
      const readyPreview = autoFrameReady?.(origin ?? "", data.nonce ?? "");
      if (readyPreview) {
        queueMicrotask(() => {
          fakeWindow.dispatchEvent(
            Object.assign(new Event("message"), {
              source: target,
              origin: readyPreview.origin,
              data: {
                type: "pm:preview:frameReady",
                protocolVersion: 1,
                nonce: readyPreview.bridgeNonce,
                artifactDigestHex: readyPreview.artifactDigestHex,
              },
            }),
          );
        });
      }
    }),
  };

  const iframe = Object.assign(new EventTarget(), { contentWindow: target });
  Object.defineProperty(iframe, "src", {
    get: () => navigations.at(-1) ?? "about:blank",
    set: (url: string) => {
      navigations.push(url);
      if (autoLoad || url === "about:blank") {
        queueMicrotask(() => iframe.dispatchEvent(new Event("load")));
      }
    },
  });

  return {
    frame: iframe as unknown as HTMLIFrameElement,
    navigations,
    get checkFrameCount() {
      return checkFrameCount;
    },
    target,
    emitLoad: () => {
      iframe.dispatchEvent(new Event("load"));
    },
    emitFrameReady: (preview: PreviewSessionInfo) => {
      fakeWindow.dispatchEvent(
        Object.assign(new Event("message"), {
          source: target,
          origin: preview.origin,
          data: {
            type: "pm:preview:frameReady",
            protocolVersion: 1,
            nonce: preview.bridgeNonce,
            artifactDigestHex: preview.artifactDigestHex,
          },
        }),
      );
    },
    emitRuntimeError: (preview: PreviewSessionInfo, message: string) => {
      fakeWindow.dispatchEvent(
        Object.assign(new Event("message"), {
          source: target,
          origin: preview.origin,
          data: {
            type: "pm:preview:console",
            level: "error",
            source: "window_error",
            message,
          },
        }),
      );
    },
    setAutoLoad: (auto: boolean) => {
      autoLoad = auto;
    },
    setAutoFrameReady: (fn) => {
      autoFrameReady = fn;
    },
  };
}

describe("SingleStageController deferred candidate/draft swap lifecycle", () => {
  let originalWindow: typeof globalThis.window;
  let fakeWindow: EventTarget;

  beforeEach(() => {
    originalWindow = globalThis.window;
    fakeWindow = new EventTarget();
    vi.stubGlobal("window", fakeWindow);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.stubGlobal("window", originalWindow);
  });

  it("handles rapid candidate switching on a single iframe, settles superseded leases promptly, and rolls back to the original verified preview if the final candidate fails", async () => {
    const stage = new SingleStageController();
    const harness = createFakeIframeHarness(fakeWindow);
    const verifiedV1 = makePreview({
      revision: 1,
      baseUrl: "http://127.0.0.1:4120",
      origin: "http://127.0.0.1:4120",
      artifactDigestHex: "1".repeat(64),
      bridgeNonce: "nonce-v1",
    });
    const candA = makePreview({
      isDraft: true,
      candidateId: "11111111-1111-4111-8111-111111111111",
      baseUrl: "http://127.0.0.1:4121",
      origin: "http://127.0.0.1:4121",
      artifactDigestHex: "2".repeat(64),
      bridgeNonce: "nonce-a",
    });
    const candB = makePreview({
      isDraft: true,
      candidateId: "22222222-2222-4222-8222-222222222222",
      baseUrl: "http://127.0.0.1:4122",
      origin: "http://127.0.0.1:4122",
      artifactDigestHex: "3".repeat(64),
      bridgeNonce: "nonce-b",
    });

    const freezeHistory: Array<string | null> = [];
    const onFreezeFrame = (url: string | null) => {
      freezeHistory.push(url);
    };
    const captureRect = vi.fn(async () => TINY_PNG_DATA_URL);

    try {
      await stage.mount(harness.frame, {
        preview: verifiedV1,
        enableBridge: false,
        muted: true,
      });
      const v1Url = harness.navigations.at(-1)!;
      expect(stage.getCurrentPreview()).toBe(verifiedV1);

      // Start Cand A -> stalls waiting for frameReady (slow GLB/audio load)
      const settleA = vi.fn(async (_accept: boolean) => true);
      const mountA = stage.mount(harness.frame, {
        preview: candA,
        enableBridge: false,
        muted: true,
        captureFreezeFrame: true,
        captureRect,
        onFreezeFrame,
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => false,
          preserveRollback: () => true,
          requireFreezeFrame: false,
          frameReadyTimeoutMs: 5_000,
          settle: settleA,
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(harness.checkFrameCount).toBe(1);
      expect(stage.getRollbackPreview()).toBe(verifiedV1);

      // Rapid click: start Cand B while Cand A is still waiting for first frame!
      // Cand B times out on first frame -> MUST roll back all the way to verifiedV1!
      const settleB = vi.fn(async (_accept: boolean) => true);
      const mountB = stage.mount(harness.frame, {
        preview: candB,
        enableBridge: false,
        muted: false,
        captureFreezeFrame: true,
        captureRect,
        onFreezeFrame,
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => true,
          preserveRollback: () => true,
          requireFreezeFrame: false,
          frameReadyTimeoutMs: 30,
          settle: settleB,
        },
      });

      // Cand A wakes up immediately as superseded and settles false without waiting 5s!
      await expect(mountA).resolves.toMatchObject({ mounted: false, bridge: { mode: "superseded" } });
      expect(settleA.mock.calls).toEqual([[false]]);

      // Cand B fails first-frame timeout -> settles false and restores verifiedV1 + muted=true!
      await expect(mountB).rejects.toThrow("Candidate did not draw a ready frame");
      expect(settleB.mock.calls).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBe(verifiedV1);
      expect(stage.isPreviewMuted()).toBe(true);
      expect(harness.navigations.at(-1)).toBe(v1Url);
      // Freeze frame captured once for v1 and cleared once ONLY after v1 restored (zero white flash!)
      expect(captureRect).toHaveBeenCalledTimes(1);
      expect(freezeHistory).toEqual([TINY_PNG_DATA_URL, null]);
    } finally {
      stage.dispose();
    }
  });

  it("fails fast on incoming runtime errors during first-frame wait and restores previous verified preview via custom restorePreview", async () => {
    const stage = new SingleStageController();
    const harness = createFakeIframeHarness(fakeWindow);
    const formalV1 = makePreview({
      revision: 1,
      baseUrl: "http://127.0.0.1:43100",
      origin: "http://127.0.0.1:43100",
      artifactDigestHex: "a".repeat(64),
      bridgeNonce: "nonce-formal-1",
    });
    const formalV1Restarted = makePreview({
      revision: 1,
      baseUrl: "http://127.0.0.1:43100",
      origin: "http://127.0.0.1:43100",
      artifactDigestHex: "a".repeat(64),
      bridgeNonce: "nonce-formal-restarted",
    });
    const brokenCodeDraft = makePreview({
      isDraft: true,
      baseUrl: "http://127.0.0.1:51001",
      origin: "http://127.0.0.1:51001",
      artifactDigestHex: "b".repeat(64),
      bridgeNonce: "nonce-broken-draft",
    });

    try {
      await stage.mount(harness.frame, { preview: formalV1, enableBridge: false, muted: true });
      const settle = vi.fn(async (_accept: boolean) => false);
      const restorePreview = vi.fn(async (_prev: PreviewSessionInfo) => formalV1Restarted);

      const mountPromise = stage.mount(harness.frame, {
        preview: brokenCodeDraft,
        enableBridge: false,
        muted: false,
        captureFreezeFrame: true,
        captureRect: async () => null, // manual/code draft proceeds even without freeze capture
        onFreezeFrame: vi.fn(),
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => true,
          requireFreezeFrame: false,
          frameReadyTimeoutMs: 9_000,
          settle,
          restorePreview,
        },
      });

      await new Promise((r) => setTimeout(r, 10));
      // Emit fatal runtime error immediately (must fail fast without waiting 9 seconds!)
      harness.emitRuntimeError(brokenCodeDraft, "ReferenceError: playerMesh is not defined");

      await expect(mountPromise).rejects.toThrow("ReferenceError: playerMesh is not defined");
      expect(settle.mock.calls).toEqual([[false]]);
      expect(restorePreview).toHaveBeenCalledWith(formalV1);
      expect(stage.getCurrentPreview()).toBe(formalV1Restarted);
      expect(stage.isPreviewMuted()).toBe(true);
      expect(harness.navigations.at(-1)).toContain("http://127.0.0.1:43100");
    } finally {
      stage.dispose();
    }
  });

  it("reclaims pending lease and clears rollback state cleanly on AbortSignal cancel and unmount (project switch)", async () => {
    const stage = new SingleStageController();
    const harness = createFakeIframeHarness(fakeWindow);
    const verifiedV1 = makePreview({ revision: 1, artifactDigestHex: "1".repeat(64) });
    const candSlow = makePreview({
      isDraft: true,
      candidateId: "33333333-3333-4333-8333-333333333333",
      baseUrl: "http://127.0.0.1:4130",
      origin: "http://127.0.0.1:4130",
      artifactDigestHex: "4".repeat(64),
      bridgeNonce: "nonce-slow",
    });

    try {
      await stage.mount(harness.frame, { preview: verifiedV1, enableBridge: false, muted: false });

      // Cancel during waitForCandidateFrame while project stays open -> settles false and restores v1
      const abortCtrl = new AbortController();
      const settleCancel = vi.fn(async (_accept: boolean) => true);
      const cancelMount = stage.mount(harness.frame, {
        preview: candSlow,
        enableBridge: false,
        signal: abortCtrl.signal,
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => true,
          requireFreezeFrame: false,
          frameReadyTimeoutMs: 9_000,
          settle: settleCancel,
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      abortCtrl.abort(new Error("user cancelled"));
      await expect(cancelMount).resolves.toMatchObject({ mounted: false });
      expect(settleCancel.mock.calls).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBe(verifiedV1);

      // Project switch (unmount) while slow candidate is loading -> settles false, clears rollback, leaves about:blank
      const settleSwitch = vi.fn(async (_accept: boolean) => true);
      const switchMount = stage.mount(harness.frame, {
        preview: candSlow,
        enableBridge: false,
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => false,
          requireFreezeFrame: false,
          frameReadyTimeoutMs: 9_000,
          settle: settleSwitch,
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      await stage.unmount(harness.frame);
      await expect(switchMount).resolves.toMatchObject({ mounted: false });
      expect(settleSwitch.mock.calls).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBeNull();
      expect(stage.getRollbackPreview()).toBeNull();
      expect(harness.navigations.at(-1)).toBe("about:blank");
    } finally {
      stage.dispose();
    }
  });

  it("rejects an aborted candidate while freeze capture is still pending", async () => {
    const stage = new SingleStageController();
    const { frame } = createFakeIframeHarness(fakeWindow);
    const previous = makePreview();
    const controller = new AbortController();
    const settle = vi.fn(async (_accept: boolean) => false);
    let finishCapture!: (capture: string | null) => void;
    try {
      await stage.mount(frame, { preview: previous, enableBridge: false });
      const mounting = stage.mount(frame, {
        preview: makePreview({ isDraft: true, bridgeNonce: "nonce-candidate" }),
        enableBridge: false,
        captureFreezeFrame: true,
        captureRect: () => new Promise((resolve) => { finishCapture = resolve; }),
        onFreezeFrame: vi.fn(),
        signal: controller.signal,
        candidateSwap: { canLeaveCurrentFrame: () => true, canRestore: () => true, settle },
      });
      controller.abort();
      await Promise.resolve();
      await Promise.resolve();
      const settlementsBeforeCaptureFinished = [...settle.mock.calls];
      finishCapture(TINY_PNG_DATA_URL);

      await expect(mounting).resolves.toMatchObject({ mounted: false });
      expect(settlementsBeforeCaptureFinished).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBe(previous);
    } finally {
      stage.dispose();
    }
  });

  it("cancels the pending bridge handshake when a candidate is discarded after its first frame", async () => {
    vi.useFakeTimers();
    const stage = new SingleStageController();
    const harness = createFakeIframeHarness(fakeWindow);
    const previous = makePreview();
    const candidate = makePreview({
      isDraft: true,
      baseUrl: "http://127.0.0.1:4150",
      origin: "http://127.0.0.1:4150",
      bridgeNonce: "nonce-candidate",
    });
    const controller = new AbortController();
    const settle = vi.fn(async (_accept: boolean) => false);
    const addMessage = vi.spyOn(fakeWindow, "addEventListener");
    const removeMessage = vi.spyOn(fakeWindow, "removeEventListener");
    try {
      await stage.mount(harness.frame, { preview: previous, enableBridge: false });
      harness.setAutoFrameReady(() => candidate);
      const mounting = stage.mount(harness.frame, {
        preview: candidate,
        signal: controller.signal,
        candidateSwap: { canLeaveCurrentFrame: () => true, canRestore: () => true, requireFreezeFrame: false, settle },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stage.getBridgeMode()).toBe("connecting");
      const messageHandler = addMessage.mock.calls.filter(([type]) => type === "message").at(-1)![1];
      expect(removeMessage).toHaveBeenCalledWith("message", messageHandler);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const settlementsBeforeHandshakeTimeout = [...settle.mock.calls];
      expect(vi.getTimerCount()).toBe(0);
      await expect(mounting).resolves.toMatchObject({ mounted: false });
      expect(settlementsBeforeHandshakeTimeout).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBe(previous);
    } finally {
      stage.dispose();
    }
  });

  it("leaves a newer mount on the iframe when an older unmount's teardown completes late", async () => {
    const stage = new SingleStageController();
    const { frame, navigations } = createFakeIframeHarness(fakeWindow);
    const previous = makePreview();
    const next = makePreview({ revision: 2 });
    try {
      await stage.mount(frame, { preview: previous, enableBridge: false });
      let finishTeardown!: () => void;
      vi.spyOn(stage.bridge, "teardown").mockImplementationOnce(() => new Promise((resolve) => { finishTeardown = resolve; }));
      const unmounting = stage.unmount(frame);
      expect((await stage.mount(frame, { preview: next, enableBridge: false })).mounted).toBe(true);
      finishTeardown();
      await unmounting;

      expect(stage.getCurrentPreview()).toBe(next);
      expect(navigations.at(-1)).toContain("pm_rev=2");
    } finally {
      stage.dispose();
    }
  });

  it("commits unsealed swaps when requireFrameReady is false while keeping runtime-error rollback and digest-required candidate fail-closed behavior", async () => {
    const stage = new SingleStageController();
    const harness = createFakeIframeHarness(fakeWindow);
    const previous = makePreview({
      revision: 4,
      baseUrl: "http://127.0.0.1:4160/v4",
      origin: "http://127.0.0.1:4160",
      artifactDigestHex: "",
      bridgeNonce: "nonce-v4",
    });
    const unsealedDraft = makePreview({
      isDraft: true,
      revision: 4,
      baseUrl: "http://127.0.0.1:4160/v4",
      origin: "http://127.0.0.1:4160",
      artifactDigestHex: "",
      bridgeNonce: "nonce-v4",
    });
    try {
      await stage.mount(harness.frame, { preview: previous, enableBridge: false });

      // 1. Unsealed code-draft swap (`requireFrameReady: false`) succeeds after iframe load without waiting for pm:preview:frameReady
      const settleOk = vi.fn(async (_accept: boolean) => true);
      const mounted = await stage.mount(harness.frame, {
        preview: unsealedDraft,
        enableBridge: false,
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => true,
          requireFreezeFrame: false,
          requireFrameReady: false,
          settle: settleOk,
        },
      });
      expect(mounted.mounted).toBe(true);
      expect(harness.checkFrameCount).toBe(0);
      expect(settleOk.mock.calls).toEqual([[true]]);
      expect(stage.getCurrentPreview()).toBe(unsealedDraft);

      // 2. Runtime errors during load STILL reject and roll back even when requireFrameReady is false
      await stage.mount(harness.frame, { preview: previous, enableBridge: false });
      harness.setAutoLoad(false);
      const settleCrash = vi.fn(async (_accept: boolean) => false);
      const crashing = stage.mount(harness.frame, {
        preview: unsealedDraft,
        enableBridge: false,
        candidateSwap: {
          canLeaveCurrentFrame: () => true,
          canRestore: () => true,
          requireFreezeFrame: false,
          requireFrameReady: false,
          settle: settleCrash,
        },
      });
      await vi.waitFor(() => expect(harness.navigations.at(-1)).toContain("http://127.0.0.1:4160/v4"));
      harness.emitRuntimeError(unsealedDraft, "SyntaxError: bad draft");
      harness.setAutoLoad(true);
      harness.emitLoad();
      await expect(crashing).rejects.toThrow("SyntaxError: bad draft");
      expect(settleCrash.mock.calls).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBe(previous);

      // 3. Default candidate swap (`requireFrameReady !== false`) fails closed immediately if artifactDigestHex is missing
      const settleCandidate = vi.fn(async (_accept: boolean) => false);
      await expect(
        stage.mount(harness.frame, {
          preview: makePreview({
            isDraft: true,
            candidateId: "44444444-4444-4444-8444-444444444444",
            artifactDigestHex: "",
            bridgeNonce: "nonce-cand-no-digest",
          }),
          enableBridge: false,
          candidateSwap: {
            canLeaveCurrentFrame: () => true,
            canRestore: () => true,
            requireFreezeFrame: false,
            frameReadyTimeoutMs: 9_000,
            settle: settleCandidate,
          },
        }),
      ).rejects.toThrow("Candidate frame negotiation unavailable");
      expect(harness.checkFrameCount).toBe(0);
      expect(settleCandidate.mock.calls).toEqual([[false]]);
      expect(stage.getCurrentPreview()).toBe(previous);
    } finally {
      stage.dispose();
    }
  });
});
