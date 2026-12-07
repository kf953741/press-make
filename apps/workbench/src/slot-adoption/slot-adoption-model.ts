import { assertSafeRelativePosixPath, type AssetSlotEntry, type EditableAssetSlotBinding } from "@pressmake/protocol";
import type {
  ProjectedStageObject,
  StudioProjectSnapshot,
} from "../types.js";

export const SLOT_ADOPT_MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const SLOT_ADOPT_POPOVER_WIDTH_PX = 344;

export type SlotAdoptionStatus =
  | "idle"
  | "validating"
  | "previewing"
  | "reference_only"
  | "saving"
  | "saved";

export type SessionReferenceSource = "composer" | "stream-generated" | "stream-user";

export interface SessionReferenceImage {
  readonly id: string;
  readonly name: string;
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly dataUrl: string;
  readonly source: SessionReferenceSource;
  readonly prompt?: string;
}

export interface SlotAdoptionPreviewState {
  readonly slotId: string;
  readonly entityId: string;
  readonly dataUrl: string;
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly mediaType: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes?: number;
  readonly sourceLabel: string;
  readonly persistedInSession: boolean;
  readonly operationId?: string;
  readonly originalHash: string;
  readonly originalPath: string;
  readonly baseRevision: number;
  readonly baseCasVersion: number;
}

export interface SlotAnchorRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

export interface SlotViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface SlotPopoverSize {
  readonly width: number;
  readonly height: number;
}

export interface SlotPopoverLayout {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly placement: "below" | "above";
}

export type ReferenceImageValidationResult =
  | {
      readonly ok: true;
      readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
      readonly base64: string;
      readonly estimatedBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_format" | "too_large" | "aspect_mismatch";
      readonly maxMb?: number;
      readonly actualWidth?: number;
      readonly actualHeight?: number;
      readonly expectedWidth?: number;
      readonly expectedHeight?: number;
    };

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const DISGUISED_MARKUP_RE = /^(?:<!doctype\b|<svg\b|<\?xml\b|<html\b|<script\b|<iframe\b|javascript:|data:image\/svg\+xml|#!\/)/i;
const VISUAL_SLOT_KINDS = new Set<string>(["sprite", "spritesheet", "background", "poster", "model3d"]);

export function isAdoptableVisualSlotKind(kind: string): boolean {
  return VISUAL_SLOT_KINDS.has(kind);
}

export function isRasterSlotKind(kind: string): boolean {
  return kind === "sprite" || kind === "spritesheet" || kind === "background" || kind === "poster";
}

/**
 * Resolves the declared visual asset slot ONLY when the stage entity carries an explicit
 * `assetSlotId` (strictly matching `assetsManifest.slots` or `CreatorSession` bindings).
 */
export function resolveExplicitStageSlot(params: {
  readonly selectedObject: ProjectedStageObject | null;
  readonly manifestSlots: readonly AssetSlotEntry[];
  readonly sessionSlots?: readonly EditableAssetSlotBinding[];
}): AssetSlotEntry | null {
  const { selectedObject, manifestSlots, sessionSlots = [] } = params;
  const rawSlotId = typeof selectedObject?.assetSlotId === "string" ? selectedObject.assetSlotId.trim() : "";
  if (!rawSlotId) return null;

  const fromManifest = manifestSlots.find(
    (slot) => slot.slotId === rawSlotId && isAdoptableVisualSlotKind(slot.kind),
  );
  if (fromManifest) return fromManifest;

  const fromSession = sessionSlots.find(
    (slot) => slot.slotId === rawSlotId && isAdoptableVisualSlotKind(slot.kind),
  );
  if (!fromSession) return null;
  return {
    slotId: fromSession.slotId,
    kind: fromSession.kind as AssetSlotEntry["kind"],
    label: fromSession.label || fromSession.slotId,
    adoptedPath: fromSession.adoptedPath,
    adoptedHash: fromSession.adoptedHash,
    maxAspectDelta: 0.2,
    provenance: { source: "procedural", license: "Unspecified" },
  };
}

/**
 * Computes viewport-clamped floating popover coordinates anchored cleanly to the
 * stage selection chip or quick-apply trigger, with zero viewport edge clipping.
 */
export function computeSlotAdoptionPopoverLayout(
  anchor: SlotAnchorRect,
  popover: SlotPopoverSize,
  viewport: SlotViewportSize,
  margin = 12,
  gap = 8,
): SlotPopoverLayout {
  const safeMargin = Math.max(8, margin);
  const safeGap = Math.max(6, gap);
  const maxWidth = Math.max(240, viewport.width - safeMargin * 2);
  const width = Math.min(popover.width > 0 ? popover.width : SLOT_ADOPT_POPOVER_WIDTH_PX, maxWidth);
  const height = Math.max(120, popover.height);

  const maxLeft = Math.max(safeMargin, viewport.width - width - safeMargin);
  const left = Math.min(Math.max(safeMargin, Math.round(anchor.left)), Math.floor(maxLeft));

  const spaceBelow = viewport.height - anchor.bottom - safeMargin;
  const spaceAbove = anchor.top - safeMargin;
  const placeAbove = height + safeGap > spaceBelow && spaceAbove > spaceBelow;
  const rawTop = placeAbove ? anchor.top - height - safeGap : anchor.bottom + safeGap;
  const maxTop = Math.max(safeMargin, viewport.height - height - safeMargin);
  const top = Math.min(Math.max(safeMargin, Math.round(rawTop)), Math.floor(maxTop));

  return {
    left,
    top,
    width: Math.round(width),
    placement: placeAbove ? "above" : "below",
  };
}

function decodeBase64PrefixBytes(base64Clean: string, maxBytes = 64): Uint8Array | null {
  const charsNeeded = Math.ceil(maxBytes / 3) * 4;
  const slice = base64Clean.slice(0, Math.min(base64Clean.length, charsNeeded));
  if (slice.length < 4) return null;
  const alignedLen = slice.length - (slice.length % 4);
  if (alignedLen <= 0) return null;
  const chunk = slice.slice(0, alignedLen);
  try {
    if (typeof atob === "function") {
      const bin = atob(chunk);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    const buf = Buffer.from(chunk, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return null;
  }
}

function hasValidStaticRasterMagic(
  bytes: Uint8Array,
  mediaType: "image/png" | "image/jpeg" | "image/webp",
): boolean {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  while (
    start < bytes.length &&
    (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0a || bytes[start] === 0x0d)
  ) {
    start += 1;
  }
  if (start < bytes.length) {
    let ascii = "";
    for (let i = start; i < bytes.length; i++) ascii += String.fromCharCode(bytes[i]!);
    if (DISGUISED_MARKUP_RE.test(ascii)) return false;
  }

  if (mediaType === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mediaType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

/**
 * Client-side pre-flight validation of a session reference image data URL against a target
 * raster slot before invoking host verification. Rejects SVG/script disguises, corrupted
 * headers, oversized payloads (> 16 MiB), and aspect ratio contract violations.
 */
export function validateReferenceImageDataUrlForSlot(
  dataUrl: string,
  slot: Pick<AssetSlotEntry, "kind" | "expectedWidth" | "expectedHeight" | "maxAspectDelta">,
  decodedDimensions?: { readonly width: number; readonly height: number } | null,
): ReferenceImageValidationResult {
  if (!isRasterSlotKind(slot.kind)) {
    return { ok: false, code: "invalid_format" };
  }
  const trimmed = dataUrl.trim();
  const match = DATA_URL_RE.exec(trimmed);
  if (!match) {
    return { ok: false, code: "invalid_format" };
  }
  const mediaType = match[1]!.toLowerCase() as "image/png" | "image/jpeg" | "image/webp";
  const base64Clean = match[2]!.replace(/\s+/g, "");
  if (base64Clean.length < 16) {
    return { ok: false, code: "invalid_format" };
  }
  const padding = base64Clean.endsWith("==") ? 2 : base64Clean.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((base64Clean.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) {
    return { ok: false, code: "invalid_format" };
  }
  if (estimatedBytes > SLOT_ADOPT_MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: "too_large",
      maxMb: Math.round(SLOT_ADOPT_MAX_IMAGE_BYTES / (1024 * 1024)),
    };
  }

  const prefixBytes = decodeBase64PrefixBytes(base64Clean, 64);
  if (!prefixBytes || !hasValidStaticRasterMagic(prefixBytes, mediaType)) {
    return { ok: false, code: "invalid_format" };
  }

  if (decodedDimensions && slot.expectedWidth && slot.expectedHeight) {
    const { width, height } = decodedDimensions;
    if (width <= 0 || height <= 0) {
      return { ok: false, code: "invalid_format" };
    }
    const expectedRatio = slot.expectedWidth / slot.expectedHeight;
    const actualRatio = width / height;
    const delta = Math.abs(actualRatio - expectedRatio) / expectedRatio;
    const isPoster = slot.kind === "poster";
    if (isPoster ? actualRatio < 0.4 || actualRatio > 2.6 : delta > slot.maxAspectDelta) {
      return {
        ok: false,
        code: "aspect_mismatch",
        actualWidth: width,
        actualHeight: height,
        expectedWidth: slot.expectedWidth,
        expectedHeight: slot.expectedHeight,
      };
    }
  }

  return {
    ok: true,
    mediaType,
    base64: base64Clean,
    estimatedBytes,
  };
}

export interface ReferenceImageDomContainer {
  querySelectorAll(selector: string): Iterable<{
    getAttribute(name: string): string | null;
    src?: string;
    alt?: string;
  }>;
}

/**
 * Extracts active reference images attached in the Composer and recent images from the
 * Creation Stream without mutating `turns.ts` or `stream-view.ts`.
 */
export function extractSessionReferenceImages(
  composerAttachmentsRow: ReferenceImageDomContainer | null,
  chatScroll: ReferenceImageDomContainer | null,
  maxItems = 8,
): SessionReferenceImage[] {
  const results: SessionReferenceImage[] = [];
  const seen = new Set<string>();

  const pushImg = (
    rawSrc: string | null | undefined,
    rawName: string | null | undefined,
    source: SessionReferenceSource,
    index: number,
  ) => {
    if (results.length >= maxItems) return;
    const src = (rawSrc ?? "").trim();
    const match = DATA_URL_RE.exec(src);
    if (!match || seen.has(src)) return;
    const mediaType = match[1]!.toLowerCase() as SessionReferenceImage["mediaType"];
    seen.add(src);
    const name = (rawName ?? "").trim() || `reference-${index + 1}.${mediaType.split("/")[1]}`;
    results.push({
      id: `${source}-${index}-${src.length}`,
      name: name.slice(0, 80),
      mediaType,
      dataUrl: src,
      source,
      ...(source === "stream-generated" && rawName?.trim() ? { prompt: rawName.trim() } : {}),
    });
  };

  if (composerAttachmentsRow) {
    let idx = 0;
    for (const img of composerAttachmentsRow.querySelectorAll("img.composer-att-thumb")) {
      pushImg(img.getAttribute("src") ?? img.src, img.getAttribute("alt") ?? img.alt, "composer", idx++);
    }
  }

  if (chatScroll) {
    const genImgs = [...chatScroll.querySelectorAll(".inline-gen-card img")].reverse();
    genImgs.forEach((img, idx) => {
      pushImg(img.getAttribute("src") ?? img.src, img.getAttribute("alt") ?? img.alt, "stream-generated", idx);
    });
    const userImgs = [...chatScroll.querySelectorAll(".msg-user-thumb-btn img")].reverse();
    userImgs.forEach((img, idx) => {
      pushImg(img.getAttribute("src") ?? img.src, img.getAttribute("alt") ?? img.alt, "stream-user", idx);
    });
  }

  return results;
}

export function canMutateSlotAdoption(params: {
  readonly snapshot: StudioProjectSnapshot | null;
  readonly projectSwitching: boolean;
  readonly isAnyWriteRunning: boolean;
  readonly isAbCompareActive: boolean;
  readonly isSyncPending: boolean;
}): { readonly ok: true } | { readonly ok: false; readonly reason: "busy" | "unavailable" } {
  const { snapshot, projectSwitching, isAnyWriteRunning, isAbCompareActive, isSyncPending } = params;
  if (isAnyWriteRunning) return { ok: false, reason: "busy" };
  if (
    !snapshot ||
    projectSwitching ||
    snapshot.needsRepair ||
    snapshot.busyByOtherProcess ||
    snapshot.pointers.previewRev === null ||
    isAbCompareActive ||
    isSyncPending
  ) {
    return { ok: false, reason: "unavailable" };
  }
  return { ok: true };
}

export function formatSlotBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortHash(hash: string | undefined): string {
  if (!hash) return "";
  return hash.trim().slice(0, 8);
}

export function isUnverifiedInlineRejection(message: string): boolean {
  return /not produced by a verified ai turn/i.test(message);
}

export interface Model3dSlotSummary {
  readonly title: string;
  readonly sourceTag: string;
  readonly statusLabel: string;
  readonly sizeLabel: string;
  readonly metaLine: string;
  readonly fileName: string;
}

export interface Model3dAiGeneratorContext {
  readonly slotId: string;
  readonly label: string;
  readonly adoptedPath: string;
  readonly suggestedPrompt: string;
}

export function formatModel3dSourceBadge(provenance?: AssetSlotEntry["provenance"]): string {
  const provider = (provenance?.provider ?? "").trim().toLowerCase();
  if (provider.includes("voxa")) return "Voxa 3D";
  if (provider.includes("tripo")) return "Tripo 3D";
  if (provider.includes("meshy")) return "Meshy 3D";
  if (provenance?.source === "generated") return "AI 3D 生成";
  if (provenance?.source === "user-upload") return "本地导入";
  if (provenance?.source === "library-cc0") return "资产库模型";
  if (provenance?.source === "procedural") return "内置 3D 模型";
  return "3D 角色模型";
}

export function resolveModel3dPreviewCandidatePaths(
  slot: Pick<AssetSlotEntry, "slotId" | "adoptedPath" | "provenance">,
  manifestSlots?: readonly AssetSlotEntry[],
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (rawPath: string | undefined) => {
    if (!rawPath) return;
    let clean: string;
    try {
      clean = assertSafeRelativePosixPath(rawPath.replace(/^\.\//, ""));
    } catch {
      return;
    }
    if (seen.has(clean)) return;
    if (!/\.(?:png|jpe?g|webp)$/i.test(clean)) return;
    seen.add(clean);
    candidates.push(clean);
  };

  // 1. Prioritize an associated 2D reference image slot matching provenance.referenceHash
  const refHash = slot.provenance?.referenceHash?.trim().toLowerCase();
  if (refHash && manifestSlots) {
    for (const entry of manifestSlots) {
      if (isRasterSlotKind(entry.kind) && entry.adoptedHash.toLowerCase() === refHash) {
        pushCandidate(entry.adoptedPath);
      }
    }
  }

  // 2. Sibling preview/thumbnail next to the adopted 3D asset
  const normalizedPath = slot.adoptedPath.replace(/^\.\//, "");
  const stem = normalizedPath.replace(/\.(?:glb|gltf)$/i, "");
  if (stem && stem !== normalizedPath) {
    pushCandidate(`${stem}.preview.webp`);
    pushCandidate(`${stem}.preview.png`);
    pushCandidate(`${stem}.thumb.webp`);
    pushCandidate(`${stem}.thumb.png`);
    pushCandidate(`${stem}.webp`);
    pushCandidate(`${stem}.png`);
    pushCandidate(`${stem}.jpg`);
  }

  // 3. Conventional preview/concept image paths keyed by safe slotId
  const safeSlotId = slot.slotId.trim();
  if (/^[A-Za-z0-9_-]{1,80}$/.test(safeSlotId)) {
    pushCandidate(`assets/previews/${safeSlotId}.webp`);
    pushCandidate(`assets/previews/${safeSlotId}.png`);
    pushCandidate(`assets/concepts/${safeSlotId}.webp`);
    pushCandidate(`assets/concepts/${safeSlotId}.png`);
  }

  return candidates;
}

export function buildModel3dSlotSummary(
  slot: AssetSlotEntry,
  meta?: { readonly bytes?: number; readonly triangleCount?: number; readonly statusLabel?: string },
): Model3dSlotSummary {
  const fileName = slot.adoptedPath.split("/").pop() || slot.adoptedPath;
  const title = slot.label.trim() || fileName.replace(/\.(?:glb|gltf)$/i, "") || slot.slotId;
  const sourceTag = formatModel3dSourceBadge(slot.provenance);
  const statusLabel = meta?.statusLabel?.trim() || "已接入舞台";
  const sizeLabel = formatSlotBytes(meta?.bytes);
  const triLabel =
    typeof meta?.triangleCount === "number" && Number.isFinite(meta.triangleCount) && meta.triangleCount > 0
      ? `${Math.round(meta.triangleCount).toLocaleString("zh-CN")} 面`
      : "";
  const parts = [sizeLabel, triLabel, statusLabel].filter(Boolean);
  return {
    title,
    sourceTag,
    statusLabel,
    sizeLabel,
    metaLine: parts.join(" · "),
    fileName,
  };
}

export function buildModel3dAiGeneratorContext(slot: AssetSlotEntry): Model3dAiGeneratorContext {
  const savedPrompt = slot.provenance?.prompt?.trim();
  const label = slot.label.trim() || slot.slotId;
  return {
    slotId: slot.slotId,
    label,
    adoptedPath: slot.adoptedPath,
    suggestedPrompt: savedPrompt || `${label}，造型辨识度高、细节清晰的游戏 3D 角色模型`,
  };
}
