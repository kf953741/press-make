import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CreatorSessionSnapshot,
  DispatchEditCommandResponse,
  EditCommand,
  EditPatchValue,
  EditableDocumentView,
  NaturalLanguageEditResolution,
} from "@pressmake/protocol";
import {
  POINT_EDIT_DRAFT_PREFIX,
  buildVerifiedPointEditEntityBinding,
  buildVerifiedSelectedObject,
  computeNormalizedPointEditSelection,
  createStagePointEditController,
  describePointEditAttachmentHint,
  formatPointEditSummaryLine,
  hasDeclaredLivePointEditProps,
  isCrossVerifiedPointEditHit,
  isPointEditSampleStale,
  mapNormalizedRectToImageCrop,
  matchesStablePointEditProjection,
  normalizePointEditPrompt,
  renderPointEditCroppedPng,
  resolveGameContentRect,
  validatePointEditResolutionScope,
  type PointEditCropCanvasLike,
  type StagePointEditAttachmentResult,
  type StagePointEditControllerDeps,
} from "./stage-point-edit.js";
import { CreatorSessionClient } from "./session/creator-session-client.js";
import type { SingleStageController } from "./stage-controller.js";
import type { PressMakeDesktopBridge, PreviewSessionInfo, ProjectedStageObject, StageProjectionSnapshot } from "./types.js";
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

      // Sub-pixel aspect-ratio iframe rounding (e.g., 894x502.875 iframe vs 894x503 inner canvas)
      // stays in game-content coordSpace and clamps strictly inside innerIframeRect.
      const subpixel = resolveGameContentRect({
        iframeRect: { left: 452, top: 162.0625, width: 894, height: 502.875 },
        reportedContentRect: { left: 0, top: 0, width: 894, height: 503 },
      });
      expect(subpixel.coordSpace).toBe("game-content");
      expect(subpixel.contentRect).toEqual({ left: 452, top: 162.0625, width: 894, height: 502.875 });

      const portrait = resolveGameContentRect({
        iframeRect: { left: 20.25, top: 40.5, width: 305.75, height: 542 },
        iframeBorder: { left: 1, top: 1, right: 1, bottom: 1 },
        reportedContentRect: { left: 0, top: 0, width: 304, height: 540 },
      });
      expect(portrait).toEqual({
        coordSpace: "game-content",
        contentRect: { left: 21.25, top: 41.5, width: 303.75, height: 540 },
      });

      const landscape = resolveGameContentRect({
        iframeRect: { left: -20, top: 40.5, width: 780, height: 359.75 },
        reportedContentRect: { left: 70, top: -0.125, width: 640, height: 360 },
      });
      expect(landscape).toEqual({
        coordSpace: "game-content",
        contentRect: { left: 50, top: 40.5, width: 640, height: 359.75 },
      });

      // Genuinely oversized reported content rect (> 1px outside iframe) still falls back to "iframe".
      const oversized = resolveGameContentRect({
        iframeRect: { left: 452, top: 162, width: 894, height: 503 },
        reportedContentRect: { left: 0, top: 0, width: 894, height: 520 },
      });
      expect(oversized.coordSpace).toBe("iframe");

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
    function buildControllerHarness(readBridgeFrameWithHit?: StagePointEditControllerDeps["readBridgeFrameWithHit"]) {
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
      const pendingPicks: Array<(value: ProjectedStageObject | null) => void> = [];
      const pickBridgeObject = vi.fn(
        () =>
          new Promise<ProjectedStageObject | null>((resolve) => {
            pendingPicks.push(resolve);
          }),
      );
      const onAttachSample = vi.fn((_result: StagePointEditAttachmentResult) => true);
      const showToast = vi.fn();
      const readBridgeFrame = vi.fn(async () => currentProjection);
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
        readBridgeFrame,
        ...(readBridgeFrameWithHit ? { readBridgeFrameWithHit } : {}),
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
        hintText,
        selectionBox,
        toggleButton,
        stageFrame,
        onAttachSample,
        showToast,
        captureStageFrame,
        readBridgeFrame,
        pickBridgeObject,
        getProjection: () => currentProjection,
        resolveCapture: async (v: string | null) => {
          await vi.waitFor(() => expect(pendingCaptures.length).toBeGreaterThan(0));
          pendingCaptures.shift()!(v);
        },
        resolvePick: async (v: ProjectedStageObject | null) => {
          await vi.waitFor(() => expect(pendingPicks).not.toHaveLength(0));
          const [completePick, ...otherPicks] = pendingPicks.splice(0);
          completePick!(v);
          for (const completeOtherPick of otherPicks) completeOtherPick(null);
        },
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
          currentProjection = {
            ...currentProjection!,
            tick: currentProjection!.tick + 1,
            objects: currentProjection!.objects.map((object) =>
              object.screenBounds
                ? {
                    ...object,
                    screenBounds: { ...object.screenBounds, x: Number((object.screenBounds.x + 0.04).toFixed(4)) },
                  }
                : object,
            ),
          };
        },
        setProjection: (next: StageProjectionSnapshot | null) => {
          currentProjection = next;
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
      await vi.waitFor(() => expect(h.pickBridgeObject).toHaveBeenCalled());

      // Switch the active project before the frame-qualified response arrives.
      h.setSession("sess-beta");
      h.setPreview(makePreview({ projectSessionId: "sess-beta" }));
      await h.resolvePick({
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

    it("keeps a newer selection after an older capture returns and allows a pixel region if objects move", async () => {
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
      expect(h.hintText.textContent).toBe("截取时画面已变化：拖框可附上位置参考图，点选物体请重新截取 · Esc 取消");
      h.overlay.dispatch("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerdown", { pointerId: 2, button: 0, clientX: 300, clientY: 200 });
      h.overlay.dispatch("pointerup", { pointerId: 2, clientX: 300, clientY: 200 });
      expect(h.onAttachSample).not.toHaveBeenCalled();
      h.overlay.dispatch("pointercancel", { pointerId: 1 });
      expect(h.overlay.capturedPointers.size).toBe(0);
      h.overlay.dispatch("pointerdown", { pointerId: 3, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 3, clientX: 530, clientY: 310 });
      expect(h.pickBridgeObject).not.toHaveBeenCalled();
      expect(h.onAttachSample).toHaveBeenCalledTimes(1);
      const { sample, stableObjectRef } = h.onAttachSample.mock.calls[0]![0] as StagePointEditAttachmentResult;
      expect(sample.snapshotTick).toBeUndefined();
      expect(stableObjectRef).toBeUndefined();
      expect(isPointEditSampleStale(sample, { projectSessionId: sample.projectSessionId, currentDigestHex: null }).stale).toBe(true);
      h.controller.dispose();
    });

    it("rejects point selection when a target moves during capture even if the viewport stays fixed", async () => {
      const h = buildControllerHarness();
      const opening = h.controller.open();
      await vi.waitFor(() => expect(h.captureStageFrame).toHaveBeenCalledTimes(1));
      h.advanceProjection();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await opening).toBe(true);

      h.overlay.dispatch("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 1, clientX: 500, clientY: 285 });
      expect(h.controller.isActive()).toBe(false);
      expect(h.pickBridgeObject).not.toHaveBeenCalled();
      expect(h.onAttachSample).not.toHaveBeenCalled();
      expect(h.showToast).toHaveBeenCalledWith("画面或项目已变化，请重新选取。", 3200);
      h.controller.dispose();
    });

    it("checks another real projection after a missing post-capture frame and rejects a changed viewport", async () => {
      const h = buildControllerHarness();
      const projection = h.getProjection()!;
      h.readBridgeFrame.mockResolvedValueOnce(projection).mockResolvedValueOnce(null);
      const opening = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await opening).toBe(true);
      expect(h.readBridgeFrame).toHaveBeenCalledTimes(3);
      h.controller.cancel();

      h.readBridgeFrame.mockResolvedValueOnce(projection).mockResolvedValueOnce(null).mockResolvedValueOnce({
        ...projection,
        viewport: { ...projection.viewport, contentRect: { x: 0, y: 0, width: 799, height: 450 } },
      });
      const openingChangedViewport = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await openingChangedViewport).toBe(false);
      expect(h.onAttachSample).not.toHaveBeenCalled();
      h.controller.dispose();
    });

    it("recovers an unanswered point hit using a fresh frame without sending legacy tick probes", async () => {
      const readHit = vi.fn<NonNullable<StagePointEditControllerDeps["readBridgeFrameWithHit"]>>();
      const h = buildControllerHarness(readHit);
      const projected = h.getProjection()!;
      readHit.mockResolvedValueOnce(null).mockResolvedValueOnce({ frame: projected, hit: projected.objects[0]! });
      const opening = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await opening).toBe(true);

      h.overlay.dispatch("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 1, clientX: 500, clientY: 285 });
      await vi.waitFor(() => expect(h.onAttachSample).toHaveBeenCalledTimes(1));
      expect(readHit.mock.calls).toEqual([[0.5, 0.5], [0.5, 0.5]]);
      expect(h.pickBridgeObject).not.toHaveBeenCalled();
      expect(h.onAttachSample.mock.calls[0]![0].verifiedEntityBinding?.entityId).toBe("hero_mech");
      h.controller.dispose();
    });

    it("binds verified entity across monotonic live ticks when layout stays static, and rejects bounds/scene/seed/phase/revision/tick-regression drift", async () => {
      const base = makeProjection({
        appliedRevision: 2,
        viewport: { cssWidth: 800, cssHeight: 450, dpr: 2, contentRect: { x: 0, y: 0, width: 800, height: 450 } },
        objects: [{
          objectId: "gear-a", label: "主动黄铜轮 A", kind: "prop", sceneId: "arena-main",
          screenBounds: { x: 0.45, y: 0.45, w: 0.12, h: 0.16 },
        }],
      });
      expect(matchesStablePointEditProjection({ ...base, tick: 185 }, base)).toBe(true);
      expect(matchesStablePointEditProjection({ ...base, tick: 179 }, base)).toBe(false);
      expect(matchesStablePointEditProjection({ ...base, tick: 185, sceneId: "other" }, base)).toBe(false);
      expect(matchesStablePointEditProjection({ ...base, tick: 185, seed: 99 }, base)).toBe(false);
      expect(matchesStablePointEditProjection({ ...base, tick: 185, phase: "menu" }, base)).toBe(false);
      expect(matchesStablePointEditProjection({ ...base, tick: 185, appliedRevision: 3 }, base)).toBe(false);
      expect(matchesStablePointEditProjection({ ...base, tick: 185, objects: [] }, base)).toBe(false);
      const withoutContentRect = { ...base, tick: 185, viewport: { cssWidth: 800, cssHeight: 450, dpr: 2 } };
      expect(matchesStablePointEditProjection(withoutContentRect, base)).toBe(false);
      expect(matchesStablePointEditProjection(withoutContentRect, base, { broadcast: true })).toBe(true);
      expect(matchesStablePointEditProjection({
        ...base,
        tick: 185,
        objects: [{ ...base.objects[0]!, screenBounds: { x: 0.46, y: 0.45, w: 0.12, h: 0.16 } }],
      }, base)).toBe(false);

      // End-to-end controller check: simTick advances during capture (180 -> 183) and again before click (183 -> 196).
      const h = buildControllerHarness();
      h.setProjection(base);
      const livePick = (async (...args: unknown[]) => {
        const frame = args[2] as { tick: number } | undefined;
        // Two simulation steps run before the renderer services the first pick.
        if (h.getProjection()?.tick === 196) h.setProjection({ ...base, tick: 198 });
        return frame?.tick === h.getProjection()?.tick ? h.getProjection()!.objects[0]! : null;
      }) as () => Promise<ProjectedStageObject | null>;
      h.pickBridgeObject.mockImplementation(livePick);

      const opening = h.controller.open();
      await vi.waitFor(() => expect(h.captureStageFrame).toHaveBeenCalledTimes(1));
      h.setProjection({ ...base, tick: 183 });
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await opening).toBe(true);

      // Live game continues ticking to 196 before the user clicks on the static gear.
      h.setProjection({ ...base, tick: 196 });
      h.overlay.dispatch("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 1, clientX: 500, clientY: 285 });
      await vi.waitFor(() => expect(h.onAttachSample).toHaveBeenCalledTimes(1));

      const bound = h.onAttachSample.mock.calls[0]![0] as StagePointEditAttachmentResult;
      expect(bound.sample.snapshotTick).toBe(198);
      expect(bound.stableObjectRef?.objectId).toBe("gear-a");
      expect(bound.verifiedEntityBinding).toMatchObject({
        entityId: "gear-a",
        tick: 198,
        appliedRevision: 2,
      });

      // Known drift cancels the point selection before any attachment reaches the composer.
      for (const drift of [
        { ...base, tick: 0 },
        { ...base, tick: 210, sceneId: "other" },
        { ...base, tick: 210, seed: 99 },
        { ...base, tick: 210, phase: "menu" },
        { ...base, tick: 210, appliedRevision: 3 },
        { ...base, tick: 210, objects: [] },
        // Even within the same tick, moving bounds can still cover the clicked point.
        { ...base, tick: 200, objects: [{ ...base.objects[0]!, screenBounds: { x: 0.46, y: 0.45, w: 0.12, h: 0.16 } }] },
      ]) {
        h.onAttachSample.mockClear();
        h.setProjection({ ...base, tick: 200 });
        const reopen = h.controller.open();
        await h.resolveCapture(VALID_PNG_DATA_URL);
        expect(await reopen).toBe(true);
        h.setProjection(drift);
        h.overlay.dispatch("pointerdown", { pointerId: 2, button: 0, clientX: 500, clientY: 285 });
        h.overlay.dispatch("pointerup", { pointerId: 2, clientX: 500, clientY: 285 });
        await vi.waitFor(() => expect(h.controller.isActive()).toBe(false));
        expect(h.onAttachSample).not.toHaveBeenCalled();
        expect(h.showToast).toHaveBeenLastCalledWith(expect.stringContaining("重新选取"), 3200);
      }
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

      await h.resolvePick({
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
      expect(attached.verifiedEntityBinding).toMatchObject({
        entityId: "hero_mech",
        projectSessionId: "sess-alpha",
        revision: 4,
        isPrebuiltSample: false,
        isDraft: false,
        artifactDigestHex: "a1b2c3d4e5f6".padEnd(64, "0"),
        mountGeneration: 10,
        coordSpace: "game-content",
        normalizedPoint: { x: 0.5, y: 0.5 },
        sceneId: "arena-main",
        seed: 42,
        tick: 180,
        phase: "playing",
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

    it("stores verifiedEntityBinding ONLY on cross-verified single-point hits; marquee, empty-space, and mismatched picks stay pixels-only", async () => {
      const h = buildControllerHarness();

      // 1. Marquee box drag => NO pickBridgeObject call, NO verifiedEntityBinding, keeps cropped PNG
      const open1 = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await open1).toBe(true);
      h.overlay.dispatch("pointerdown", { pointerId: 1, button: 0, clientX: 460, clientY: 250 });
      h.overlay.dispatch("pointermove", { pointerId: 1, clientX: 560, clientY: 330 });
      h.overlay.dispatch("pointerup", { pointerId: 1, clientX: 560, clientY: 330 });
      await new Promise((r) => setTimeout(r, 10));
      expect(h.pickBridgeObject).not.toHaveBeenCalled();
      expect(h.onAttachSample).toHaveBeenCalledTimes(1);
      const marquee = h.onAttachSample.mock.calls[0]![0] as StagePointEditAttachmentResult;
      expect(marquee.sample.interactionKind).toBe("region");
      expect(marquee.croppedPngDataUrl).toBe(VALID_PNG_DATA_URL);
      expect(marquee.stableObjectRef).toBeUndefined();
      expect(marquee.verifiedEntityBinding).toBeUndefined();

      // 2. Empty-space single click => pick returns null => NO verifiedEntityBinding, keeps cropped PNG
      const open2 = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await open2).toBe(true);
      h.overlay.dispatch("pointerdown", { pointerId: 2, button: 0, clientX: 180, clientY: 120 });
      h.overlay.dispatch("pointerup", { pointerId: 2, clientX: 180, clientY: 120 });
      await h.resolvePick(null);
      await new Promise((r) => setTimeout(r, 10));
      expect(h.onAttachSample).toHaveBeenCalledTimes(2);
      const empty = h.onAttachSample.mock.calls[1]![0] as StagePointEditAttachmentResult;
      expect(empty.sample.interactionKind).toBe("point");
      expect(empty.croppedPngDataUrl).toBe(VALID_PNG_DATA_URL);
      expect(empty.verifiedEntityBinding).toBeUndefined();

      // 3. Pick returning an entity ID not in frozen projection (or mismatched kind/label/bounds) => rejected!
      const open3 = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await open3).toBe(true);
      h.overlay.dispatch("pointerdown", { pointerId: 3, button: 0, clientX: 500, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 3, clientX: 500, clientY: 285 });
      await h.resolvePick({
        objectId: "hero_mech",
        assetSlotId: "slot_hero_mech",
        label: "Tampered Label",
        kind: "player",
        sceneId: "arena-main",
        screenBounds: { x: 0.45, y: 0.45, w: 0.12, h: 0.16 },
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(h.onAttachSample).toHaveBeenCalledTimes(3);
      const tampered = h.onAttachSample.mock.calls[2]![0] as StagePointEditAttachmentResult;
      expect(tampered.croppedPngDataUrl).toBe(VALID_PNG_DATA_URL);
      expect(tampered.stableObjectRef).toBeUndefined();
      expect(tampered.verifiedEntityBinding).toBeUndefined();

      // The SDK can return a touch-padded hit just outside an object's bounds.
      const open4 = h.controller.open();
      await h.resolveCapture(VALID_PNG_DATA_URL);
      expect(await open4).toBe(true);
      h.overlay.dispatch("pointerdown", { pointerId: 4, button: 0, clientX: 454, clientY: 285 });
      h.overlay.dispatch("pointerup", { pointerId: 4, button: 0, clientX: 454, clientY: 285 });
      await h.resolvePick(h.getProjection()!.objects[0]!);
      await vi.waitFor(() => expect(h.onAttachSample).toHaveBeenCalledTimes(4));
      const padded = h.onAttachSample.mock.calls[3]![0] as StagePointEditAttachmentResult;
      expect(padded.sample.interactionKind).toBe("point");
      expect(padded.verifiedEntityBinding).toBeUndefined();
      expect(padded.croppedPngDataUrl).toBe(VALID_PNG_DATA_URL);

      const box = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
      const point = { x: 0.5, y: 0.5 };
      expect(
        isCrossVerifiedPointEditHit(
          { objectId: "a", label: "A", kind: "prop", sceneId: "s1", screenBounds: box },
          { objectId: "a", label: "A", kind: "prop", sceneId: "s1", screenBounds: box },
          "s1",
          point,
        ),
      ).toBe(true);
      expect(
        isCrossVerifiedPointEditHit(
          { objectId: "a", label: "A", kind: "prop", sceneId: "s2" },
          { objectId: "a", label: "A", kind: "prop", sceneId: "s1" },
          "s1",
          point,
        ),
      ).toBe(false);
      expect(
        buildVerifiedPointEditEntityBinding({
          hit: null,
          stableObjectRef: { sceneId: "arena-main", objectId: "hero_mech", kind: "player", label: "机甲主角" },
          projectSessionId: "sess-alpha",
          preview: makePreview(),
          mountGeneration: 10,
          coordSpace: "iframe",
          normalizedPoint: { x: 0.5, y: 0.5 },
          projection: makeProjection({ appliedRevision: 2 }),
        }),
      ).toBeNull();

      h.controller.dispose();
    });
  });

  // =========================================================================
  // Round 3 Lane B: Point-to-Edit Normalizer, Scope Guard & Local Fast Path
  // =========================================================================
  describe("Round 3 Lane B: Second-Sentence Point-to-Edit Local Fast Path", () => {
    function makeTwoGearDoc(docRev = 0): EditableDocumentView {
      return {
        schemaVersion: 1,
        projectId: "proj-clockwork",
        engineId: "three-3d",
        skeletonId: "clockwork-puzzle-pilot",
        documentRevision: docRev,
        specs: [
          {
            key: "topSpeed",
            label: "最高车速",
            type: "number",
            min: 10,
            max: 60,
            step: 1,
            defaultValue: 30,
            category: "feel",
          },
        ],
        values: { topSpeed: 30 },
        cameraEntityId: "main-camera",
        assetSlots: [],
        entities: [
          {
            entityId: "gear-a",
            sceneId: "clockwork-main",
            label: "齿轮A",
            kind: "mechanism",
            tuningKeys: [],
            assetSlotId: null,
            aliases: ["主齿轮", "齿轮"],
            editableProps: [
              { key: "color", label: "颜色", group: "material", type: "color", defaultValue: "#d4a24c", applyPolicy: "live" },
              { key: "roughness", label: "粗糙度", group: "material", type: "number", min: 0, max: 1, step: 0.05, defaultValue: 0.4, applyPolicy: "live" },
              { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.5, max: 2.0, step: 0.1, defaultValue: 1, applyPolicy: "live" },
              { key: "posX", label: "横坐标", group: "transform", type: "number", min: -10, max: 10, step: 0.5, defaultValue: -2, applyPolicy: "live" },
              { key: "toothCount", label: "齿数", group: "prop", type: "number", min: 6, max: 24, step: 2, defaultValue: 12, applyPolicy: "next_restart", aliases: ["齿轮齿数"] },
            ],
            props: { color: "#d4a24c", roughness: 0.4, scale: 1, posX: -2, toothCount: 12 },
          },
          {
            entityId: "gear-b",
            sceneId: "clockwork-main",
            label: "齿轮B",
            kind: "mechanism",
            tuningKeys: [],
            assetSlotId: null,
            aliases: ["从动齿轮", "齿轮"],
            editableProps: [
              { key: "color", label: "颜色", group: "material", type: "color", defaultValue: "#94a3b8", applyPolicy: "live" },
              { key: "roughness", label: "粗糙度", group: "material", type: "number", min: 0, max: 1, step: 0.05, defaultValue: 0.4, applyPolicy: "live" },
              { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.5, max: 2.0, step: 0.1, defaultValue: 1, applyPolicy: "live" },
            ],
            props: { color: "#94a3b8", roughness: 0.4, scale: 1 },
          },
          {
            entityId: "main-camera",
            sceneId: "clockwork-main",
            label: "主镜头",
            kind: "camera",
            tuningKeys: [],
            assetSlotId: null,
            aliases: ["镜头", "相机"],
            editableProps: [
              { key: "zoom", label: "镜头缩放", group: "camera", type: "number", min: 0.7, max: 1.8, step: 0.05, defaultValue: 1.0, applyPolicy: "live" },
              { key: "fov", label: "视野角", group: "camera", type: "number", min: 35, max: 80, step: 1, defaultValue: 50, applyPolicy: "live" },
            ],
            props: { zoom: 1.0, fov: 50 },
          },
        ],
      };
    }

    it("normalizes bounded Chinese/English pronouns and rejects compound, negated, ambiguous, camera-follow, and cross-entity prompts", () => {
      const doc = makeTwoGearDoc(0);
      const gearA = doc.entities[0]!;
      const cam = doc.entities[2]!;

      expect(normalizePointEditPrompt({ text: "把这个改成红色", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "entity",
        normalizedText: "改成红色",
        targetEntityId: "gear-a",
      });
      expect(normalizePointEditPrompt({ text: "让这个变大一点", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "entity",
        normalizedText: "放大一点",
        targetEntityId: "gear-a",
      });
      expect(normalizePointEditPrompt({ text: "把这个尺寸调到 1.5", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "entity",
        normalizedText: "scale 调到 1.5",
        targetEntityId: "gear-a",
      });
      expect(normalizePointEditPrompt({ text: "make this emerald", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "entity",
        normalizedText: "make emerald",
        targetEntityId: "gear-a",
      });
      expect(normalizePointEditPrompt({ text: "set this scale to 1.4", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "entity",
        normalizedText: "set scale to 1.4",
        targetEntityId: "gear-a",
      });
      expect(normalizePointEditPrompt({ text: "镜头拉近一点", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "camera",
        normalizedText: "镜头拉近一点",
        targetEntityId: "main-camera",
      });
      expect(normalizePointEditPrompt({ text: "zoom the camera closer", pointedEntity: gearA, entities: doc.entities, cameraEntity: cam })).toEqual({
        eligible: true,
        intent: "camera",
        normalizedText: "move the camera closer",
        targetEntityId: "main-camera",
      });

      // Strictly rejected -> fallback to coding Agent
      for (const bad of [
        "镜头改为跟随这块",
        "把这个改成红色，并且点击后加10分",
        "make this red and add a particle trail",
        "make this bigger smaller",
        "make this red. Make it bigger",
        "把这个改成红色放大",
        "镜头拉近把它缩小",
        "把镜头距离调到 1.3",
        "make this red add a scoring rule",
        "不要把这个改成红色",
        "don't make this red",
        "把旁边那个改成蓝色",
        "把齿轮B改成蓝色",
        "把它们都改成蓝色",
        "撤销",
        "undo",
      ]) {
        expect(
          normalizePointEditPrompt({ text: bad, pointedEntity: gearA, entities: doc.entities, cameraEntity: cam }).eligible,
          bad,
        ).toBe(false);
      }

      // Scope validation enforces single live declared attribute in BOTH doc & stage and strict entityId match
      const stageProjection = makeProjection({
        sceneId: "clockwork-main",
        appliedRevision: 0,
        objects: doc.entities.map((e) => ({
          objectId: e.entityId,
          sceneId: e.sceneId,
          label: e.label,
          kind: e.kind,
          editableProps: e.editableProps,
          props: e.props,
        })),
      });
      const makeCmdRes = (target: EditCommand["target"], patch: EditCommand["patch"], applyPolicy: "live" | "next_restart" = "live"): NaturalLanguageEditResolution => ({
        kind: "edit_command",
        command: {
          operationId: "op-scope",
          projectSessionEpoch: 3,
          expectedDocumentRevision: 0,
          target,
          patch,
          applyPolicy,
          source: "chat",
        },
        summary: "test",
        matchedField: "test",
        confidence: "exact",
        usedRemoteModel: false,
      });

      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "camera", entityId: "main-camera", cameraId: "another-camera" }, { zoom: 1.2 }),
          intent: "camera",
          expectedEntityId: "main-camera",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(false);
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "material", entityId: "gear-a" }, { color: "#ef4444" }),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(true);
      // Reject wrong entityId (never default to another entity!)
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "material", entityId: "gear-b" }, { color: "#ef4444" }),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(false);
      // Reject next_restart field
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "entity_prop", entityId: "gear-a" }, { toothCount: 18 }, "next_restart"),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(false);
      // Reject non-scale transform (posX)
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "transform", entityId: "gear-a" }, { posX: 1 }),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(false);
      // Reject global param
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "param", key: "topSpeed" }, { topSpeed: 40 }),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(false);
      // Reject multi-key patch
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "material", entityId: "gear-a" }, { color: "#ef4444", roughness: 0.2 }),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection,
        }).ok,
      ).toBe(false);
      // Reject field declared live in doc ONLY (missing in stage projection)
      const stageMissingColor: StageProjectionSnapshot = {
        ...stageProjection,
        objects: stageProjection.objects.map((o) =>
          o.objectId === "gear-a" ? { ...o, editableProps: (o.editableProps ?? []).filter((p) => p.key !== "color") } : o,
        ),
      };
      expect(
        validatePointEditResolutionScope({
          resolution: makeCmdRes({ kind: "material", entityId: "gear-a" }, { color: "#ef4444" }),
          intent: "entity",
          expectedEntityId: "gear-a",
          documentView: doc,
          stageProjection: stageMissingColor,
        }).ok,
      ).toBe(false);
    });

    it("executes point-to-edit locally across two gears, camera zoom, zero-key, concurrent submits, fallbacks, stale guards, ACK faults, and undo/redo", async () => {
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
      const digest = "a1b2c3d4e5f6".padEnd(64, "0");
      let preview = makePreview({
        projectSessionId: "sess-clockwork",
        revision: 1,
        isPrebuiltSample: false,
        artifactDigestHex: digest,
        sceneId: "clockwork-main",
        seed: 42,
      });
      state.project.snapshot = {
        projectSessionId: "sess-clockwork",
        project: { projectId: "proj-clockwork", name: "Clockwork", engineId: "three-3d", skeletonId: "clockwork-puzzle-pilot" },
        pointers: { previewRev: 1, casVersion: 1 },
        revisions: [{ revision: 1, artifactDigestHex: digest }],
      } as NonNullable<typeof state.project.snapshot>;

      let mountGeneration = 10;
      let aiReady = false; // Zero-key by default!
      let canEdit = true;
      let degraded = false;
      let bridgeMode: "connected" | "disconnected" = "connected";
      let abActive = false;
      let doc = makeTwoGearDoc(0);
      let sessionEpoch = 3;
      let stageAppliedRev = 0;
      let stageSceneId = "clockwork-main";
      let stageSeed = 42;
      let stagePhase = "playing";
      let stageTick = 180;
      let gearPositions: Record<string, { x: number; y: number; w: number; h: number }> = {
        "gear-a": { x: 0.2, y: 0.4, w: 0.16, h: 0.2 },
        "gear-b": { x: 0.65, y: 0.4, w: 0.16, h: 0.2 },
      };
      let deletedFromStage = new Set<string>();
      let ackFault: "none" | "missing" | "forged" | "no_op_setter" | "host_mismatch" | "remount_during_ack" | "remount_during_write" | "stage_patch_throws" = "none";
      let resolveDelayMs = 0;
      let onResolveHook: (() => void) | null = null;
      let onFrameHook: (() => void) | null = null;
      const undoStack: Array<{ target: EditCommand["target"]; prev: Record<string, string | number | boolean | null>; next: Record<string, string | number | boolean | null> }> = [];
      const redoStack: typeof undoStack = [];
      const projectionListeners = new Set<(snap: StageProjectionSnapshot) => void>();
      let observedProjection: StageProjectionSnapshot | null = null;

      const buildStageObjects = (): ProjectedStageObject[] =>
        doc.entities
          .filter((e) => !deletedFromStage.has(e.entityId))
          .map((e) => ({
            objectId: e.entityId,
            sceneId: stageSceneId,
            label: e.label,
            kind: e.kind,
            ...(gearPositions[e.entityId] ? { screenBounds: gearPositions[e.entityId] } : {}),
            editableProps: e.editableProps,
            props: { ...stageStateProps[e.entityId] },
          }));

      const buildFrame = (): StageProjectionSnapshot => ({
        sceneId: stageSceneId,
        seed: stageSeed,
        phase: stagePhase,
        tick: stageTick,
        score: 0,
        ringsPassed: 0,
        totalRings: 0,
        hull: 100,
        maxHull: 100,
        boostCharge: 1,
        selectedObjectId: null,
        appliedRevision: stageAppliedRev,
        viewport: { cssWidth: 800, cssHeight: 450, dpr: 2, contentRect: { x: 0, y: 0, width: 800, height: 450 } },
        objects: buildStageObjects(),
      });

      const makeSessionSnap = (): CreatorSessionSnapshot => ({
        projectId: "proj-clockwork",
        projectSessionId: "sess-clockwork",
        projectSessionEpoch: sessionEpoch,
        documentRevision: doc.documentRevision,
        activeRuntimeRevision: stageAppliedRev,
        lastStageAckRevision: stageAppliedRev,
        dirty: undoStack.length > 0,
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        undoCount: undoStack.length,
        redoCount: redoStack.length,
        lastCheckpointId: null,
        documentView: structuredClone(doc),
        ...(degraded ? {
          postCommitHandoff: {
            status: "reopen_failed",
            reason: "Creator session recovery failed",
            recordedAt: "2026-12-09T00:00:00.000Z",
            replayedParamKeys: [],
            replayedStepCount: 0,
            conflicts: [],
          },
        } : {}),
      });

      const stageStateProps: Record<string, Record<string, EditPatchValue>> = {
        "gear-a": { ...doc.entities[0]!.props },
        "gear-b": { ...doc.entities[1]!.props },
        "main-camera": { ...doc.entities[2]!.props },
      };

      const dispatchEditCommand = vi.fn(async ({ command }: { command: EditCommand }): Promise<DispatchEditCommandResponse> => {
        if (command.projectSessionEpoch !== sessionEpoch) {
          return {
            result: {
              status: "rejected",
              operationId: command.operationId,
              rejectionCode: "STALE_EPOCH",
              reason: "STALE_EPOCH",
              impactScope: "object_prop",
              documentRevision: doc.documentRevision,
              requiresBuild: false,
              applyPolicy: command.applyPolicy,
            },
            snapshot: makeSessionSnap(),
          };
        }
        if (command.expectedDocumentRevision !== doc.documentRevision) {
          return {
            result: {
              status: "rejected",
              operationId: command.operationId,
              rejectionCode: "REVISION_CONFLICT",
              reason: "REVISION_CONFLICT",
              impactScope: "object_prop",
              documentRevision: doc.documentRevision,
              requiresBuild: false,
              applyPolicy: command.applyPolicy,
            },
            snapshot: makeSessionSnap(),
          };
        }
        const entityId = "entityId" in command.target ? command.target.entityId : undefined;
        const ent = doc.entities.find((e) => e.entityId === entityId);
        if (!ent) {
          return {
            result: {
              status: "rejected",
              operationId: command.operationId,
              rejectionCode: "UNDECLARED_TARGET",
              reason: "Entity not found",
              impactScope: "object_prop",
              documentRevision: doc.documentRevision,
              requiresBuild: false,
              applyPolicy: command.applyPolicy,
            },
            snapshot: makeSessionSnap(),
          };
        }
        const prev: Record<string, string | number | boolean | null> = {};
        for (const key of Object.keys(command.patch)) {
          prev[key] = ent.props[key] ?? null;
        }
        ent.props = { ...ent.props, ...command.patch };
        doc = { ...doc, documentRevision: doc.documentRevision + 1 };
        undoStack.push({ target: command.target, prev, next: { ...command.patch } });
        redoStack.length = 0;
        if (ackFault === "remount_during_write") mountGeneration += 1;
        return {
          result: {
            status: "accepted",
            operationId: command.operationId,
            normalizedPatch: command.patch,
            impactScope: "object_prop",
            documentRevision: doc.documentRevision,
            requiresBuild: false,
            applyPolicy: command.applyPolicy,
          },
          snapshot: makeSessionSnap(),
        };
      });

      const resolveDeclaredNaturalLanguageEdit = vi.fn(
        async ({ text, selectedEntityId }: { text: string; selectedEntityId?: string | null }): Promise<NaturalLanguageEditResolution> => {
          if (resolveDelayMs > 0) await new Promise((r) => setTimeout(r, resolveDelayMs));
          onResolveHook?.();
          const t = text.trim();
          const colorMap: Array<[RegExp, string]> = [
            [/红色|\bred\b/i, "#ef4444"],
            [/天蓝色|\bsky\s*blue\b/i, "#38bdf8"],
            [/蓝色|\bblue\b/i, "#3b82f6"],
            [/翠绿色|\bemerald\b|\bgreen\b/i, "#22c55e"],
            [/#([0-9a-f]{6})/i, ""],
          ];
          if (/镜头|camera/i.test(t)) {
            const cam = doc.entities.find((e) => e.entityId === "main-camera")!;
            const num = /(?:to|调到)\s*([0-9.]+)/i.exec(t);
            if (/fov/i.test(t) && num) {
              return {
                kind: "edit_command",
                command: {
                  operationId: `nl-cam-fov-${doc.documentRevision}`,
                  projectSessionEpoch: sessionEpoch,
                  expectedDocumentRevision: doc.documentRevision,
                  target: { kind: "camera", entityId: cam.entityId },
                  patch: { fov: Number(num[1]) },
                  applyPolicy: "live",
                  source: "chat",
                },
                summary: `已将主镜头视野角调整为 ${num[1]}`,
                matchedField: "main-camera.fov",
                confidence: "exact",
                usedRemoteModel: false,
              };
            }
            const nextZoom = num ? Number(num[1]) : Number((Number(cam.props.zoom ?? 1) + 0.1).toFixed(2));
            return {
              kind: "edit_command",
              command: {
                operationId: `nl-cam-zoom-${doc.documentRevision}`,
                projectSessionEpoch: sessionEpoch,
                expectedDocumentRevision: doc.documentRevision,
                target: { kind: "camera", entityId: cam.entityId },
                patch: { zoom: nextZoom },
                applyPolicy: "live",
                source: "chat",
              },
              summary: `已将主镜头缩放调整为 ${nextZoom}`,
              matchedField: "main-camera.zoom",
              confidence: num ? "exact" : "alias",
              usedRemoteModel: false,
            };
          }
          if (/最高车速/.test(t)) {
            return {
              kind: "edit_command",
              command: {
                operationId: `nl-param-${doc.documentRevision}`,
                projectSessionEpoch: sessionEpoch,
                expectedDocumentRevision: doc.documentRevision,
                target: { kind: "param", key: "topSpeed" },
                patch: { topSpeed: 36 },
                applyPolicy: "live",
                source: "chat",
              },
              summary: "已将最高车速调高",
              matchedField: "param.topSpeed",
              confidence: "alias",
              usedRemoteModel: false,
            };
          }
          const ent = doc.entities.find((e) => e.entityId === selectedEntityId) ?? doc.entities[0];
          if (!ent) {
            return { kind: "not_declared", reason: "No entity", impactScope: "unknown", suggestedPath: "coding_agent" };
          }
          if (/齿数/.test(t)) {
            return {
              kind: "edit_command",
              command: {
                operationId: `nl-tooth-${doc.documentRevision}`,
                projectSessionEpoch: sessionEpoch,
                expectedDocumentRevision: doc.documentRevision,
                target: { kind: "entity_prop", entityId: ent.entityId },
                patch: { toothCount: 18 },
                applyPolicy: "next_restart",
                source: "chat",
              },
              summary: "齿数改为 18",
              matchedField: `${ent.entityId}.toothCount`,
              confidence: "exact",
              usedRemoteModel: false,
            };
          }
          if (/往左|左移/.test(t)) {
            return {
              kind: "edit_command",
              command: {
                operationId: `nl-posx-${doc.documentRevision}`,
                projectSessionEpoch: sessionEpoch,
                expectedDocumentRevision: doc.documentRevision,
                target: { kind: "transform", entityId: ent.entityId },
                patch: { posX: -3 },
                applyPolicy: "live",
                source: "chat",
              },
              summary: "左移",
              matchedField: `${ent.entityId}.posX`,
              confidence: "alias",
              usedRemoteModel: false,
            };
          }
          if (/粗糙度|roughness/i.test(t)) {
            const num = /(?:调到|to)\s*([0-9.]+)/i.exec(t);
            const val = num ? Number(num[1]) : 0.2;
            return {
              kind: "edit_command",
              command: {
                operationId: `nl-rough-${doc.documentRevision}`,
                projectSessionEpoch: sessionEpoch,
                expectedDocumentRevision: doc.documentRevision,
                target: { kind: "material", entityId: ent.entityId },
                patch: { roughness: val },
                applyPolicy: "live",
                source: "chat",
              },
              summary: `已更新 ${ent.label} 粗糙度为 ${val}`,
              matchedField: `${ent.entityId}.roughness`,
              confidence: "exact",
              usedRemoteModel: false,
            };
          }
          if (/scale|放大|bigger/i.test(t)) {
            const num = /(?:调到|to)\s*([0-9.]+)/i.exec(t);
            const val = num ? Number(num[1]) : Number((Number(ent.props.scale ?? 1) + 0.2).toFixed(2));
            return {
              kind: "edit_command",
              command: {
                operationId: `nl-scale-${doc.documentRevision}`,
                projectSessionEpoch: sessionEpoch,
                expectedDocumentRevision: doc.documentRevision,
                target: { kind: "transform", entityId: ent.entityId },
                patch: { scale: val },
                applyPolicy: "live",
                source: "chat",
              },
              summary: `已调整 ${ent.label} 缩放为 ${val}`,
              matchedField: `${ent.entityId}.scale`,
              confidence: num ? "exact" : "alias",
              usedRemoteModel: false,
            };
          }
          for (const [re, hex] of colorMap) {
            const m = re.exec(t);
            if (m) {
              const color = hex || `#${m[1]!.toLowerCase()}`;
              return {
                kind: "edit_command",
                command: {
                  operationId: `nl-color-${doc.documentRevision}`,
                  projectSessionEpoch: sessionEpoch,
                  expectedDocumentRevision: doc.documentRevision,
                  target: { kind: "material", entityId: ent.entityId },
                  patch: { color },
                  applyPolicy: "live",
                  source: "chat",
                },
                summary: `已更新 ${ent.label} 材质颜色为 ${color}`,
                matchedField: `${ent.entityId}.color`,
                confidence: "exact",
                usedRemoteModel: false,
              };
            }
          }
          return { kind: "not_declared", reason: "Not declared", impactScope: "unknown", suggestedPath: "coding_agent" };
        },
      );

      const ackStageRevision = vi.fn(async (req) => {
        if (ackFault === "host_mismatch") {
          return {
            accepted: false,
            reason: "ACK_COMMAND_MISMATCH",
            ack: { ok: req.ok, operationId: req.operationId, appliedRevision: req.appliedRevision, entityId: req.entityId, appliedProps: req.appliedProps ?? {}, applyPolicy: req.applyPolicy ?? "live" },
            snapshot: makeSessionSnap(),
          };
        }
        if (ackFault === "remount_during_ack") {
          mountGeneration += 1;
        }
        stageAppliedRev = req.appliedRevision;
        return {
          accepted: true,
          ack: { ok: req.ok, operationId: req.operationId, appliedRevision: req.appliedRevision, entityId: req.entityId, appliedProps: req.appliedProps ?? {}, applyPolicy: req.applyPolicy ?? "live" },
          snapshot: makeSessionSnap(),
        };
      });

      const undoEditCommand = vi.fn(async () => {
        const entry = undoStack.pop()!;
        const entityId = "entityId" in entry.target ? entry.target.entityId : undefined;
        const ent = doc.entities.find((e) => e.entityId === entityId)!;
        ent.props = { ...ent.props, ...entry.prev };
        doc = { ...doc, documentRevision: doc.documentRevision + 1 };
        redoStack.push(entry);
        const appliedCommand: EditCommand = {
          operationId: `undo-${doc.documentRevision}`,
          projectSessionEpoch: sessionEpoch,
          expectedDocumentRevision: doc.documentRevision - 1,
          target: entry.target,
          patch: entry.prev,
          applyPolicy: "live",
          source: "undo_redo",
        };
        return {
          result: {
            status: "accepted" as const,
            operationId: appliedCommand.operationId,
            normalizedPatch: entry.prev,
            impactScope: "object_prop" as const,
            documentRevision: doc.documentRevision,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: makeSessionSnap(),
          appliedCommand,
        };
      });

      const redoEditCommand = vi.fn(async () => {
        const entry = redoStack.pop()!;
        const entityId = "entityId" in entry.target ? entry.target.entityId : undefined;
        const ent = doc.entities.find((e) => e.entityId === entityId)!;
        ent.props = { ...ent.props, ...entry.next };
        doc = { ...doc, documentRevision: doc.documentRevision + 1 };
        undoStack.push(entry);
        const appliedCommand: EditCommand = {
          operationId: `redo-${doc.documentRevision}`,
          projectSessionEpoch: sessionEpoch,
          expectedDocumentRevision: doc.documentRevision - 1,
          target: entry.target,
          patch: entry.next,
          applyPolicy: "live",
          source: "undo_redo",
        };
        return {
          result: {
            status: "accepted" as const,
            operationId: appliedCommand.operationId,
            normalizedPatch: entry.next,
            impactScope: "object_prop" as const,
            documentRevision: doc.documentRevision,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: makeSessionSnap(),
          appliedCommand,
        };
      });

      const submitAgentTurn = vi.fn(async () => ({ workspaceConflict: true }));
      const desktop = {
        getCreatorSessionState: vi.fn(async () => makeSessionSnap()),
        dispatchEditCommand,
        ackStageRevision,
        undoEditCommand,
        redoEditCommand,
        resolveDeclaredNaturalLanguageEdit,
        submitAgentTurn,
      } as unknown as PressMakeDesktopBridge;

      const patchObject = vi.fn(
        async (
          objectId: string,
          patch: Record<string, EditPatchValue>,
          meta: { documentRevision: number; operationId: string; applyPolicy: "live" | "next_restart"; verifyProjection?: boolean },
        ) => {
          if (ackFault === "missing") return null;
          if (ackFault === "stage_patch_throws") throw new Error("IPC bridge disconnected");
          if (ackFault !== "no_op_setter") stageStateProps[objectId] = { ...(stageStateProps[objectId] ?? {}), ...patch };
          stageAppliedRev = meta.documentRevision;
          return {
            ok: true,
            objectId,
            appliedKeys: Object.keys(patch),
            rejectedKeys: [],
            props: patch,
            appliedRevision: meta.documentRevision,
            applyPolicy: meta.applyPolicy,
            ...(meta.verifyProjection ? { projection: buildFrame() } : {}),
            ack: {
              ok: true,
              operationId: ackFault === "forged" ? "forged-op" : meta.operationId,
              appliedRevision: meta.documentRevision,
              entityId: objectId,
              appliedProps: patch,
              applyPolicy: meta.applyPolicy,
            },
          };
        },
      );

      const stage = {
        getCurrentPreview: () => preview,
        getMountGeneration: () => mountGeneration,
        getAbState: () => (abActive ? { active: true } : null),
        getBridgeMode: () => bridgeMode,
        isCandidatePreview: () => Boolean(preview.isDraft || preview.candidateId),
        bridge: {
          readPointEditFrame: vi.fn(async () => {
            onFrameHook?.();
            return buildFrame();
          }),
          getLastProjection: () => observedProjection,
          patchObject,
          tune: vi.fn(),
          onProjection: (fn: (snap: StageProjectionSnapshot) => void) => {
            projectionListeners.add(fn);
            return () => projectionListeners.delete(fn);
          },
        },
      } as unknown as SingleStageController;

      const creatorSession = new CreatorSessionClient({
        desktop,
        stage,
        canEdit: () => canEdit,
        getProjectSnapshot: () => state.project.snapshot,
      });
      await creatorSession.syncFromProject(state.project.snapshot);

      const notes: Array<{ role: string; text: string; opts?: Record<string, unknown> }> = [];
      const showToast = vi.fn();
      const reloadActivePreview = vi.fn(async () => {});
      const controller = createTurnController({
        dom,
        state,
        desktop,
        creatorSession,
        stage,
        shell: {
          isAnyWriteRunning: () => false,
          isSyncPendingSnapshot: () => false,
          isCurrentWorkspaceRevision: () => true,
          showToast,
          updateStatusChrome: vi.fn(),
        },
        settings: { t: (k: string) => k, isAiReady: () => aiReady, openAiSettingsModal: vi.fn() },
        skills: { closeSkillMentionPopover: vi.fn() },
        assets: { renderAssetsPanel: vi.fn() },
        tuning: { renderTuningPanel: vi.fn() },
        preview: { hasUsableStageBox: () => true, captureStageFreezeUrl: vi.fn(), reloadActivePreview, clearSelectionUi: vi.fn() },
        stream: {
          expandLiveTimeline: vi.fn(),
          renderStream: vi.fn(),
          addNote: (role: string, text: string, opts?: Record<string, unknown>) =>
            notes.push({ role, text, ...(opts ? { opts } : {}) }),
          getCurrentAiErrorContext: () => ({}),
        },
      } as unknown as Parameters<typeof createTurnController>[0]);

      const attachGear = (entityId: "gear-a" | "gear-b") => {
        const bounds = gearPositions[entityId]!;
        const point = { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
        const frame = buildFrame();
        const ent = doc.entities.find((e) => e.entityId === entityId)!;
        const stableObjectRef = { sceneId: stageSceneId, objectId: entityId, kind: ent.kind, label: ent.label, screenBounds: bounds };
        const verifiedEntityBinding = buildVerifiedPointEditEntityBinding({
          hit: frame.objects.find((object) => object.objectId === entityId)!,
          stableObjectRef,
          projectSessionId: preview.projectSessionId,
          preview,
          mountGeneration,
          coordSpace: "game-content",
          normalizedPoint: point,
          projection: frame,
        })!;
        return controller.attachPointEditSample({
          captureStartedAtMs: performance.now(),
          croppedPngDataUrl: VALID_PNG_DATA_URL,
          sample: {
            projectSessionId: preview.projectSessionId,
            mountGeneration,
            revision: preview.revision!,
            artifactDigestHex: preview.artifactDigestHex,
            sceneId: frame.sceneId,
            seed: frame.seed,
            snapshotTick: frame.tick,
            phase: frame.phase,
            ...(frame.appliedRevision !== undefined ? { appliedRevision: frame.appliedRevision } : {}),
            coordSpace: "game-content",
            interactionKind: "point",
            viewportCss: { width: 800, height: 450, dpr: 2, pageZoom: 1 },
            imagePx: { width: 1600, height: 900 },
            normalizedRect: { x: point.x - 0.04, y: point.y - 0.04, w: 0.08, h: 0.08 },
            normalizedPoint: point,
            selectedObject: { stableObjectId: entityId, label: ent.label, kind: ent.kind, sceneId: stageSceneId, screenBounds: bounds },
          },
          stableObjectRef,
          verifiedEntityBinding,
        });
      };

      try {
        // 1. Zero-key point on gear-a + natural tick advance + live periodic projection broadcast
        //    during pick/resolve -> ONLY gear-a mutates!
        expect(attachGear("gear-a")).toEqual({ ok: true });
        stageTick = 240; // Natural tick advance allowed!
        onFrameHook = () => {
          stageTick += 1; // Live 60Hz simTick advances while pick/resolve runs, layout stays static
          const update = buildFrame();
          // Periodic bridge emitProjection omits viewport.contentRect
          observedProjection = {
            ...update,
            viewport: {
              cssWidth: update.viewport.cssWidth,
              cssHeight: update.viewport.cssHeight,
              dpr: update.viewport.dpr,
            },
          };
          for (const fn of projectionListeners) fn(observedProjection);
        };
        dom.composerInput!.value = "把这个改成红色";
        await controller.handleComposerSubmit();
        onFrameHook = null;
        expect(stageStateProps["gear-a"]?.color).toBe("#ef4444");
        expect(stageStateProps["gear-b"]?.color).toBe("#94a3b8");
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("");
        expect(notes.at(-2)?.role).toBe("user");
        expect(notes.at(-2)?.text).toBe("把这个改成红色"); // Original verbatim sentence!
        expect(notes.at(-1)?.text).toContain("舞台已更新");

        // 2. Switch pick to gear-b + English color name -> ONLY gear-b mutates!
        expect(attachGear("gear-b")).toEqual({ ok: true });
        dom.composerInput!.value = "make this emerald";
        await controller.handleComposerSubmit();
        expect(stageStateProps["gear-a"]?.color).toBe("#ef4444");
        expect(stageStateProps["gear-b"]?.color).toBe("#22c55e");
        expect(notes.at(-1)?.text).toContain("舞台已更新");

        // 3. Exact numeric scale & roughness & camera zoom
        expect(attachGear("gear-a")).toEqual({ ok: true });
        dom.composerInput!.value = "把这个尺寸调到 1.5";
        await controller.handleComposerSubmit();
        expect(stageStateProps["gear-a"]?.scale).toBe(1.5);
        expect(stageStateProps["gear-b"]?.scale).toBe(1);

        expect(attachGear("gear-a")).toEqual({ ok: true });
        dom.composerInput!.value = "zoom the camera closer";
        await controller.handleComposerSubmit();
        expect(stageStateProps["main-camera"]?.zoom).toBe(1.1);

        // 4. Undo & Redo cleanly revert and restore
        const undoRes = await creatorSession.undo();
        expect(undoRes.ok).toBe(true);
        expect(undoRes.stageAckConfirmed).toBe(true);
        expect(stageStateProps["main-camera"]?.zoom).toBe(1.0);
        const redoRes = await creatorSession.redo();
        expect(redoRes.ok).toBe(true);
        expect(redoRes.stageAckConfirmed).toBe(true);
        expect(stageStateProps["main-camera"]?.zoom).toBe(1.1);

        // 5. Two concurrent submits => strictly ONE write, ZERO duplicate writes, ZERO agent calls
        dispatchEditCommand.mockClear();
        resolveDelayMs = 20;
        expect(attachGear("gear-b")).toEqual({ ok: true });
        dom.composerInput!.value = "set this scale to 1.4";
        await Promise.all([controller.handleComposerSubmit(), controller.handleComposerSubmit()]);
        resolveDelayMs = 0;
        expect(dispatchEditCommand).toHaveBeenCalledTimes(1);
        expect(stageStateProps["gear-b"]?.scale).toBe(1.4);
        expect(submitAgentTurn).not.toHaveBeenCalled();

        // 6. Zero-key unsupported compound prompt => 0 writes, 0 provider calls, preserves draft & attachment!
        dispatchEditCommand.mockClear();
        expect(attachGear("gear-a")).toEqual({ ok: true });
        dom.composerInput!.value = "把这个改成蓝色，并且点击后加10分";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成蓝色，并且点击后加10分");
        controller.resetComposerAttachments();

        // 7. Connected AI fallbacks: compound+new rules, negation, camera-follow, undeclared prop, next_restart, multiple attachments
        aiReady = true;
        for (const fallbackPrompt of [
          "把这个改成蓝色，并且点击后加10分",
          "make this bigger smaller",
          "make this red. Make it bigger",
          "把这个改成红色放大",
          "不要把这个改成蓝色",
          "镜头改为跟随这块",
          "把它的弹性改成 0.8",
          "把它的齿数改成 18",
          "把最高车速调高一点",
          "把这个往左移一点",
        ]) {
          dispatchEditCommand.mockClear();
          submitAgentTurn.mockClear();
          expect(attachGear("gear-a")).toEqual({ ok: true });
          dom.composerInput!.value = fallbackPrompt;
          await controller.handleComposerSubmit();
          expect(dispatchEditCommand, fallbackPrompt).not.toHaveBeenCalled();
          expect(submitAgentTurn, fallbackPrompt).toHaveBeenCalledTimes(1);
          const [req] = submitAgentTurn.mock.calls[0] as unknown as [Record<string, unknown>];
          expect(req.prompt, fallbackPrompt).toContain(fallbackPrompt);
          expect(req.userAttachments, fallbackPrompt).toEqual([expect.objectContaining({ dataUrl: VALID_PNG_DATA_URL })]);
          controller.resetComposerAttachments();
        }

        // Multiple attachments (2 point-edit picks) -> falls back to Agent with BOTH images, 0 local writes
        dispatchEditCommand.mockClear();
        submitAgentTurn.mockClear();
        expect(attachGear("gear-a")).toEqual({ ok: true });
        expect(attachGear("gear-b")).toEqual({ ok: true });
        dom.composerInput!.value = "把这个改成蓝色";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).toHaveBeenCalledTimes(1);
        expect((submitAgentTurn.mock.calls[0] as unknown as [Record<string, unknown>])[0]!.userAttachments).toHaveLength(2);
        controller.resetComposerAttachments();

        // 8. Stale/invalidated frame guards => ZERO writes, ZERO Agent calls, input & attachment preserved!
        // 8a. Fresh pick now hits a DIFFERENT entity at same coordinates
        dispatchEditCommand.mockClear();
        submitAgentTurn.mockClear();
        expect(attachGear("gear-a")).toEqual({ ok: true });
        const origPositions = structuredClone(gearPositions);
        gearPositions = {
          "gear-a": { x: 0.75, y: 0.75, w: 0.1, h: 0.1 },
          "gear-b": { x: 0.2, y: 0.4, w: 0.16, h: 0.2 }, // Moved onto gear-a's spot!
        };
        dom.composerInput!.value = "把这个改成天蓝色";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
        expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining("重新点选"), 4200);
        gearPositions = origPositions;
        controller.resetComposerAttachments();

        // 8b. Deleted entity
        expect(attachGear("gear-a")).toEqual({ ok: true });
        deletedFromStage.add("gear-a");
        dom.composerInput!.value = "把这个改成天蓝色";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
        deletedFromStage.clear();
        controller.resetComposerAttachments();

        // A moved target under the same point, or a moved sibling, still invalidates the frozen layout.
        for (const id of ["gear-a", "gear-b"] as const) {
          expect(attachGear("gear-a")).toEqual({ ok: true });
          stageTick += 1;
          gearPositions = { ...origPositions, [id]: { ...origPositions[id]!, x: origPositions[id]!.x + 0.01 } };
          dom.composerInput!.value = "把这个改成天蓝色";
          await controller.handleComposerSubmit();
          expect(dispatchEditCommand).not.toHaveBeenCalled();
          expect(submitAgentTurn).not.toHaveBeenCalled();
          expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
          gearPositions = origPositions;
          controller.resetComposerAttachments();
        }

        expect(attachGear("gear-a")).toEqual({ ok: true });
        onFrameHook = () => {
          gearPositions = { ...origPositions, "gear-b": { ...origPositions["gear-b"]!, x: 0.7 } };
        };
        dom.composerInput!.value = "把这个改成天蓝色";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
        onFrameHook = null;
        gearPositions = origPositions;
        controller.resetComposerAttachments();

        // 8c. Same-digest remount (mountGeneration changes with identical artifactDigestHex)
        expect(attachGear("gear-a")).toEqual({ ok: true });
        mountGeneration += 1;
        dom.composerInput!.value = "把这个改成天蓝色";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
        controller.resetComposerAttachments();

        // 8d. Scene / seed / restart-tick-regression / epoch change / read-only
        for (const mutate of [
          () => { stageSceneId = "other-scene"; },
          () => { stageSeed = 999; },
          () => { stagePhase = "menu"; },
          () => {
            // Restart-triggered transient tick regression (240 -> 0 -> 260) via projection observer!
            stageTick = 0;
            for (const fn of projectionListeners) fn(buildFrame());
            stageTick = 260;
          },
          () => {
            onResolveHook = () => {
              sessionEpoch += 1;
            };
          },
          () => { canEdit = false; },
          async () => {
            degraded = true;
            await creatorSession.syncFromProject(state.project.snapshot);
          },
          () => { abActive = true; },
          () => { bridgeMode = "disconnected"; },
        ]) {
          dispatchEditCommand.mockClear();
          submitAgentTurn.mockClear();
          stageSceneId = "clockwork-main";
          stageSeed = 42;
          stagePhase = "playing";
          stageTick = 240;
          canEdit = true;
          degraded = false;
          abActive = false;
          bridgeMode = "connected";
          onResolveHook = null;
          await creatorSession.syncFromProject(state.project.snapshot);

          expect(attachGear("gear-a")).toEqual({ ok: true });
          await mutate();
          dom.composerInput!.value = "把这个改成天蓝色";
          await controller.handleComposerSubmit();
          expect(dispatchEditCommand).not.toHaveBeenCalled();
          expect(submitAgentTurn).not.toHaveBeenCalled();
          expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
          expect(dom.composerAttachmentsRow!.classList.contains("hidden")).toBe(false);
          controller.resetComposerAttachments();
        }

        // Restore healthy state
        stageSceneId = "clockwork-main";
        stageSeed = 42;
        stagePhase = "playing";
        stageTick = 260;
        canEdit = true;
        degraded = false;
        abActive = false;
        bridgeMode = "connected";
        onResolveHook = null;
        await creatorSession.syncFromProject(state.project.snapshot);

        // A late stale selection must not turn a Host fallback into an Agent write.
        dispatchEditCommand.mockClear();
        submitAgentTurn.mockClear();
        expect(attachGear("gear-a")).toEqual({ ok: true });
        resolveDeclaredNaturalLanguageEdit.mockImplementationOnce(async () => {
          mountGeneration += 1;
          return { kind: "not_declared", reason: "Not declared", impactScope: "unknown", suggestedPath: "coding_agent" };
        });
        dom.composerInput!.value = "把这个改成天蓝色";
        await controller.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
        expect(dom.composerAttachmentsRow!.classList.contains("hidden")).toBe(false);
        controller.resetComposerAttachments();

        // The mount changes after the final frame read resolves, while the dispatch gate is unwinding.
        expect(attachGear("gear-a")).toEqual({ ok: true });
        let frameReads = 0;
        onFrameHook = () => {
          if (++frameReads === 1) queueMicrotask(() => queueMicrotask(() => { mountGeneration += 1; }));
        };
        await controller.handleComposerSubmit();
        onFrameHook = null;
        expect(frameReads).toBe(1);
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成天蓝色");
        expect(dom.composerAttachmentsRow!.classList.contains("hidden")).toBe(false);
        controller.resetComposerAttachments();

        // 9. ACK faults (missing / forged / Host ACK_COMMAND_MISMATCH / remount during ACK):
        //    persisted journal write shows "草稿已保存，舞台待确认", offers remount recovery, NEVER re-runs Agent!
        for (const fault of ["missing", "forged", "no_op_setter", "host_mismatch", "remount_during_ack", "remount_during_write", "stage_patch_throws"] as const) {
          ackFault = fault;
          if (fault === "no_op_setter") stageStateProps["gear-a"]!.color = "#ef4444";
          submitAgentTurn.mockClear();
          reloadActivePreview.mockClear();
          stageAppliedRev = doc.documentRevision; // Sync frame to current doc rev before next point pick
          expect(attachGear("gear-a")).toEqual({ ok: true });
          dom.composerInput!.value = "把这个改成天蓝色";
          await controller.handleComposerSubmit();
          expect(submitAgentTurn, fault).not.toHaveBeenCalled();
          const lastNote = notes.at(-1)!;
          expect(lastNote.text, fault).toContain("草稿已保存，舞台待确认");
          expect(lastNote.text, fault).not.toContain("舞台已更新");
          expect(dom.composerInput!.value, fault).toBe("");
          const onAction = lastNote.opts?.onAction as (() => void) | undefined;
          expect(typeof onAction, fault).toBe("function");
          onAction?.();
          expect(reloadActivePreview, fault).toHaveBeenCalledWith("sess-clockwork");
        }
        ackFault = "none";
      } finally {
        controller.disposePromptQueueAndRetry();
      }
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

  it("distinguishes declared live entities from pixel references, rejects duplicate IDs & exact overlap occlusion, and tolerates stationary live ticks", () => {
    const preview = makePreview({ revision: 1, artifactDigestHex: "d".repeat(64) });
    const baseViewport = {
      cssWidth: 800,
      cssHeight: 450,
      dpr: 2,
      contentRect: { x: 0, y: 0, width: 800, height: 450 },
    };
    const heroObj: ProjectedStageObject = {
      objectId: "hero-actor",
      label: "主角",
      kind: "player",
      aliases: ["hero", "player"],
      screenBounds: { x: 0.42, y: 0.42, w: 0.12, h: 0.14 },
      worldPos: { x: 0, y: 0, z: 0 },
      editableProps: [
        { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live" },
        { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, applyPolicy: "live" },
      ],
      props: { color: "#38bdf8", scale: 1, frameTick: 10 },
    };
    const baseProj: StageProjectionSnapshot = makeProjection({
      sceneId: "arena-main",
      seed: 123,
      phase: "playing",
      tick: 10,
      viewport: baseViewport,
      objects: [heroObj],
    });
    const nextTickSameLayout: StageProjectionSnapshot = makeProjection({
      sceneId: "arena-main",
      seed: 123,
      phase: "playing",
      tick: 18,
      viewport: baseViewport,
      objects: [{ ...heroObj, props: { color: "#38bdf8", scale: 1, frameTick: 18, liveVel: 0 } }],
    });
    expect(matchesStablePointEditProjection(nextTickSameLayout, baseProj)).toBe(true);
    expect(matchesStablePointEditProjection({ ...nextTickSameLayout, viewport: { ...baseViewport, dpr: 1 } }, baseProj)).toBe(false);

    const front = { ...heroObj, parentId: "backdrop", zIndex: 10, depth: 4, pickable: true };
    const backdrop = {
      ...heroObj, objectId: "backdrop", zIndex: 1, pickable: false,
      screenBounds: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    };
    const layered = { ...baseProj, objects: [front, backdrop] };
    const bindLayeredPoint = (projection: StageProjectionSnapshot) => buildVerifiedPointEditEntityBinding({
      hit: front,
      stableObjectRef: { sceneId: baseProj.sceneId, objectId: front.objectId, label: front.label, kind: front.kind },
      projectSessionId: preview.projectSessionId,
      preview,
      mountGeneration: 10,
      coordSpace: "game-content",
      normalizedPoint: { x: 0.48, y: 0.49 },
      projection,
    });
    expect(bindLayeredPoint(layered)?.entityId).toBe(front.objectId);
    const unknownBackdrop = { ...layered, objects: [front, { ...backdrop, zIndex: undefined }] };
    expect(bindLayeredPoint(unknownBackdrop)).toBeNull();
    const occludingParent = { ...layered, objects: [front, { ...backdrop, zIndex: 11 }] };
    expect(bindLayeredPoint(occludingParent)).toBeNull();
    const incomplete = { ...layered, objectListIncomplete: true as const };
    expect(bindLayeredPoint(incomplete)).toBeNull();
    expect(matchesStablePointEditProjection(incomplete, layered)).toBe(false);
    for (const changed of [{ ...front, zIndex: 11 }, { ...front, depth: 3 }, { ...front, pickable: false }]) {
      expect(matchesStablePointEditProjection({ ...layered, objects: [changed, backdrop] }, layered)).toBe(false);
      expect(isCrossVerifiedPointEditHit(changed, front, baseProj.sceneId, { x: 0.48, y: 0.49 })).toBe(false);
    }

    // Moved layout or changed declared prop value or declaration schema invalidates frame stability
    expect(
      matchesStablePointEditProjection({
        ...baseProj,
        tick: 18,
        objects: [{ ...heroObj, screenBounds: { x: 0.48, y: 0.42, w: 0.12, h: 0.14 } }],
      }, baseProj),
    ).toBe(false);
    expect(
      matchesStablePointEditProjection({
        ...baseProj,
        tick: 18,
        objects: [{ ...heroObj, props: { color: "#ef4444", scale: 1 } }],
      }, baseProj),
    ).toBe(false);

    // Duplicate objectIds fail closed
    const dupProj: StageProjectionSnapshot = {
      ...baseProj,
      objects: [heroObj, { ...heroObj, screenBounds: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 } }],
    };
    expect(
      buildVerifiedPointEditEntityBinding({
        hit: heroObj,
        stableObjectRef: { sceneId: "arena-main", objectId: "hero-actor", label: "主角", kind: "player" },
        projectSessionId: preview.projectSessionId,
        preview,
        mountGeneration: 10,
        coordSpace: "game-content",
        normalizedPoint: { x: 0.48, y: 0.49 },
        projection: dupProj,
      }),
    ).toBeNull();

    // Exact-overlap depth-uncertain siblings at clicked point fail closed
    const overlapProj: StageProjectionSnapshot = {
      ...baseProj,
      objects: [
        heroObj,
        {
          ...heroObj,
          objectId: "decoy-actor",
          label: "替身",
          screenBounds: { x: 0.45, y: 0.46, w: 0.30, h: 0.35 },
          worldPos: { x: 1, y: 1, z: 2 },
        },
      ],
    };
    expect(
      buildVerifiedPointEditEntityBinding({
        hit: heroObj,
        stableObjectRef: { sceneId: "arena-main", objectId: "hero-actor", label: "主角", kind: "player" },
        projectSessionId: preview.projectSessionId,
        preview,
        mountGeneration: 10,
        coordSpace: "game-content",
        normalizedPoint: { x: 0.48, y: 0.49 },
        projection: overlapProj,
      }),
    ).toBeNull();

    // Valid hit + proven epoch => direct_entity hint; unproven epoch or undeclared entity => pixel_reference hint
    const validBinding = buildVerifiedPointEditEntityBinding({
      hit: heroObj,
      stableObjectRef: { sceneId: "arena-main", objectId: "hero-actor", label: "主角", kind: "player" },
      projectSessionId: preview.projectSessionId,
      preview,
      mountGeneration: 10,
      coordSpace: "game-content",
      normalizedPoint: { x: 0.48, y: 0.49 },
      projection: baseProj,
    });
    expect(validBinding).not.toBeNull();
    expect(hasDeclaredLivePointEditProps(heroObj)).toBe(true);
    const docEntity = {
      entityId: heroObj.objectId, sceneId: baseProj.sceneId, label: heroObj.label, kind: heroObj.kind,
      editableProps: heroObj.editableProps!, props: {}, tuningKeys: [], assetSlotId: null,
    };
    expect(
      describePointEditAttachmentHint({ verifiedEntityBinding: validBinding, hasProvenEpoch: true, docEntity }),
    ).toMatchObject({
      mode: "direct_entity",
      chipLabel: "已点中「主角」· 可直接调整",
      statusSummary: "已点中物体，可以直接调整",
    });
    expect(
      describePointEditAttachmentHint({ verifiedEntityBinding: validBinding, hasProvenEpoch: false }),
    ).toMatchObject({
      mode: "pixel_reference",
      chipLabel: "这是一张位置参考图",
      statusSummary: "这是一张位置参考图",
    });

    // Bilingual normalization & dual-sided doc+stage live policy validation
    const pointedDocEntity = {
      entityId: "hero-actor",
      sceneId: "arena-main",
      label: "主角",
      kind: "player",
      aliases: ["hero", "player"],
      tuningKeys: ["moveSpeed"],
      assetSlotId: null,
      editableProps: heroObj.editableProps!,
      props: { color: "#38bdf8", scale: 1 },
    };
    const camDocEntity = {
      entityId: "main-camera",
      sceneId: "arena-main",
      label: "主镜头",
      kind: "camera",
      aliases: ["camera"],
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [
        { key: "posZ", label: "镜头距离", group: "camera" as const, type: "number" as const, min: -200, max: 200, step: 0.2, applyPolicy: "live" as const },
      ],
      props: { posZ: 12 },
    };

    expect(
      normalizePointEditPrompt({
        text: "make the hero a bit bigger",
        pointedEntity: pointedDocEntity,
        entities: [pointedDocEntity, camDocEntity],
        cameraEntity: camDocEntity,
      }),
    ).toMatchObject({ eligible: true, intent: "entity", normalizedText: "make a little bigger" });

    expect(
      normalizePointEditPrompt({
        text: "pull the camera back a bit",
        pointedEntity: pointedDocEntity,
        entities: [pointedDocEntity, camDocEntity],
        cameraEntity: camDocEntity,
      }),
    ).toMatchObject({ eligible: true, intent: "camera", normalizedText: "move the camera back" });

    // Multi-camera ambiguity fails closed
    expect(
      normalizePointEditPrompt({
        text: "把主镜头再拉远一点",
        pointedEntity: pointedDocEntity,
        entities: [pointedDocEntity, camDocEntity, { ...camDocEntity, entityId: "alt-camera", label: "副镜头" }],
        cameraEntity: camDocEntity,
      }),
    ).toMatchObject({ eligible: false, reason: "ambiguous_multiple_cameras" });

    // Doc vs Stage type/policy mismatch fails closed in validatePointEditResolutionScope
    const mismatchedScope = validatePointEditResolutionScope({
      resolution: {
        kind: "edit_command",
        usedRemoteModel: false,
        command: {
          operationId: "op-1",
          projectSessionEpoch: 3,
          expectedDocumentRevision: 2,
          target: { kind: "material", entityId: "hero-actor" },
          patch: { color: "#ef4444" },
          applyPolicy: "live",
          source: "chat",
        },
        summary: "ok",
        matchedField: "hero-actor.color",
        confidence: "exact",
      },
      intent: "entity",
      expectedEntityId: "hero-actor",
      documentView: {
        schemaVersion: 1,
        projectId: "proj-1",
        engineId: "phaser-2d",
        skeletonId: "blank",
        documentRevision: 2,
        specs: [],
        values: {},
        entities: [pointedDocEntity],
        assetSlots: [],
      },
      stageProjection: {
        ...baseProj,
        tick: 12,
        objects: [
          {
            ...heroObj,
            editableProps: [
              { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "next_restart" },
            ],
          },
        ],
      },
    });
    expect(mismatchedScope).toEqual({ ok: false, reason: "field_not_live_in_doc_and_stage" });
  });

  it("enforces proven epoch at capture time, performs cold on-demand coalesced projection sync before first submit, and records local edit diagnostics", async () => {
    const digest = "c".repeat(64);
    const preview = makePreview({ revision: 1, artifactDigestHex: digest });
    const heroStageObj: ProjectedStageObject = {
      objectId: "hero-actor",
      label: "主角",
      kind: "player",
      aliases: ["hero", "player"],
      screenBounds: { x: 0.4, y: 0.4, w: 0.14, h: 0.14 },
      worldPos: { x: 0, y: 0, z: 0 },
      editableProps: [
        { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live" },
        { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, applyPolicy: "live" },
      ],
      props: { color: "#38bdf8", scale: 1 },
    };
    const stageProjection: StageProjectionSnapshot = makeProjection({
      sceneId: "arena-main",
      seed: 77,
      phase: "playing",
      tick: 14,
      appliedRevision: 0,
      viewport: {
        cssWidth: 800,
        cssHeight: 450,
        dpr: 2,
        contentRect: { x: 0, y: 0, width: 800, height: 450 },
      },
      objects: [heroStageObj],
    });
    const verifiedBinding = buildVerifiedPointEditEntityBinding({
      hit: heroStageObj,
      stableObjectRef: { sceneId: "arena-main", objectId: "hero-actor", label: "主角", kind: "player" },
      projectSessionId: preview.projectSessionId,
      preview,
      mountGeneration: 10,
      coordSpace: "game-content",
      normalizedPoint: { x: 0.47, y: 0.47 },
      projection: stageProjection,
    })!;

    let persistedEntities: EditableDocumentView["entities"] = [];
    let docRev = 0;
    let syncEntityCalls = 0;
    const makeHostSnap = (): CreatorSessionSnapshot => ({
      projectId: "proj-1",
      projectSessionId: preview.projectSessionId,
      projectSessionEpoch: 5,
      documentRevision: docRev,
      activeRuntimeRevision: docRev,
      lastStageAckRevision: docRev,
      dirty: docRev > 1,
      canUndo: docRev > 1,
      canRedo: false,
      undoCount: Math.max(0, docRev - 1),
      redoCount: 0,
      lastCheckpointId: null,
      documentView: {
        schemaVersion: 1,
        projectId: "proj-1",
        engineId: "phaser-2d",
        skeletonId: "blank",
        documentRevision: docRev,
        specs: [],
        values: {},
        entities: persistedEntities,
        assetSlots: [],
      },
    });

    const submitAgentTurn = vi.fn(async () => ({ workspaceConflict: true }));
    const notes: Array<{ role: string; text: string }> = [];
    const showToast = vi.fn();
    const desktop = {
      submitAgentTurn,
      getCreatorSessionState: vi.fn(async (req: { syncEntities?: Array<Record<string, unknown>> }) => {
        if (req.syncEntities) {
          syncEntityCalls += 1;
          persistedEntities = req.syncEntities.map((raw) => ({
            entityId: String(raw.objectId ?? raw.entityId ?? ""),
            sceneId: String(raw.sceneId ?? "arena-main"),
            label: String(raw.label ?? raw.objectId ?? ""),
            kind: String(raw.kind ?? "player"),
            aliases: Array.isArray(raw.aliases) ? (raw.aliases as string[]) : undefined,
            tuningKeys: Array.isArray(raw.tuningKeys) ? (raw.tuningKeys as string[]) : [],
            assetSlotId: typeof raw.assetSlotId === "string" ? raw.assetSlotId : null,
            editableProps: Array.isArray(raw.editableProps)
              ? (raw.editableProps as EditableDocumentView["entities"][number]["editableProps"])
              : [],
            props: ((raw.props as Record<string, unknown> | undefined) ?? {}) as EditableDocumentView["entities"][number]["props"],
          }));
        }
        return makeHostSnap();
      }),
      resolveDeclaredNaturalLanguageEdit: vi.fn(async (req: { text: string; selectedEntityId?: string }) => {
        if (persistedEntities.length === 0 || req.selectedEntityId !== "hero-actor") {
          return { kind: "not_declared", reason: "no_entity", suggestedPath: "coding_agent" } as NaturalLanguageEditResolution;
        }
        if (!/红|red/i.test(req.text)) {
          return { kind: "not_declared", reason: "no_match", suggestedPath: "coding_agent" } as NaturalLanguageEditResolution;
        }
        return {
          kind: "edit_command",
          usedRemoteModel: false,
          command: {
            operationId: "op-cold-sync-1",
            projectSessionEpoch: 5,
            expectedDocumentRevision: docRev,
            target: { kind: "material", entityId: "hero-actor" },
            patch: { color: "#ef4444" },
            applyPolicy: "live",
            source: "chat",
          },
          summary: "主角颜色已改为 #ef4444",
          matchedField: "hero-actor.color",
          confidence: "exact",
        } as NaturalLanguageEditResolution;
      }),
      dispatchEditCommand: vi.fn(async (req: { command: EditCommand }) => {
        docRev += 1;
        persistedEntities = persistedEntities.map((e) =>
          e.entityId === "hero-actor" ? { ...e, props: { ...e.props, ...req.command.patch } } : e,
        );
        return {
          snapshot: makeHostSnap(),
          result: {
            status: "accepted",
            operationId: req.command.operationId,
            normalizedPatch: req.command.patch,
            documentRevision: docRev,
            impactScope: "object_prop",
            requiresBuild: false,
            applyPolicy: "live",
          },
        } as DispatchEditCommandResponse;
      }),
      ackStageRevision: vi.fn(async () => ({ accepted: true, snapshot: makeHostSnap() })),
    } as unknown as PressMakeDesktopBridge;

    let runtimeFrame = stageProjection;
    const stage = {
      getCurrentPreview: () => preview,
      getMountGeneration: () => 10,
      getAbState: () => null,
      getBridgeMode: () => "connected",
      isCandidatePreview: () => false,
      getLastProjection: () => stageProjection,
      bridge: {
        readPointEditFrame: vi.fn(async () => runtimeFrame),
        getLastProjection: () => runtimeFrame,
        pick: vi.fn(async () => runtimeFrame.objects[0]!),
        onProjection: () => () => {},
        patchObject: vi.fn(
          async (
            objectId: string,
            patch: Record<string, EditPatchValue>,
            meta: { documentRevision: number; operationId: string; applyPolicy: "live" | "next_restart"; verifyProjection?: boolean },
          ) => {
            runtimeFrame = { ...runtimeFrame, appliedRevision: meta.documentRevision,
              objects: [{ ...heroStageObj, props: { ...heroStageObj.props, ...patch } }] };
            return {
              ok: true,
              objectId,
              appliedKeys: Object.keys(patch),
              rejectedKeys: [],
              props: patch,
              appliedRevision: meta.documentRevision,
              applyPolicy: meta.applyPolicy,
              ...(meta.verifyProjection ? { projection: runtimeFrame } : {}),
              ack: {
                ok: true,
                operationId: meta.operationId,
                appliedRevision: meta.documentRevision,
                entityId: objectId,
                appliedProps: patch,
                applyPolicy: meta.applyPolicy,
              },
            };
          },
        ),
      },
    } as unknown as SingleStageController;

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
    state.project.snapshot = {
      project: { projectId: "proj-1", name: "Demo", engineId: "phaser-2d", skeletonId: "blank" },
      projectSessionId: preview.projectSessionId,
      pointers: { previewRev: 1, casVersion: 1 },
      revisions: [{ revision: 1, artifactDigestHex: digest }],
    } as NonNullable<typeof state.project.snapshot>;

    const creatorSession = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => state.project.snapshot,
    });

    const controller = createTurnController({
      dom,
      state,
      desktop,
      stage,
      creatorSession,
      shell: {
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        showToast,
        updateStatusChrome: vi.fn(),
      },
      settings: { t: (key: string) => key, isAiReady: () => true },
      skills: { closeSkillMentionPopover: vi.fn() },
      assets: { renderAssetsPanel: vi.fn() },
      tuning: { renderTuningPanel: vi.fn() },
      preview: { hasUsableStageBox: () => true, captureStageFreezeUrl: vi.fn(async () => null), clearSelectionUi: vi.fn() },
      stream: {
        expandLiveTimeline: vi.fn(),
        renderStream: vi.fn(),
        addNote: (role: string, text: string) => notes.push({ role, text }),
        getCurrentAiErrorContext: () => ({}),
      },
      liveGrowth: { hasMilestoneCandidate: () => false, beginTurn: vi.fn(), finishTurn: vi.fn() },
    } as unknown as Parameters<typeof createTurnController>[0]);

    try {
      const samplePayload = {
        captureStartedAtMs: performance.now(),
        croppedPngDataUrl: VALID_PNG_DATA_URL,
        sample: {
          projectSessionId: preview.projectSessionId,
          mountGeneration: 10,
          artifactDigestHex: digest,
          revision: 1,
          coordSpace: "game-content" as const,
          interactionKind: "point" as const,
          viewportCss: { width: 800, height: 450, dpr: 2, pageZoom: 1 },
          imagePx: { width: 1600, height: 900 },
          normalizedRect: { x: 0.43, y: 0.43, w: 0.08, h: 0.08 },
          normalizedPoint: { x: 0.47, y: 0.47 },
          sceneId: "arena-main",
          seed: 77,
          snapshotTick: 14,
          phase: "playing" as const,
          appliedRevision: 0,
          selectedObject: {
            sceneId: "arena-main",
            stableObjectId: "hero-actor",
            label: "主角",
            kind: "player",
          },
        },
        stableObjectRef: { sceneId: "arena-main", objectId: "hero-actor", label: "主角", kind: "player" },
        verifiedEntityBinding: verifiedBinding,
      };

      // The epoch arrives after capture started but before the screenshot is attached.
      await creatorSession.syncFromProject(state.project.snapshot);
      expect(controller.attachPointEditSample(samplePayload)).toEqual({ ok: true });
      expect((dom.composerInput as unknown as { placeholder: string }).placeholder).toContain("位置参考图");
      // Submitting that old pre-epoch attachment still treats it as a pixel reference (never forges live binding)
      dom.composerInput!.value = "改成红色";
      await controller.handleComposerSubmit();
      expect(submitAgentTurn).toHaveBeenCalledTimes(1);
      expect(desktop.dispatchEditCommand).not.toHaveBeenCalled();
      expect(syncEntityCalls).toBe(0);
      controller.resetComposerAttachments();

      // 2. Capture AFTER epoch is proven, while Host doc STILL has 0 entities =>
      // first submit triggers ONE cold on-demand sync, re-verifies frame, dispatches live EditCommand, 0 extra AI turns!
      controller.resetLocalEditDiagnostics();
      expect(controller.attachPointEditSample({ ...samplePayload, captureStartedAtMs: performance.now() })).toEqual({ ok: true });
      expect((dom.composerInput as unknown as { placeholder: string }).placeholder).toContain("正在同步对象");
      dom.composerInput!.value = "改成红色";
      await controller.handleComposerSubmit();

      expect(syncEntityCalls).toBe(1);
      expect(submitAgentTurn).toHaveBeenCalledTimes(1);
      expect(desktop.dispatchEditCommand).toHaveBeenCalledTimes(1);
      expect(desktop.ackStageRevision).toHaveBeenCalledTimes(1);
      expect(notes.some((n) => n.text.includes("舞台已更新"))).toBe(true);
      expect(controller.getLocalEditDiagnostics()).toMatchObject({
        confirmedLive: 1,
        coldProjectionSyncCount: 1,
        runtimeUndeclared: 0,
        frameOrProjectInvalidated: 0,
        ackMismatch: 0,
      });

      // 3. Unmatched sentence increments sentenceUnmatched and falls back cleanly to AI
      const nextFrame: StageProjectionSnapshot = { ...runtimeFrame, appliedRevision: docRev, tick: 15 };
      runtimeFrame = nextFrame;
      (stage.bridge.readPointEditFrame as ReturnType<typeof vi.fn>).mockResolvedValue(nextFrame);
      (stage.bridge.getLastProjection as ReturnType<typeof vi.fn>) = vi.fn(() => nextFrame);
      const nextBinding = buildVerifiedPointEditEntityBinding({
        hit: nextFrame.objects[0]!,
        stableObjectRef: { sceneId: "arena-main", objectId: "hero-actor", label: "主角", kind: "player" },
        projectSessionId: preview.projectSessionId,
        preview,
        mountGeneration: 10,
        coordSpace: "game-content",
        normalizedPoint: { x: 0.47, y: 0.47 },
        projection: nextFrame,
      })!;
      expect(
        controller.attachPointEditSample({
          ...samplePayload,
          captureStartedAtMs: performance.now(),
          sample: { ...samplePayload.sample, snapshotTick: 15, appliedRevision: docRev },
          verifiedEntityBinding: nextBinding,
        }),
      ).toEqual({ ok: true });
      dom.composerInput!.value = "改成红色并且顺便加一个连击系统";
      await controller.handleComposerSubmit();
      expect(submitAgentTurn).toHaveBeenCalledTimes(2);
      expect(controller.getLocalEditDiagnostics().sentenceUnmatched).toBe(1);
    } finally {
      controller.disposePromptQueueAndRetry();
    }
  });
});
