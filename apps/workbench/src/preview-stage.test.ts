import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPreviewStage, formatDeferredPreviewFailureMessage } from "./preview-stage.js";
import { SingleStageController } from "./stage-controller.js";
import type { PreviewSessionInfo, ProjectedStageObject, StudioProjectSnapshot } from "./types.js";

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
