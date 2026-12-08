import {
  StableObjectRefSchema,
  type EditableDocumentView,
  type EditableEntityBinding,
  type EditablePropSpec,
  type NaturalLanguageEditResolution,
  type StableObjectRef,
} from "@pressmake/protocol";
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
  readonly phase?: string;
  readonly appliedRevision?: number;
  readonly coordSpace: PointEditCoordSpace;
  readonly interactionKind: PointEditInteractionKind;
  readonly viewportCss: StagePointEditViewportCss;
  readonly imagePx: StagePointEditImagePx;
  readonly normalizedRect: StagePointEditNormalizedRect;
  readonly normalizedPoint?: { readonly x: number; readonly y: number };
  readonly selectedObject?: StagePointEditSelectedObject;
}

export interface VerifiedPointEditEntityBinding {
  readonly stableObjectRef: StableObjectRef;
  readonly entityId: string;
  readonly projectSessionId: string;
  readonly revision: number | null;
  readonly isPrebuiltSample: boolean;
  readonly isDraft: boolean;
  readonly candidateId?: string;
  readonly artifactDigestHex: string;
  readonly mountGeneration: number;
  readonly coordSpace: "game-content";
  readonly normalizedPoint: { readonly x: number; readonly y: number };
  readonly sceneId: string;
  readonly seed: number;
  readonly tick: number;
  readonly phase: string;
  readonly appliedRevision?: number;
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
  readonly verifiedEntityBinding?: VerifiedPointEditEntityBinding;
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
  const subpixelTolerancePx = 1;
  if (
    reported &&
    [reported.left, reported.top, reported.width, reported.height].every(Number.isFinite) &&
    reported.width > 1 &&
    reported.height > 1
  ) {
    const rawContentRect = {
      left: innerIframeRect.left + reported.left,
      top: innerIframeRect.top + reported.top,
      width: reported.width,
      height: reported.height,
    };
    const withinSubpixel =
      rawContentRect.left >= innerIframeRect.left - subpixelTolerancePx &&
      rawContentRect.top >= innerIframeRect.top - subpixelTolerancePx &&
      rawContentRect.left + rawContentRect.width <= innerIframeRect.left + innerIframeRect.width + subpixelTolerancePx &&
      rawContentRect.top + rawContentRect.height <= innerIframeRect.top + innerIframeRect.height + subpixelTolerancePx;
    if (withinSubpixel) {
      const clampedLeft = Math.max(innerIframeRect.left, rawContentRect.left);
      const clampedTop = Math.max(innerIframeRect.top, rawContentRect.top);
      const clampedRight = Math.min(
        innerIframeRect.left + innerIframeRect.width,
        rawContentRect.left + rawContentRect.width,
      );
      const clampedBottom = Math.min(
        innerIframeRect.top + innerIframeRect.height,
        rawContentRect.top + rawContentRect.height,
      );
      if (clampedRight - clampedLeft > 1 && clampedBottom - clampedTop > 1) {
        return {
          contentRect: {
            left: clampedLeft,
            top: clampedTop,
            width: clampedRight - clampedLeft,
            height: clampedBottom - clampedTop,
          },
          coordSpace: "game-content",
        };
      }
    }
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

export function isCrossVerifiedPointEditHit(
  hit: ProjectedStageObject | null | undefined,
  frozen: ProjectedStageObject | null | undefined,
  expectedSceneId: string | undefined,
  point: { readonly x: number; readonly y: number },
): hit is ProjectedStageObject {
  if (!hit || !frozen || !expectedSceneId) return false;
  if (hit.objectId !== frozen.objectId) return false;
  if (hit.sceneId !== undefined && hit.sceneId !== expectedSceneId) return false;
  if (frozen.sceneId !== undefined && frozen.sceneId !== expectedSceneId) return false;
  if (frozen.kind !== hit.kind || frozen.label !== hit.label) return false;
  if (frozen.assetSlotId !== hit.assetSlotId) return false;
  if (hit.visible === false || frozen.visible === false) return false;
  const bounds = frozen.screenBounds;
  const hitBounds = hit.screenBounds;
  // The bridge's touch padding can pick a nearby object in otherwise empty space.
  return Boolean(bounds && hitBounds && bounds.x === hitBounds.x && bounds.y === hitBounds.y &&
    bounds.w === hitBounds.w && bounds.h === hitBounds.h &&
    point.x >= bounds.x && point.x <= bounds.x + bounds.w && point.y >= bounds.y && point.y <= bounds.y + bounds.h);
}

export function matchesPointEditProjection(
  projection: StageProjectionSnapshot | null | undefined,
  expected: StageProjectionSnapshot,
): boolean {
  return Boolean(projection && matchesPointEditFrame(projection, expected) &&
    JSON.stringify(projection.objects) === JSON.stringify(expected.objects));
}

/**
 * Verifies that a live simulation frame still preserves the exact capture-time
 * scene identity, applied edit revision, content viewport, and object layout
 * while allowing natural monotonic simulation tick progression.
 */
export function matchesStablePointEditProjection(
  projection: StageProjectionSnapshot | null | undefined,
  expected: StageProjectionSnapshot,
): boolean {
  if (!projection) return false;
  if (
    projection.sceneId !== expected.sceneId ||
    projection.seed !== expected.seed ||
    projection.phase !== expected.phase ||
    projection.appliedRevision !== expected.appliedRevision
  ) {
    return false;
  }
  if (!Number.isFinite(projection.tick) || !Number.isFinite(expected.tick) || projection.tick < expected.tick) {
    return false;
  }
  if (
    projection.viewport.cssWidth !== expected.viewport.cssWidth ||
    projection.viewport.cssHeight !== expected.viewport.cssHeight ||
    projection.viewport.dpr !== expected.viewport.dpr
  ) {
    return false;
  }
  if (
    projection.viewport.contentRect &&
    expected.viewport.contentRect &&
    JSON.stringify(projection.viewport.contentRect) !== JSON.stringify(expected.viewport.contentRect)
  ) {
    return false;
  }
  return JSON.stringify(projection.objects) === JSON.stringify(expected.objects);
}

export function buildVerifiedPointEditEntityBinding(params: {
  readonly hit: ProjectedStageObject | null;
  readonly stableObjectRef: StableObjectRef;
  readonly projectSessionId: string;
  readonly preview: PreviewSessionInfo;
  readonly mountGeneration: number;
  readonly coordSpace: PointEditCoordSpace;
  readonly normalizedPoint?: { readonly x: number; readonly y: number };
  readonly projection: StageProjectionSnapshot | null;
}): VerifiedPointEditEntityBinding | null {
  const { hit, stableObjectRef, projectSessionId, preview, mountGeneration, coordSpace, normalizedPoint, projection } = params;
  if (coordSpace !== "game-content" || !normalizedPoint || !projection) return null;
  if (preview.projectSessionId !== projectSessionId || !preview.artifactDigestHex) return null;
  if (stableObjectRef.sceneId !== projection.sceneId || !stableObjectRef.objectId.trim()) return null;
  const frozen = projection.objects.find((object) => object.objectId === stableObjectRef.objectId);
  if (!isCrossVerifiedPointEditHit(hit, frozen, projection.sceneId, normalizedPoint)) return null;
  if (hit.kind !== stableObjectRef.kind || hit.label !== stableObjectRef.label) return null;
  if (
    !Number.isFinite(normalizedPoint.x) ||
    !Number.isFinite(normalizedPoint.y) ||
    normalizedPoint.x < 0 ||
    normalizedPoint.x > 1 ||
    normalizedPoint.y < 0 ||
    normalizedPoint.y > 1 ||
    !Number.isSafeInteger(projection.seed) ||
    !Number.isFinite(projection.tick) ||
    !projection.phase
  ) {
    return null;
  }
  return {
    stableObjectRef,
    entityId: stableObjectRef.objectId,
    projectSessionId,
    revision: preview.revision,
    isPrebuiltSample: Boolean(preview.isPrebuiltSample),
    isDraft: Boolean(preview.isDraft),
    ...(preview.candidateId ? { candidateId: preview.candidateId } : {}),
    artifactDigestHex: preview.artifactDigestHex,
    mountGeneration,
    coordSpace: "game-content",
    normalizedPoint: { x: normalizedPoint.x, y: normalizedPoint.y },
    sceneId: projection.sceneId,
    seed: projection.seed,
    tick: projection.tick,
    phase: projection.phase,
    ...(projection.appliedRevision !== undefined ? { appliedRevision: projection.appliedRevision } : {}),
  };
}

export function formatPointEditSummaryLine(sample: StagePointEditSample): string {
  return `${POINT_EDIT_DRAFT_PREFIX} ${JSON.stringify({
    coordSpace: sample.coordSpace, normalizedRect: sample.normalizedRect, normalizedPoint: sample.normalizedPoint,
    revision: sample.revision, candidateId: sample.candidateId, artifactDigestHex: sample.artifactDigestHex,
    sceneId: sample.sceneId, seed: sample.seed, snapshotTick: sample.snapshotTick,
    phase: sample.phase, appliedRevision: sample.appliedRevision,
    viewportCss: sample.viewportCss, imagePx: sample.imagePx,
    objectId: sample.selectedObject?.stableObjectId, assetSlotId: sample.selectedObject?.assetSlotId,
  })}`;
}

export type PointEditNormalizedPrompt =
  | {
      readonly eligible: true;
      readonly intent: "entity" | "camera";
      readonly normalizedText: string;
      readonly targetEntityId: string;
    }
  | {
      readonly eligible: false;
      readonly reason: string;
    };

const POINT_EDIT_COMPOUND_RE =
  /[，,；;\n?？]|同时|并且|并|以及|然后|顺便|另外|而且|或者|还是|再加|加上|再给|顺带|如果|要是|只要|能否|是否|可以吗|能不能|都改成|全都|\b(?:and|also|then|but|or|plus|with|while|when|whenever|if|could|would|should)\b/i;

const POINT_EDIT_NEGATION_RE =
  /不要|别|不想|不是|不用|不必|无须|无需|勿|禁止|取消|\b(?:don't|dont|do\s+not|never|not|no\s+longer|without|instead)\b/i;

const POINT_EDIT_UNDO_REDO_RE =
  /^(?:请\s*)?(?:帮我\s*)?(?:撤销|撤回|退回上一步|恢复上一步|重做|恢复撤销|取消撤销)|^(?:please\s+)?(?:undo|redo)\b/i;

const POINT_EDIT_CAMERA_FOLLOW_RE =
  /跟随|跟着|追踪|锁定到|看向|对准|环绕这个|围绕这个|\b(?:follow|track|lock\s+onto|look\s+at|focus\s+on|orbit\s+this)\b/i;

const POINT_EDIT_AMBIGUOUS_REF_RE =
  /它们|他们|这些|那些|这两个|那两个|别的|其他|另一个|另外一个|旁边那个|旁边这|上面那个|下面那个|左边那个|右边那个|全部|所有|\b(?:them|these|those|both|all|other|another|others|everything)\b/i;

const POINT_EDIT_CAMERA_MENTION_RE =
  /镜头|相机|视角|视野|焦距|\b(?:camera|fov|zoom)\b/i;

const POINT_EDIT_CAMERA_DEMONSTRATIVE_RE =
  /这个|这块|这里|这个物体|这个对象|此物|它|\b(?:this|that|it)\b/i;

const POINT_EDIT_GENERIC_NOUNS = [
  "物体",
  "对象",
  "零件",
  "模型",
  "部件",
  "方块",
  "东西",
  "元素",
  "块",
];

const POINT_EDIT_MATERIAL_KEY_RE = /^(?:color|tint|roughness|metalness|opacity|glazeFinish|emissive)$/i;

const POINT_EDIT_NUMBER = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)/.source;
const POINT_EDIT_ASSIGN = "(?:调到|调至|调成|改为|改成|设为|设成|设置为|设定为|调整为|调整到|调整至|[=＝])";
const POINT_EDIT_COLOR = [
  "#(?:[0-9a-f]{6}|[0-9a-f]{3})",
  "(?:天蓝|青蓝|青|深蓝|藏蓝|钴蓝|海蓝|蓝|朱红|绯红|深红|大红|红|翠绿|森绿|草绿|翡翠|绿|金|暖黄|明黄|黄|橙红|橘|橙|霓虹紫|紫|粉红|粉|象牙白|奶白|纯白|白|银|铜|炭黑|暗黑|深黑|黑)色?",
  "天青|青瓷|玉青|陶土|赤陶|红陶|暖陶|黄铜|古铜|金黄|紫罗兰|樱花粉|玫瑰粉|银灰|金属银",
  "cyan|sky blue|aqua|navy|cobalt|blue|crimson|scarlet|red|emerald|forest green|green|celadon|terracotta|clay|brass|bronze",
  "gold|golden|amber|yellow|orange|tangerine|purple|violet|indigo|pink|rose|magenta|ivory|white|silver|slate|charcoal|obsidian|black",
].join("|");

// The shared resolver can return one valid field from a request with two actions.
// Require the complete normalized sentence to describe one supported edit.
const POINT_EDIT_ENTITY_PROMPT_RE = new RegExp("^(?:" + [
  "(?:(?:颜色|色调|涂装|材质)?\\s*" + POINT_EDIT_ASSIGN + "\\s*|(?:make|set(?: color to)?)\\s+)?(?:" + POINT_EDIT_COLOR + ")",
  "(?:放大|缩小)(?:一点|一些|一下)?|make (?:bigger|smaller)(?: a little)?",
  "(?:scale\\s*" + POINT_EDIT_ASSIGN + "\\s*|set scale to )" + POINT_EDIT_NUMBER,
  "(?:粗糙度|金属度|不透明度|透明度)\\s*" + POINT_EDIT_ASSIGN + "\\s*" + POINT_EDIT_NUMBER,
  "(?:提高|提升|调高|增大|增加|降低|调低|减小|减少)(?:粗糙度|金属度|不透明度|透明度)(?:一点|一些|一下)?",
  "set (?:roughness|metalness|opacity) to " + POINT_EDIT_NUMBER,
  "(?:increase|decrease|raise|lower) (?:roughness|metalness|opacity)(?: a little)?",
  "(?:(?:材质)?(?:改成|改为|设为))?(?:磨砂|哑光|粗陶|亮面|抛光|釉面|光泽)|(?:make )?(?:matte|glossy|shiny|polished)",
].join("|") + ")$", "i");

const POINT_EDIT_CAMERA_PROMPT_RE = new RegExp("^(?:" + [
  "(?:把)?(?:主镜头|追尾镜头|镜头|相机)(?:拉近|拉远|调近|调远)(?:一点|一些|一下)?",
  "(?:把)?(?:主镜头|追尾镜头|镜头|相机)?(?:缩放|距离|视野|焦距)\\s*" + POINT_EDIT_ASSIGN + "\\s*" + POINT_EDIT_NUMBER,
  "set camera (?:zoom|cameraZoom|fov|distance|chaseDistance|orbitDistance) to " + POINT_EDIT_NUMBER,
  "move the camera (?:closer|nearer|farther|further|back)(?: a little)?",
].join("|") + ")$", "i");

function singleEditPhrase(text: string): string {
  return text.replace(/^(?:请帮我|帮我|请|please\s+)\s*/i, "").replace(/\s*[。.!！]$/, "").trim();
}

const ALLOWED_POINT_EDIT_CAMERA_KEYS = new Set([
  "zoom",
  "camerazoom",
  "distance",
  "chasedistance",
  "orbitdistance",
  "fov",
]);

function compactToken(value: string): string {
  return value.toLowerCase().replace(/[\s_./-]+/g, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isDeclaredLiveField(
  editableProps: readonly EditablePropSpec[] | undefined,
  key: string,
  predicate: (spec: EditablePropSpec) => boolean,
): boolean {
  const spec = editableProps?.find((item) => item.key === key);
  return Boolean(spec && (spec.applyPolicy ?? "live") === "live" && predicate(spec));
}

/**
 * Bounded, strictly fail-closed pronoun normalization for a single entity-verified point selection.
 * Never rewrites compound, negated, ambiguous, camera-follow, or cross-entity prompts.
 */
export function normalizePointEditPrompt(input: {
  readonly text: string;
  readonly pointedEntity: EditableEntityBinding;
  readonly entities: readonly EditableEntityBinding[];
  readonly cameraEntity?: EditableEntityBinding | null;
}): PointEditNormalizedPrompt {
  const trimmed = input.text.trim();
  if (!trimmed) return { eligible: false, reason: "empty" };
  if (POINT_EDIT_UNDO_REDO_RE.test(trimmed)) return { eligible: false, reason: "undo_redo_not_point_edit" };
  if (POINT_EDIT_COMPOUND_RE.test(trimmed)) return { eligible: false, reason: "compound_or_conditional" };
  if (POINT_EDIT_NEGATION_RE.test(trimmed)) return { eligible: false, reason: "negation" };
  if (POINT_EDIT_CAMERA_FOLLOW_RE.test(trimmed)) return { eligible: false, reason: "camera_follow_not_declared" };
  if (POINT_EDIT_AMBIGUOUS_REF_RE.test(trimmed)) return { eligible: false, reason: "ambiguous_reference" };

  const normText = compactToken(trimmed);
  const pointedTerms = new Set(
    [input.pointedEntity.label, input.pointedEntity.entityId, ...(input.pointedEntity.aliases ?? [])]
      .map(compactToken)
      .filter((t) => t.length >= 2),
  );
  for (const other of input.entities) {
    if (other.entityId === input.pointedEntity.entityId || other.kind === "camera") continue;
    const otherTerms = [
      { term: compactToken(other.label), minLen: 2 },
      { term: compactToken(other.entityId), minLen: 3 },
      ...(other.aliases ?? []).map((a) => ({ term: compactToken(a), minLen: 2 })),
    ];
    for (const { term, minLen } of otherTerms) {
      if (term.length >= minLen && normText.includes(term) && !pointedTerms.has(term)) {
        return { eligible: false, reason: "mentions_different_entity" };
      }
    }
  }

  if (POINT_EDIT_CAMERA_MENTION_RE.test(trimmed)) {
    if (POINT_EDIT_CAMERA_DEMONSTRATIVE_RE.test(trimmed)) {
      return { eligible: false, reason: "camera_target_binding_not_declared" };
    }
    const cam = input.cameraEntity ?? null;
    if (!cam) return { eligible: false, reason: "no_declared_camera" };

    let normalized = trimmed
      .replace(/^(?:请帮我|帮我|请)\s*/, "")
      .replace(/^让(?=镜头|相机|视角|视野|焦距)/, "把")
      .replace(/^将(?=镜头|相机|视角|视野|焦距)/, "把")
      .replace(/把?(?:镜头|相机)放大(一点|一些|一下)?$/, "把镜头拉近$1")
      .replace(/把?(?:镜头|相机)缩小(一点|一些|一下)?$/, "把镜头拉远$1")
      .replace(/拉近些$/, "拉近一点")
      .replace(/拉远些$/, "拉远一点")
      .replace(
        /^(?:please\s+)?zoom\s+(?:the\s+)?camera\s+(?:in\s+)?(?:a\s+(?:little|bit)\s+|slightly\s+)?(?:closer|nearer|in)(?:\s+a\s+(?:little|bit))?\.?$/i,
        "move the camera closer",
      )
      .replace(
        /^(?:please\s+)?zoom\s+in\s+(?:the\s+)?camera(?:\s+a\s+(?:little|bit))?\.?$/i,
        "move the camera closer",
      )
      .replace(
        /^(?:please\s+)?zoom\s+(?:the\s+)?camera\s+(?:out\s+)?(?:a\s+(?:little|bit)\s+|slightly\s+)?(?:farther|further|back|out)(?:\s+a\s+(?:little|bit))?\.?$/i,
        "move the camera farther",
      )
      .replace(
        /^(?:please\s+)?zoom\s+out\s+(?:the\s+)?camera(?:\s+a\s+(?:little|bit))?\.?$/i,
        "move the camera farther",
      );

    const exactCamEn =
      /^(?:please\s+)?(?:set|make|change|adjust)\s+(?:the\s+)?camera\s+(zoom|fov|distance)\s+(?:(?:to|at|=)\s*)?([+-]?(?:\d+(?:\.\d+)?|\.\d+))\.?$/i.exec(
        normalized,
      );
    if (exactCamEn) {
      const propWord = exactCamEn[1]!.toLowerCase();
      const valueStr = exactCamEn[2]!;
      if (propWord === "distance") {
        const distSpec = cam.editableProps.find((p) =>
          /^(?:chaseDistance|orbitDistance|distance)$/i.test(p.key),
        );
        if (distSpec) {
          normalized = `set camera ${distSpec.key} to ${valueStr}`;
        }
      } else {
        normalized = `set camera ${propWord} to ${valueStr}`;
      }
    }

    if (!POINT_EDIT_CAMERA_PROMPT_RE.test(singleEditPhrase(normalized))) {
      return { eligible: false, reason: "unsupported_single_edit" };
    }
    if (/距离|\b(?:chaseDistance|orbitDistance|distance)\b/i.test(normalized) &&
        !cam.editableProps.some((prop) => /^(?:chaseDistance|orbitDistance|distance)$/i.test(prop.key))) {
      return { eligible: false, reason: "camera_distance_not_declared" };
    }
    return {
      eligible: true,
      intent: "camera",
      normalizedText: normalized.trim(),
      targetEntityId: cam.entityId,
    };
  }

  // Pointed entity edit: bounded pronoun normalization ONLY.
  const nounCandidates = [
    input.pointedEntity.label,
    ...(input.pointedEntity.aliases ?? []),
    ...POINT_EDIT_GENERIC_NOUNS,
  ]
    .map((s) => s.trim())
    .filter((s) => s.length >= 1)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const zhNounOpt = nounCandidates.length > 0 ? `(?:${nounCandidates.join("|")})?` : "";
  const zhPronounPrefixRe = new RegExp(
    `^(?:请帮我|帮我|请)?\\s*(?:把|将|让)?\\s*(?:当前|刚刚点的|选中的)?(?:这个|这块|这里|这一个|这件|这颗|这只|这座|这辆|这台|这扇|这把|它)${zhNounOpt}(?:的)?`,
  );

  let normalized = trimmed;
  if (zhPronounPrefixRe.test(normalized)) {
    normalized = normalized.replace(zhPronounPrefixRe, "");
  } else {
    normalized = normalized
      .replace(/^(?:请帮我|帮我|请)\s*/, "")
      .replace(/^(?:把|将|让)?这(?=(?:改|调|设|放|缩|变|的|颜色|材质|粗糙度|金属度|不透明度|透明度|尺寸|大小|比例|缩放))/, "")
      .replace(/^(?:让|将)/, "把");
  }

  // Bounded Chinese verb & scale normalization
  normalized = normalized
    .replace(/^的/, "")
    .replace(/变成|变为/g, "改成")
    .replace(/变大|调大|改大/g, "放大")
    .replace(/变小|调小|改小/g, "缩小")
    .replace(/一点儿|一丢丢/g, "一点")
    .replace(/(?:放大|缩小|缩放)(?:到|至)\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:倍|x)?(?=\s*[。.!！]?$)/i, " scale 调到 $1")
    .replace(
      /(?:尺寸|大小|比例|缩放)(?:的)?(?:调到|调至|调成|改为|改成|设为|设成|设置为|设定为|调整为|调整到|调整至|[=＝])\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:倍|x)?(?=\s*[。.!！]?$)/i,
      " scale 调到 $1",
    )
    .replace(/(?:尺寸|大小|比例)(?:变|调|改)?(?:大|放大)/g, "放大")
    .replace(/(?:尺寸|大小|比例)(?:变|调|改)?(?:小|缩小)/g, "缩小");

  // Bounded English pronoun & phrasing normalization
  normalized = normalized
    .replace(
      /\b(make|set|change|turn|paint|recolor|color|tint|scale|resize|adjust|increase|decrease|raise|lower)\s+(?:this|that)\s+(?:object|item|part|piece|entity|model|prop|mesh|sprite|gear|one)(?:'s)?\b/gi,
      "$1",
    )
    .replace(
      /\b(make|set|change|turn|paint|recolor|color|tint|scale|resize|adjust|increase|decrease|raise|lower)\s+(?:this|that|it|its)\b/gi,
      "$1",
    )
    .replace(/^(?:this|that)\s+(?:object|item|part|piece|entity|model|prop|mesh|sprite|gear|one)(?:'s)?\s+/i, "")
    .replace(/^(?:this|that|it|its)\s+/i, "")
    .replace(/\b(?:change|paint|recolor)\b/gi, "set")
    .replace(/\bturn\b/gi, "make")
    .replace(/\bresize\b/gi, "scale")
    .replace(/\ba\s+bit\b/gi, "a little")
    .replace(/\blarger\b/gi, "bigger")
    .replace(/\bscale\s+(?:up|bigger)\b/gi, "make bigger")
    .replace(/\bscale\s+(?:down|smaller)\b/gi, "make smaller")
    .replace(
      /\b(?:set|make|scale)\s+(?:the\s+)?(?:size|scale)\s+(?:(?:to|at|=)\s*)?([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*x?\b/gi,
      "set scale to $1",
    )
    .replace(
      /^(?:please\s+)?scale\s+(?:(?:to|at|=)\s*)?([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*x?\b/i,
      "set scale to $1",
    )
    .replace(
      /\b(?:set|make)\s+(?:the\s+)?(roughness|metalness|opacity)\s+(?:(?:to|at|=)\s*)?([+-]?(?:\d+(?:\.\d+)?|\.\d+))\b/gi,
      "set $1 to $2",
    )
    .replace(
      /\b(?:set|make)\s+(?:the\s+)?(?:color|tint)\s+(?:(?:to|at|=)\s*)?(#[0-9a-f]{3,6}|[a-z]+(?:\s+[a-z]+)?)\s*\.?$/i,
      "set color to $1",
    )
    .replace(
      /^(?:please\s+)?(?:set|make)\s+to\s+(#[0-9a-f]{3,6}|[a-z]+(?:\s+[a-z]+)?)\s*\.?$/i,
      "make $1",
    )
    .replace(/\s+/g, " ")
    .trim();

  if (!POINT_EDIT_ENTITY_PROMPT_RE.test(singleEditPhrase(normalized))) {
    return { eligible: false, reason: "unsupported_single_edit" };
  }

  return {
    eligible: true,
    intent: "entity",
    normalizedText: normalized,
    targetEntityId: input.pointedEntity.entityId,
  };
}

/**
 * Enforces strict single-declared-live-attribute scope for point-to-edit fast path.
 */
export function validatePointEditResolutionScope(input: {
  readonly resolution: NaturalLanguageEditResolution;
  readonly intent: "entity" | "camera";
  readonly expectedEntityId: string;
  readonly documentView: EditableDocumentView;
  readonly stageProjection: StageProjectionSnapshot;
}): { readonly ok: true; readonly targetEntityId: string; readonly fieldKey: string } | { readonly ok: false; readonly reason: string } {
  const { resolution, intent, expectedEntityId, documentView, stageProjection } = input;
  if (resolution.kind !== "edit_command") {
    return { ok: false, reason: "not_edit_command" };
  }
  const { command } = resolution;
  if (command.applyPolicy !== "live") {
    return { ok: false, reason: "requires_live_apply_policy" };
  }
  const patchKeys = Object.keys(command.patch);
  if (patchKeys.length !== 1) {
    return { ok: false, reason: "requires_single_attribute" };
  }
  const fieldKey = patchKeys[0]!;
  const target = command.target;
  const docEntity = documentView.entities.find((e) => e.entityId === expectedEntityId);
  const stageEntity = stageProjection.objects.find((o) => o.objectId === expectedEntityId);
  if (!docEntity || !stageEntity ||
      (stageEntity.sceneId !== undefined && stageEntity.sceneId !== stageProjection.sceneId)) {
    return { ok: false, reason: "entity_missing_in_doc_or_stage" };
  }

  if (intent === "camera") {
    if (target.kind !== "camera") {
      return { ok: false, reason: "camera_intent_requires_camera_target" };
    }
    if (!ALLOWED_POINT_EDIT_CAMERA_KEYS.has(fieldKey.toLowerCase())) {
      return { ok: false, reason: "unsupported_camera_field" };
    }
    const cameraEntityId = target.entityId ?? target.cameraId;
    if (cameraEntityId !== expectedEntityId || (target.cameraId && target.cameraId !== expectedEntityId) ||
        docEntity.kind !== "camera" || stageEntity.kind !== "camera") {
      return { ok: false, reason: "target_entity_mismatch" };
    }
    const isCameraField = (spec: EditablePropSpec) =>
      spec.group === "camera" || ALLOWED_POINT_EDIT_CAMERA_KEYS.has(spec.key.toLowerCase());
    if (
      !isDeclaredLiveField(docEntity.editableProps, fieldKey, isCameraField) ||
      !isDeclaredLiveField(stageEntity.editableProps, fieldKey, isCameraField)
    ) {
      return { ok: false, reason: "camera_field_not_live_in_doc_and_stage" };
    }
    return { ok: true, targetEntityId: cameraEntityId, fieldKey };
  }

  if (target.kind !== "material" && target.kind !== "transform" && target.kind !== "entity_prop") {
    return { ok: false, reason: "unsupported_entity_target_kind" };
  }
  if (target.entityId !== expectedEntityId ||
      (target.kind === "entity_prop" && target.sceneId !== undefined && target.sceneId !== stageProjection.sceneId)) {
    return { ok: false, reason: "target_entity_mismatch" };
  }

  if (target.kind === "transform") {
    if (fieldKey !== "scale") {
      return { ok: false, reason: "only_scale_transform_allowed" };
    }
    const isScaleField = (spec: EditablePropSpec) => spec.key === "scale";
    if (
      !isDeclaredLiveField(docEntity.editableProps, "scale", isScaleField) ||
      !isDeclaredLiveField(stageEntity.editableProps, "scale", isScaleField)
    ) {
      return { ok: false, reason: "scale_not_live_in_doc_and_stage" };
    }
    return { ok: true, targetEntityId: expectedEntityId, fieldKey: "scale" };
  }

  const isMaterialOrScale = (spec: EditablePropSpec) =>
    target.kind === "material"
      ? spec.group === "material" || POINT_EDIT_MATERIAL_KEY_RE.test(spec.key)
      : spec.group === "material" || POINT_EDIT_MATERIAL_KEY_RE.test(spec.key) || spec.key === "scale";

  if (
    !isDeclaredLiveField(docEntity.editableProps, fieldKey, isMaterialOrScale) ||
    !isDeclaredLiveField(stageEntity.editableProps, fieldKey, isMaterialOrScale)
  ) {
    return { ok: false, reason: "field_not_live_in_doc_and_stage" };
  }
  return { ok: true, targetEntityId: expectedEntityId, fieldKey };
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
      const projection = before && after && matchesStablePointEditProjection(after, before) ? after : null;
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
    let verifiedEntityBinding: VerifiedPointEditEntityBinding | undefined;
    let resolvedProjection = activeSession.projection;
    const projection = activeSession.projection;
    const point = selection.normalizedPoint;
    if (selection.interactionKind === "point" && point && projection && activeSession.coordSpace === "game-content") {
      try {
        const tryBind = (
          hit: ProjectedStageObject | null,
          frame: StageProjectionSnapshot,
        ): {
          readonly selected: NonNullable<ReturnType<typeof buildVerifiedSelectedObject>>;
          readonly binding: VerifiedPointEditEntityBinding;
          readonly frame: StageProjectionSnapshot;
        } | null => {
          if (!hit) return null;
          const captured = projection.objects.find((object) => object.objectId === hit.objectId);
          if (!isCrossVerifiedPointEditHit(hit, captured, projection.sceneId, point)) return null;
          const selected = buildVerifiedSelectedObject(hit, frame.sceneId, selection.normalizedRect, selection.interactionKind);
          if (!selected) return null;
          const binding = buildVerifiedPointEditEntityBinding({
            hit,
            stableObjectRef: selected.stableObjectRef,
            projectSessionId: activeSession.projectSessionId,
            preview: activeSession.preview,
            mountGeneration: activeSession.mountGeneration,
            coordSpace: activeSession.coordSpace,
            normalizedPoint: point,
            projection: frame,
          });
          if (!binding) return null;
          return { selected, binding, frame };
        };

        const { sceneId, seed, tick, phase, appliedRevision } = projection;
        const initialHit = await deps.pickBridgeObject(point.x, point.y, {
          sceneId, seed, tick, phase, ...(appliedRevision !== undefined ? { appliedRevision } : {}),
        });
        if (!isSelectionCurrent(activeSession)) {
          rejectStale(activeSession.sessionSeq);
          return;
        }
        let bound = tryBind(initialHit, projection);
        if (!bound) {
          // If the live simulation tick advanced monotonically while all projected objects stayed
          // completely static, re-verify against the latest frame (bounded to 3 retries, fail-closed).
          let lastAttemptedTick = projection.tick;
          for (let attempt = 0; attempt < 3; attempt++) {
            const live = await deps.readBridgeFrame();
            if (!isSelectionCurrent(activeSession)) {
              rejectStale(activeSession.sessionSeq);
              return;
            }
            if (!live || !matchesStablePointEditProjection(live, projection)) break;
            if (live.tick <= lastAttemptedTick) break;
            lastAttemptedTick = live.tick;
            const liveHit = await deps.pickBridgeObject(point.x, point.y, {
              sceneId: live.sceneId,
              seed: live.seed,
              tick: live.tick,
              phase: live.phase,
              ...(live.appliedRevision !== undefined ? { appliedRevision: live.appliedRevision } : {}),
            });
            if (!isSelectionCurrent(activeSession)) {
              rejectStale(activeSession.sessionSeq);
              return;
            }
            bound = tryBind(liveHit, live);
            if (bound) break;
          }
        }
        if (bound) {
          selectedMatch = bound.selected;
          verifiedEntityBinding = bound.binding;
          resolvedProjection = bound.frame;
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
      ...(resolvedProjection?.sceneId ?? activeSession.preview.sceneId
        ? { sceneId: resolvedProjection?.sceneId ?? activeSession.preview.sceneId }
        : {}),
      seed: resolvedProjection?.seed ?? activeSession.preview.seed,
      ...(resolvedProjection?.tick !== undefined ? { snapshotTick: resolvedProjection.tick } : {}),
      ...(resolvedProjection?.phase ? { phase: resolvedProjection.phase } : {}),
      ...(resolvedProjection?.appliedRevision !== undefined
        ? { appliedRevision: resolvedProjection.appliedRevision }
        : {}),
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
      ...(verifiedEntityBinding ? { verifiedEntityBinding } : {}),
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
