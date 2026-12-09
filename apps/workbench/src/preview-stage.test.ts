import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPreviewStage,
  formatDeferredPreviewFailureMessage,
  formatLanExpiryLabel,
  isLanSessionExpired,
  isNoLanAddressError,
} from "./preview-stage.js";
import { SingleStageController } from "./stage-controller.js";
import type { SaveTuningReceipt } from "./tuning.js";
import type {
  LanPreviewSessionInfo,
  PreviewSessionInfo,
  ProjectedStageObject,
  StudioProjectSnapshot,
} from "./types.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8nAAAAAASUVORK5CYII=";
const CAND_A = "11111111-1111-4111-8111-111111111111";
const CAND_B = "22222222-2222-4222-8222-222222222222";

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.tokens.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.tokens.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

class FakeElement extends EventTarget {
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  textContent = "";
  value = "";
  src = "";
  disabled = false;
  title = "";
  open = false;
  width = 800;
  height = 450;
  private readonly attrs = new Map<string, string>();
  rect = { left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450 };

  setAttribute(name: string, val: string) {
    this.attrs.set(name, val);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === "src") this.src = "";
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  replaceChildren() {}
  appendChild<T>(node: T): T {
    return node;
  }
  append(..._nodes: unknown[]) {}
  remove() {}
  matches() {
    return false;
  }
  showPopover() {}
  hidePopover() {}
  focus() {}
}

function makeSnapshot(sessionId = "sess-1"): StudioProjectSnapshot {
  return {
    projectSessionId: sessionId,
    workspaceDir: "/tmp/proj-test",
    canonicalWorkspaceDir: "/tmp/proj-test",
    project: {
      projectId: "proj-test",
      name: "Deferred Swap Game",
      engineId: "three-3d",
      skeletonId: "skyward-drift",
      createdAt: "2026-12-08T00:00:00.000Z",
    },
    pointers: {
      projectId: "proj-test",
      updatedAt: "2026-12-08T00:00:00.000Z",
      workerEpoch: 1,
      previewRev: 1,
      casVersion: 2,
      publishedRev: null,
      publishedDigestLabel: null,
    },
    revisions: [],
    syncState: {
      syncedCasVersion: 2,
      pendingSyncSourceRev: null,
    },
    activeTurn: null,
    busyByOtherProcess: false,
    needsRepair: false,
    config: {
      schemaVersion: 1,
      specs: [
        {
          key: "cruiseSpeed",
          label: "Speed",
          type: "number",
          min: 100,
          max: 300,
          step: 10,
          defaultValue: 200,
          category: "feel",
        },
      ],
      values: { cruiseSpeed: 200 },
    },
    constraints: null,
    assets: [],
  } as unknown as StudioProjectSnapshot;
}

function makePreview(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    projectSessionId: "sess-1",
    baseUrl: "http://127.0.0.1:43210",
    origin: "http://127.0.0.1:43210",
    revision: 1,
    isPrebuiltSample: false,
    artifactDigestHex: "a".repeat(64),
    artifactDigestLabel: "aaaaaaaaaaaa",
    bridgeNonce: "nonce-formal",
    frameAncestorsOrigin: "pressmake://workbench",
    seed: 42,
    sceneId: "sky-archipelago",
    ...overrides,
  };
}

function createPreviewStageHarness() {
  let nextFrame = 0;
  const animationFrames = new Set<number>();
  const fakeWindow = Object.assign(new EventTarget(), {
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const frame = ++nextFrame;
      animationFrames.add(frame);
      queueMicrotask(() => {
        if (animationFrames.delete(frame)) cb(performance.now());
      });
      return frame;
    },
    cancelAnimationFrame: (frame: number) => animationFrames.delete(frame),
    clearTimeout: (id: number) => clearTimeout(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  });
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  vi.stubGlobal("document", {
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    getElementById: () => null,
    addEventListener: () => {},
  });

  const navigations: string[] = [];
  const frameReadyByOrigin = new Map<string, PreviewSessionInfo | "runtime-error" | "stall">();
  const target = {
    postMessage: vi.fn((data: { type?: string; nonce?: string }, origin?: string) => {
      if (data?.type !== "pm:preview:checkFrame" || !origin) return;
      const behavior = frameReadyByOrigin.get(origin);
      if (!behavior || behavior === "stall") return;
      queueMicrotask(() => {
        if (behavior === "runtime-error") {
          fakeWindow.dispatchEvent(
            Object.assign(new Event("message"), {
              source: target,
              origin,
              data: {
                type: "pm:preview:console",
                level: "error",
                source: "window_error",
                message: "TypeError: gltf mesh undefined",
              },
            }),
          );
          return;
        }
        fakeWindow.dispatchEvent(
          Object.assign(new Event("message"), {
            source: target,
            origin: behavior.origin,
            data: {
              type: "pm:preview:frameReady",
              protocolVersion: 1,
              nonce: behavior.bridgeNonce,
              artifactDigestHex: behavior.artifactDigestHex,
            },
          }),
        );
      });
    }),
  };

  const stageFrame = Object.assign(new FakeElement(), { contentWindow: target });
  Object.defineProperty(stageFrame, "src", {
    get: () => navigations.at(-1) ?? "about:blank",
    set: (url: string) => {
      navigations.push(url);
      queueMicrotask(() => stageFrame.dispatchEvent(new Event("load")));
    },
  });

  const domMap = new Map<string, FakeElement>();
  const dom = new Proxy({
    stageFrame,
    stageFrameBox: new FakeElement(),
    draftPreviewBar: new FakeElement(),
    draftPreviewStatus: new FakeElement(),
    btnStopDraftPreview: new FakeElement(),
  }, {
    get(obj, prop: string) {
      if (prop in obj) return obj[prop as keyof typeof obj];
      let found = domMap.get(prop);
      if (!found) {
        found = new FakeElement();
        domMap.set(prop, found);
      }
      return found;
    },
  });

  const stage = new SingleStageController();
  const selectSpy = vi.spyOn(stage.bridge, "select").mockResolvedValue("hero-boat");
  vi.spyOn(stage.bridge, "connect").mockImplementation(async () => ({ mode: "connected" as const }));
  vi.spyOn(stage.bridge, "getMode").mockReturnValue("connected");
  const tuneSpy = vi.spyOn(stage.bridge, "tune").mockResolvedValue({ appliedKeys: [] });

  const snap = makeSnapshot("sess-1");
  const selectedObj: ProjectedStageObject = {
    objectId: "hero-boat",
    label: "Hero Boat",
    kind: "player",
    screenBounds: { x: 0.4, y: 0.5, w: 0.1, h: 0.1 },
  };

  const state = {
    shell: { activeTab: "game" as string },
    project: {
      snapshot: snap as StudioProjectSnapshot | null,
      projectSwitching: false,
      engineCatalog: [],
    },
    stage: {
      selectedObject: selectedObj as ProjectedStageObject | null,
      aiPreviewPending: false,
      mobileAspect: false,
      stageFullscreen: false,
      theatreMode: false,
      coverCaptureBusy: false,
      lanPreview: null,
      creatorTarget: null,
    },
    tuning: {
      draftValues: { cruiseSpeed: 260 },
      dirtyKeys: new Set(["cruiseSpeed"]),
      savedPreAbDraft: null,
    },
  };

  const toasts: string[] = [];
  const formalPreview = makePreview();
  const startPreview = vi.fn(async () => ({ ...formalPreview, bridgeNonce: "nonce-formal-restarted" }));
  const startDraftPreview = vi.fn();
  const settleDraftPreview = vi.fn(async (_req: { accept: boolean }) => true);
  const stopDraftPreview = vi.fn(async () => ({ ok: true, stoppedActiveDraft: true }));
  const captureStageFrame = vi.fn(async () => ({ dataUrl: TINY_PNG_DATA_URL }));
  const replayDraftStateToStage = vi.fn(async () => ({ allAcked: true }));

  const context = {
    dom,
    stage,
    state,
    desktop: {
      startPreview,
      startDraftPreview,
      settleDraftPreview,
      stopDraftPreview,
      captureStageFrame,
    },
    shell: {
      setActiveTab: vi.fn((tab: string) => {
        state.shell.activeTab = tab;
      }),
      showToast: vi.fn((msg: string) => {
        toasts.push(msg);
      }),
      updateStatusChrome: vi.fn(),
      isAnyWriteRunning: () => false,
      isSyncPendingSnapshot: () => false,
      isCurrentWorkspaceRevision: () => true,
      writeClipboardText: vi.fn(async () => {}),
    },
    tuning: {
      getDirtyPatch: vi.fn(() => ({ cruiseSpeed: 260 })),
      renderTuningPanel: vi.fn(),
      syncDraftFromSnapshot: vi.fn(),
    },
    revisions: {
      renderVersionPopover: vi.fn(),
    },
    stream: {
      renderStream: vi.fn(),
    },
    projects: {
      renderBlankStageBanner: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshManagedProjects: vi.fn(async () => {}),
      renderProjectsHubGrid: vi.fn(),
    },
    assets: {
      renderAssetsPanel: vi.fn(),
      selectVisualCategory: vi.fn(),
      applyAssetsCategoryFilter: vi.fn(),
      isVisualSlotKind: () => true,
    },
    settings: {
      t: (k: string) => k,
      isAiReady: () => true,
      getEffectiveMediaCapabilities: () => ({ imageAvailable: false }),
      openAiSettingsModal: vi.fn(),
    },
    turns: {
      attachPointEditSample: vi.fn(() => ({ ok: true })),
      setComposerMode: vi.fn(),
      setComposerPromptText: vi.fn(),
      runAiAgentTurn: vi.fn(async () => {}),
    },
    creatorSession: {
      isSupported: () => true,
      subscribe: () => () => {},
      replayDraftStateToStage,
      syncStageProjection: vi.fn(async () => {}),
    },
  };

  const previewStage = createPreviewStage(context as never);

  return {
    previewStage,
    stage,
    state,
    dom,
    toasts,
    navigations,
    formalPreview,
    selectedObj,
    frameReadyByOrigin,
    startPreview,
    startDraftPreview,
    settleDraftPreview,
    stopDraftPreview,
    captureStageFrame,
    replayDraftStateToStage,
    selectSpy,
    tuneSpy,
    setActiveTab: context.shell.setActiveTab,
  };
}

function draftCandidate(base: PreviewSessionInfo, candidateId: string, draftGeneration: number) {
  const origin = `http://127.0.0.1:${44120 + draftGeneration}`;
  return {
    ...base,
    draftId: candidateId,
    candidateId,
    draftGeneration,
    isDraft: true as const,
    projectId: "proj-test",
    baseRevision: base.revision,
    baseSourceRev: "rev-1",
    baseUrl: origin,
    origin,
    bridgeNonce: `nonce-${draftGeneration}`,
    buildDurationMs: 15,
    warnings: [],
  };
}

describe("createPreviewStage unified deferred prepare/settle handoff", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalGetComputedStyle = globalThis.getComputedStyle;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.stubGlobal("window", originalWindow);
    vi.stubGlobal("document", originalDocument);
    vi.stubGlobal("getComputedStyle", originalGetComputedStyle);
  });

  it("formats clear Chinese diagnostic notices for timeout and runtime failure rollbacks", () => {
    expect(formatDeferredPreviewFailureMessage(new Error("Candidate did not draw a ready frame"), true, true))
      .toContain("候选预览切换失败：新画面首帧加载超时");
    expect(formatDeferredPreviewFailureMessage(new Error("Candidate did not draw a ready frame"), true, true))
      .toContain("已保留上一个可用预览");
    expect(formatDeferredPreviewFailureMessage(new Error("Candidate encountered a runtime error: boom"), false, true))
      .toContain("草稿预览失败：运行期报错：boom，已保留上一个可用预览");
  });

  it("routes manual candidate switches through deferActivation + settleDraftPreview and keeps previous state intact on failure", async () => {
    const h = createPreviewStageHarness();
    try {
      // Establish verified formal preview with muted=true and selected object
      await h.previewStage.mountPreviewRevision({
        preview: h.formalPreview,
        muted: true,
        captureFreeze: false,
      });
      h.state.stage.selectedObject = h.selectedObj;
      h.replayDraftStateToStage.mockClear();
      h.selectSpy.mockClear();

      // 1. Manual candidate switch that crashes at runtime -> MUST send deferActivation:true,
      //    settle(false), restore formal preview URL + mute + selection + editable state, and surface toast!
      const badCandOrigin = "http://127.0.0.1:44001";
      h.frameReadyByOrigin.set(badCandOrigin, "runtime-error");
      h.startDraftPreview.mockResolvedValueOnce({
        draftId: CAND_A,
        candidateId: CAND_A,
        draftGeneration: 7,
        isDraft: true,
        projectId: "proj-test",
        baseRevision: 1,
        baseSourceRev: "rev-1",
        projectSessionId: "sess-1",
        baseUrl: badCandOrigin,
        origin: badCandOrigin,
        frameAncestorsOrigin: "pressmake://workbench",
        bridgeNonce: "nonce-cand-a",
        artifactDigestHex: "b".repeat(64),
        artifactDigestLabel: "bbbbbbbbbbbb",
        seed: 42,
        sceneId: "sky-archipelago",
        buildDurationMs: 25,
        warnings: [],
      });

      const failedResult = await h.previewStage.startDraftPreview([], CAND_A);
      expect(failedResult).toBeNull();
      expect(h.startDraftPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          candidateId: CAND_A,
          deferActivation: true,
        }),
      );
      expect(h.settleDraftPreview).toHaveBeenCalledTimes(1);
      expect(h.settleDraftPreview).toHaveBeenCalledWith({
        projectId: "proj-test",
        projectSessionId: "sess-1",
        draftGeneration: 7,
        accept: false,
      });
      // Previous verified URL, mute, selection, and editable state are ALL preserved!
      expect(h.stage.getCurrentPreview()?.origin).toBe(h.formalPreview.origin);
      expect(h.stage.isPreviewMuted()).toBe(true);
      expect(h.state.stage.selectedObject).toBe(h.selectedObj);
      expect(h.selectSpy).toHaveBeenCalledWith("hero-boat");
      expect(h.replayDraftStateToStage).toHaveBeenCalled();
      expect(h.toasts.at(-1)).toContain("候选预览切换失败");
      expect(h.toasts.at(-1)).toContain("gltf mesh undefined");
      expect(h.toasts.at(-1)).toContain("已保留上一个可用预览");

      // 2. Manual candidate switch that draws ready frame -> settles accept:true ONLY AFTER frameReady ACK!
      const goodCandOrigin = "http://127.0.0.1:44002";
      const goodCandInfo = {
        draftId: CAND_B,
        candidateId: CAND_B,
        draftGeneration: 8,
        isDraft: true as const,
        projectId: "proj-test",
        baseRevision: 1,
        baseSourceRev: "rev-1",
        projectSessionId: "sess-1",
        baseUrl: goodCandOrigin,
        origin: goodCandOrigin,
        frameAncestorsOrigin: "pressmake://workbench",
        bridgeNonce: "nonce-cand-b",
        artifactDigestHex: "c".repeat(64),
        artifactDigestLabel: "cccccccccccc",
        seed: 42,
        sceneId: "sky-archipelago",
        buildDurationMs: 22,
        warnings: [],
      };
      h.frameReadyByOrigin.set(goodCandOrigin, { ...goodCandInfo, revision: 1, isPrebuiltSample: false });
      h.startDraftPreview.mockResolvedValueOnce(goodCandInfo);
      h.settleDraftPreview.mockClear();

      const okResult = await h.previewStage.startDraftPreview([], CAND_B);
      expect(okResult?.origin).toBe(goodCandOrigin);
      expect(h.settleDraftPreview).toHaveBeenCalledTimes(1);
      expect(h.settleDraftPreview).toHaveBeenCalledWith({
        projectId: "proj-test",
        projectSessionId: "sess-1",
        draftGeneration: 8,
        accept: true,
      });
      expect(h.stage.getCurrentPreview()?.candidateId).toBe(CAND_B);
      expect(h.stage.isPreviewMuted()).toBe(true);
    } finally {
      h.stage.dispose();
    }
  });

  it("rolls back failed ordinary code-draft previews to the stable-port formal sealed preview without blank frames and preserves mute/selection/editable state", async () => {
    const h = createPreviewStageHarness();
    try {
      await h.previewStage.mountPreviewRevision({
        preview: h.formalPreview,
        muted: true,
        captureFreeze: false,
      });
      h.state.stage.selectedObject = h.selectedObj;
      h.replayDraftStateToStage.mockClear();
      h.selectSpy.mockClear();

      const badDraftOrigin = "http://127.0.0.1:52001";
      h.frameReadyByOrigin.set(badDraftOrigin, "runtime-error");
      h.startDraftPreview.mockResolvedValueOnce({
        draftId: "draft-1-abc",
        draftGeneration: 1,
        isDraft: true,
        projectId: "proj-test",
        baseRevision: 1,
        baseSourceRev: "rev-1",
        projectSessionId: "sess-1",
        baseUrl: badDraftOrigin,
        origin: badDraftOrigin,
        frameAncestorsOrigin: "pressmake://workbench",
        bridgeNonce: "nonce-code-draft",
        artifactDigestHex: "d".repeat(64),
        artifactDigestLabel: "dddddddddddd",
        seed: 42,
        sceneId: "sky-archipelago",
        buildDurationMs: 18,
        warnings: [],
      });

      const res = await h.previewStage.startDraftPreview([
        { path: "src/main.ts", content: "throw new Error('broken code edit');" },
      ]);
      expect(res).toBeNull();
      // Must NOT send deferActivation:true without candidateId (respecting StudioHost schema/boundary)
      const callArg = h.startDraftPreview.mock.calls[0]![0];
      expect(callArg.deferActivation).toBeUndefined();
      expect(callArg.candidateId).toBeUndefined();
      // Failed code draft stopped and stable-port formal preview restored!
      expect(h.stopDraftPreview).toHaveBeenCalledTimes(1);
      expect(h.startPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-test",
          projectSessionId: "sess-1",
          revision: 1,
          seed: 42,
          sceneId: "sky-archipelago",
        }),
      );
      expect(h.stage.getCurrentPreview()?.origin).toBe(h.formalPreview.origin);
      expect(h.stage.isPreviewMuted()).toBe(true);
      expect(h.state.stage.selectedObject).toBe(h.selectedObj);
      expect(h.selectSpy).toHaveBeenCalledWith("hero-boat");
      expect(h.replayDraftStateToStage).toHaveBeenCalled();
      expect(h.toasts.at(-1)).toContain("草稿预览失败");
      expect(h.toasts.at(-1)).toContain("已保留上一个可用预览");
    } finally {
      h.stage.dispose();
    }
  });

  it("reclaims pending candidate lease cleanly on project switch (discardDeferredMount) during load without stale toasts or cross-project restore", async () => {
    const h = createPreviewStageHarness();
    try {
      await h.previewStage.mountPreviewRevision({
        preview: h.formalPreview,
        muted: false,
        captureFreeze: false,
      });

      const slowOrigin = "http://127.0.0.1:44099";
      h.frameReadyByOrigin.set(slowOrigin, "stall");
      h.startDraftPreview.mockResolvedValueOnce({
        draftId: CAND_A,
        candidateId: CAND_A,
        draftGeneration: 9,
        isDraft: true,
        projectId: "proj-test",
        baseRevision: 1,
        baseSourceRev: "rev-1",
        projectSessionId: "sess-1",
        baseUrl: slowOrigin,
        origin: slowOrigin,
        frameAncestorsOrigin: "pressmake://workbench",
        bridgeNonce: "nonce-stall",
        artifactDigestHex: "e".repeat(64),
        artifactDigestLabel: "eeeeeeeeeeee",
        seed: 42,
        sceneId: "sky-archipelago",
        buildDurationMs: 20,
        warnings: [],
      });

      const inFlight = h.previewStage.startDraftPreview([], CAND_A);
      await new Promise((r) => setTimeout(r, 15));

      // Trigger project switch mid-load!
      h.state.project.projectSwitching = true;
      h.state.project.snapshot = makeSnapshot("sess-2");
      h.previewStage.discardDeferredMount();
      await h.stage.unmount(h.dom.stageFrame as unknown as HTMLIFrameElement);

      expect(await inFlight).toBeNull();
      expect(h.settleDraftPreview).toHaveBeenCalledWith({
        projectId: "proj-test",
        projectSessionId: "sess-1",
        draftGeneration: 9,
        accept: false,
      });
      expect(h.stage.getCurrentPreview()).toBeNull();
      expect(h.toasts).toEqual([]);
    } finally {
      h.stage.dispose();
    }
  });

  it("recovers the verified preview without a blank iframe if a rapid second candidate click fails during prepare", async () => {
    const h = createPreviewStageHarness();
    try {
      await h.previewStage.mountPreviewRevision({
        preview: h.formalPreview,
        muted: true,
        captureFreeze: false,
      });
      h.state.stage.selectedObject = h.selectedObj;
      h.replayDraftStateToStage.mockClear();
      h.selectSpy.mockClear();

      // Click 1: Candidate A starts loading and stalls on first frame
      const candAOrigin = "http://127.0.0.1:44110";
      h.frameReadyByOrigin.set(candAOrigin, "stall");
      h.startDraftPreview.mockResolvedValueOnce({
        draftId: CAND_A,
        candidateId: CAND_A,
        draftGeneration: 10,
        isDraft: true,
        projectId: "proj-test",
        baseRevision: 1,
        baseSourceRev: "rev-1",
        projectSessionId: "sess-1",
        baseUrl: candAOrigin,
        origin: candAOrigin,
        frameAncestorsOrigin: "pressmake://workbench",
        bridgeNonce: "nonce-rapid-a",
        artifactDigestHex: "f".repeat(64),
        artifactDigestLabel: "ffffffffffff",
        seed: 42,
        sceneId: "sky-archipelago",
        buildDurationMs: 15,
        warnings: [],
      });

      const firstClick = h.previewStage.startDraftPreview([], CAND_A);
      await new Promise((r) => setTimeout(r, 15));

      // Click 2: Candidate B fails during host prepare (e.g. candidate evicted)
      h.startDraftPreview.mockRejectedValueOnce(new Error("这个试玩候选已不可用。"));
      const secondClick = h.previewStage.startDraftPreview([], CAND_B);

      expect(await firstClick).toBeNull();
      expect(await secondClick).toBeNull();

      // Candidate A's pending lease was cleanly settled false
      expect(h.settleDraftPreview).toHaveBeenCalledWith({
        projectId: "proj-test",
        projectSessionId: "sess-1",
        draftGeneration: 10,
        accept: false,
      });
      expect(h.startPreview).not.toHaveBeenCalled();
      // Original verified preview was restored (not left at about:blank!) with mute + selection + editable state intact
      expect(h.stage.getCurrentPreview()?.origin).toBe(h.formalPreview.origin);
      expect(h.stage.isPreviewMuted()).toBe(true);
      expect(h.state.stage.selectedObject).toBe(h.selectedObj);
      expect(h.selectSpy).toHaveBeenCalledWith("hero-boat");
      expect(h.replayDraftStateToStage).toHaveBeenCalled();
      expect(h.toasts.at(-1)).toContain("候选预览切换失败");
      expect(h.toasts.at(-1)).toContain("已保留上一个可用预览");
    } finally {
      h.stage.dispose();
    }
  });

  it("cancels only the pending lease when a verified draft is already playing", async () => {
    const h = createPreviewStageHarness();
    const previous = draftCandidate(h.formalPreview, CAND_A, 1);
    const next = draftCandidate(h.formalPreview, CAND_B, 2);
    try {
      await h.previewStage.mountPreviewRevision({ preview: previous, muted: true });
      h.state.stage.selectedObject = h.selectedObj;
      h.frameReadyByOrigin.set(next.origin, "stall");
      h.startDraftPreview.mockResolvedValueOnce(next);

      const mounting = h.previewStage.startDraftPreview([], CAND_B);
      await vi.waitFor(() => expect(h.navigations.at(-1)).toContain(next.origin));
      await h.previewStage.stopDraftPreview();

      expect(await mounting).toBeNull();
      expect(h.settleDraftPreview.mock.calls).toEqual([[expect.objectContaining({
        draftGeneration: next.draftGeneration,
        accept: false,
      })]]);
      expect(h.stopDraftPreview).not.toHaveBeenCalled();
      expect(h.startPreview).not.toHaveBeenCalled();
      expect(h.stage.getCurrentPreview()).toBe(previous);
      expect(h.stage.isPreviewMuted()).toBe(true);
      expect(h.state.stage.selectedObject).toBe(h.selectedObj);
    } finally {
      h.stage.dispose();
    }
  });

  it("rejects a lease that arrives after the user cancels preparation without navigating", async () => {
    const h = createPreviewStageHarness();
    const candidate = draftCandidate(h.formalPreview, CAND_A, 1);
    let finishPrepare!: (value: typeof candidate) => void;
    h.startDraftPreview.mockImplementationOnce(() => new Promise((resolve) => { finishPrepare = resolve; }));
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.formalPreview, muted: true });
      h.state.stage.selectedObject = h.selectedObj;
      const verifiedNavigations = [...h.navigations];
      const preparing = h.previewStage.startDraftPreview([], CAND_A);
      await h.previewStage.stopDraftPreview();
      finishPrepare(candidate);

      expect(await preparing).toBeNull();
      expect(h.settleDraftPreview.mock.calls).toEqual([[expect.objectContaining({ draftGeneration: 1, accept: false })]]);
      expect(h.navigations).toEqual(verifiedNavigations);
      expect(h.stopDraftPreview).not.toHaveBeenCalled();
      expect(h.stage.getCurrentPreview()).toBe(h.formalPreview);
      expect(h.stage.isPreviewMuted()).toBe(true);
      expect(h.state.stage.selectedObject).toBe(h.selectedObj);
    } finally {
      h.stage.dispose();
    }
  });

  it("reclaims an offscreen lease and cancels its scheduled resume without affecting the formal preview", async () => {
    const h = createPreviewStageHarness();
    const candidate = draftCandidate(h.formalPreview, CAND_A, 1);
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.formalPreview, muted: true });
      const verifiedNavigations = [...h.navigations];
      h.dom.stageFrameBox.rect.width = 0;
      h.startDraftPreview.mockResolvedValueOnce(candidate);
      expect(await h.previewStage.startDraftPreview([], CAND_A)).toBeNull();
      expect(h.settleDraftPreview).toHaveBeenCalledTimes(1);

      h.dom.stageFrameBox.rect.width = 800;
      h.previewStage.resumeDeferredMount();
      await h.previewStage.stopDraftPreview();

      expect(h.startDraftPreview).toHaveBeenCalledTimes(1);
      expect(h.settleDraftPreview.mock.calls).toEqual([[expect.objectContaining({ draftGeneration: 1, accept: false })]]);
      expect(h.stopDraftPreview).not.toHaveBeenCalled();
      expect(h.navigations).toEqual(verifiedNavigations);
      expect(h.stage.getCurrentPreview()).toBe(h.formalPreview);
    } finally {
      h.stage.dispose();
    }
  });

  it("keeps the verified draft if a newer click fails while a ready candidate is committing", async () => {
    const h = createPreviewStageHarness();
    const candidate = draftCandidate(h.formalPreview, CAND_A, 1);
    let finishSettlement!: (accepted: boolean) => void;
    h.settleDraftPreview.mockImplementationOnce(() => new Promise((resolve) => { finishSettlement = resolve; }));
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.formalPreview, muted: true });
      h.frameReadyByOrigin.set(candidate.origin, candidate);
      h.startDraftPreview.mockResolvedValueOnce(candidate);
      h.startDraftPreview.mockRejectedValueOnce(new Error("这个试玩候选已不可用。"));

      const first = h.previewStage.startDraftPreview([], CAND_A);
      await vi.waitFor(() => expect(h.settleDraftPreview).toHaveBeenCalledWith(expect.objectContaining({ accept: true })));
      const second = h.previewStage.startDraftPreview([], CAND_B);
      const startsBeforeSettlement = h.startDraftPreview.mock.calls.length;
      finishSettlement(true);

      expect(await first).toMatchObject({ candidateId: CAND_A });
      expect(await second).toBeNull();
      expect(startsBeforeSettlement).toBe(1);
      expect(h.stage.getCurrentPreview()?.candidateId).toBe(CAND_A);
      expect(h.startPreview).not.toHaveBeenCalled();
    } finally {
      h.stage.dispose();
    }
  });

  it("transitions code-draft preview status from 正在构建草稿… to 草稿预览 · 未保存 on unsealed live-bridge hosts without hanging on pm:preview:frameReady", async () => {
    const h = createPreviewStageHarness();
    try {
      await h.previewStage.mountPreviewRevision({
        preview: h.formalPreview,
        muted: false,
        captureFreeze: false,
      });
      h.state.shell.activeTab = "code";

      let resolveDraftStart!: (info: Record<string, unknown>) => void;
      h.startDraftPreview.mockImplementationOnce(
        () => new Promise((resolve) => { resolveDraftStart = resolve; }),
      );

      // Start ordinary #btn-code-preview draft preview (no candidateId)
      const draftPromise = h.previewStage.startDraftPreview([]);
      expect(h.dom.draftPreviewBar.classList.contains("hidden")).toBe(false);
      expect(h.dom.draftPreviewStatus.textContent).toBe("正在构建草稿…");
      expect(h.dom.btnStopDraftPreview.textContent).toBe("取消构建");

      // Host returns a live-bridge draft session without sealed artifactDigestHex; iframe never emits pm:preview:frameReady
      const unsealedOrigin = "http://127.0.0.1:43127";
      h.frameReadyByOrigin.set(unsealedOrigin, "stall");
      resolveDraftStart({
        isDraft: true,
        draftId: "draft-test",
        draftGeneration: 1,
        baseRevision: 1,
        projectSessionId: "sess-1",
        seed: 42,
        sceneId: "sky-archipelago",
        baseUrl: `${unsealedOrigin}/v1`,
        origin: unsealedOrigin,
        bridgeNonce: "creator-journey-nonce",
        frameAncestorsOrigin: "http://workbench.journey",
      });

      const mounted = await draftPromise;
      expect(mounted).toMatchObject({ isDraft: true, origin: unsealedOrigin, revision: 1 });
      expect(h.setActiveTab).toHaveBeenCalledWith("game");
      expect(h.stage.getCurrentPreview()?.isDraft).toBe(true);
      expect(h.dom.draftPreviewBar.classList.contains("hidden")).toBe(false);
      expect(h.dom.draftPreviewStatus.textContent).toBe("草稿预览 · 未保存");
      expect(h.dom.btnStopDraftPreview.textContent).toBe("退出预览");
      expect(h.toasts).toEqual([]);

      // Sealed code-draft previews WITH artifactDigestHex still wait for pm:preview:frameReady and transition cleanly once ready
      const sealedOrigin = "http://127.0.0.1:52010";
      const sealedDraft = {
        draftId: "draft-2-sealed",
        draftGeneration: 2,
        isDraft: true as const,
        projectId: "proj-test",
        baseRevision: 1,
        baseSourceRev: "rev-1",
        projectSessionId: "sess-1",
        baseUrl: sealedOrigin,
        origin: sealedOrigin,
        frameAncestorsOrigin: "pressmake://workbench",
        bridgeNonce: "nonce-sealed-draft",
        artifactDigestHex: "9".repeat(64),
        artifactDigestLabel: "999999999999",
        seed: 42,
        sceneId: "sky-archipelago",
        buildDurationMs: 12,
        warnings: [],
      };
      h.frameReadyByOrigin.set(sealedOrigin, { ...sealedDraft, revision: 1, isPrebuiltSample: false });
      h.startDraftPreview.mockResolvedValueOnce(sealedDraft);
      const sealedMounted = await h.previewStage.startDraftPreview([
        { path: "src/main.ts", content: "console.log('ok');" },
      ]);
      expect(sealedMounted?.origin).toBe(sealedOrigin);
      expect(h.dom.draftPreviewBar.classList.contains("hidden")).toBe(false);
      expect(h.dom.draftPreviewStatus.textContent).toBe("草稿预览 · 未保存");
      expect(h.toasts).toEqual([]);
    } finally {
      h.stage.dispose();
    }
  });
});

function makeLanRevisionRecord(
  revision: number,
  digestHex: string,
  digestLabel: string,
): StudioProjectSnapshot["revisions"][number] {
  return {
    revision,
    projectId: "proj-test",
    parentRevision: revision > 1 ? revision - 1 : null,
    commandId: `cmd-v${revision}`,
    sourceRev: digestHex,
    artifactDigestHex: digestHex,
    artifactDigestLabel: digestLabel,
    evidenceId: `ev-v${revision}`,
    piActiveLeafId: null,
    summary: `v${revision}`,
    createdAt: "2026-12-08T00:00:00.000Z",
  };
}

function createLanPreviewHarness() {
  const V1_HEX = "a".repeat(64);
  const V1_LABEL = "V1DIGESTLABEL0001";
  const V2_HEX = "b".repeat(64);
  const V2_LABEL = "V2DIGESTLABEL0002";

  const extraById = new Map<string, FakeElement>();
  const ensureById = (id: string) => {
    let node = extraById.get(id);
    if (!node) {
      node = new FakeElement();
      extraById.set(id, node);
    }
    return node;
  };
  for (const id of [
    "lan-version-bar",
    "lan-version-badge",
    "lan-wifi-badge",
    "lan-action-card",
    "lan-action-title",
    "lan-action-desc",
    "lan-troubleshoot-list",
    "lan-action-buttons",
    "btn-lan-primary-action",
  ]) {
    ensureById(id);
  }

  let nextFrame = 0;
  const animationFrames = new Set<number>();
  const fakeWindow = Object.assign(new EventTarget(), {
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const frame = ++nextFrame;
      animationFrames.add(frame);
      queueMicrotask(() => {
        if (animationFrames.delete(frame)) cb(performance.now());
      });
      return frame;
    },
    cancelAnimationFrame: (frame: number) => animationFrames.delete(frame),
    clearTimeout: (id: number) => clearTimeout(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
  });
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  vi.stubGlobal("document", {
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    getElementById: (id: string) => ensureById(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  const navigations: string[] = [];
  const stageFrame = Object.assign(new FakeElement(), {
    contentWindow: { postMessage: vi.fn() },
  });
  Object.defineProperty(stageFrame, "src", {
    get: () => navigations.at(-1) ?? "about:blank",
    set: (url: string) => {
      navigations.push(url);
      queueMicrotask(() => stageFrame.dispatchEvent(new Event("load")));
    },
  });

  const domMap = new Map<string, FakeElement>();
  const dom = new Proxy({
    stageFrame,
    stageFrameBox: new FakeElement(),
    draftPreviewBar: new FakeElement(),
    draftPreviewStatus: new FakeElement(),
    btnStopDraftPreview: new FakeElement(),
    lanPreviewModal: new FakeElement(),
    btnCloseLanModal: new FakeElement(),
    lanMetaLabel: new FakeElement(),
    lanStatusText: new FakeElement(),
    lanQrCard: new FakeElement(),
    lanQrImg: new FakeElement(),
    lanUrlControls: new FakeElement(),
    lanAltIpDetails: new FakeElement(),
    lanUrlSelectWrap: new FakeElement(),
    lanUrlSelect: new FakeElement(),
    lanUrlInput: new FakeElement(),
    btnLanCopyUrl: new FakeElement(),
    lanAltIpHint: new FakeElement(),
    lanFootStatus: new FakeElement(),
    btnLanCloseKeep: new FakeElement(),
    btnLanStop: new FakeElement(),
    btnLanPreview: new FakeElement(),
  }, {
    get(obj, prop: string) {
      if (prop in obj) return obj[prop as keyof typeof obj];
      let found = domMap.get(prop);
      if (!found) {
        found = new FakeElement();
        domMap.set(prop, found);
      }
      return found;
    },
  });

  const stage = new SingleStageController();
  vi.spyOn(stage.bridge, "connect").mockImplementation(async () => ({ mode: "connected" as const }));
  vi.spyOn(stage.bridge, "getMode").mockReturnValue("connected");
  vi.spyOn(stage.bridge, "tune").mockResolvedValue({ appliedKeys: [] });

  const snap = makeSnapshot("sess-1");
  snap.revisions = [makeLanRevisionRecord(1, V1_HEX, V1_LABEL)];

  const v1Preview = makePreview({
    revision: 1,
    artifactDigestHex: V1_HEX,
    artifactDigestLabel: V1_LABEL,
    seed: 42,
    sceneId: "sky-archipelago",
  });
  const v2Preview = makePreview({
    baseUrl: "http://127.0.0.1:43211",
    origin: "http://127.0.0.1:43211",
    revision: 2,
    artifactDigestHex: V2_HEX,
    artifactDigestLabel: V2_LABEL,
    seed: 42,
    sceneId: "sky-archipelago",
  });

  const state = {
    shell: { activeTab: "game" as string },
    project: {
      snapshot: snap as StudioProjectSnapshot | null,
      projectSwitching: false,
      engineCatalog: [],
    },
    stage: {
      selectedObject: null as ProjectedStageObject | null,
      aiPreviewPending: false,
      mobileAspect: false,
      stageFullscreen: false,
      theatreMode: false,
      coverCaptureBusy: false,
      lanPreview: null as LanPreviewSessionInfo | null,
      creatorTarget: null,
    },
    tuning: {
      draftValues: { cruiseSpeed: 200 } as Record<string, number | boolean>,
      dirtyKeys: new Set<string>(),
      savedPreAbDraft: null,
    },
  };

  let creatorDirty = false;
  let creatorEntityOverlay = false;
  let creatorDegraded = false;
  let syncPending = false;
  let writeRunning = false;
  let hostLanStatus: LanPreviewSessionInfo | null = null;
  let hostTokenCounter = 0;

  const makeLanInfo = (opts: {
    revision: number;
    digestLabel: string;
    projectId?: string;
    projectSessionId?: string;
    seed?: number;
    sceneId?: string;
    ips?: string[];
    ttlMs?: number;
  }) => {
    const token = `tok${String(++hostTokenCounter).padStart(29, "0")}`;
    const seed = opts.seed ?? 42;
    const sceneId = opts.sceneId ?? "sky-archipelago";
    const ips = opts.ips ?? ["192.168.31.10"];
    const allUrls = ips.map((ip) => `http://${ip}:45123/s/${token}/?seed=${seed}&scene=${encodeURIComponent(sceneId)}`);
    const qrSvgByUrl: Record<string, string> = {};
    for (const u of allUrls) {
      qrSvgByUrl[u] = `<svg xmlns="http://www.w3.org/2000/svg"><text>${u}</text></svg>`;
    }
    return {
      active: true,
      projectId: opts.projectId ?? "proj-test",
      projectSessionId: opts.projectSessionId ?? "sess-1",
      url: allUrls[0]!,
      allUrls,
      hostIp: ips[0]!,
      port: 45123,
      revision: opts.revision,
      artifactDigestHex: opts.revision === 2 ? V2_HEX : V1_HEX,
      artifactDigestLabel: opts.digestLabel,
      seed,
      sceneId,
      qrSvg: qrSvgByUrl[allUrls[0]!]!,
      qrSvgByUrl,
      expiresAt: new Date(Date.now() + (opts.ttlMs ?? 30 * 60_000)).toISOString(),
    };
  };

  const aiSpy = vi.fn();
  const cloudAuthSpy = vi.fn();
  const startLanPreview = vi.fn(async (req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    seed?: number;
    sceneId?: string;
  }): Promise<LanPreviewSessionInfo> => {
    const rev = req.revision ?? 1;
    const info = makeLanInfo({
      revision: rev,
      digestLabel: rev === 2 ? V2_LABEL : V1_LABEL,
      projectId: req.projectId,
      projectSessionId: req.projectSessionId,
      seed: req.seed ?? 42,
      sceneId: req.sceneId ?? "sky-archipelago",
    });
    hostLanStatus = info;
    return info;
  });
  const stopLanPreview = vi.fn(async () => {
    hostLanStatus = null;
    return { ok: true };
  });
  const getLanPreviewStatus = vi.fn(async () => hostLanStatus);
  const startPreview = vi.fn(async (req: { revision?: number }) =>
    req.revision === 2 ? v2Preview : v1Preview,
  );
  const stopDraftPreview = vi.fn(async () => ({ ok: true, stoppedActiveDraft: true }));
  const openProjectByPath = vi.fn(async () => {});
  const runBackgroundV1Bootstrap = vi.fn(async () => {});
  const openCloudPublishModal = vi.fn();
  const syncCloudPublishModalWithWorkspace = vi.fn();
  const refreshSnapshot = vi.fn(async () => state.project.snapshot);
  const writeClipboardText = vi.fn(async () => {});
  const flushPendingEdits = vi.fn(async () => {});
  const toasts: string[] = [];

  const handleSaveTuning = vi.fn(async (): Promise<SaveTuningReceipt> => {
    // Default implementation promotes dirty draft cleanly to v2 & remounts v2
    const curSnap = state.project.snapshot!;
    curSnap.pointers.previewRev = 2;
    curSnap.pointers.casVersion = 3;
    curSnap.revisions = [
      makeLanRevisionRecord(1, V1_HEX, V1_LABEL),
      makeLanRevisionRecord(2, V2_HEX, V2_LABEL),
    ];
    state.tuning.dirtyKeys.clear();
    creatorDirty = false;
    creatorEntityOverlay = false;
    await previewStage.mountPreviewRevision({
      projectSessionId: curSnap.projectSessionId,
      preview: v2Preview,
      captureFreeze: false,
    });
    return {
      status: "committed",
      projectSessionId: curSnap.projectSessionId,
      revision: 2,
      casVersion: 3,
      artifactDigestHex: V2_HEX,
      artifactDigestLabel: V2_LABEL,
      mountedPreview: v2Preview,
    };
  });

  const context = {
    dom,
    stage,
    state,
    desktop: {
      startPreview,
      startLanPreview,
      stopLanPreview,
      getLanPreviewStatus,
      stopDraftPreview,
      captureStageFrame: vi.fn(async () => ({ dataUrl: TINY_PNG_DATA_URL })),
      cloudGetAuthStatus: cloudAuthSpy,
      cloudBeginBrowserLogin: cloudAuthSpy,
      submitTurn: aiSpy,
    },
    shell: {
      setActiveTab: vi.fn((tab: string) => { state.shell.activeTab = tab; }),
      showToast: vi.fn((msg: string) => { toasts.push(msg); }),
      updateStatusChrome: vi.fn(),
      isAnyWriteRunning: () => writeRunning,
      isSyncPendingSnapshot: () => syncPending,
      isCurrentWorkspaceRevision: () => true,
      writeClipboardText,
    },
    tuning: {
      getDirtyPatch: vi.fn(() => {
        const out: Record<string, number | boolean> = {};
        for (const k of state.tuning.dirtyKeys) out[k] = state.tuning.draftValues[k]!;
        return out;
      }),
      handleSaveTuning,
      renderTuningPanel: vi.fn(),
      syncDraftFromSnapshot: vi.fn(),
    },
    revisions: { renderVersionPopover: vi.fn() },
    stream: { renderStream: vi.fn() },
    projects: {
      renderBlankStageBanner: vi.fn(),
      refreshSnapshot,
      refreshManagedProjects: vi.fn(async () => {}),
      renderProjectsHubGrid: vi.fn(),
      openProjectByPath,
      runBackgroundV1Bootstrap,
    },
    assets: {
      renderAssetsPanel: vi.fn(),
      selectVisualCategory: vi.fn(),
      applyAssetsCategoryFilter: vi.fn(),
      isVisualSlotKind: () => true,
    },
    settings: {
      t: (k: string) => k,
      isAiReady: () => false,
      getEffectiveMediaCapabilities: () => ({ imageAvailable: false }),
      openAiSettingsModal: vi.fn(),
    },
    turns: {
      attachPointEditSample: vi.fn(() => ({ ok: true })),
      setComposerMode: vi.fn(),
      setComposerPromptText: vi.fn(),
      runAiAgentTurn: aiSpy,
    },
    creatorSession: {
      isSupported: () => true,
      subscribe: () => () => {},
      hasDirtyDraft: () => creatorDirty,
      hasEntityOverlayChanges: () => creatorEntityOverlay,
      flushPendingEdits,
      getRecoveryState: () => ({ status: creatorDegraded ? "sync_failed" : "healthy", degraded: creatorDegraded, handoff: null, syncError: null }),
      replayDraftStateToStage: vi.fn(async () => ({ allAcked: true })),
      syncStageProjection: vi.fn(async () => {}),
    },
    exporter: {
      openCloudPublishModal,
      syncCloudPublishModalWithWorkspace,
    },
  };

  const previewStage = createPreviewStage(context as never);
  previewStage.bindEvents();

  return {
    V1_HEX,
    V1_LABEL,
    V2_HEX,
    V2_LABEL,
    previewStage,
    stage,
    state,
    dom,
    extraById,
    navigations,
    v1Preview,
    v2Preview,
    toasts,
    startPreview,
    startLanPreview,
    stopLanPreview,
    getLanPreviewStatus,
    handleSaveTuning,
    openProjectByPath,
    runBackgroundV1Bootstrap,
    openCloudPublishModal,
    syncCloudPublishModalWithWorkspace,
    refreshSnapshot,
    writeClipboardText,
    flushPendingEdits,
    aiSpy,
    cloudAuthSpy,
    makeLanInfo,
    setCreatorDirty: (v: boolean) => { creatorDirty = v; },
    setCreatorEntityOverlay: (v: boolean) => { creatorEntityOverlay = v; },
    setCreatorDegraded: (v: boolean) => { creatorDegraded = v; },
    setSyncPending: (v: boolean) => { syncPending = v; },
    setWriteRunning: (v: boolean) => { writeRunning = v; },
    setHostLanStatus: (v: LanPreviewSessionInfo | null) => { hostLanStatus = v; },
    clickPrimaryAction: async () => {
      ensureById("btn-lan-primary-action").dispatchEvent(new Event("click"));
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe("createPreviewStage draft-safe LAN QR mobile play controller", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalGetComputedStyle = globalThis.getComputedStyle;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.stubGlobal("window", originalWindow);
    vi.stubGlobal("document", originalDocument);
    vi.stubGlobal("getComputedStyle", originalGetComputedStyle);
  });

  it("formats expiry labels, detects expiry, and classifies no-NIC errors accurately", () => {
    const now = Date.parse("2026-12-09T08:00:00.000Z");
    expect(isLanSessionExpired(null, now)).toBe(true);
    expect(isLanSessionExpired({ active: false }, now)).toBe(true);
    expect(isLanSessionExpired({ active: true }, now)).toBe(true);
    expect(isLanSessionExpired({ active: true, expiresAt: "2026-12-09T08:30:00.000Z" }, now)).toBe(false);
    expect(isLanSessionExpired({ active: true, expiresAt: "2026-12-09T07:59:59.000Z" }, now)).toBe(true);
    expect(formatLanExpiryLabel("2026-12-09T08:30:00.000Z", now)).toBe("30 分钟后自动关闭");
    expect(formatLanExpiryLabel("2026-12-09T08:12:00.000Z", now)).toBe("12 分钟后自动关闭");
    expect(formatLanExpiryLabel("2026-12-09T08:00:20.000Z", now)).toBe("不足 1 分钟后自动关闭");
    expect(formatLanExpiryLabel("2026-12-09T07:59:00.000Z", now)).toBe("链接已过期，请重新生成");
    expect(isNoLanAddressError(new Error("LAN preview requires a non-loopback IPv4 network interface"))).toBe(true);
    expect(isNoLanAddressError(new Error("random failure"))).toBe(false);
  });

  it("opens clean sealed v1 QR in 1 click with explicit revision/seed/scene, full digest check, zero AI/Cloud calls, and preserves desktop stage", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      const navCountBefore = h.navigations.length;

      await h.previewStage.openLanPreviewModal();

      expect(h.startLanPreview).toHaveBeenCalledTimes(1);
      expect(h.startLanPreview).toHaveBeenCalledWith({
        projectId: "proj-test",
        projectSessionId: "sess-1",
        revision: 1,
        seed: 42,
        sceneId: "sky-archipelago",
      });
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(true);
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(false);
      expect(h.dom.lanQrImg.src).toContain("data:image/svg+xml");
      expect(h.extraById.get("lan-version-badge")!.textContent).toBe("当前版本 v1");
      expect(h.dom.lanFootStatus.textContent).toContain("分钟后自动关闭");
      expect(h.aiSpy).not.toHaveBeenCalled();
      expect(h.cloudAuthSpy).not.toHaveBeenCalled();
      expect(h.navigations.length).toBe(navCountBefore);

      // Closing via × or 后台保持 keeps server running & desktop stage untouched
      h.dom.btnCloseLanModal.dispatchEvent(new Event("click"));
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(false);
      expect(h.stopLanPreview).not.toHaveBeenCalled();
      expect(h.navigations.length).toBe(navCountBefore);

      // Reopening with matching session/revision/digest/seed/scene & matching getLanPreviewStatus reuses!
      await h.previewStage.openLanPreviewModal();
      expect(h.getLanPreviewStatus).toHaveBeenCalledTimes(1);
      expect(h.startLanPreview).toHaveBeenCalledTimes(1);

      // Stopping revokes URL cleanly without reloading desktop stage
      await h.previewStage.stopLanPreviewSession();
      expect(h.stopLanPreview).toHaveBeenCalledTimes(1);
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(false);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.dom.lanUrlInput.value).toBe("");
      expect(h.navigations.length).toBe(navCountBefore);
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("refuses to reuse LAN session when seed, scene, revision, URL, or expiry mismatches", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).toHaveBeenCalledTimes(1);
      h.previewStage.closeLanPreviewModal();

      // Host returns a different URL -> must NOT reuse
      const differentUrlInfo = h.makeLanInfo({ revision: 1, digestLabel: h.V1_LABEL });
      h.setHostLanStatus(differentUrlInfo);
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).toHaveBeenCalledTimes(2);
      h.previewStage.closeLanPreviewModal();

      // Same revision but different seed mounted on stage -> must NOT reuse
      const altSeedPreview = makePreview({
        ...h.v1Preview,
        seed: 99,
      });
      await h.previewStage.mountPreviewRevision({ preview: altSeedPreview, captureFreeze: false });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).toHaveBeenCalledTimes(3);
      expect(h.startLanPreview).toHaveBeenLastCalledWith(
        expect.objectContaining({ revision: 1, seed: 99, sceneId: "sky-archipelago" }),
      );
      h.previewStage.closeLanPreviewModal();

      // Revision switched to v2 -> must NOT reuse v1
      h.state.project.snapshot!.pointers.previewRev = 2;
      h.state.project.snapshot!.pointers.casVersion = 3;
      h.state.project.snapshot!.revisions = [
        makeLanRevisionRecord(1, h.V1_HEX, h.V1_LABEL),
        makeLanRevisionRecord(2, h.V2_HEX, h.V2_LABEL),
      ];
      await h.previewStage.mountPreviewRevision({ preview: h.v2Preview, captureFreeze: false });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).toHaveBeenCalledTimes(4);
      expect(h.startLanPreview).toHaveBeenLastCalledWith(
        expect.objectContaining({ revision: 2, seed: 42, sceneId: "sky-archipelago" }),
      );
      expect(h.extraById.get("lan-version-badge")!.textContent).toBe("当前版本 v2");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it.each([
    ["project", { projectId: "other-project" }],
    ["project session", { projectSessionId: "other-session" }],
    ["revision", { revision: 2 }],
    ["full artifact digest", { artifactDigestHex: "f".repeat(64) }],
    ["seed", { seed: 99 }],
    ["scene", { sceneId: "other-scene" }],
    ["expiry", { expiresAt: "2000-01-01T00:00:00.000Z" }],
  ])("renews a matching URL when the host %s is stale", async (_field, stale) => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      await h.previewStage.openLanPreviewModal();
      const oldStatus = h.state.stage.lanPreview!;
      h.previewStage.closeLanPreviewModal();
      h.setHostLanStatus({ ...oldStatus, ...stale });

      const reopening = h.previewStage.openLanPreviewModal();
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.dom.lanUrlInput.value).toBe("");
      await reopening;
      expect(h.getLanPreviewStatus).toHaveBeenCalledTimes(1);
      expect(h.startLanPreview).toHaveBeenCalledTimes(2);
      expect(h.dom.lanUrlInput.value).not.toBe(oldStatus.url);
      expect(h.dom.lanQrImg.dataset.qrUrl).toBe(h.dom.lanUrlInput.value);
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("waits for a queued editor change before starting a previously clean Stage share", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      let finishEdit!: () => void;
      h.flushPendingEdits.mockImplementationOnce(() => new Promise<void>((resolve) => { finishEdit = resolve; }));
      const opening = h.previewStage.openLanPreviewModal();
      await vi.waitFor(() => expect(finishEdit).toBeTypeOf("function"));
      expect(h.startLanPreview).not.toHaveBeenCalled();
      h.setCreatorDirty(true);
      finishEdit();
      await opening;
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("保存并生成二维码");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("leaves the QR empty when the ledger cannot be refreshed or points past the active mount", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      h.refreshSnapshot.mockResolvedValueOnce(null);
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrImg.src).toBe("");

      h.refreshSnapshot.mockImplementationOnce(async () => {
        const snap = h.state.project.snapshot!;
        snap.pointers.previewRev = 2;
        snap.pointers.casVersion = 3;
        snap.revisions.push(makeLanRevisionRecord(2, h.V2_HEX, h.V2_LABEL));
        return snap;
      });
      await h.clickPrimaryAction();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.stage.getCurrentPreview()).toBe(h.v1Preview);
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("挂载 v2 并生成二维码");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("stops a superseded start when CAS changes and gives the current Stage an explicit retry", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      let finishStart!: (info: LanPreviewSessionInfo) => void;
      h.startLanPreview.mockImplementationOnce(() => new Promise((resolve) => { finishStart = resolve; }));
      const opening = h.previewStage.openLanPreviewModal();
      await vi.waitFor(() => expect(finishStart).toBeTypeOf("function"));
      h.state.project.snapshot!.pointers.casVersion++;
      finishStart(h.makeLanInfo({ revision: 1, digestLabel: h.V1_LABEL }));
      await opening;
      expect(h.stopLanPreview).toHaveBeenCalledTimes(1);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("核验并生成 v1 二维码");
      await h.clickPrimaryAction();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(false);
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("reports one failure for overlapping failed starts and exposes no QR until retry", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      h.startLanPreview.mockRejectedValueOnce(new Error("LAN preview requires a non-loopback IPv4 network interface"));
      await Promise.all([h.previewStage.openLanPreviewModal(), h.previewStage.openLanPreviewModal()]);
      expect(h.startLanPreview).toHaveBeenCalledTimes(1);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.extraById.get("lan-action-title")!.textContent).toContain("未检测到可用的局域网地址");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("blocks stale v1 QR when live edits are dirty and generates v2 QR only after user clicks 保存并生成二维码", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      // Simulate Point-to-Edit recolor leaving creatorSession dirty
      h.setCreatorDirty(true);
      h.setCreatorEntityOverlay(true);

      await h.previewStage.openLanPreviewModal();

      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.dom.lanUrlInput.value).toBe("");
      expect(h.extraById.get("lan-action-card")!.classList.contains("hidden")).toBe(false);
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("保存并生成二维码");

      // User explicitly clicks 保存并生成二维码
      await h.clickPrimaryAction();

      expect(h.handleSaveTuning).toHaveBeenCalledTimes(1);
      expect(h.startLanPreview).toHaveBeenCalledTimes(1);
      expect(h.startLanPreview).toHaveBeenCalledWith({
        projectId: "proj-test",
        projectSessionId: "sess-1",
        revision: 2,
        seed: 42,
        sceneId: "sky-archipelago",
      });
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(false);
      expect(h.extraById.get("lan-version-badge")!.textContent).toBe("当前版本 v2");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("preserves draft & old playable with empty QR and retry CTA on save gate failure, cancellation, or remaining dirty draft", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      h.state.tuning.dirtyKeys.add("cruiseSpeed");
      h.state.tuning.draftValues.cruiseSpeed = 280;

      // 1) Gate failure
      h.handleSaveTuning.mockResolvedValueOnce({
        status: "failed",
        projectSessionId: "sess-1",
        revision: null,
        casVersion: 2,
        artifactDigestHex: null,
        artifactDigestLabel: null,
        mountedPreview: null,
        reason: "移动端触控断言未通过",
      });
      await h.previewStage.openLanPreviewModal();
      await h.clickPrimaryAction();

      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.state.tuning.dirtyKeys.has("cruiseSpeed")).toBe(true);
      expect(h.stage.getCurrentPreview()?.revision).toBe(1);
      expect(h.extraById.get("lan-action-desc")!.textContent).toContain("移动端触控断言未通过");
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toContain("重试");

      // 2) Verification cancelled
      h.handleSaveTuning.mockResolvedValueOnce({
        status: "cancelled",
        projectSessionId: "sess-1",
        revision: null,
        casVersion: 2,
        artifactDigestHex: null,
        artifactDigestLabel: null,
        mountedPreview: null,
        reason: "本次验证已取消，主舞台未受影响",
      });
      await h.clickPrimaryAction();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.extraById.get("lan-action-title")!.textContent).toContain("已取消");

      // 3) Mid-flight new edit makes draft dirty again right after save commits -> MUST NOT emit stale v2 QR
      h.handleSaveTuning.mockImplementationOnce(async () => {
        const curSnap = h.state.project.snapshot!;
        curSnap.pointers.previewRev = 2;
        curSnap.pointers.casVersion = 3;
        curSnap.revisions = [
          makeLanRevisionRecord(1, h.V1_HEX, h.V1_LABEL),
          makeLanRevisionRecord(2, h.V2_HEX, h.V2_LABEL),
        ];
        await h.previewStage.mountPreviewRevision({ preview: h.v2Preview, captureFreeze: false });
        // New edit arrived before QR generation
        h.setCreatorDirty(true);
        return {
          status: "committed",
          projectSessionId: "sess-1",
          revision: 2,
          casVersion: 3,
          artifactDigestHex: h.V2_HEX,
          artifactDigestLabel: h.V2_LABEL,
          mountedPreview: h.v2Preview,
        };
      });
      await h.clickPrimaryAction();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("保存并生成二维码");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it.each([
    ["a foreign project session", { projectSessionId: "other-session" }],
    ["a missing CAS", { casVersion: null }],
    ["a missing mount receipt", { mountedPreview: null }],
    ["a mismatched artifact digest", { artifactDigestHex: "f".repeat(64) }],
  ])("keeps QR empty when the save receipt has %s", async (_reason, staleReceipt) => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      h.setCreatorDirty(true);
      const save = h.handleSaveTuning.getMockImplementation()!;
      h.handleSaveTuning.mockImplementationOnce(async () => ({ ...await save(), ...staleReceipt }));
      await h.previewStage.openLanPreviewModal();
      await h.clickPrimaryAction();
      expect(h.stage.getCurrentPreview()?.revision).toBe(2);
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.dom.lanUrlInput.value).toBe("");
      expect(h.extraById.get("btn-lan-primary-action")!.disabled).toBe(false);
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("keeps an empty QR when the draft is cleared as the save is being prepared", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      h.setCreatorDirty(true);
      h.handleSaveTuning.mockImplementationOnce(async () => {
        h.setCreatorDirty(false);
        return {
          status: "noop", projectSessionId: "sess-1", revision: 1, casVersion: 2,
          artifactDigestHex: h.V1_HEX, artifactDigestLabel: h.V1_LABEL, mountedPreview: h.v1Preview,
        };
      });
      await h.previewStage.openLanPreviewModal();
      await h.clickPrimaryAction();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("核验并生成 v1 二维码");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("shows actionable non-QR states for digest mismatch, A/B compare, unsealed candidate, preset demo, and sync pending", async () => {
    const h = createLanPreviewHarness();
    try {
      // 1) Ledger vs mount digest mismatch
      await h.previewStage.mountPreviewRevision({
        preview: makePreview({ ...h.v1Preview, artifactDigestHex: "c".repeat(64) }),
        captureFreeze: false,
      });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.extraById.get("lan-action-title")!.textContent).toContain("摘要核验未通过");

      // 2) A/B compare
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      h.stage.setAbState({
        active: true,
        revA: 1,
        revB: 2,
        showing: "A",
        seed: 42,
        sceneId: "sky-archipelago",
        displayedConfigValues: null,
      });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("退出对比并继续");
      h.stage.setAbState(null);

      // 3) Unsealed candidate preview
      await h.previewStage.mountPreviewRevision({
        preview: makePreview({ ...h.v1Preview, isDraft: true, candidateId: CAND_A }),
        captureFreeze: false,
      });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("退出草稿预览");

      // 4) Preset demo (previewRev === null, isPrebuiltSample)
      h.state.project.snapshot!.pointers.previewRev = null;
      await h.previewStage.mountPreviewRevision({
        preview: makePreview({ ...h.v1Preview, revision: null, isPrebuiltSample: true }),
        captureFreeze: false,
      });
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("验收并生成 v1 二维码");

      // 5) Workspace sync pending recovery
      h.state.project.snapshot!.pointers.previewRev = 1;
      h.setSyncPending(true);
      await h.previewStage.openLanPreviewModal();
      expect(h.startLanPreview).not.toHaveBeenCalled();
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("重新打开恢复工作区");
      await h.clickPrimaryAction();
      expect(h.openProjectByPath).toHaveBeenCalledWith("/tmp/proj-test");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("handles double-click dedupe, project switch preemption, mid-flight edit fencing, TTL expiry, no-NIC troubleshooting, and multi-NIC 1:1 QR/Copy sync", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });

      // 1) Double-click deduplication: only 1 startLanPreview call while in flight
      let resolveFirstStart!: (info: LanPreviewSessionInfo) => void;
      h.startLanPreview.mockImplementationOnce(
        () => new Promise<LanPreviewSessionInfo>((resolve) => { resolveFirstStart = resolve; }),
      );
      const click1 = h.previewStage.openLanPreviewModal();
      const click2 = h.previewStage.openLanPreviewModal();
      await vi.waitFor(() => expect(h.startLanPreview).toHaveBeenCalledTimes(1));
      const multiInfo = h.makeLanInfo({
        revision: 1,
        digestLabel: h.V1_LABEL,
        ips: ["192.168.31.10", "10.0.0.25"],
      });
      h.setHostLanStatus(multiInfo);
      resolveFirstStart(multiInfo);
      await Promise.all([click1, click2]);
      expect(h.startLanPreview).toHaveBeenCalledTimes(1);

      // 2) Multi-NIC switching keeps QR SVG and Copy Link matched 1:1
      const url0 = multiInfo.allUrls[0]!;
      const url1 = multiInfo.allUrls[1]!;
      expect(h.dom.lanQrImg.dataset.qrUrl).toBe(url0);
      expect(h.dom.lanUrlInput.value).toBe(url0);
      h.dom.lanUrlSelect.value = url1;
      h.dom.lanUrlSelect.dispatchEvent(new Event("change"));
      expect(h.dom.lanQrImg.dataset.qrUrl).toBe(url1);
      expect(h.dom.lanUrlInput.value).toBe(url1);
      expect(decodeURIComponent(h.dom.lanQrImg.src)).toContain(url1);
      h.dom.btnLanCopyUrl.dispatchEvent(new Event("click"));
      await new Promise((r) => setTimeout(r, 0));
      expect(h.writeClipboardText).toHaveBeenLastCalledWith(url1);

      // 3) Mid-flight project switch: stale start response NEVER overwrites modal and tears down orphan server
      await h.previewStage.stopLanPreviewSession();
      let resolveStaleStart!: (info: LanPreviewSessionInfo) => void;
      h.startLanPreview.mockImplementationOnce(
        () => new Promise<LanPreviewSessionInfo>((resolve) => { resolveStaleStart = resolve; }),
      );
      const stalePromise = h.previewStage.openLanPreviewModal();
      await vi.waitFor(() => expect(resolveStaleStart).toBeTypeOf("function"));
      // Switch project while startLanPreview is in flight
      h.state.project.snapshot = makeSnapshot("sess-2");
      h.previewStage.resetLanPreview();
      resolveStaleStart(h.makeLanInfo({ revision: 1, digestLabel: h.V1_LABEL }));
      await stalePromise;
      await new Promise((r) => setTimeout(r, 0));
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(false);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.state.stage.lanPreview).toBeNull();
      expect(h.stopLanPreview).toHaveBeenCalledTimes(3);

      // 4) Mid-flight live edit while startLanPreview is running discards stale v1 QR
      const backSnap = makeSnapshot("sess-1");
      backSnap.revisions = [makeLanRevisionRecord(1, h.V1_HEX, h.V1_LABEL)];
      h.state.project.snapshot = backSnap;
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      let resolveMidEditStart!: (info: LanPreviewSessionInfo) => void;
      h.startLanPreview.mockImplementationOnce(
        () => new Promise<LanPreviewSessionInfo>((resolve) => { resolveMidEditStart = resolve; }),
      );
      const midEditPromise = h.previewStage.openLanPreviewModal();
      await vi.waitFor(() => expect(resolveMidEditStart).toBeTypeOf("function"));
      h.setCreatorDirty(true);
      resolveMidEditStart(h.makeLanInfo({ revision: 1, digestLabel: h.V1_LABEL }));
      await midEditPromise;
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.dom.lanQrImg.src).toBe("");
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("保存并生成二维码");
      h.setCreatorDirty(false);

      // 5) No usable LAN IPv4 address -> troubleshooting checklist + retry succeeds
      h.startLanPreview.mockRejectedValueOnce(
        new Error("LAN preview requires a non-loopback IPv4 network interface"),
      );
      await h.previewStage.openLanPreviewModal();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
      expect(h.extraById.get("lan-action-title")!.textContent).toContain("未检测到可用的局域网地址");
      expect(h.extraById.get("lan-troubleshoot-list")!.classList.contains("hidden")).toBe(false);
      expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("重新检测并生成二维码");
      await h.clickPrimaryAction();
      expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(false);

      // 6) TTL expiry clears QR and offers regenerate CTA
      await h.previewStage.stopLanPreviewSession();
      vi.useFakeTimers();
      try {
        const shortInfo = h.makeLanInfo({ revision: 1, digestLabel: h.V1_LABEL, ttlMs: 120 });
        h.startLanPreview.mockResolvedValueOnce(shortInfo);
        await h.previewStage.openLanPreviewModal();
        expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(false);
        await vi.advanceTimersByTimeAsync(200);
        expect(h.state.stage.lanPreview).toBeNull();
        expect(h.dom.lanQrCard.classList.contains("hidden")).toBe(true);
        expect(h.dom.lanQrImg.src).toBe("");
        expect(h.extraById.get("lan-action-title")!.textContent).toContain("已过期");
        expect(h.extraById.get("btn-lan-primary-action")!.textContent).toBe("重新生成二维码");
      } finally {
        vi.useRealTimers();
      }
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("hands off verified stage target from LAN QR modal 「生成公网链接」 while keeping LAN server & desktop stage alive and 0 Cloud/AI calls on LAN open", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      await h.previewStage.openLanPreviewModal();

      // Opening LAN QR makes 0 Cloud / 0 AI calls and does not open Cloud Publish
      expect(h.cloudAuthSpy).not.toHaveBeenCalled();
      expect(h.aiSpy).not.toHaveBeenCalled();
      expect(h.openCloudPublishModal).not.toHaveBeenCalled();
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(true);
      expect(h.state.stage.lanPreview?.active).toBe(true);

      // Click secondary CTA 「生成公网链接」 inside LAN QR modal
      h.extraById.get("btn-lan-create-public-link")!.dispatchEvent(new Event("click"));

      // LAN QR modal closes, but LAN server and desktop stage remain running uninterrupted
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(false);
      expect(h.dom.lanPreviewModal.getAttribute("aria-hidden")).toBe("true");
      expect(h.stopLanPreview).not.toHaveBeenCalled();
      expect(h.state.stage.lanPreview?.active).toBe(true);
      expect(h.stage.getCurrentPreview()).toBe(h.v1Preview);

      // Verified stage target context (including casVersion + full 64-hex artifactDigestHex) is handed off
      expect(h.openCloudPublishModal).toHaveBeenCalledTimes(1);
      expect(h.openCloudPublishModal).toHaveBeenCalledWith({
        source: "lan_qr_quick_link",
        handoff: {
          source: "lan_qr_quick_link",
          projectId: "proj-test",
          projectSessionId: "sess-1",
          revision: 1,
          casVersion: 2,
          artifactDigestHex: h.V1_HEX,
          artifactDigestLabel: h.V1_LABEL,
        },
      });
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("refuses a Cloud handoff when the QR card's CAS no longer matches the stage", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });
      await h.previewStage.openLanPreviewModal();
      h.state.project.snapshot!.pointers.casVersion += 1;

      h.extraById.get("btn-lan-create-public-link")!.dispatchEvent(new Event("click"));

      expect(h.openCloudPublishModal).not.toHaveBeenCalled();
      expect(h.dom.lanPreviewModal.classList.contains("open")).toBe(true);
      expect(h.extraById.get("lan-action-title")!.textContent).toContain("舞台状态已更新");
      expect(h.stopLanPreview).not.toHaveBeenCalled();
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });

  it("evaluates shared sealed stage target guard accurately across Creator and Developer modes", async () => {
    const h = createLanPreviewHarness();
    try {
      await h.previewStage.mountPreviewRevision({ preview: h.v1Preview, captureFreeze: false });

      // 1) Clean sealed v1 is ready with lowercase full SHA-256 digest
      const clean = h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: false });
      expect(clean).toEqual({
        kind: "ready",
        target: {
          projectId: "proj-test",
          projectSessionId: "sess-1",
          revision: 1,
          casVersion: 2,
          artifactDigestHex: h.V1_HEX,
          artifactDigestLabel: h.V1_LABEL,
          abSide: null,
          seed: 42,
          sceneId: "sky-archipelago",
        },
      });

      // 2) Dirty tuning draft & dirty entity overlay both block as dirty_draft
      h.state.tuning.dirtyKeys.add("cruiseSpeed");
      expect(h.previewStage.evaluateSealedStageTarget().kind).toBe("dirty_draft");
      h.state.tuning.dirtyKeys.clear();
      h.setCreatorEntityOverlay(true);
      expect(h.previewStage.evaluateSealedStageTarget().kind).toBe("dirty_draft");
      h.setCreatorEntityOverlay(false);

      // 3) Advancing the ledger does not implicitly select the older mounted preview for Cloud.
      h.state.project.snapshot!.revisions = [
        makeLanRevisionRecord(1, h.V1_HEX, h.V1_LABEL),
        makeLanRevisionRecord(2, h.V2_HEX, h.V2_LABEL),
      ];
      h.state.project.snapshot!.pointers.previewRev = 2;
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: false }).kind).toBe(
        "historical_revision",
      );
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: true }).kind).toBe(
        "historical_revision",
      );

      // A deliberate developer selection stays blocked until the selected build is mounted.
      let finishSelection!: (preview: PreviewSessionInfo) => void;
      h.startPreview.mockReturnValueOnce(new Promise((resolve) => { finishSelection = resolve; }));
      const selectHistory = h.previewStage.mountPreviewRevision({ revision: 1, captureFreeze: false });
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: true }).kind).toBe(
        "mount_mismatch",
      );
      finishSelection(h.v1Preview);
      await selectHistory;
      const devHist = h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: true });
      expect(devHist.kind).toBe("ready");
      if (devHist.kind === "ready") {
        expect(devHist.target.revision).toBe(1);
        expect(devHist.target.artifactDigestHex).toBe(h.V1_HEX);
      }

      // 4) A/B compare: blocked in Creator mode, allowed in Developer mode bound to selected ledger digest
      h.stage.setAbState({
        active: true,
        revA: 1,
        revB: 2,
        showing: "B",
        seed: 42,
        sceneId: "sky-archipelago",
        displayedConfigValues: null,
      });
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: false }).kind).toBe(
        "ab_compare",
      );
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: true }).kind).toBe(
        "mount_mismatch",
      );
      await h.previewStage.mountPreviewRevision({ preview: h.v2Preview, captureFreeze: false });
      const devAb = h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: true });
      expect(devAb.kind).toBe("ready");
      if (devAb.kind === "ready") {
        expect(devAb.target.revision).toBe(2);
        expect(devAb.target.abSide).toBe("B");
        expect(devAb.target.artifactDigestHex).toBe(h.V2_HEX);
      }
      h.stage.setAbState(null);

      // 5) Unsealed candidate preview blocks in BOTH Creator and Developer modes
      await h.previewStage.mountPreviewRevision({
        preview: makePreview({ ...h.v2Preview, isDraft: true, candidateId: CAND_A }),
        captureFreeze: false,
      });
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: false }).kind).toBe(
        "unsealed_draft_preview",
      );
      expect(h.previewStage.evaluateSealedStageTarget({ allowDeveloperExplicitRevision: true }).kind).toBe(
        "unsealed_draft_preview",
      );

      // 6) Digest mismatch, sync pending, and v0 blank/preset states block explicitly
      await h.previewStage.mountPreviewRevision({
        preview: makePreview({ ...h.v2Preview, artifactDigestHex: "f".repeat(64) }),
        captureFreeze: false,
      });
      expect(h.previewStage.evaluateSealedStageTarget().kind).toBe("digest_mismatch");

      h.setSyncPending(true);
      expect(h.previewStage.evaluateSealedStageTarget().kind).toBe("sync_pending");
      h.setSyncPending(false);

      h.state.project.snapshot!.pointers.previewRev = null;
      h.state.project.snapshot!.project.skeletonId = "blank";
      expect(h.previewStage.evaluateSealedStageTarget().kind).toBe("blank_project");
      h.state.project.snapshot!.project.skeletonId = "skyward-drift";
      expect(h.previewStage.evaluateSealedStageTarget().kind).toBe("preset_demo");
    } finally {
      h.previewStage.disposeWave3Tools();
    }
  });
});
