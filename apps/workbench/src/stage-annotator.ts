import { MAX_ATTACHMENT_DATA_URL_LENGTH } from "./composer-attachments.js";

export type AnnotatorTool = "pen" | "circle" | "rect" | "arrow" | "text";

export const MAX_ANNOTATOR_EDGE_PX = 1400;
export const DEFAULT_ANNOTATOR_COLOR = "#ff4d4f";
export const DEFAULT_ANNOTATOR_STROKE_WIDTH = 4;
export const MIN_ANNOTATOR_STROKE_WIDTH = 1;
export const MAX_ANNOTATOR_STROKE_WIDTH = 64;

const BASE64_IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const BASE64_PNG_DATA_URL_RE = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i;

export interface ImagePoint {
  x: number;
  y: number;
}

export interface MappedImagePoint extends ImagePoint {
  inside: boolean;
}

export interface DisplayRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface AnnotationStroke {
  id: string;
  tool: AnnotatorTool;
  color: string;
  strokeWidth: number;
  points: ImagePoint[];
  text?: string;
  fontSize?: number;
}

export interface AnnotatorImageSource {
  readonly width: number;
  readonly height: number;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
}

export interface AnnotatorCanvasContextLike {
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(
    image: CanvasImageSource | AnnotatorImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  save(): void;
  restore(): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fill?(): void;
  closePath?(): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
  ): void;
  fillText(text: string, x: number, y: number): void;
  strokeText?(text: string, x: number, y: number): void;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textBaseline?: CanvasTextBaseline;
}

export type AnnotatorRenderContext = CanvasRenderingContext2D | AnnotatorCanvasContextLike;

export interface AnnotatorCanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): AnnotatorRenderContext | null;
  toDataURL(type?: string, quality?: number): string;
}

export interface StageAnnotatorSession {
  projectSessionId: string;
  stageGeneration: number;
}

export interface StageAnnotatorSnapshot {
  baseImageDataUrl: string | null;
  imageWidth: number;
  imageHeight: number;
  tool: AnnotatorTool;
  color: string;
  strokeWidth: number;
  strokes: readonly AnnotationStroke[];
  activeStroke: AnnotationStroke | null;
  canUndo: boolean;
  canRedo: boolean;
  session: StageAnnotatorSession | null;
}

export interface BeginStrokeOptions {
  tool?: AnnotatorTool;
  color?: string;
  strokeWidth?: number;
  text?: string;
  fontSize?: number;
}

export interface LoadBaseImageOptions {
  width?: number;
  height?: number;
  expectedSession?: StageAnnotatorSession;
  loadImage?: (dataUrl: string) => Promise<AnnotatorImageSource>;
}

export interface ExportAnnotatedPngOptions {
  maxEdgePx?: number;
  maxDataUrlLength?: number;
  expectedSession?: StageAnnotatorSession;
  createCanvas?: (width: number, height: number) => AnnotatorCanvasLike;
  loadImage?: (dataUrl: string) => Promise<AnnotatorImageSource>;
}

export interface StageAnnotatorControllerOptions {
  tool?: AnnotatorTool;
  color?: string;
  strokeWidth?: number;
  createCanvas?: (width: number, height: number) => AnnotatorCanvasLike;
  loadImage?: (dataUrl: string) => Promise<AnnotatorImageSource>;
  onChange?: (snapshot: StageAnnotatorSnapshot) => void;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function normalizeStrokeWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_ANNOTATOR_STROKE_WIDTH;
  return clamp(width, MIN_ANNOTATOR_STROKE_WIDTH, MAX_ANNOTATOR_STROKE_WIDTH);
}

function normalizeColor(color: string): string {
  const trimmed = color.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_ANNOTATOR_COLOR;
}

function cloneStroke(stroke: AnnotationStroke): AnnotationStroke {
  return {
    id: stroke.id,
    tool: stroke.tool,
    color: stroke.color,
    strokeWidth: stroke.strokeWidth,
    points: stroke.points.map((pt) => ({ x: pt.x, y: pt.y })),
    ...(stroke.text !== undefined ? { text: stroke.text } : {}),
    ...(stroke.fontSize !== undefined ? { fontSize: stroke.fontSize } : {}),
  };
}

type DrawableBaseImage = HTMLImageElement | HTMLCanvasElement;

function isDrawableBaseImage(value: unknown): value is DrawableBaseImage {
  if (!value || typeof value !== "object") return false;
  if (typeof HTMLImageElement !== "undefined" && value instanceof HTMLImageElement) return true;
  if (typeof HTMLCanvasElement !== "undefined" && value instanceof HTMLCanvasElement) return true;
  return false;
}

export function resolveImageDimensions(image: AnnotatorImageSource): { width: number; height: number } {
  const width =
    typeof image.naturalWidth === "number" && image.naturalWidth > 0 ? image.naturalWidth : image.width;
  const height =
    typeof image.naturalHeight === "number" && image.naturalHeight > 0 ? image.naturalHeight : image.height;
  return { width, height };
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdgePx = MAX_ANNOTATOR_EDGE_PX,
): { width: number; height: number; scale: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("Base image dimensions must be positive finite numbers");
  }
  const cappedEdge = clamp(Math.floor(maxEdgePx), 1, MAX_ANNOTATOR_EDGE_PX);
  const longest = Math.max(width, height);
  const scale = longest > cappedEdge ? cappedEdge / longest : 1;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}

export function validateAnnotatedPngDataUrl(
  dataUrl: string,
  maxLength = MAX_ATTACHMENT_DATA_URL_LENGTH,
): { ok: true; dataUrl: string } | { ok: false; reason: string } {
  const trimmed = typeof dataUrl === "string" ? dataUrl.trim() : "";
  const effectiveMax = Math.min(
    MAX_ATTACHMENT_DATA_URL_LENGTH,
    Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : MAX_ATTACHMENT_DATA_URL_LENGTH,
  );
  if (trimmed.length < 24) {
    return { ok: false, reason: "Annotated PNG data URL is empty or invalid" };
  }
  if (trimmed.length > effectiveMax) {
    return {
      ok: false,
      reason: `Annotated PNG data URL length (${trimmed.length}) exceeds limit (${effectiveMax})`,
    };
  }
  if (!BASE64_PNG_DATA_URL_RE.test(trimmed)) {
    return { ok: false, reason: "Annotated output must be a valid base64 PNG data URL" };
  }
  return { ok: true, dataUrl: trimmed };
}

export function resolveContainedDisplayRect(
  displayRect: DisplayRectLike,
  contentWidth: number,
  contentHeight: number,
): DisplayRectLike {
  if (
    !Number.isFinite(displayRect.left) ||
    !Number.isFinite(displayRect.top) ||
    !Number.isFinite(displayRect.width) ||
    !Number.isFinite(displayRect.height) ||
    displayRect.width <= 0 ||
    displayRect.height <= 0 ||
    !Number.isFinite(contentWidth) ||
    !Number.isFinite(contentHeight) ||
    contentWidth <= 0 ||
    contentHeight <= 0
  ) {
    return {
      left: Number.isFinite(displayRect.left) ? displayRect.left : 0,
      top: Number.isFinite(displayRect.top) ? displayRect.top : 0,
      width: Math.max(0, Number.isFinite(displayRect.width) ? displayRect.width : 0),
      height: Math.max(0, Number.isFinite(displayRect.height) ? displayRect.height : 0),
    };
  }
  const contentAspect = contentWidth / contentHeight;
  const rectAspect = displayRect.width / displayRect.height;
  let width = displayRect.width;
  let height = displayRect.height;
  let left = displayRect.left;
  let top = displayRect.top;
  if (rectAspect > contentAspect) {
    width = displayRect.height * contentAspect;
    left = displayRect.left + (displayRect.width - width) / 2;
  } else if (rectAspect < contentAspect) {
    height = displayRect.width / contentAspect;
    top = displayRect.top + (displayRect.height - height) / 2;
  }
  return { left, top, width, height };
}

export function mapClientPointToImagePoint(
  clientX: number,
  clientY: number,
  displayRect: DisplayRectLike,
  imageWidth: number,
  imageHeight: number,
  opts?: { fitMode?: "fill" | "contain" },
): MappedImagePoint {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(displayRect.left) ||
    !Number.isFinite(displayRect.top) ||
    !Number.isFinite(displayRect.width) ||
    !Number.isFinite(displayRect.height) ||
    displayRect.width <= 0 ||
    displayRect.height <= 0 ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return { x: 0, y: 0, inside: false };
  }

  const effective =
    opts?.fitMode === "contain"
      ? resolveContainedDisplayRect(displayRect, imageWidth, imageHeight)
      : displayRect;

  const normX = (clientX - effective.left) / effective.width;
  const normY = (clientY - effective.top) / effective.height;
  const inside = normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1;
  return {
    x: clamp(normX, 0, 1) * imageWidth,
    y: clamp(normY, 0, 1) * imageHeight,
    inside,
  };
}

export function renderAnnotationStrokes(
  ctx: AnnotatorRenderContext,
  strokes: readonly AnnotationStroke[],
  scale = 1,
): void {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  for (const stroke of strokes) {
    const first = stroke.points[0];
    if (!first) continue;
    const last = stroke.points[stroke.points.length - 1] ?? first;

    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = Math.max(1, stroke.strokeWidth * s);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (stroke.tool === "pen") {
      ctx.beginPath();
      ctx.moveTo(first.x * s, first.y * s);
      if (stroke.points.length === 1) {
        ctx.lineTo(first.x * s + 0.01, first.y * s + 0.01);
      } else {
        for (let i = 1; i < stroke.points.length; i++) {
          const pt = stroke.points[i];
          if (pt) ctx.lineTo(pt.x * s, pt.y * s);
        }
      }
      ctx.stroke();
    } else if (stroke.tool === "rect") {
      const x = Math.min(first.x, last.x) * s;
      const y = Math.min(first.y, last.y) * s;
      const w = Math.abs(last.x - first.x) * s;
      const h = Math.abs(last.y - first.y) * s;
      ctx.strokeRect(x, y, w, h);
    } else if (stroke.tool === "circle") {
      const cx = ((first.x + last.x) / 2) * s;
      const cy = ((first.y + last.y) / 2) * s;
      const rx = Math.max(0.5, (Math.abs(last.x - first.x) / 2) * s);
      const ry = Math.max(0.5, (Math.abs(last.y - first.y) / 2) * s);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (stroke.tool === "arrow") {
      const x0 = first.x * s;
      const y0 = first.y * s;
      const x1 = last.x * s;
      const y1 = last.y * s;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();

      const dx = x1 - x0;
      const dy = y1 - y0;
      if (Math.hypot(dx, dy) > 0.5) {
        const angle = Math.atan2(dy, dx);
        const headLen = Math.max(10 * s, stroke.strokeWidth * 3.5 * s);
        const wingAngle = Math.PI / 6;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - headLen * Math.cos(angle - wingAngle), y1 - headLen * Math.sin(angle - wingAngle));
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - headLen * Math.cos(angle + wingAngle), y1 - headLen * Math.sin(angle + wingAngle));
        ctx.stroke();
      }
    } else if (stroke.tool === "text") {
      const label = stroke.text?.trim() ?? "";
      if (label.length > 0) {
        const fontSize = Math.max(12, Math.round((stroke.fontSize ?? Math.max(16, stroke.strokeWidth * 4)) * s));
        ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
        ctx.textBaseline = "top";
        if (typeof ctx.strokeText === "function") {
          ctx.strokeStyle = "rgba(0, 0, 0, 0.72)";
          ctx.lineWidth = Math.max(2, Math.round(fontSize * 0.14));
          ctx.strokeText(label, first.x * s, first.y * s);
        }
        ctx.fillStyle = stroke.color;
        ctx.fillText(label, first.x * s, first.y * s);
      }
    }

    ctx.restore();
  }
}

function defaultLoadImage(dataUrl: string): Promise<AnnotatorImageSource> {
  if (typeof Image === "undefined") {
    return Promise.reject(new Error("Image decoding requires a browser environment or loadImage override"));
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode stage annotation base image"));
    img.src = dataUrl;
  });
}

function defaultCreateCanvas(width: number, height: number): AnnotatorCanvasLike {
  if (typeof document === "undefined") {
    throw new Error("Canvas creation requires a browser environment or createCanvas override");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export async function exportAnnotatedPngDataUrl(
  baseImageDataUrl: string,
  strokes: readonly AnnotationStroke[],
  opts?: ExportAnnotatedPngOptions,
): Promise<string> {
  const trimmedInput = typeof baseImageDataUrl === "string" ? baseImageDataUrl.trim() : "";
  if (
    trimmedInput.length < 20 ||
    trimmedInput.length > MAX_ATTACHMENT_DATA_URL_LENGTH ||
    !BASE64_IMAGE_DATA_URL_RE.test(trimmedInput)
  ) {
    throw new Error("Base image must be a valid base64 PNG/JPEG/WebP data URL");
  }

  const loader = opts?.loadImage ?? defaultLoadImage;
  const baseImage = await loader(trimmedInput);
  const { width: srcW, height: srcH } = resolveImageDimensions(baseImage);
  const scaled = computeScaledDimensions(srcW, srcH, opts?.maxEdgePx ?? MAX_ANNOTATOR_EDGE_PX);

  const canvasFactory = opts?.createCanvas ?? defaultCreateCanvas;
  const canvas = canvasFactory(scaled.width, scaled.height);
  canvas.width = scaled.width;
  canvas.height = scaled.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to obtain 2D canvas context for annotated PNG export");
  }
  ctx.clearRect(0, 0, scaled.width, scaled.height);
  ctx.drawImage(baseImage as CanvasImageSource, 0, 0, scaled.width, scaled.height);
  renderAnnotationStrokes(ctx, strokes, scaled.scale);

  const outDataUrl = canvas.toDataURL("image/png");
  const validated = validateAnnotatedPngDataUrl(
    outDataUrl,
    opts?.maxDataUrlLength ?? MAX_ATTACHMENT_DATA_URL_LENGTH,
  );
  if (!validated.ok) {
    throw new Error(validated.reason);
  }
  return validated.dataUrl;
}

export class StageAnnotatorController {
  private baseImageDataUrl: string | null = null;
  private baseImage: DrawableBaseImage | null = null;
  private baseWidth = 0;
  private baseHeight = 0;
  private tool: AnnotatorTool;
  private color: string;
  private strokeWidth: number;
  private strokes: AnnotationStroke[] = [];
  private redoStack: AnnotationStroke[] = [];
  private activeStroke: AnnotationStroke | null = null;
  private strokeSeq = 0;
  private session: StageAnnotatorSession | null = null;
  private readonly createCanvasFn: ((width: number, height: number) => AnnotatorCanvasLike) | undefined;
  private readonly loadImageFn: ((dataUrl: string) => Promise<AnnotatorImageSource>) | undefined;
  private readonly onChange: ((snapshot: StageAnnotatorSnapshot) => void) | undefined;

  constructor(opts?: StageAnnotatorControllerOptions) {
    this.tool = opts?.tool ?? "pen";
    this.color = normalizeColor(opts?.color ?? DEFAULT_ANNOTATOR_COLOR);
    this.strokeWidth = normalizeStrokeWidth(opts?.strokeWidth ?? DEFAULT_ANNOTATOR_STROKE_WIDTH);
    this.createCanvasFn = opts?.createCanvas;
    this.loadImageFn = opts?.loadImage;
    this.onChange = opts?.onChange;
  }

  bindSession(projectSessionId: string, stageGeneration: number): void {
    const trimmed = projectSessionId.trim();
    if (!trimmed || !Number.isSafeInteger(stageGeneration) || stageGeneration < 0) {
      throw new Error("Invalid session binding parameters");
    }
    if (
      this.session &&
      this.session.projectSessionId === trimmed &&
      this.session.stageGeneration === stageGeneration
    ) {
      return;
    }
    this.session = { projectSessionId: trimmed, stageGeneration };
    this.resetImage();
  }

  unbindSession(): void {
    this.session = null;
    this.resetImage();
  }

  private resetImage(): void {
    this.baseImageDataUrl = null;
    this.baseImage = null;
    this.baseWidth = 0;
    this.baseHeight = 0;
    this.strokes = [];
    this.redoStack = [];
    this.activeStroke = null;
    this.emitChange();
  }

  isSessionCurrent(projectSessionId: string, stageGeneration: number): boolean {
    return (
      this.session !== null &&
      this.session.projectSessionId === projectSessionId &&
      this.session.stageGeneration === stageGeneration
    );
  }

  getSession(): StageAnnotatorSession | null {
    return this.session ? { ...this.session } : null;
  }

  async loadBaseImage(
    dataUrl: string,
    opts?: LoadBaseImageOptions,
  ): Promise<{ width: number; height: number }> {
    const trimmed = typeof dataUrl === "string" ? dataUrl.trim() : "";
    if (
      trimmed.length < 20 ||
      trimmed.length > MAX_ATTACHMENT_DATA_URL_LENGTH ||
      !BASE64_IMAGE_DATA_URL_RE.test(trimmed)
    ) {
      throw new Error("Base image must be a valid base64 PNG/JPEG/WebP data URL");
    }

    const fence = opts?.expectedSession ?? (this.session ? { ...this.session } : null);
    if (opts?.expectedSession && !this.isSessionCurrent(opts.expectedSession.projectSessionId, opts.expectedSession.stageGeneration)) {
      throw new Error("Stale stage annotator session rejected");
    }

    let drawableImage: DrawableBaseImage | null = null;
    let dims: { width: number; height: number };
    if (
      typeof opts?.width === "number" &&
      typeof opts?.height === "number" &&
      Number.isFinite(opts.width) &&
      Number.isFinite(opts.height) &&
      opts.width > 0 &&
      opts.height > 0 &&
      !opts.loadImage
    ) {
      dims = { width: opts.width, height: opts.height };
    } else {
      const loader = opts?.loadImage ?? this.loadImageFn ?? defaultLoadImage;
      const decoded = await loader(trimmed);
      dims = resolveImageDimensions(decoded);
      if (isDrawableBaseImage(decoded)) {
        drawableImage = decoded;
      }
    }

    if (fence && !this.isSessionCurrent(fence.projectSessionId, fence.stageGeneration)) {
      throw new Error("Stage annotator session changed while loading base image");
    }

    if (!Number.isFinite(dims.width) || !Number.isFinite(dims.height) || dims.width <= 0 || dims.height <= 0) {
      throw new Error("Decoded base image has invalid dimensions");
    }

    this.baseImageDataUrl = trimmed;
    this.baseImage = drawableImage;
    this.baseWidth = dims.width;
    this.baseHeight = dims.height;
    this.strokes = [];
    this.redoStack = [];
    this.activeStroke = null;
    this.emitChange();
    return dims;
  }

  clientToImagePoint(
    clientX: number,
    clientY: number,
    displayRect: DisplayRectLike,
    opts?: { fitMode?: "fill" | "contain" },
  ): MappedImagePoint {
    return mapClientPointToImagePoint(
      clientX,
      clientY,
      displayRect,
      this.baseWidth,
      this.baseHeight,
      opts,
    );
  }

  setTool(tool: AnnotatorTool): void {
    this.tool = tool;
    this.emitChange();
  }

  setColor(color: string): void {
    this.color = normalizeColor(color);
    this.emitChange();
  }

  setStrokeWidth(width: number): void {
    this.strokeWidth = normalizeStrokeWidth(width);
    this.emitChange();
  }

  beginStroke(pt: ImagePoint, opts?: BeginStrokeOptions): AnnotationStroke {
    const clamped = this.clampPoint(pt);
    const tool = opts?.tool ?? this.tool;
    const stroke: AnnotationStroke = {
      id: `stroke-${++this.strokeSeq}`,
      tool,
      color: normalizeColor(opts?.color ?? this.color),
      strokeWidth: normalizeStrokeWidth(opts?.strokeWidth ?? this.strokeWidth),
      points: [clamped],
      ...(opts?.text !== undefined ? { text: opts.text } : {}),
      ...(opts?.fontSize !== undefined && Number.isFinite(opts.fontSize) && opts.fontSize > 0
        ? { fontSize: opts.fontSize }
        : {}),
    };
    this.activeStroke = stroke;
    this.emitChange();
    return cloneStroke(stroke);
  }

  appendPoint(pt: ImagePoint): AnnotationStroke | null {
    if (!this.activeStroke) return null;
    const clamped = this.clampPoint(pt);
    const { tool, points } = this.activeStroke;
    if (tool === "pen") {
      const prev = points[points.length - 1];
      if (!prev || prev.x !== clamped.x || prev.y !== clamped.y) {
        points.push(clamped);
      }
    } else if (tool === "text") {
      points[0] = clamped;
    } else {
      const start = points[0] ?? clamped;
      this.activeStroke.points = [start, clamped];
    }
    this.emitChange();
    return cloneStroke(this.activeStroke);
  }

  endStroke(): AnnotationStroke | null {
    if (!this.activeStroke) return null;
    const finished = this.activeStroke;
    this.activeStroke = null;
    if (finished.tool === "text" && !(finished.text && finished.text.trim().length > 0)) {
      this.emitChange();
      return null;
    }
    if (finished.points.length === 0) {
      this.emitChange();
      return null;
    }
    const committed = cloneStroke(finished);
    this.strokes.push(committed);
    this.redoStack = [];
    this.emitChange();
    return cloneStroke(committed);
  }

  undo(): boolean {
    if (this.activeStroke) {
      this.activeStroke = null;
    }
    const removed = this.strokes.pop();
    if (!removed) return false;
    this.redoStack.push(removed);
    this.emitChange();
    return true;
  }

  redo(): boolean {
    const restored = this.redoStack.pop();
    if (!restored) return false;
    this.strokes.push(restored);
    this.emitChange();
    return true;
  }

  clear(): void {
    if (this.strokes.length === 0 && this.redoStack.length === 0 && this.activeStroke === null) {
      return;
    }
    this.strokes = [];
    this.redoStack = [];
    this.activeStroke = null;
    this.emitChange();
  }

  getSnapshot(): StageAnnotatorSnapshot {
    return {
      baseImageDataUrl: this.baseImageDataUrl,
      imageWidth: this.baseWidth,
      imageHeight: this.baseHeight,
      tool: this.tool,
      color: this.color,
      strokeWidth: this.strokeWidth,
      strokes: this.strokes.map(cloneStroke),
      activeStroke: this.activeStroke ? cloneStroke(this.activeStroke) : null,
      canUndo: this.strokes.length > 0,
      canRedo: this.redoStack.length > 0,
      session: this.session ? { ...this.session } : null,
    };
  }

  renderToCanvas(
    ctx: AnnotatorRenderContext,
    baseImage?: AnnotatorImageSource | null,
    opts?: { scale?: number; clear?: boolean },
  ): void {
    const s = opts?.scale !== undefined && Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : 1;
    const img = baseImage !== undefined ? baseImage : this.baseImage;
    const width = this.baseWidth > 0 ? this.baseWidth : img ? resolveImageDimensions(img).width : 0;
    const height = this.baseHeight > 0 ? this.baseHeight : img ? resolveImageDimensions(img).height : 0;
    if (opts?.clear !== false && width > 0 && height > 0) {
      ctx.clearRect(0, 0, Math.round(width * s), Math.round(height * s));
    }
    if (img && width > 0 && height > 0) {
      ctx.drawImage(img as CanvasImageSource, 0, 0, Math.round(width * s), Math.round(height * s));
    }
    const allStrokes = this.activeStroke ? [...this.strokes, this.activeStroke] : this.strokes;
    renderAnnotationStrokes(ctx, allStrokes, s);
  }

  async exportAnnotatedPngDataUrl(opts?: ExportAnnotatedPngOptions): Promise<string> {
    if (
      opts?.expectedSession &&
      !this.isSessionCurrent(opts.expectedSession.projectSessionId, opts.expectedSession.stageGeneration)
    ) {
      throw new Error("Stale stage annotator session rejected during export");
    }
    if (!this.baseImageDataUrl) {
      throw new Error("Cannot export annotation before loading a base stage image");
    }
    const fence = opts?.expectedSession ?? (this.session ? { ...this.session } : null);
    const cachedImage = this.baseImage;
    const loadImage =
      opts?.loadImage ??
      (cachedImage ? async () => cachedImage : this.loadImageFn);
    const createCanvas = opts?.createCanvas ?? this.createCanvasFn;

    const exportOpts: ExportAnnotatedPngOptions = {
      ...(opts?.maxEdgePx !== undefined ? { maxEdgePx: opts.maxEdgePx } : {}),
      ...(opts?.maxDataUrlLength !== undefined ? { maxDataUrlLength: opts.maxDataUrlLength } : {}),
      ...(createCanvas ? { createCanvas } : {}),
      ...(loadImage ? { loadImage } : {}),
    };

    const result = await exportAnnotatedPngDataUrl(
      this.baseImageDataUrl,
      this.strokes,
      exportOpts,
    );

    if (fence && !this.isSessionCurrent(fence.projectSessionId, fence.stageGeneration)) {
      throw new Error("Stage annotator session changed during export");
    }
    return result;
  }

  private clampPoint(pt: ImagePoint): ImagePoint {
    const maxW = this.baseWidth > 0 ? this.baseWidth : Number.POSITIVE_INFINITY;
    const maxH = this.baseHeight > 0 ? this.baseHeight : Number.POSITIVE_INFINITY;
    return {
      x: clamp(pt.x, 0, maxW),
      y: clamp(pt.y, 0, maxH),
    };
  }

  private emitChange(): void {
    this.onChange?.(this.getSnapshot());
  }
}
