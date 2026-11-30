import { describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_DATA_URL_LENGTH } from "./composer-attachments.js";
import {
  MAX_ANNOTATOR_EDGE_PX,
  StageAnnotatorController,
  computeScaledDimensions,
  exportAnnotatedPngDataUrl,
  mapClientPointToImagePoint,
  renderAnnotationStrokes,
  validateAnnotatedPngDataUrl,
  type AnnotatorCanvasContextLike,
  type AnnotatorCanvasLike,
  type AnnotationStroke,
} from "./stage-annotator.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

interface MockDrawCall {
  op: string;
  args: unknown[];
}

function createMockContext(): {
  ctx: AnnotatorCanvasContextLike;
  calls: MockDrawCall[];
} {
  const calls: MockDrawCall[] = [];
  const ctx: AnnotatorCanvasContextLike = {
    strokeStyle: "#000",
    fillStyle: "#000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "10px sans-serif",
    textBaseline: "alphabetic",
    clearRect: (...args) => {
      calls.push({ op: "clearRect", args });
    },
    drawImage: (...args) => {
      calls.push({ op: "drawImage", args });
    },
    save: () => {
      calls.push({ op: "save", args: [] });
    },
    restore: () => {
      calls.push({ op: "restore", args: [] });
    },
    beginPath: () => {
      calls.push({ op: "beginPath", args: [] });
    },
    moveTo: (...args) => {
      calls.push({ op: "moveTo", args });
    },
    lineTo: (...args) => {
      calls.push({ op: "lineTo", args });
    },
    stroke: () => {
      calls.push({ op: "stroke", args: [] });
    },
    strokeRect: (...args) => {
      calls.push({ op: "strokeRect", args });
    },
    ellipse: (...args) => {
      calls.push({ op: "ellipse", args });
    },
    fillText: (...args) => {
      calls.push({ op: "fillText", args });
    },
    strokeText: (...args) => {
      calls.push({ op: "strokeText", args });
    },
  };
  return { ctx, calls };
}

function createMockCanvasFactory(outDataUrl = TINY_PNG_DATA_URL): {
  createCanvas: (w: number, h: number) => AnnotatorCanvasLike;
  created: Array<{ width: number; height: number; calls: MockDrawCall[] }>;
} {
  const created: Array<{ width: number; height: number; calls: MockDrawCall[] }> = [];
  const createCanvas = (width: number, height: number): AnnotatorCanvasLike => {
    const { ctx, calls } = createMockContext();
    const record = { width, height, calls };
    created.push(record);
    return {
      get width() {
        return record.width;
      },
      set width(v: number) {
        record.width = v;
      },
      get height() {
        return record.height;
      },
      set height(v: number) {
        record.height = v;
      },
      getContext: () => ctx,
      toDataURL: () => outDataUrl,
    };
  };
  return { createCanvas, created };
}

describe("stage-annotator", () => {
  it("maps client coordinates into invariant image-pixel space across resize, zoom, and DPR changes", async () => {
    const ctrl = new StageAnnotatorController();
    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 1280, height: 720 });

    // Standard 1x layout
    const p1 = ctrl.clientToImagePoint(420, 230, { left: 100, top: 50, width: 640, height: 360 });
    expect(p1).toEqual({ x: 640, y: 360, inside: true });

    // Resized window (50% CSS display box)
    const p2 = ctrl.clientToImagePoint(180, 100, { left: 20, top: 10, width: 320, height: 180 });
    expect(p2).toEqual({ x: 640, y: 360, inside: true });

    // Zoomed 1.5x / HiDPI CSS bounding rect
    const p3 = ctrl.clientToImagePoint(390, 210, { left: 150, top: 75, width: 960, height: 540 });
    expect(p3).toEqual({ x: 320, y: 180, inside: true });

    // Clamping outside display rect
    const pOut = ctrl.clientToImagePoint(2000, -40, { left: 100, top: 50, width: 640, height: 360 });
    expect(pOut).toEqual({ x: 1280, y: 0, inside: false });

    // Contain letterboxing (16:9 image inside 800x800 square box -> active height 450, top offset 175)
    const pContain = mapClientPointToImagePoint(
      400,
      400,
      { left: 0, top: 0, width: 800, height: 800 },
      1280,
      720,
      { fitMode: "contain" },
    );
    expect(pContain).toEqual({ x: 640, y: 360, inside: true });

    // Strokes remain stored in [0..1280, 0..720] regardless of later display rect changes
    ctrl.beginStroke(p1);
    ctrl.appendPoint(p3);
    const committed = ctrl.endStroke();
    expect(committed?.points).toEqual([
      { x: 640, y: 360 },
      { x: 320, y: 180 },
    ]);
  });

  it("supports undo, redo, branch overwrite, and clear cleanly", async () => {
    const ctrl = new StageAnnotatorController();
    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 800, height: 600 });

    ctrl.setTool("pen");
    ctrl.setColor("#22c55e");
    ctrl.setStrokeWidth(6);

    ctrl.beginStroke({ x: 10, y: 10 });
    ctrl.appendPoint({ x: 40, y: 40 });
    ctrl.endStroke();

    ctrl.setTool("rect");
    ctrl.beginStroke({ x: 100, y: 100 });
    ctrl.appendPoint({ x: 200, y: 180 });
    ctrl.endStroke();

    expect(ctrl.getSnapshot().strokes).toHaveLength(2);
    expect(ctrl.getSnapshot().canUndo).toBe(true);
    expect(ctrl.getSnapshot().canRedo).toBe(false);

    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getSnapshot().strokes).toHaveLength(1);
    expect(ctrl.getSnapshot().canRedo).toBe(true);

    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getSnapshot().strokes).toHaveLength(2);
    expect(ctrl.getSnapshot().canRedo).toBe(false);

    // New stroke after undo clears redo stack
    expect(ctrl.undo()).toBe(true);
    ctrl.setTool("circle");
    ctrl.beginStroke({ x: 50, y: 50 });
    ctrl.appendPoint({ x: 90, y: 90 });
    ctrl.endStroke();
    expect(ctrl.getSnapshot().canRedo).toBe(false);
    expect(ctrl.redo()).toBe(false);

    // Empty text stroke is discarded
    ctrl.beginStroke({ x: 20, y: 20 }, { tool: "text", text: "   " });
    expect(ctrl.endStroke()).toBeNull();
    expect(ctrl.getSnapshot().strokes).toHaveLength(2);

    ctrl.clear();
    expect(ctrl.getSnapshot().strokes).toHaveLength(0);
    expect(ctrl.getSnapshot().canUndo).toBe(false);
    expect(ctrl.getSnapshot().canRedo).toBe(false);
    expect(ctrl.undo()).toBe(false);
  });

  it("renders pen, rect, circle, arrow, and text strokes with expected Canvas2D calls", async () => {
    const strokes: AnnotationStroke[] = [
      {
        id: "s1",
        tool: "pen",
        color: "#ff4d4f",
        strokeWidth: 4,
        points: [
          { x: 10, y: 20 },
          { x: 30, y: 40 },
          { x: 60, y: 55 },
        ],
      },
      {
        id: "s2",
        tool: "rect",
        color: "#38bdf8",
        strokeWidth: 3,
        points: [
          { x: 200, y: 150 },
          { x: 120, y: 80 },
        ],
      },
      {
        id: "s3",
        tool: "circle",
        color: "#facc15",
        strokeWidth: 3,
        points: [
          { x: 300, y: 200 },
          { x: 380, y: 260 },
        ],
      },
      {
        id: "s4",
        tool: "arrow",
        color: "#a855f7",
        strokeWidth: 5,
        points: [
          { x: 400, y: 100 },
          { x: 520, y: 100 },
        ],
      },
      {
        id: "s5",
        tool: "text",
        color: "#ffffff",
        strokeWidth: 4,
        points: [{ x: 40, y: 300 }],
        text: "Fix hitbox",
        fontSize: 20,
      },
    ];

    const { ctx, calls } = createMockContext();
    renderAnnotationStrokes(ctx, strokes);

    expect(calls.filter((c) => c.op === "save")).toHaveLength(5);
    expect(calls.filter((c) => c.op === "restore")).toHaveLength(5);

    // Rect normalized to top-left (120, 80) with size (80, 70)
    expect(calls.find((c) => c.op === "strokeRect")?.args).toEqual([120, 80, 80, 70]);

    // Circle center (340, 230), radii (40, 30)
    expect(calls.find((c) => c.op === "ellipse")?.args).toEqual([
      340,
      230,
      40,
      30,
      0,
      0,
      Math.PI * 2,
    ]);

    // Arrow draws shaft + two arrowhead wings (3 moveTo calls for arrow alone)
    const arrowMoves = calls.filter(
      (c) => c.op === "moveTo" && (c.args[0] === 400 || c.args[0] === 520),
    );
    expect(arrowMoves.length).toBeGreaterThanOrEqual(3);

    // Text draws stroke outline + fillText
    expect(calls.find((c) => c.op === "strokeText")?.args).toEqual(["Fix hitbox", 40, 300]);
    expect(calls.find((c) => c.op === "fillText")?.args).toEqual(["Fix hitbox", 40, 300]);

    // loadBaseImage(url, { width, height }) stores dimensions separately without caching a non-drawable plain object
    const ctrl = new StageAnnotatorController();
    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 640, height: 360 });
    ctrl.beginStroke({ x: 10, y: 10 }, { tool: "rect" });
    ctrl.appendPoint({ x: 60, y: 40 });
    const renderWithoutDrawable = createMockContext();
    ctrl.renderToCanvas(renderWithoutDrawable.ctx);
    expect(renderWithoutDrawable.calls.some((c) => c.op === "clearRect")).toBe(true);
    expect(renderWithoutDrawable.calls.some((c) => c.op === "drawImage")).toBe(false);
    expect(renderWithoutDrawable.calls.some((c) => c.op === "strokeRect")).toBe(true);

    // renderToCanvas draws explicit base image + strokes when provided
    const renderWithImage = createMockContext();
    ctrl.renderToCanvas(renderWithImage.ctx, { width: 640, height: 360 });
    expect(renderWithImage.calls.some((c) => c.op === "clearRect")).toBe(true);
    expect(renderWithImage.calls.some((c) => c.op === "drawImage")).toBe(true);
    expect(renderWithImage.calls.some((c) => c.op === "strokeRect")).toBe(true);
  });

  it("enforces project session & stage generation fencing across async loads and exports", async () => {
    const ctrl = new StageAnnotatorController();
    ctrl.bindSession("proj-session-1", 1);
    expect(ctrl.isSessionCurrent("proj-session-1", 1)).toBe(true);
    expect(ctrl.isSessionCurrent("proj-session-1", 2)).toBe(false);

    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 800, height: 600 });
    ctrl.beginStroke({ x: 20, y: 20 });
    ctrl.endStroke();
    expect(ctrl.getSnapshot().strokes).toHaveLength(1);

    // Rebinding same session & generation keeps strokes
    ctrl.bindSession("proj-session-1", 1);
    expect(ctrl.getSnapshot().strokes).toHaveLength(1);

    // Switching stage generation clears old image & strokes
    ctrl.bindSession("proj-session-1", 2);
    expect(ctrl.getSnapshot().strokes).toHaveLength(0);
    expect(ctrl.getSnapshot().baseImageDataUrl).toBeNull();

    // Async loadBaseImage aborted cleanly if generation advances mid-flight
    let resolveImg!: (img: { width: number; height: number }) => void;
    const pendingLoad = ctrl.loadBaseImage(TINY_PNG_DATA_URL, {
      loadImage: () =>
        new Promise((resolve) => {
          resolveImg = resolve;
        }),
    });
    ctrl.bindSession("proj-session-2", 1);
    resolveImg({ width: 800, height: 600 });
    await expect(pendingLoad).rejects.toThrow(/session changed/i);
    expect(ctrl.getSnapshot().baseImageDataUrl).toBeNull();

    // Export rejects stale expectedSession
    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 800, height: 600 });
    const { createCanvas } = createMockCanvasFactory();
    await expect(
      ctrl.exportAnnotatedPngDataUrl({
        expectedSession: { projectSessionId: "proj-session-1", stageGeneration: 1 },
        createCanvas,
      }),
    ).rejects.toThrow(/stale/i);
  });

  it("clears the old image and rejects a delayed export when the annotator is dismissed", async () => {
    const { createCanvas } = createMockCanvasFactory();
    const ctrl = new StageAnnotatorController({ createCanvas });
    ctrl.bindSession("project", 1);
    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 640, height: 360 });
    let decode!: (image: { width: number; height: number }) => void;
    const exportResult = ctrl.exportAnnotatedPngDataUrl({
      expectedSession: { projectSessionId: "project", stageGeneration: 1 },
      loadImage: () => new Promise((resolve) => { decode = resolve; }),
    });
    ctrl.unbindSession();
    expect(ctrl.getSession()).toBeNull();
    expect(ctrl.getSnapshot()).toMatchObject({ baseImageDataUrl: null, imageWidth: 0, imageHeight: 0, strokes: [] });
    decode({ width: 640, height: 360 });
    await expect(exportResult).rejects.toThrow(/session changed/i);
  });

  it("caps exported dimensions at 1400px longest edge and validates PNG data URL length", async () => {
    expect(computeScaledDimensions(2800, 1400)).toEqual({
      width: MAX_ANNOTATOR_EDGE_PX,
      height: 700,
      scale: 0.5,
    });
    expect(computeScaledDimensions(640, 480)).toEqual({
      width: 640,
      height: 480,
      scale: 1,
    });

    const { createCanvas, created } = createMockCanvasFactory(TINY_PNG_DATA_URL);
    const out = await exportAnnotatedPngDataUrl(
      TINY_PNG_DATA_URL,
      [
        {
          id: "r1",
          tool: "rect",
          color: "#ff0000",
          strokeWidth: 4,
          points: [
            { x: 200, y: 100 },
            { x: 600, y: 500 },
          ],
        },
      ],
      {
        createCanvas,
        loadImage: async () => ({ width: 2800, height: 1400 }),
      },
    );
    expect(out).toBe(TINY_PNG_DATA_URL);
    expect(created[0]?.width).toBe(1400);
    expect(created[0]?.height).toBe(700);
    expect(created[0]?.calls.find((c) => c.op === "strokeRect")?.args).toEqual([100, 50, 200, 200]);

    // Reject oversized data URL against MAX_ATTACHMENT_DATA_URL_LENGTH
    const oversized = `data:image/png;base64,${"A".repeat(MAX_ATTACHMENT_DATA_URL_LENGTH)}`;
    const checkOver = validateAnnotatedPngDataUrl(oversized);
    expect(checkOver.ok).toBe(false);

    // Reject non-PNG export output
    const badCanvas = createMockCanvasFactory("data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/");
    await expect(
      exportAnnotatedPngDataUrl(TINY_PNG_DATA_URL, [], {
        createCanvas: badCanvas.createCanvas,
        loadImage: async () => ({ width: 400, height: 300 }),
      }),
    ).rejects.toThrow(/PNG data URL/i);

    // Reject custom maxDataUrlLength cap (and verify loadImage is invoked because { width, height } was not cached as drawable)
    const strictCanvas = createMockCanvasFactory(TINY_PNG_DATA_URL);
    const onChange = vi.fn();
    const loadImageSpy = vi.fn(async () => ({ width: 400, height: 300 }));
    const ctrl = new StageAnnotatorController({
      createCanvas: strictCanvas.createCanvas,
      loadImage: loadImageSpy,
      onChange,
    });
    await ctrl.loadBaseImage(TINY_PNG_DATA_URL, { width: 400, height: 300 });
    expect(loadImageSpy).toHaveBeenCalledTimes(0);
    await expect(
      ctrl.exportAnnotatedPngDataUrl({ maxDataUrlLength: 40 }),
    ).rejects.toThrow(/exceeds limit/i);
    expect(loadImageSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalled();
  });
});
