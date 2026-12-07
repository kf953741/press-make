import { afterEach, describe, expect, it, vi } from "vitest";
import {
  POINT_EDIT_DRAFT_PREFIX,
  buildVerifiedSelectedObject,
  computeNormalizedPointEditSelection,
  createStagePointEditController,
  formatPointEditSummaryLine,
  isPointEditSampleStale,
  mapNormalizedRectToImageCrop,
  renderPointEditCroppedPng,
  resolveGameContentRect,
  type PointEditCropCanvasLike,
  type StagePointEditAttachmentResult,
} from "./stage-point-edit.js";
import type { PreviewSessionInfo, ProjectedStageObject, StageProjectionSnapshot } from "./types.js";
import { createWorkbenchState } from "./state.js";
import { createTurnController } from "./turns.js";

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

class FakeClassList {
  private readonly set = new Set<string>();
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return force;
  }
}

class FakeElement {
  id = "";
  classList = new FakeClassList();
  style: Record<string, string> = {};
  textContent = "";
  value = "";
  disabled = false;
  width = 0;
  height = 0;
  isConnected = true;
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  focused = 0;
  capturedPointers = new Set<number>();
  rect = { left: 100, top: 60, width: 800, height: 450 };

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    const payload = {
      type,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...ev,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(payload);
    }
  }
  focus(): void {
    this.focused++;
  }
  setSelectionRange(): void {}
  append(): void {}
  appendChild(): void {}
  replaceChildren(): void {}
  setPointerCapture(pointerId: number): void {
    this.capturedPointers.add(pointerId);
  }
  releasePointerCapture(pointerId: number): void {
    this.capturedPointers.delete(pointerId);
  }
  getBoundingClientRect() {
    return {
      left: this.rect.left,
      top: this.rect.top,
      width: this.rect.width,
      height: this.rect.height,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    };
  }
  getContext() {
    return {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    };
  }
}

function makePreview(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    projectSessionId: "sess-alpha",
    baseUrl: "http://127.0.0.1:41234/",
    origin: "http://127.0.0.1:41234",
    revision: 4,
    isPrebuiltSample: false,
    artifactDigestHex: "a1b2c3d4e5f6".padEnd(64, "0"),
    artifactDigestLabel: "a1b2c3d4",
    bridgeNonce: "nonce-1",
    frameAncestorsOrigin: "http://127.0.0.1",
    seed: 42,
    sceneId: "arena-main",
    ...overrides,
  };
}

function makeProjection(overrides: Partial<StageProjectionSnapshot> = {}): StageProjectionSnapshot {
  return {
    sceneId: "arena-main",
    seed: 42,
    phase: "playing",
    tick: 180,
    score: 120,
    ringsPassed: 3,
    totalRings: 10,
    hull: 100,
    maxHull: 100,
    boostCharge: 1,
    selectedObjectId: null,
    viewport: { cssWidth: 1280, cssHeight: 720, dpr: 2 },
    objects: [],
    ...overrides,
  };
}

function makeFakeCropCanvasFactory() {
  const drawCalls: Array<{ sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number }> = [];
  const createCanvas = (width: number, height: number): PointEditCropCanvasLike => {
    const canvas: PointEditCropCanvasLike = {
      width,
      height,
      getContext: () => ({
        clearRect: vi.fn(),
        drawImage: (_img, sx, sy, sw, sh, dx, dy, dw, dh) => {
          drawCalls.push({ sx, sy, sw, sh, dx, dy, dw, dh });
        },
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        stroke: vi.fn(),
        fill: vi.fn(),
        strokeRect: vi.fn(),
        fillRect: vi.fn(),
        strokeStyle: "",
        fillStyle: "",
        lineWidth: 1,
      }),
      toDataURL: () => VALID_PNG_DATA_URL,
    };
    return canvas;
  };
  return { createCanvas, drawCalls };
}

describe("Batch 1A Stage Point-and-Edit ('指哪改哪')", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // RED-TEAM #2: DPR / zoom / letterbox edge clamping
  // =========================================================================
  describe("Red-Team #2: DPR, page zoom, letterbox, and out-of-bounds clamping", () => {
    it("strips iframe borders and letterbox bars and falls back explicitly to iframe coordSpace when unreported", () => {
      // 16:9 game rendered inside an 800x600 container with 2px border => vertical letterbox bars
      const letterboxed = resolveGameContentRect({
        iframeRect: { left: 100, top: 50, width: 804, height: 604 },
        iframeBorder: { left: 2, top: 2, right: 2, bottom: 2 },
        reportedContentRect: { left: 0, top: 75, width: 800, height: 450 },
      });
      expect(letterboxed.coordSpace).toBe("game-content");
      expect(letterboxed.contentRect.width).toBeCloseTo(800, 1);
      expect(letterboxed.contentRect.height).toBeCloseTo(450, 1);
      expect(letterboxed.contentRect.left).toBeCloseTo(102, 1);
      expect(letterboxed.contentRect.top).toBeCloseTo(52 + 75, 1);

      // Legacy game with no projection viewport -> explicit "iframe" fallback
      const legacy = resolveGameContentRect({
        iframeRect: { left: 20, top: 40, width: 644, height: 364 },
        iframeBorder: { left: 2, top: 2, right: 2, bottom: 2 },
        reportedContentRect: null,
      });
      expect(legacy.coordSpace).toBe("iframe");
      expect(legacy.contentRect).toEqual({ left: 22, top: 42, width: 640, height: 360 });
    });

    it("clamps drags extending far outside canvas bounds and inverted drags cleanly to [0, 1] without NaN", () => {
      const contentRect = { left: 100, top: 120, width: 800, height: 450 };

      // Inverted drag starting outside bottom-right and ending outside top-left
      const fullOvershoot = computeNormalizedPointEditSelection({
        startClientX: 1500,
        startClientY: 999,
        endClientX: -250,
        endClientY: -80,
        contentRect,
      });
      expect(fullOvershoot.interactionKind).toBe("region");
      expect(fullOvershoot.normalizedRect).toEqual({ x: 0, y: 0, w: 1, h: 1 });

      // Drag completely outside right edge clamps cleanly with positive non-inverted width inside [0, 1]
      const rightEdge = computeNormalizedPointEditSelection({
        startClientX: 1100,
        startClientY: 200,
        endClientX: 1400,
        endClientY: 350,
        contentRect,
      });
      const r = rightEdge.normalizedRect;
      expect(Number.isFinite(r.x)).toBe(true);
      expect(Number.isFinite(r.y)).toBe(true);
      expect(Number.isFinite(r.w)).toBe(true);
      expect(Number.isFinite(r.h)).toBe(true);
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.w).toBeGreaterThan(0);
      expect(r.h).toBeGreaterThan(0);
      expect(r.x + r.w).toBeLessThanOrEqual(1);
      expect(r.y + r.h).toBeLessThanOrEqual(1);

      // NaN inputs never propagate NaN
      const nanSafe = computeNormalizedPointEditSelection({
        startClientX: Number.NaN,
        startClientY: Number.POSITIVE_INFINITY,
        endClientX: Number.NaN,
        endClientY: -10,
        contentRect,
      });
      expect(Number.isFinite(nanSafe.normalizedRect.x)).toBe(true);
      expect(Number.isFinite(nanSafe.normalizedRect.w)).toBe(true);
      expect(nanSafe.normalizedRect.w).toBeGreaterThan(0);
      expect(nanSafe.normalizedRect.x + nanSafe.normalizedRect.w).toBeLessThanOrEqual(1);
    });

    it("maps DPR=2 + zoom=1.25 + letterbox coordinates into exact pixel crop bounds strictly inside game content", () => {
      // Stage box 800x600 at (100, 50), letterboxed 16:9 game content inside at y=125..575 (800x450)
      // At DPR=2 and zoom=1.25 => effective scale = 2.5 => captured image = 2000x1500
      const captureRect = { left: 100, top: 50, width: 800, height: 600 };
      const contentRect = { left: 100, top: 125, width: 800, height: 450 };
      const imagePx = { width: 2000, height: 1500 };

      const layout = mapNormalizedRectToImageCrop({
        normalizedRect: { x: 0.25, y: 0.2, w: 0.2, h: 0.2 },
        contentRect,
        captureRect,
        imagePx,
      });

      // Content in imagePx spans y = 187.5 .. 1312.5, x = 0 .. 2000
      expect(layout.cropPx.x).toBeGreaterThanOrEqual(0);
      expect(layout.cropPx.y).toBeGreaterThanOrEqual(188);
      expect(layout.cropPx.x + layout.cropPx.width).toBeLessThanOrEqual(2000);
      expect(layout.cropPx.y + layout.cropPx.height).toBeLessThanOrEqual(1312);
      expect(layout.outputPx.width).toBeGreaterThan(0);
      expect(layout.outputPx.height).toBeGreaterThan(0);

      // Cropped PNG renders cleanly with indicator
      const { createCanvas, drawCalls } = makeFakeCropCanvasFactory();
      const png = renderPointEditCroppedPng({
        baseImage: { width: 2000, height: 1500 },
        layout,
        interactionKind: "region",
        createCanvas,
      });
      expect(png).toBe(VALID_PNG_DATA_URL);
      expect(drawCalls).toHaveLength(1);
      expect(drawCalls[0]!.sy).toBeGreaterThanOrEqual(188);
    });
  });

  // =========================================================================
  // RED-TEAM #1: Stale generation / project switch mid-drag
  // =========================================================================
  describe("Red-Team #1: stale mountGeneration & project switch mid-drag discard", () => {
    function buildControllerHarness() {
      const overlay = new FakeElement();
      overlay.classList.add("hidden");
      const frameCanvas = new FakeElement();
      const selectionBox = new FakeElement();
      selectionBox.classList.add("hidden");
      const hintText = new FakeElement();
      const cancelButton = new FakeElement();
      const toggleButton = new FakeElement();
      const stageFrameBox = new FakeElement();
      const stageFrame = new FakeElement();

      let projectSessionId: string | null = "sess-alpha";
      let projectSwitching = false;
      let activeTab = "game";
      let mountGeneration = 10;
      let currentPreview: PreviewSessionInfo | null = makePreview();
      let currentProjection: StageProjectionSnapshot | null = makeProjection({
        viewport: { cssWidth: 800, cssHeight: 450, dpr: 2, contentRect: { x: 0, y: 0, width: 800, height: 450 } },
        objects: [{
          objectId: "hero_mech", assetSlotId: "slot_hero_mech", label: "机甲主角", kind: "player",
          sceneId: "arena-main", screenBounds: { x: 0.45, y: 0.45, w: 0.12, h: 0.16 },
        }],
      });

      const pendingCaptures: Array<(val: string | null) => void> = [];
      const captureStageFrame = vi.fn(({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
        new Promise<{ dataUrl: string | null; boundsCss: { x: number; y: number; width: number; height: number }; pageZoom: number }>((resolve) => {
          pendingCaptures.push((dataUrl) => resolve({ dataUrl, boundsCss: { x, y, width, height }, pageZoom: 1.25 }));
        }),
      );
      let resolvePick: ((val: ProjectedStageObject | null) => void) | null = null;
      const pickBridgeObject = vi.fn(
        () =>
          new Promise<ProjectedStageObject | null>((resolve) => {
            resolvePick = resolve;
          }),
      );
      const onAttachSample = vi.fn((_result: StagePointEditAttachmentResult) => true);
      const showToast = vi.fn();
      const { createCanvas } = makeFakeCropCanvasFactory();

      const controller = createStagePointEditController({
        overlay: overlay as unknown as HTMLElement,
        frameCanvas: frameCanvas as unknown as HTMLCanvasElement,
        selectionBox: selectionBox as unknown as HTMLElement,
        hintText: hintText as unknown as HTMLElement,
        cancelButton: cancelButton as unknown as HTMLButtonElement,
        toggleButton: toggleButton as unknown as HTMLButtonElement,
        stageFrameBox: stageFrameBox as unknown as HTMLElement,
        stageFrame: stageFrame as unknown as HTMLIFrameElement,
        getProjectSessionId: () => projectSessionId,
        isProjectSwitching: () => projectSwitching,
        getActiveTab: () => activeTab,
        getMountGeneration: () => mountGeneration,
        getCurrentPreview: () => currentPreview,
        readBridgeFrame: async () => currentProjection,
        pickBridgeObject,
        captureStageFrame,
        onAttachSample,
        showToast,
        loadImage: async () => ({ width: 1600, height: 900 }),
        createCanvas,
        getDevicePixelRatio: () => 2,
      });
      controller.bindEvents();

      return {
        controller,
        overlay,
        selectionBox,
        toggleButton,
        stageFrame,
        onAttachSample,
        showToast,
        captureStageFrame,
        pickBridgeObject,
        resolveCapture: async (v: string | null) => {
          await vi.waitFor(() => expect(pendingCaptures.length).toBeGreaterThan(0));
          pendingCaptures.shift()!(v);
        },
        resolvePick: (v: ProjectedStageObject | null) => resolvePick?.(v),
        setSession: (id: string | null) => {
          projectSessionId = id;
        },
        setSwitching: (v: boolean) => {
          projectSwitching = v;
        },
        setTab: (t: string) => {
          activeTab = t;
        },
        setMountGeneration: (g: number) => {
          mountGeneration = g;
        },
        setPreview: (p: PreviewSessionInfo | null) => {
          currentPreview = p;
        },
        advanceProjection: () => {
          currentProjection = { ...currentProjection!, tick: currentProjection!.tick + 1 };
        },
      };
    }

    it("discards capture returning after mountGeneration changes without attaching stale pixels", async () => {
      const h = buildControllerHarness();
      const openPromise = h.controller.open();
      expect(h.controller.isActive()).toBe(true);

      // Stage mounts a newer candidate while captureStageFrame is still in flight
      await vi.waitFor(() => expect(h.captureStageFrame).toHaveBeenCalled());
      h.setMountGeneration(11);
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await openPromise).toBe(false);

      expect(h.controller.isActive()).toBe(false);
      expect(h.overlay.classList.contains("hidden")).toBe(true);
      expect(h.onAttachSample).not.toHaveBeenCalled();
      expect(h.showToast).toHaveBeenCalledWith(expect.stringContaining("重新"), 3200);
      h.controller.dispose();
    });

    it("discards selection cleanly if projectSessionId changes mid-drag or during bridge pick", async () => {
      const h = buildControllerHarness();
      const openPromise = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await openPromise).toBe(true);

      // Start drag in sess-alpha
      h.overlay.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 200, clientY: 160 });
      h.overlay.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 203, clientY: 160 });
      h.overlay.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 203, clientY: 160 });
      expect(h.pickBridgeObject).toHaveBeenCalledTimes(1);

      // Switch the active project before the frame-qualified response arrives.
      h.setSession("sess-beta");
      h.setPreview(makePreview({ projectSessionId: "sess-beta" }));
      h.resolvePick({
        objectId: "hero_ship",
        label: "主角飞船",
        kind: "player",
        sceneId: "arena-main",
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(h.onAttachSample).not.toHaveBeenCalled();
      expect(h.controller.isActive()).toBe(false);
      expect(h.showToast).toHaveBeenCalledWith(expect.stringContaining("重新选取"), 3200);
      h.controller.dispose();
    });

    it("keeps a newer selection after an older capture returns and falls back to pixels if the game advances", async () => {
      const h = buildControllerHarness();
      const old = h.controller.open();
      await vi.waitFor(() => expect(h.captureStageFrame).toHaveBeenCalledTimes(1));
      h.controller.cancel();
      const newer = h.controller.open();
      await vi.waitFor(() => expect(h.captureStageFrame).toHaveBeenCalledTimes(2));
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await old).toBe(false);
      expect(h.controller.isActive()).toBe(true);

      h.advanceProjection();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await newer).toBe(true);
      h.overlay.dispatch("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerdown", { pointerId: 2, button: 0, clientX: 300, clientY: 200 });
      h.overlay.dispatch("pointerup", { pointerId: 2, clientX: 300, clientY: 200 });
      expect(h.onAttachSample).not.toHaveBeenCalled();
      h.overlay.dispatch("pointercancel", { pointerId: 1 });
      expect(h.overlay.capturedPointers.size).toBe(0);
      h.overlay.dispatch("pointerdown", { pointerId: 3, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 3, clientX: 500, clientY: 285 });
      expect(h.pickBridgeObject).not.toHaveBeenCalled();
      expect(h.onAttachSample).toHaveBeenCalledTimes(1);
      const { sample, stableObjectRef } = h.onAttachSample.mock.calls[0]![0] as StagePointEditAttachmentResult;
      expect(sample.snapshotTick).toBeUndefined();
      expect(stableObjectRef).toBeUndefined();
      expect(isPointEditSampleStale(sample, { projectSessionId: sample.projectSessionId, currentDigestHex: null }).stale).toBe(true);
      h.controller.dispose();
    });

    it("attaches exact normalized sample, cropped PNG, and verified StableObjectRef on clean point click and supports Esc focus restore", async () => {
      const h = buildControllerHarness();
      const openPromise = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await openPromise).toBe(true);

      // Press Escape cancels cleanly and restores focus to stageFrame
      h.overlay.dispatch("keydown", { key: "Escape" });
      expect(h.controller.isActive()).toBe(false);
      expect(h.stageFrame.focused).toBeGreaterThanOrEqual(1);
      expect(h.onAttachSample).not.toHaveBeenCalled();

      // Re-open and perform single point click (3px jitter < 8px threshold)
      const open2 = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await open2).toBe(true);

      h.overlay.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 502, clientY: 286 });

      h.resolvePick({
        objectId: "hero_mech",
        assetSlotId: "slot_hero_mech",
        label: "机甲主角",
        kind: "player",
        sceneId: "arena-main",
        screenBounds: { x: 0.45, y: 0.45, w: 0.12, h: 0.16 },
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(h.onAttachSample).toHaveBeenCalledTimes(1);
      const attached = (h.onAttachSample.mock.calls[0] as unknown as [StagePointEditAttachmentResult])[0];
      expect(attached.croppedPngDataUrl).toBe(VALID_PNG_DATA_URL);
      expect(attached.sample).toMatchObject({
        projectSessionId: "sess-alpha",
        mountGeneration: 10,
        revision: 4,
        artifactDigestHex: "a1b2c3d4e5f6".padEnd(64, "0"),
        sceneId: "arena-main",
        seed: 42,
        coordSpace: "game-content",
        interactionKind: "point",
        imagePx: { width: 1600, height: 900 },
        selectedObject: {
          stableObjectId: "hero_mech",
          assetSlotId: "slot_hero_mech",
          label: "机甲主角",
        },
      });
      expect(attached.sample.normalizedPoint).toEqual({ x: 0.5, y: 0.5 });
      expect(attached.stableObjectRef).toMatchObject({
        objectId: "hero_mech",
        sceneId: "arena-main",
        label: "机甲主角",
      });

      const summary = formatPointEditSummaryLine(attached.sample);
      expect(summary).toContain(POINT_EDIT_DRAFT_PREFIX);
      expect(summary).toContain("hero_mech");
      const location = JSON.parse(summary.slice(POINT_EDIT_DRAFT_PREFIX.length));
      expect(location).toMatchObject({ assetSlotId: "slot_hero_mech", snapshotTick: 180, viewportCss: { pageZoom: 1.25 } });

      // Stale digest guard detects updated preview or project switch before submit
      expect(
        isPointEditSampleStale(attached.sample, {
          projectSessionId: "sess-alpha",
          currentDigestHex: attached.sample.artifactDigestHex,
        }),
      ).toEqual({ stale: false });

      expect(
        isPointEditSampleStale(attached.sample, {
          projectSessionId: "sess-alpha",
          currentDigestHex: "f".repeat(64),
        }).stale,
      ).toBe(true);

      expect(
        isPointEditSampleStale(attached.sample, {
          projectSessionId: "sess-other",
          currentDigestHex: attached.sample.artifactDigestHex,
        }).stale,
      ).toBe(true);

      // Region drag rejects mismatched scene or non-overlapping dynamic object bounds
      expect(
        buildVerifiedSelectedObject(
          {
            objectId: "moving_enemy",
            label: "移动敌人",
            kind: "enemy",
            sceneId: "arena-main",
            screenBounds: { x: 0.8, y: 0.8, w: 0.1, h: 0.1 },
          },
          "arena-main",
          { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
          "region",
        ),
      ).toBeNull();

      h.controller.dispose();
    });
  });

  it("submits the crop and structured location through the real composer, queue, Plan and Execute retry entry points", async () => {
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", { createElement: () => new FakeElement() });
    const elements = new Map<string, FakeElement>();
    const dom = new Proxy({}, {
      get(_target, key: string) {
        if (!elements.has(key)) elements.set(key, new FakeElement());
        return elements.get(key);
      },
    }) as Record<string, FakeElement>;
    const state = createWorkbenchState();
    let preview = makePreview();
    let digest = preview.artifactDigestHex;
    state.project.snapshot = {
      projectSessionId: preview.projectSessionId,
      project: { projectId: "fixture", skeletonId: "arena" },
      pointers: { previewRev: 4, casVersion: 6 },
      revisions: [{ revision: 4, artifactDigestHex: digest }],
    } as NonNullable<typeof state.project.snapshot>;

    let busy = false;
    const captureStageFreezeUrl = vi.fn();
    const submitPlanTurn = vi.fn(async (_request: Record<string, unknown>) => ({ ok: true }));
    const submitAgentTurn = vi.fn(async (_request: Record<string, unknown>) => ({ workspaceConflict: true }));
    const showToast = vi.fn();
    const controller = createTurnController({
      dom, state,
      desktop: { submitPlanTurn, submitAgentTurn },
      stage: { getCurrentPreview: () => preview, getMountGeneration: () => 10, getAbState: () => null },
      shell: { isAnyWriteRunning: () => busy, isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true, showToast, updateStatusChrome: vi.fn() },
      settings: { t: (key: string) => key, isAiReady: () => true },
      skills: { closeSkillMentionPopover: vi.fn() },
      assets: { renderAssetsPanel: vi.fn() },
      tuning: { renderTuningPanel: vi.fn() },
      preview: { hasUsableStageBox: () => true, captureStageFreezeUrl },
      stream: { expandLiveTimeline: vi.fn(), renderStream: vi.fn(), addNote: vi.fn() },
      liveGrowth: { hasMilestoneCandidate: () => true, beginTurn: vi.fn(), finishTurn: vi.fn() },
    } as unknown as Parameters<typeof createTurnController>[0]);
    const attach = (candidateId?: string) => controller.attachPointEditSample({
      croppedPngDataUrl: VALID_PNG_DATA_URL,
      sample: {
        projectSessionId: preview.projectSessionId, mountGeneration: 10,
        artifactDigestHex: digest, ...(candidateId ? { candidateId } : { revision: 4 }),
        coordSpace: "game-content", interactionKind: "point",
        viewportCss: { width: 800, height: 450, dpr: 2, pageZoom: 1.25 },
        imagePx: { width: 1600, height: 900 }, normalizedRect: { x: 0.2, y: 0.3, w: 0.08, h: 0.08 },
        normalizedPoint: { x: 0.24, y: 0.34 },
      },
      stableObjectRef: { sceneId: "arena-main", objectId: "hero_mech", label: "Hero", kind: "player" },
    });

    try {
      controller.setComposerMode("plan");
      expect(attach()).toEqual({ ok: true });
      expect(dom.composerInput!.focused).toBe(1);
      dom.composerInput!.value = "Change the hero color";
      busy = true;
      await controller.handleComposerSubmit();
      expect(submitPlanTurn).not.toHaveBeenCalled();
      busy = false;
      controller.drainPromptQueueIfIdle();
      await vi.waitFor(() => expect(submitPlanTurn).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(state.turn.isMutatingTurn).toBe(false));

      controller.setComposerMode("execute");
      expect(attach()).toEqual({ ok: true });
      dom.composerInput!.value = "Change the hero color";
      await controller.handleComposerSubmit();
      state.turn.pendingConflictRetry?.retry();
      await vi.waitFor(() => expect(submitAgentTurn).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(state.turn.isMutatingTurn).toBe(false));
      for (const [request] of [...submitPlanTurn.mock.calls, ...submitAgentTurn.mock.calls]) {
        expect(request).toMatchObject({
          prompt: expect.stringMatching(/^\[指哪改哪定位\] .*"x":0\.24/),
          userAttachments: [expect.objectContaining({ dataUrl: VALID_PNG_DATA_URL })],
          selectedObject: { sceneId: "arena-main", objectId: "hero_mech" },
        });
        expect(request).not.toHaveProperty("stageScreenshotDataUrl");
      }
      expect(captureStageFreezeUrl).not.toHaveBeenCalled();
      controller.resetComposerAttachments();

      digest = "b".repeat(64);
      preview = makePreview({ revision: null, candidateId: "unsaved", artifactDigestHex: digest });
      expect(attach("unsaved")).toEqual({ ok: true });
      dom.composerInput!.value = "Keep my requested edit";
      busy = true;
      await controller.handleComposerSubmit();
      busy = false;
      controller.drainPromptQueueIfIdle();
      await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("尚未保存"), 4200));
      expect(submitAgentTurn).toHaveBeenCalledTimes(2);
    } finally {
      controller.disposePromptQueueAndRetry();
    }
  });
});
