import { StableObjectRefSchema, type StableObjectRef } from "@pressmake/protocol";
import { matchesPointEditFrame, type PointEditFrameIdentity } from "./bridge-client.js";
import {
  computeScaledDimensions,
  resolveImageDimensions,
  validateAnnotatedPngDataUrl,
  type AnnotatorImageSource,
  type DisplayRectLike,
} from "./stage-annotator.js";
import type { PreviewSessionInfo, ProjectedStageObject, StageProjectionSnapshot } from "./types.js";

export const POINT_EDIT_DRAG_THRESHOLD_PX = 8;
export const POINT_EDIT_DEFAULT_POINT_BOX = 0.08;
export const POINT_EDIT_MIN_NORMALIZED_SIZE = 0.005;
export const POINT_EDIT_MAX_CROP_EDGE_PX = 1024;
export const POINT_EDIT_DRAFT_PREFIX = "[指哪改哪定位]";

export type PointEditCoordSpace = "game-content" | "iframe";
export type PointEditInteractionKind = "point" | "region";

export interface StagePointEditNormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface StagePointEditViewportCss {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly pageZoom: number;
}

export interface StagePointEditImagePx {
  readonly width: number;
  readonly height: number;
}

export interface StagePointEditSelectedObject {
  readonly stableObjectId: string;
  readonly assetSlotId?: string;
  readonly label: string;
  readonly kind: string;
  readonly sceneId: string;
  readonly screenBounds?: StagePointEditNormalizedRect;
}

export interface StagePointEditSample {
  readonly projectSessionId: string;
  readonly mountGeneration: number;
  readonly revision?: number;
  readonly candidateId?: string;
  readonly artifactDigestHex: string;
  readonly sceneId?: string;
  readonly seed?: number;
  readonly snapshotTick?: number;
  readonly coordSpace: PointEditCoordSpace;
  readonly interactionKind: PointEditInteractionKind;
  readonly viewportCss: StagePointEditViewportCss;
  readonly imagePx: StagePointEditImagePx;
  readonly normalizedRect: StagePointEditNormalizedRect;
  readonly normalizedPoint?: { readonly x: number; readonly y: number };
  readonly selectedObject?: StagePointEditSelectedObject;
}

export interface PointEditBorderInsets {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface ResolvedGameContentRect {
  readonly contentRect: DisplayRectLike;
  readonly coordSpace: PointEditCoordSpace;
}

export interface ImageCropLayout {
  readonly cropPx: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly targetInCropPx: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly pointInCropPx?: { readonly x: number; readonly y: number };
  readonly outputPx: { readonly width: number; readonly height: number; readonly scale: number };
}

export interface PointEditCropCanvasContextLike {
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(
    image: CanvasImageSource | AnnotatorImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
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
  arc(x: number, y: number, r: number, startAngle: number, endAngle: number): void;
  stroke(): void;
  fill(): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeStyle: string;
  fillStyle: string;
  lineWidth: number;
  lineCap?: string;
  lineJoin?: string;
}

export interface PointEditCropCanvasLike {
  width: number;
  height: number;
  getContext(type: "2d"): PointEditCropCanvasContextLike | null;
  toDataURL(type?: string): string;
}

export interface StagePointEditAttachmentResult {
  readonly sample: StagePointEditSample;
  readonly croppedPngDataUrl: string;
  readonly stableObjectRef?: StableObjectRef;
}

export interface StagePointEditControllerDeps {
  readonly overlay: HTMLElement;
  readonly frameCanvas: HTMLCanvasElement;
  readonly selectionBox: HTMLElement;
  readonly hintText: HTMLElement;
  readonly cancelButton: HTMLButtonElement;
  readonly toggleButton: HTMLButtonElement;
  readonly stageFrameBox: HTMLElement;
  readonly stageFrame: HTMLIFrameElement;
  readonly getProjectSessionId: () => string | null;
  readonly isProjectSwitching: () => boolean;
  readonly getActiveTab: () => string;
  readonly getMountGeneration: () => number;
  readonly getCurrentPreview: () => PreviewSessionInfo | null;
  readonly readBridgeFrame: () => Promise<StageProjectionSnapshot | null>;
  readonly pickBridgeObject: (normX: number, normY: number, frame: PointEditFrameIdentity) => Promise<ProjectedStageObject | null>;
  readonly captureStageFrame: (rect: { x: number; y: number; width: number; height: number }) => Promise<{
    dataUrl: string | null;
    boundsCss?: { x: number; y: number; width: number; height: number };
    pageZoom?: number;
  }>;
  readonly onBeforeOpen?: () => void;
  readonly onActiveChange?: (active: boolean) => void;
  readonly onAttachSample: (result: StagePointEditAttachmentResult) => boolean;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly loadImage?: (dataUrl: string) => Promise<CanvasImageSource | AnnotatorImageSource>;
  readonly createCanvas?: (width: number, height: number) => PointEditCropCanvasLike;
  readonly getDevicePixelRatio?: () => number;
}

export interface StagePointEditController {
  bindEvents(): void;
  isActive(): boolean;
  open(): Promise<boolean>;
  toggle(): Promise<boolean>;
  cancel(opts?: { restoreFocus?: boolean; toastMessage?: string }): void;
  syncButtonState(enabled: boolean): void;
  dispose(): void;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function roundCoord(val: number): number {
  return Math.round(clamp(val, 0, 1) * 10_000) / 10_000;
}

function finitePositive(val: number | undefined, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : fallback;
}

function finiteNonNegative(val: number | undefined, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : fallback;
}

function containsRect(outer: DisplayRectLike, inner: DisplayRectLike): boolean {
  return inner.left >= outer.left && inner.top >= outer.top &&
    inner.left + inner.width <= outer.left + outer.width &&
    inner.top + inner.height <= outer.top + outer.height;
}

function sameRect(left: DisplayRectLike, right: DisplayRectLike): boolean {
  return left.left === right.left && left.top === right.top && left.width === right.width && left.height === right.height;
}

/**
 * Resolve a reported game rectangle relative to the iframe inner viewport.
 * Projection dimensions alone cannot locate an offset or a letterbox bar.
 */
export function resolveGameContentRect(params: {
  readonly iframeRect: DisplayRectLike;
  readonly iframeBorder?: PointEditBorderInsets;
  readonly reportedContentRect?: DisplayRectLike | null;
}): ResolvedGameContentRect {
  const borderLeft = finiteNonNegative(params.iframeBorder?.left, 0);
  const borderTop = finiteNonNegative(params.iframeBorder?.top, 0);
  const borderRight = finiteNonNegative(params.iframeBorder?.right, 0);
  const borderBottom = finiteNonNegative(params.iframeBorder?.bottom, 0);

  const rawLeft = Number.isFinite(params.iframeRect.left) ? params.iframeRect.left : 0;
  const rawTop = Number.isFinite(params.iframeRect.top) ? params.iframeRect.top : 0;
  const rawWidth = finiteNonNegative(params.iframeRect.width, 0);
  const rawHeight = finiteNonNegative(params.iframeRect.height, 0);

  const innerWidth = Math.max(1, rawWidth - borderLeft - borderRight);
  const innerHeight = Math.max(1, rawHeight - borderTop - borderBottom);
  const innerIframeRect: DisplayRectLike = {
    left: rawLeft + borderLeft,
    top: rawTop + borderTop,
    width: innerWidth,
    height: innerHeight,
  };

  const reported = params.reportedContentRect;
  if (reported && [reported.left, reported.top, reported.width, reported.height].every(Number.isFinite) &&
      reported.width > 1 && reported.height > 1) {
    const contentRect = {
      left: innerIframeRect.left + reported.left,
      top: innerIframeRect.top + reported.top,
      width: reported.width,
      height: reported.height,
    };
    if (containsRect(innerIframeRect, contentRect)) return { contentRect, coordSpace: "game-content" };
  }

  return {
    contentRect: innerIframeRect,
    coordSpace: "iframe",
  };
}

/**
 * Converts pointer start/end CSS client coordinates into clamped `[0, 1]`
 * normalized game-content coordinates, guaranteeing non-NaN, non-inverted,
 * strictly bounded rectangles even when dragging far outside canvas bounds.
 */
export function computeNormalizedPointEditSelection(params: {
  readonly startClientX: number;
  readonly startClientY: number;
  readonly endClientX: number;
  readonly endClientY: number;
  readonly contentRect: DisplayRectLike;
  readonly dragThresholdPx?: number;
  readonly pointBoxFraction?: number;
  readonly minSize?: number;
}): {
  readonly interactionKind: PointEditInteractionKind;
  readonly normalizedRect: StagePointEditNormalizedRect;
  readonly normalizedPoint?: { readonly x: number; readonly y: number };
} {
  const threshold = finitePositive(params.dragThresholdPx, POINT_EDIT_DRAG_THRESHOLD_PX);
  const minSize = clamp(finitePositive(params.minSize, POINT_EDIT_MIN_NORMALIZED_SIZE), 0.001, 0.25);
  const pointBox = clamp(finitePositive(params.pointBoxFraction, POINT_EDIT_DEFAULT_POINT_BOX), Math.max(0.01, minSize), 0.5);

  const w = finitePositive(params.contentRect.width, 1);
  const h = finitePositive(params.contentRect.height, 1);
  const left = Number.isFinite(params.contentRect.left) ? params.contentRect.left : 0;
  const top = Number.isFinite(params.contentRect.top) ? params.contentRect.top : 0;

  const sx = Number.isFinite(params.startClientX) ? params.startClientX : left;
  const sy = Number.isFinite(params.startClientY) ? params.startClientY : top;
  const ex = Number.isFinite(params.endClientX) ? params.endClientX : sx;
  const ey = Number.isFinite(params.endClientY) ? params.endClientY : sy;

  const dragDist = Math.hypot(ex - sx, ey - sy);
  const normStartX = clamp((sx - left) / w, 0, 1);
  const normStartY = clamp((sy - top) / h, 0, 1);

  if (dragDist < threshold) {
    const half = pointBox / 2;
    const x0 = clamp(normStartX - half, 0, Math.max(0, 1 - pointBox));
    const y0 = clamp(normStartY - half, 0, Math.max(0, 1 - pointBox));
    const rw = Math.min(pointBox, 1 - x0);
    const rh = Math.min(pointBox, 1 - y0);
    return {
      interactionKind: "point",
      normalizedPoint: { x: roundCoord(normStartX), y: roundCoord(normStartY) },
      normalizedRect: {
        x: roundCoord(x0),
        y: roundCoord(y0),
        w: roundCoord(Math.max(minSize, rw)),
        h: roundCoord(Math.max(minSize, rh)),
      },
    };
  }

  const normEndX = clamp((ex - left) / w, 0, 1);
  const normEndY = clamp((ey - top) / h, 0, 1);
  let x0 = Math.min(normStartX, normEndX);
  let x1 = Math.max(normStartX, normEndX);
  let y0 = Math.min(normStartY, normEndY);
  let y1 = Math.max(normStartY, normEndY);

  if (x1 - x0 < minSize) {
    const center = (x0 + x1) / 2;
    x0 = clamp(center - minSize / 2, 0, 1 - minSize);
    x1 = Math.min(1, x0 + minSize);
  }
  if (y1 - y0 < minSize) {
    const center = (y0 + y1) / 2;
    y0 = clamp(center - minSize / 2, 0, 1 - minSize);
    y1 = Math.min(1, y0 + minSize);
  }

  const rx = roundCoord(x0);
  const ry = roundCoord(y0);
  const rw = roundCoord(Math.min(1 - rx, Math.max(minSize, x1 - x0)));
  const rh = roundCoord(Math.min(1 - ry, Math.max(minSize, y1 - y0)));

  return {
    interactionKind: "region",
    normalizedRect: { x: rx, y: ry, w: rw, h: rh },
  };
}

/**
 * Map the selection using the CSS bounds returned by the native capture and
 * the decoded PNG dimensions, which already account for clipping and zoom.
 */
export function mapNormalizedRectToImageCrop(params: {
  readonly normalizedRect: StagePointEditNormalizedRect;
  readonly normalizedPoint?: { readonly x: number; readonly y: number };
  readonly contentRect: DisplayRectLike;
  readonly captureRect: DisplayRectLike;
  readonly imagePx: StagePointEditImagePx;
  readonly contextPaddingRatio?: number;
  readonly minPaddingPx?: number;
  readonly maxOutputEdgePx?: number;
}): ImageCropLayout {
  const imgW = Math.max(1, Math.round(finitePositive(params.imagePx.width, 1)));
  const imgH = Math.max(1, Math.round(finitePositive(params.imagePx.height, 1)));
  const scaleX = imgW / params.captureRect.width;
  const scaleY = imgH / params.captureRect.height;
  const contentLeftPx = (params.contentRect.left - params.captureRect.left) * scaleX;
  const contentTopPx = (params.contentRect.top - params.captureRect.top) * scaleY;
  const contentPxW = params.contentRect.width * scaleX;
  const contentPxH = params.contentRect.height * scaleY;
  const minX = Math.max(0, Math.ceil(contentLeftPx));
  const minY = Math.max(0, Math.ceil(contentTopPx));
  const maxX = Math.min(imgW, Math.floor(contentLeftPx + contentPxW));
  const maxY = Math.min(imgH, Math.floor(contentTopPx + contentPxH));
  if (maxX <= minX || maxY <= minY) throw new Error("选中的画面不在截图范围内");

  const selLeftPx = contentLeftPx + clamp(params.normalizedRect.x, 0, 1) * contentPxW;
  const selTopPx = contentTopPx + clamp(params.normalizedRect.y, 0, 1) * contentPxH;
  const selRightPx = contentLeftPx + clamp(params.normalizedRect.x + params.normalizedRect.w, 0, 1) * contentPxW;
  const selBottomPx = contentTopPx + clamp(params.normalizedRect.y + params.normalizedRect.h, 0, 1) * contentPxH;
  const selW = Math.max(1, selRightPx - selLeftPx);
  const selH = Math.max(1, selBottomPx - selTopPx);

  const padRatio = clamp(finitePositive(params.contextPaddingRatio, 0.35), 0, 2);
  const minPad = finiteNonNegative(params.minPaddingPx, 48);
  const padX = Math.max(minPad, selW * padRatio);
  const padY = Math.max(minPad, selH * padRatio);

  // Never leak pixels outside the actual game content rect (prevents Workbench chrome leakage).
  const cropX0 = Math.floor(clamp(selLeftPx - padX, minX, maxX - 1));
  const cropY0 = Math.floor(clamp(selTopPx - padY, minY, maxY - 1));
  const cropX1 = Math.ceil(clamp(selRightPx + padX, cropX0 + 1, maxX));
  const cropY1 = Math.ceil(clamp(selBottomPx + padY, cropY0 + 1, maxY));
  const cropW = Math.max(1, cropX1 - cropX0);
  const cropH = Math.max(1, cropY1 - cropY0);

  const outputPx = computeScaledDimensions(
    cropW,
    cropH,
    finitePositive(params.maxOutputEdgePx, POINT_EDIT_MAX_CROP_EDGE_PX),
  );

  const targetInCropPx = {
    x: (selLeftPx - cropX0) * outputPx.scale,
    y: (selTopPx - cropY0) * outputPx.scale,
    width: Math.max(2, selW * outputPx.scale),
    height: Math.max(2, selH * outputPx.scale),
  };

  let pointInCropPx: { readonly x: number; readonly y: number } | undefined;
  if (params.normalizedPoint) {
    const px = contentLeftPx + clamp(params.normalizedPoint.x, 0, 1) * contentPxW;
    const py = contentTopPx + clamp(params.normalizedPoint.y, 0, 1) * contentPxH;
    pointInCropPx = {
      x: clamp((px - cropX0) * outputPx.scale, 1, outputPx.width - 1),
      y: clamp((py - cropY0) * outputPx.scale, 1, outputPx.height - 1),
    };
  }

  return {
    cropPx: { x: cropX0, y: cropY0, width: cropW, height: cropH },
    targetInCropPx,
    ...(pointInCropPx ? { pointInCropPx } : {}),
    outputPx,
  };
}

function defaultLoadPointEditImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode stage frame PNG"));
    img.src = dataUrl;
  });
}

function defaultCreatePointEditCanvas(width: number, height: number): PointEditCropCanvasLike {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas as unknown as PointEditCropCanvasLike;
}

export function renderPointEditCroppedPng(params: {
  readonly baseImage: CanvasImageSource | AnnotatorImageSource;
  readonly layout: ImageCropLayout;
  readonly interactionKind: PointEditInteractionKind;
  readonly createCanvas?: (width: number, height: number) => PointEditCropCanvasLike;
}): string {
  const { width, height } = params.layout.outputPx;
  const canvas = (params.createCanvas ?? defaultCreatePointEditCanvas)(width, height);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context unavailable for point-and-edit crop");
  }

  const { x: sx, y: sy, width: sw, height: sh } = params.layout.cropPx;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(params.baseImage, sx, sy, sw, sh, 0, 0, width, height);

  ctx.save();
  const t = params.layout.targetInCropPx;
  if (params.interactionKind === "point" && params.layout.pointInCropPx) {
    const { x: cx, y: cy } = params.layout.pointInCropPx;
    const radius = Math.max(10, Math.min(22, Math.min(width, height) * 0.08));
    // Dark subtle outer ring for high legibility on bright daylight scenes
    ctx.strokeStyle = "rgba(13, 14, 17, 0.72)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    // Crisp focus ring + center dot
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(cx, cy, 3, 0, Math.PI * 2);
    ctx.fill();
  } else {
    // Subtle dark halo + crisp light/sky border around dragged region
    ctx.strokeStyle = "rgba(13, 14, 17, 0.68)";
    ctx.lineWidth = 4;
    ctx.strokeRect(t.x, t.y, t.width, t.height);

    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2;
    ctx.strokeRect(t.x, t.y, t.width, t.height);
  }
  ctx.restore();

  const dataUrl = canvas.toDataURL("image/png");
  const validated = validateAnnotatedPngDataUrl(dataUrl);
  if (!validated.ok) {
    throw new Error(validated.reason);
  }
  return validated.dataUrl;
}

export function buildVerifiedSelectedObject(
  hit: ProjectedStageObject | null,
  expectedSceneId: string | undefined,
  normalizedRect: StagePointEditNormalizedRect,
  interactionKind: PointEditInteractionKind,
): { selectedObject: StagePointEditSelectedObject; stableObjectRef: StableObjectRef } | null {
  if (!hit || !expectedSceneId || (hit.sceneId !== undefined && hit.sceneId !== expectedSceneId)) return null;

  // For region drag, verify hit bounds overlap the drawn region so we never misbind a moving object.
  if (interactionKind === "region" && hit.screenBounds) {
    const b = hit.screenBounds;
    const overlapX = Math.min(normalizedRect.x + normalizedRect.w, b.x + b.w) - Math.max(normalizedRect.x, b.x);
    const overlapY = Math.min(normalizedRect.y + normalizedRect.h, b.y + b.h) - Math.max(normalizedRect.y, b.y);
    if (overlapX <= 0 || overlapY <= 0) {
      return null;
    }
  }

  const assetSlotId = typeof hit.assetSlotId === "string" && hit.assetSlotId.trim() ? hit.assetSlotId.trim() : undefined;
  const sceneId = expectedSceneId;
  const selectedObject: StagePointEditSelectedObject = {
    stableObjectId: hit.objectId,
    ...(assetSlotId ? { assetSlotId } : {}),
    label: hit.label,
    kind: hit.kind,
    sceneId,
    ...(hit.screenBounds ? { screenBounds: { ...hit.screenBounds } } : {}),
  };
  const ref = StableObjectRefSchema.safeParse({
    sceneId, objectId: selectedObject.stableObjectId, kind: hit.kind, label: hit.label,
    ...(hit.screenBounds ? { screenBounds: hit.screenBounds } : {}),
  });
  return ref.success ? { selectedObject, stableObjectRef: ref.data } : null;
}

export function formatPointEditSummaryLine(sample: StagePointEditSample): string {
  return `${POINT_EDIT_DRAFT_PREFIX} ${JSON.stringify({
    coordSpace: sample.coordSpace, normalizedRect: sample.normalizedRect, normalizedPoint: sample.normalizedPoint,
    revision: sample.revision, candidateId: sample.candidateId, artifactDigestHex: sample.artifactDigestHex,
    sceneId: sample.sceneId, seed: sample.seed, snapshotTick: sample.snapshotTick,
    viewportCss: sample.viewportCss, imagePx: sample.imagePx,
    objectId: sample.selectedObject?.stableObjectId, assetSlotId: sample.selectedObject?.assetSlotId,
  })}`;
}

export function isPointEditSampleStale(
  sample: Pick<StagePointEditSample, "projectSessionId" | "artifactDigestHex">,
  current: { readonly projectSessionId: string | null; readonly currentDigestHex: string | null },
): { stale: false } | { stale: true; reason: string } {
  if (current.projectSessionId !== sample.projectSessionId) {
    return { stale: true, reason: "圈选的区域属于其他项目，请重新选取。" };
  }
  if (!sample.artifactDigestHex || sample.artifactDigestHex !== current.currentDigestHex) {
    return { stale: true, reason: "圈选的画面已更新或尚未保存，请在当前版本重新选取。" };
  }
  return { stale: false };
}

interface ActivePointEditSession {
  readonly sessionSeq: number;
  readonly projectSessionId: string;
  readonly mountGeneration: number;
  readonly preview: PreviewSessionInfo;
  readonly projection: StageProjectionSnapshot | null;
  readonly captureRect: DisplayRectLike;
  readonly contentRect: DisplayRectLike;
  readonly coordSpace: PointEditCoordSpace;
  readonly imagePx: StagePointEditImagePx;
  readonly viewportCss: StagePointEditViewportCss;
  readonly baseImage: CanvasImageSource | AnnotatorImageSource;
  readonly iframeRect: DisplayRectLike;
  readonly overlayRect: DisplayRectLike;
  readonly devicePixelRatio: number;
  readonly visibleContentRect: DisplayRectLike;
}

export function createStagePointEditController(
  deps: StagePointEditControllerDeps,
): StagePointEditController {
  const loadImageFn = deps.loadImage ?? defaultLoadPointEditImage;
  const createCanvasFn = deps.createCanvas ?? defaultCreatePointEditCanvas;
  const getDpr = deps.getDevicePixelRatio ?? (() => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1));

  let active = false;
  let opening = false;
  let sessionSeq = 0;
  let session: ActivePointEditSession | null = null;
  let activePointerId: number | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let dragCurrent: { x: number; y: number } | null = null;
  let disposed = false;
  let finalizing = false;
  let previousFocusEl: HTMLElement | null = null;
  let resizeObserver: ResizeObserver | null = null;

  function isSessionStillValid(expected: {
    readonly sessionSeq: number;
    readonly projectSessionId: string;
    readonly mountGeneration: number;
    readonly preview: PreviewSessionInfo;
  }): boolean {
    if (disposed || expected.sessionSeq !== sessionSeq) return false;
    if (deps.isProjectSwitching() || deps.getActiveTab() !== "game") return false;
    if (deps.getProjectSessionId() !== expected.projectSessionId) return false;
    if (deps.getMountGeneration() !== expected.mountGeneration) return false;
    const preview = deps.getCurrentPreview();
    return preview === expected.preview && preview.projectSessionId === expected.projectSessionId;
  }

  function clearPointerDrag(): void {
    if (activePointerId !== null) {
      const pointerId = activePointerId;
      activePointerId = null;
      try {
        deps.overlay.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
    dragStart = null;
    dragCurrent = null;
    deps.selectionBox.classList.add("hidden");
    deps.selectionBox.classList.remove("is-point");
  }

  function updateVisualSelectionBox(): void {
    if (!session || !dragStart || !dragCurrent) {
      deps.selectionBox.classList.add("hidden");
      return;
    }
    const overlayRect = deps.overlay.getBoundingClientRect();
    const sel = computeNormalizedPointEditSelection({
      startClientX: dragStart.x,
      startClientY: dragStart.y,
      endClientX: dragCurrent.x,
      endClientY: dragCurrent.y,
      contentRect: session.contentRect,
    });
    const boxLeft = session.contentRect.left + sel.normalizedRect.x * session.contentRect.width - overlayRect.left;
    const boxTop = session.contentRect.top + sel.normalizedRect.y * session.contentRect.height - overlayRect.top;
    const boxW = Math.max(8, sel.normalizedRect.w * session.contentRect.width);
    const boxH = Math.max(8, sel.normalizedRect.h * session.contentRect.height);

    deps.selectionBox.style.left = `${boxLeft.toFixed(1)}px`;
    deps.selectionBox.style.top = `${boxTop.toFixed(1)}px`;
    deps.selectionBox.style.width = `${boxW.toFixed(1)}px`;
    deps.selectionBox.style.height = `${boxH.toFixed(1)}px`;
    deps.selectionBox.classList.toggle("is-point", sel.interactionKind === "point");
    deps.selectionBox.classList.remove("hidden");
  }

  function closeInternal(restoreFocus: boolean): void {
    const prevFocus = previousFocusEl;
    previousFocusEl = null;
    const wasActive = active || opening;
    sessionSeq++;
    opening = false;
    active = false;
    finalizing = false;
    resizeObserver?.disconnect();
    resizeObserver = null;
    deps.stageFrameBox.classList.remove("point-edit-capturing");
    session = null;
    clearPointerDrag();
    deps.overlay.classList.add("hidden");
    deps.frameCanvas.width = 0;
    deps.frameCanvas.height = 0;
    deps.toggleButton.classList.remove("active");
    deps.toggleButton.setAttribute("aria-pressed", "false");
    if (wasActive) {
      deps.onActiveChange?.(false);
    }
    if (wasActive && restoreFocus) {
      if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === "function") {
        prevFocus.focus({ preventScroll: true });
      } else if (deps.getActiveTab() === "game") {
        deps.stageFrame.focus({ preventScroll: true });
      }
    }
  }

  function cancel(opts?: { restoreFocus?: boolean; toastMessage?: string }): void {
    const wasActive = active || opening;
    closeInternal(opts?.restoreFocus ?? true);
    if (wasActive && opts?.toastMessage) {
      deps.showToast(opts.toastMessage, 3200);
    }
  }

  function readIframeBorders(): PointEditBorderInsets {
    if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
      return { left: 0, top: 0, right: 0, bottom: 0 };
    }
    try {
      const style = window.getComputedStyle(deps.stageFrame);
      return {
        left: parseFloat(style.borderLeftWidth) || 0,
        top: parseFloat(style.borderTopWidth) || 0,
        right: parseFloat(style.borderRightWidth) || 0,
        bottom: parseFloat(style.borderBottomWidth) || 0,
      };
    } catch {
      return { left: 0, top: 0, right: 0, bottom: 0 };
    }
  }

  function rejectStale(expectedSeq: number): void {
    if (expectedSeq !== sessionSeq) return;
    cancel({ toastMessage: "画面或项目已变化，请重新选取。" });
  }

  function isSelectionCurrent(current: ActivePointEditSession): boolean {
    return isSessionStillValid(current) &&
      current.devicePixelRatio === getDpr() &&
      sameRect(current.iframeRect, deps.stageFrame.getBoundingClientRect()) &&
      sameRect(current.overlayRect, deps.overlay.getBoundingClientRect());
  }

  async function open(): Promise<boolean> {
    if (disposed) return false;
    if (active || opening) {
      cancel({ restoreFocus: true });
      return false;
    }
    const projectSessionId = deps.getProjectSessionId();
    const preview = deps.getCurrentPreview();
    if (!projectSessionId || preview?.projectSessionId !== projectSessionId ||
        deps.isProjectSwitching() || deps.getActiveTab() !== "game") return false;

    previousFocusEl = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement : null;
    const seq = ++sessionSeq;
    const expected = { sessionSeq: seq, projectSessionId, mountGeneration: deps.getMountGeneration(), preview };
    opening = true;
    deps.onBeforeOpen?.();
    deps.toggleButton.classList.add("active");
    deps.toggleButton.setAttribute("aria-pressed", "true");
    deps.onActiveChange?.(true);
    deps.hintText.textContent = "正在截取游戏画面…";
    deps.overlay.classList.remove("hidden");
    deps.overlay.focus({ preventScroll: true });

    const iframeRect = deps.stageFrame.getBoundingClientRect();
    const overlayRect = deps.overlay.getBoundingClientRect();
    const devicePixelRatio = getDpr();
    const frameGeometryMatches = () => devicePixelRatio === getDpr() &&
      sameRect(iframeRect, deps.stageFrame.getBoundingClientRect()) &&
      sameRect(overlayRect, deps.overlay.getBoundingClientRect());

    try {
      const before = await deps.readBridgeFrame();
      if (!isSessionStillValid(expected) || !frameGeometryMatches()) {
        rejectStale(seq);
        return false;
      }
      const reported = before?.viewport.contentRect;
      const { contentRect, coordSpace } = resolveGameContentRect({
        iframeRect,
        iframeBorder: readIframeBorders(),
        ...(reported ? { reportedContentRect: { ...reported, left: reported.x, top: reported.y } } : {}),
      });
      const x = Math.max(contentRect.left, overlayRect.left);
      const y = Math.max(contentRect.top, overlayRect.top);
      const width = Math.min(contentRect.left + contentRect.width, overlayRect.left + overlayRect.width) - x;
      const height = Math.min(contentRect.top + contentRect.height, overlayRect.top + overlayRect.height) - y;
      if (width < 2 || height < 2) throw new Error("游戏画面不可见");

      // Hide only Workbench elements in the stage while the compositor takes its snapshot.
      deps.stageFrameBox.classList.add("point-edit-capturing");
      const capture = await deps.captureStageFrame({ x, y, width, height });
      if (!isSessionStillValid(expected) || !frameGeometryMatches()) {
        rejectStale(seq);
        return false;
      }
      const after = before ? await deps.readBridgeFrame() : null;
      if (!isSessionStillValid(expected) || !frameGeometryMatches() ||
          (reported && JSON.stringify(reported) !== JSON.stringify(after?.viewport.contentRect))) {
        rejectStale(seq);
        return false;
      }
      deps.stageFrameBox.classList.remove("point-edit-capturing");
      const projection = before && matchesPointEditFrame(after, before) &&
        JSON.stringify(before.objects) === JSON.stringify(after?.objects) ? before : null;
      if (!capture.dataUrl || !capture.boundsCss) throw new Error("无法截取当前游戏画面");
      const bounds = capture.boundsCss;
      const captureRect = { left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height };
      const baseImage = await loadImageFn(capture.dataUrl);
      if (!isSessionStillValid(expected) || !frameGeometryMatches()) {
        rejectStale(seq);
        return false;
      }
      const imagePx = resolveImageDimensions(baseImage as AnnotatorImageSource);
      if (imagePx.width <= 0 || imagePx.height <= 0) throw new Error("游戏截图尺寸无效");

      deps.frameCanvas.width = imagePx.width;
      deps.frameCanvas.height = imagePx.height;
      deps.frameCanvas.style.left = `${captureRect.left - overlayRect.left}px`;
      deps.frameCanvas.style.top = `${captureRect.top - overlayRect.top}px`;
      deps.frameCanvas.style.width = `${captureRect.width}px`;
      deps.frameCanvas.style.height = `${captureRect.height}px`;
      const ctx = deps.frameCanvas.getContext("2d");
      if (!ctx) throw new Error("无法显示游戏截图");
      ctx.drawImage(baseImage as CanvasImageSource, 0, 0, imagePx.width, imagePx.height);

      session = {
        ...expected, projection, captureRect, contentRect, coordSpace, imagePx, baseImage,
        overlayRect, iframeRect, devicePixelRatio, visibleContentRect: captureRect,
        viewportCss: {
          width: contentRect.width,
          height: contentRect.height,
          dpr: finitePositive(before?.viewport.dpr, devicePixelRatio),
          pageZoom: finitePositive(capture.pageZoom, 1),
        },
      };
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          if (session && !isSelectionCurrent(session)) rejectStale(seq);
        });
        resizeObserver.observe(deps.stageFrame);
      }
      opening = false;
      active = true;
      deps.hintText.textContent = "单击或框选要改的位置，按 Esc 取消";
      return true;
    } catch {
      if (seq === sessionSeq) cancel({ toastMessage: "未能截取当前游戏画面，请重试。" });
      return false;
    }
  }

  async function finalizeSelection(
    activeSession: ActivePointEditSession,
    start: { x: number; y: number },
    end: { x: number; y: number },
  ): Promise<void> {
    if (!isSelectionCurrent(activeSession)) {
      rejectStale(activeSession.sessionSeq);
      return;
    }

    const selection = computeNormalizedPointEditSelection({
      startClientX: start.x,
      startClientY: start.y,
      endClientX: end.x,
      endClientY: end.y,
      contentRect: activeSession.contentRect,
    });

    let selectedMatch: ReturnType<typeof buildVerifiedSelectedObject> = null;
    const projection = activeSession.projection;
    const point = selection.normalizedPoint;
    if (point && projection && activeSession.coordSpace === "game-content") {
      try {
        const { sceneId, seed, tick, phase, appliedRevision } = projection;
        const hit = await deps.pickBridgeObject(point.x, point.y, {
          sceneId, seed, tick, phase, ...(appliedRevision !== undefined ? { appliedRevision } : {}),
        });
        const frozen = hit && projection.objects.find((object) => object.objectId === hit.objectId);
        if (frozen && hit && frozen.assetSlotId === hit.assetSlotId &&
            JSON.stringify(frozen.screenBounds) === JSON.stringify(hit.screenBounds)) {
          selectedMatch = buildVerifiedSelectedObject(hit, sceneId, selection.normalizedRect, selection.interactionKind);
        }
      } catch {
        // The crop remains useful when the frame-qualified bridge pick is unavailable.
      }
    }
    if (!isSelectionCurrent(activeSession)) {
      rejectStale(activeSession.sessionSeq);
      return;
    }

    let croppedPngDataUrl: string;
    try {
      const layout = mapNormalizedRectToImageCrop({
        normalizedRect: selection.normalizedRect,
        ...(point ? { normalizedPoint: point } : {}),
        contentRect: activeSession.contentRect,
        captureRect: activeSession.captureRect,
        imagePx: activeSession.imagePx,
      });
      croppedPngDataUrl = renderPointEditCroppedPng({
        baseImage: activeSession.baseImage,
        layout,
        interactionKind: selection.interactionKind,
        createCanvas: createCanvasFn,
      });
    } catch (err) {
      cancel({
        restoreFocus: true,
        toastMessage: `裁剪选中区域失败：${err instanceof Error ? err.message : "请重试"}`,
      });
      return;
    }

    const sample: StagePointEditSample = {
      projectSessionId: activeSession.projectSessionId,
      mountGeneration: activeSession.mountGeneration,
      ...(activeSession.preview.revision !== null ? { revision: activeSession.preview.revision } : {}),
      ...(activeSession.preview.candidateId ? { candidateId: activeSession.preview.candidateId } : {}),
      artifactDigestHex: activeSession.preview.artifactDigestHex,
      ...(activeSession.projection?.sceneId ?? activeSession.preview.sceneId
        ? { sceneId: activeSession.projection?.sceneId ?? activeSession.preview.sceneId }
        : {}),
      seed: activeSession.projection?.seed ?? activeSession.preview.seed,
      ...(activeSession.projection?.tick !== undefined ? { snapshotTick: activeSession.projection.tick } : {}),
      coordSpace: activeSession.coordSpace,
      interactionKind: selection.interactionKind,
      viewportCss: activeSession.viewportCss,
      imagePx: activeSession.imagePx,
      normalizedRect: selection.normalizedRect,
      ...(selection.normalizedPoint ? { normalizedPoint: selection.normalizedPoint } : {}),
      ...(selectedMatch ? { selectedObject: selectedMatch.selectedObject } : {}),
    };

    const attached = deps.onAttachSample({
      sample,
      croppedPngDataUrl,
      ...(selectedMatch ? { stableObjectRef: selectedMatch.stableObjectRef } : {}),
    });
    closeInternal(!attached);
  }

  const onOverlayPointerDown = (ev: PointerEvent) => {
    if (!active || !session || finalizing || activePointerId !== null || ev.isPrimary === false) return;
    if (typeof Element !== "undefined" && ev.target instanceof Element && ev.target.closest("#btn-point-edit-cancel")) return;
    if (ev.button !== 0) return;
    if (!isSelectionCurrent(session)) {
      rejectStale(session.sessionSeq);
      return;
    }
    if (!containsRect(session.visibleContentRect, { left: ev.clientX, top: ev.clientY, width: 0, height: 0 })) return;
    ev.preventDefault();
    activePointerId = ev.pointerId;
    dragStart = { x: ev.clientX, y: ev.clientY };
    dragCurrent = { x: ev.clientX, y: ev.clientY };
    try {
      deps.overlay.setPointerCapture?.(ev.pointerId);
    } catch {
      // Ignore synthetic events without active pointer id.
    }
    updateVisualSelectionBox();
  };

  const onOverlayPointerMove = (ev: PointerEvent) => {
    if (!active || !session || activePointerId !== ev.pointerId || !dragStart) return;
    ev.preventDefault();
    dragCurrent = { x: ev.clientX, y: ev.clientY };
    updateVisualSelectionBox();
  };

  const onOverlayPointerUp = (ev: PointerEvent) => {
    if (!active || !session || activePointerId !== ev.pointerId || !dragStart) return;
    ev.preventDefault();
    const start = dragStart;
    const visible = session.visibleContentRect;
    const end = {
      x: clamp(ev.clientX, visible.left, visible.left + visible.width),
      y: clamp(ev.clientY, visible.top, visible.top + visible.height),
    };
    const capturedSession = session;
    finalizing = true;
    clearPointerDrag();
    void finalizeSelection(capturedSession, start, end);
  };

  const onOverlayPointerCancel = (ev: PointerEvent) => {
    if (activePointerId !== ev.pointerId) return;
    clearPointerDrag();
  };

  const onOverlayKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && (active || opening)) {
      ev.preventDefault();
      ev.stopPropagation();
      cancel({ restoreFocus: true });
    }
  };

  const onToggleClick = () => {
    void open();
  };

  const onCancelClick = (ev: MouseEvent) => {
    ev.stopPropagation();
    cancel({ restoreFocus: true });
  };

  let eventsBound = false;

  function bindEvents(): void {
    if (eventsBound) return;
    eventsBound = true;
    deps.toggleButton.addEventListener("click", onToggleClick);
    deps.cancelButton.addEventListener("click", onCancelClick);
    deps.overlay.addEventListener("pointerdown", onOverlayPointerDown);
    deps.overlay.addEventListener("pointermove", onOverlayPointerMove);
    deps.overlay.addEventListener("pointerup", onOverlayPointerUp);
    deps.overlay.addEventListener("pointercancel", onOverlayPointerCancel);
    deps.overlay.addEventListener("lostpointercapture", onOverlayPointerCancel);
    deps.overlay.addEventListener("keydown", onOverlayKeyDown);
  }

  function syncButtonState(enabled: boolean): void {
    deps.toggleButton.disabled = !enabled;
    deps.toggleButton.classList.toggle("active", active || opening);
    deps.toggleButton.setAttribute("aria-pressed", String(active || opening));
    if (!enabled && (active || opening)) {
      cancel({ restoreFocus: false });
    }
  }

  function dispose(): void {
    disposed = true;
    closeInternal(false);
    if (eventsBound) {
      eventsBound = false;
      deps.toggleButton.removeEventListener("click", onToggleClick);
      deps.cancelButton.removeEventListener("click", onCancelClick);
      deps.overlay.removeEventListener("pointerdown", onOverlayPointerDown);
      deps.overlay.removeEventListener("pointermove", onOverlayPointerMove);
      deps.overlay.removeEventListener("pointerup", onOverlayPointerUp);
      deps.overlay.removeEventListener("pointercancel", onOverlayPointerCancel);
      deps.overlay.removeEventListener("lostpointercapture", onOverlayPointerCancel);
      deps.overlay.removeEventListener("keydown", onOverlayKeyDown);
    }
  }

  return {
    bindEvents,
    isActive: () => active || opening,
    open,
    toggle: open,
    cancel,
    syncButtonState,
    dispose,
  };
}
