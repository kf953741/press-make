import type { AssetSlotEntry, CreatorSessionSnapshot } from "@pressmake/protocol";
import { resolveComposerQuickSlotApplyState } from "../creator-flow.js";
import type { I18nKey, I18nParams } from "../i18n.js";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { SingleStageController } from "../stage-controller.js";
import type { WorkbenchState } from "../state.js";
import type {
  PressMakeDesktopBridge,
  ProjectedStageObject,
  StageProjectionSnapshot,
  StudioProjectSnapshot,
  TurnExecutionResult,
} from "../types.js";
import {
  SLOT_ADOPT_POPOVER_WIDTH_PX,
  buildModel3dAiGeneratorContext,
  buildModel3dSlotSummary,
  canMutateSlotAdoption,
  computeSlotAdoptionPopoverLayout,
  extractSessionReferenceImages,
  formatShortHash,
  formatSlotBytes,
  isRasterSlotKind,
  isUnverifiedInlineRejection,
  resolveExplicitStageSlot,
  resolveModel3dPreviewCandidatePaths,
  validateReferenceImageDataUrlForSlot,
  type Model3dAiGeneratorContext,
  type SessionReferenceImage,
  type SlotAdoptionPreviewState,
  type SlotAdoptionStatus,
} from "./slot-adoption-model.js";
import { OPEN_3D_AI_GENERATOR_EVENT } from "../workshop/media-tasks-and-ai-gen.js";

interface RuntimeSessionAdoptionPayload {
  readonly result: {
    readonly status: "accepted" | "rejected";
    readonly operationId: string;
    readonly coalesced?: boolean;
    readonly reason?: string;
    readonly documentRevision?: number;
  };
  readonly snapshot?: CreatorSessionSnapshot;
  readonly assetId: string;
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly previewDataUrl?: string;
  readonly mediaType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes?: number;
}

type TurnResultWithSessionAdoption = TurnExecutionResult & {
  readonly sessionAdoption?: RuntimeSessionAdoptionPayload;
};

export interface SlotAdoptionControllerOptions {
  readonly appWindow: HTMLElement;
  readonly stageFrameBox: HTMLElement;
  readonly selectionChip: HTMLElement;
  readonly btnSelAsset: HTMLElement;
  readonly composerSelectionChip: HTMLElement;
  readonly btnClearComposerSelection: HTMLElement;
  readonly composerAttachmentsRow: HTMLElement;
  readonly chatScroll: HTMLElement;
  readonly desktop: PressMakeDesktopBridge;
  readonly stage: SingleStageController;
  readonly state: WorkbenchState;
  readonly creatorSession?: CreatorSessionClient;
  readonly t: (key: I18nKey, params?: I18nParams) => string;
  readonly isAnyWriteRunning: () => boolean;
  readonly isSyncPendingSnapshot: (snap: StudioProjectSnapshot | null) => boolean;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly updateStatusChrome: () => void;
  readonly refreshSnapshot: (projectSessionId?: string) => Promise<StudioProjectSnapshot | null>;
  readonly mountPreviewRevision: (opts: {
    projectSessionId: string;
    revision: number;
    captureFreeze: boolean;
  }) => Promise<unknown>;
  readonly onOpenAssetsWorkshop: () => void;
  readonly onOpen3dAiGenerator?: (context: Model3dAiGeneratorContext) => void;
  readonly onAfterMutationSync: () => void;
  readonly onReselectEntityAfterMount?: (entityId: string) => void;
  readonly isImageGenReady?: () => boolean;
}

export interface SlotAdoptionController {
  syncProjectSession(snapshot: StudioProjectSnapshot | null): void;
  syncSelectedObject(obj: ProjectedStageObject | null): void;
  onStageProjection(proj: StageProjectionSnapshot): void;
  openForSelectedObject(anchorEl?: HTMLElement | null): void;
  closePopover(): void;
  isPopoverOpen(): boolean;
  hasActivePreview(): boolean;
  pauseForInactiveTab(): void;
  resumeForActiveTab(): void;
  resetForProjectChange(): void;
  dispose(): void;
}

function makeTurnToken(prefix: string): string {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function extractSessionAdoption(res: TurnExecutionResult | null | undefined): RuntimeSessionAdoptionPayload | null {
  if (!res || typeof res !== "object") return null;
  const candidate = (res as TurnResultWithSessionAdoption).sessionAdoption;
  if (!candidate || typeof candidate !== "object" || !candidate.result) return null;
  return candidate;
}

function decodeImageDimensions(dataUrl: string): Promise<{ width: number; height: number } | null> {
  if (typeof Image !== "function") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    const finish = (dimensions: { width: number; height: number } | null) => {
      window.clearTimeout(timer);
      img.onload = img.onerror = null;
      if (!dimensions) img.removeAttribute("src");
      resolve(dimensions);
    };
    const timer = window.setTimeout(() => finish(null), 2500);
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      finish(w > 0 && h > 0 ? { width: w, height: h } : null);
    };
    img.onerror = () => finish(null);
    img.src = dataUrl;
  });
}

function createSwapIconSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const rect = document.createElementNS(ns, "rect");
  rect.setAttribute("x", "2");
  rect.setAttribute("y", "3");
  rect.setAttribute("width", "12");
  rect.setAttribute("height", "10");
  rect.setAttribute("rx", "2");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M2.8 11.2l3-3.1 2.2 2.2 2.4-2.6 2.8 3.5");
  svg.append(rect, path);
  return svg;
}

function createModel3dEmblemSvg(size = 28): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const top = document.createElementNS(ns, "path");
  top.setAttribute("d", "M12 3.2L19.6 7.5 12 11.8 4.4 7.5 12 3.2z");
  top.setAttribute("fill", "currentColor");
  top.setAttribute("fill-opacity", "0.16");
  const left = document.createElementNS(ns, "path");
  left.setAttribute("d", "M4.4 7.5L12 11.8v8.8L4.4 16.3V7.5z");
  left.setAttribute("fill", "currentColor");
  left.setAttribute("fill-opacity", "0.08");
  const outline = document.createElementNS(ns, "path");
  outline.setAttribute("d", "M12 3.2L19.6 7.5v8.8L12 20.6l-7.6-4.3V7.5L12 3.2zM12 11.8v8.8M12 11.8L4.4 7.5M12 11.8l7.6-4.3");
  outline.setAttribute("stroke", "currentColor");
  outline.setAttribute("stroke-width", "1.45");
  outline.setAttribute("stroke-linejoin", "round");
  svg.append(top, left, outline);
  return svg;
}

function createSparkIconSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const star = document.createElementNS(ns, "path");
  star.setAttribute("d", "M8 2.2l1.4 3.6L13 7.2l-3.6 1.4L8 12.2 6.6 8.6 3 7.2l3.6-1.4L8 2.2z");
  svg.appendChild(star);
  return svg;
}

export function createSlotAdoptionController(opts: SlotAdoptionControllerOptions): SlotAdoptionController {
  const { desktop, stage, state, t } = opts;
  const { project: projectState, turn: turnState, stage: stageState } = state;

  let boundProjectSessionId: string | null = null;
  let opSeq = 0;
  let localBusy = false;
  let popoverOpen = false;
  let activeAnchorEl: HTMLElement | null = null;
  let activeSlot: AssetSlotEntry | null = null;
  let activeEntity: ProjectedStageObject | null = null;
  let status: SlotAdoptionStatus = "idle";
  let errorMessage: string | null = null;
  let activePreview: SlotAdoptionPreviewState | null = null;
  const earlierPreviews: SlotAdoptionPreviewState[] = [];
  let activeReferenceCandidate: SessionReferenceImage | null = null;
  let comparingOriginal = false;
  let savedInfo: { revision: number; previousRevision: number; slotId: string } | null = null;
  let stageTabActive = true;
  let preservingPopoverForOp: number | null = null;
  const baselineThumbCache = new Map<
    string,
    { dataUrl?: string; width?: number; height?: number; bytes?: number; triangleCount?: number }
  >();
  const pendingBaselineThumbs = new Set<string>();

  // 1. Mount Stage Selection Quick Chip Button inside #selection-chip
  const chipBtn = document.createElement("button");
  chipBtn.id = "btn-sel-slot-adopt";
  chipBtn.type = "button";
  chipBtn.className = "pm-slot-adopt-chip-btn hidden";
  const chipBtnLabel = document.createElement("span");
  chipBtn.append(createSwapIconSvg(), chipBtnLabel);
  if (opts.btnSelAsset.parentElement === opts.selectionChip) {
    opts.selectionChip.insertBefore(chipBtn, opts.btnSelAsset);
  } else {
    opts.selectionChip.appendChild(chipBtn);
  }

  // 2. Mount Composer Quick-Apply Button inside #composer-selection-chip
  const composerApplyBtn = document.createElement("button");
  composerApplyBtn.id = "btn-composer-apply-slot-ref";
  composerApplyBtn.type = "button";
  composerApplyBtn.className = "pm-composer-slot-apply-btn hidden";
  if (opts.btnClearComposerSelection.parentElement === opts.composerSelectionChip) {
    opts.composerSelectionChip.insertBefore(composerApplyBtn, opts.btnClearComposerSelection);
  } else {
    opts.composerSelectionChip.appendChild(composerApplyBtn);
  }

  // 3. Mount Live Stage Spatial Preview Proxy inside #stage-frame-box
  const stageProxy = document.createElement("div");
  stageProxy.id = "slot-adoption-stage-proxy";
  stageProxy.className = "pm-slot-stage-proxy hidden";
  stageProxy.setAttribute("aria-hidden", "true");
  const stageProxyImg = document.createElement("img");
  stageProxyImg.className = "pm-slot-stage-proxy-img";
  stageProxyImg.alt = "";
  stageProxy.appendChild(stageProxyImg);
  opts.stageFrameBox.appendChild(stageProxy);

  // 4. Mount On-Stage Frosted Preview Action Bar inside #stage-frame-box
  const previewBar = document.createElement("div");
  previewBar.id = "slot-adoption-preview-bar";
  previewBar.className = "pm-slot-preview-bar hidden";
  previewBar.setAttribute("role", "region");
  opts.stageFrameBox.appendChild(previewBar);

  // 5. Mount Floating Frosted Popover on appWindow
  const popover = document.createElement("div");
  popover.id = "slot-adoption-popover";
  popover.className = "pm-slot-adopt-popover hidden";
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-modal", "false");
  opts.appWindow.appendChild(popover);

  function getResolvedExplicitSlot(obj: ProjectedStageObject | null): AssetSlotEntry | null {
    const snap = projectState.snapshot;
    if (!snap || !obj) return null;
    return resolveExplicitStageSlot({
      selectedObject: obj,
      manifestSlots: snap.assetsManifest?.slots ?? [],
      sessionSlots: opts.creatorSession?.getSnapshot()?.documentView.assetSlots ?? [],
    });
  }

  function getSessionReferences(): SessionReferenceImage[] {
    return extractSessionReferenceImages(opts.composerAttachmentsRow, opts.chatScroll, 8);
  }

  function isCurrentOp(fixedProjectId: string, fixedSessionId: string, seq: number): boolean {
    return (
      seq === opSeq &&
      !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === fixedSessionId &&
      projectState.snapshot?.project.projectId === fixedProjectId
    );
  }

  function baselineCacheKey(sessionId: string, slot: AssetSlotEntry): string {
    return `${sessionId}:${slot.slotId}:${slot.adoptedPath}:${slot.adoptedHash}`;
  }

  function rememberBaseline(
    key: string,
    preview: { dataUrl?: string; width?: number; height?: number; bytes?: number; triangleCount?: number },
  ): void {
    baselineThumbCache.set(key, preview);
    if (baselineThumbCache.size > 12) {
      const oldest = baselineThumbCache.keys().next().value;
      if (oldest) baselineThumbCache.delete(oldest);
    }
  }

  async function ensureBaselineThumbLoaded(slot: AssetSlotEntry): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || typeof desktop.readWorkspaceMediaAsset !== "function") return;
    if (!isRasterSlotKind(slot.kind) && slot.kind !== "model3d") return;
    const key = baselineCacheKey(snap.projectSessionId, slot);
    if (baselineThumbCache.has(key) || pendingBaselineThumbs.has(key)) return;
    pendingBaselineThumbs.add(key);
    const fixedSessionId = snap.projectSessionId;
    const fixedProjectId = snap.project.projectId;
    const isStillCurrent = () =>
      !projectState.projectSwitching &&
      boundProjectSessionId === fixedSessionId &&
      projectState.snapshot?.projectSessionId === fixedSessionId &&
      projectState.snapshot?.project.projectId === fixedProjectId;

    try {
      if (isRasterSlotKind(slot.kind)) {
        const media = await desktop.readWorkspaceMediaAsset({
          projectId: fixedProjectId,
          projectSessionId: fixedSessionId,
          relPath: slot.adoptedPath,
        });
        if (!isStillCurrent()) return;
        if (media?.dataUrl) {
          rememberBaseline(key, {
            dataUrl: media.dataUrl,
            ...(media.width !== undefined ? { width: media.width } : {}),
            ...(media.height !== undefined ? { height: media.height } : {}),
            ...(media.bytes !== undefined ? { bytes: media.bytes } : {}),
          });
          if (popoverOpen && activeSlot?.slotId === slot.slotId) {
            renderPopover();
          }
        }
        return;
      }

      // model3d slot: probe associated preview/reference thumbnail first, and load model metadata (bytes/triangles)
      let previewDataUrl: string | undefined;
      const previewCandidates = resolveModel3dPreviewCandidatePaths(slot, snap.assetsManifest?.slots);
      for (const relPath of previewCandidates) {
        if (!isStillCurrent()) return;
        try {
          const thumb = await desktop.readWorkspaceMediaAsset({
            projectId: fixedProjectId,
            projectSessionId: fixedSessionId,
            relPath,
          });
          if (thumb?.kind === "image" && thumb.dataUrl) {
            previewDataUrl = thumb.dataUrl;
            break;
          }
        } catch {
          // Candidate thumbnail is optional; try next path.
        }
      }

      let modelBytes: number | undefined;
      let triangleCount: number | undefined;
      if (isStillCurrent()) {
        try {
          const modelMeta = await desktop.readWorkspaceMediaAsset({
            projectId: fixedProjectId,
            projectSessionId: fixedSessionId,
            relPath: slot.adoptedPath,
            metadataOnly: true,
          });
          if (typeof modelMeta?.bytes === "number" && Number.isFinite(modelMeta.bytes)) {
            modelBytes = modelMeta.bytes;
          }
          if (typeof modelMeta?.glb?.triangleCount === "number" && Number.isFinite(modelMeta.glb.triangleCount)) {
            triangleCount = modelMeta.glb.triangleCount;
          }
        } catch {
          // Metadata lookup is best-effort only.
        }
      }

      if (!isStillCurrent()) return;
      rememberBaseline(key, {
        ...(previewDataUrl ? { dataUrl: previewDataUrl } : {}),
        ...(modelBytes !== undefined ? { bytes: modelBytes } : {}),
        ...(triangleCount !== undefined ? { triangleCount } : {}),
      });
      if (popoverOpen && activeSlot?.slotId === slot.slotId) {
        renderPopover();
      }
    } catch {
      // Baseline preview thumbnail is best-effort only.
    } finally {
      pendingBaselineThumbs.delete(key);
    }
  }

  function setPreview(preview: SlotAdoptionPreviewState): void {
    if (activePreview?.persistedInSession && preview.persistedInSession) earlierPreviews.push(activePreview);
    activePreview = preview;
  }

  function keepExistingPreviewIfUnchanged(adoption: RuntimeSessionAdoptionPayload): boolean {
    if (!adoption.result.coalesced) return false;
    status = activePreview ? (activePreview.persistedInSession ? "previewing" : "reference_only") : "idle";
    return true;
  }

  function syncComposerQuickApply(): void {
    const snap = projectState.snapshot;
    const refs = getSessionReferences().filter((r) => r.source === "composer");
    const slots = snap?.assetsManifest?.slots ?? [];
    const quick = resolveComposerQuickSlotApplyState({
      selectedObject: stageState.selectedObject,
      slots,
      attachments: refs,
    });
    if (!quick.visible || !quick.slot || !isRasterSlotKind(quick.slot.kind) ||
        (activePreview?.persistedInSession && activePreview.slotId !== quick.slot.slotId)) {
      composerApplyBtn.classList.add("hidden");
      composerApplyBtn.textContent = "";
      return;
    }
    composerApplyBtn.textContent = t("slotAdopt.composerQuickApply", { label: quick.slot.label });
    composerApplyBtn.title = t("slotAdopt.composerQuickApplyTitle");
    composerApplyBtn.classList.remove("hidden");
  }

  function syncStageSelectionChip(): void {
    const slot = getResolvedExplicitSlot(stageState.selectedObject);
    if (!slot || (activePreview?.persistedInSession && activePreview.slotId !== slot.slotId)) {
      if (activeSlot) {
        chipBtnLabel.textContent = activeSlot.kind === "model3d" ? t("slotAdopt.chipActionModel") : t("slotAdopt.chipAction");
      }
      chipBtn.classList.add("hidden");
      chipBtn.classList.remove("is-open");
      return;
    }
    chipBtnLabel.textContent = slot.kind === "model3d" ? t("slotAdopt.chipActionModel") : t("slotAdopt.chipAction");
    chipBtn.title = t("slotAdopt.chipActionTitle");
    chipBtn.dataset.slotId = slot.slotId;
    chipBtn.classList.remove("hidden");
    chipBtn.classList.toggle("is-open", popoverOpen && activeSlot?.slotId === slot.slotId);
  }

  function updateStageProxyGeometry(obj: ProjectedStageObject | null): void {
    const showProxy = Boolean(
      stageTabActive &&
      activePreview &&
      activePreview.dataUrl &&
      !comparingOriginal &&
      (status === "previewing" || status === "reference_only" || status === "saving"),
    );
    if (!showProxy || !activePreview) {
      stageProxy.classList.add("hidden");
      stageProxyImg.removeAttribute("src");
      return;
    }
    const targetObj =
      (obj && obj.objectId === activePreview.entityId ? obj : null) ??
      stage.getLastProjection()?.objects.find((item) => item.objectId === activePreview?.entityId) ??
      (stageState.selectedObject?.objectId === activePreview.entityId ? stageState.selectedObject : null);

    const bounds = targetObj?.screenBounds;
    if (!bounds || bounds.w <= 0 || bounds.h <= 0) {
      stageProxy.classList.add("hidden");
      return;
    }
    if (stageProxyImg.getAttribute("src") !== activePreview.dataUrl) {
      stageProxyImg.src = activePreview.dataUrl;
    }
    stageProxy.style.left = `${(bounds.x * 100).toFixed(2)}%`;
    stageProxy.style.top = `${(bounds.y * 100).toFixed(2)}%`;
    stageProxy.style.width = `${(bounds.w * 100).toFixed(2)}%`;
    stageProxy.style.height = `${(bounds.h * 100).toFixed(2)}%`;
    stageProxy.classList.remove("hidden");
  }

  function renderStagePreviewBar(): void {
    const showBar = Boolean(
      stageTabActive &&
      activePreview &&
      (status === "previewing" || status === "saving" || status === "reference_only"),
    );
    previewBar.setAttribute("aria-label", t("slotAdopt.stageBarAria"));
    if (!showBar || !activePreview) {
      previewBar.classList.add("hidden");
      previewBar.replaceChildren();
      return;
    }

    previewBar.classList.remove("hidden");
    const statusWrap = document.createElement("div");
    statusWrap.className = "pm-slot-preview-bar-status";

    const dot = document.createElement("span");
    dot.className = `pm-slot-dot ${status === "saving" ? "is-busy" : "is-previewing"}`;
    const statusText = document.createElement("strong");
    statusText.textContent =
      status === "saving"
        ? t("slotAdopt.statusSaving")
        : status === "reference_only"
          ? t("slotAdopt.statusReferenceOnly")
          : t("slotAdopt.statusPreviewing");
    const metaText = document.createElement("span");
    metaText.className = "pm-slot-preview-bar-meta";
    const dimLabel = activePreview.width && activePreview.height ? `${activePreview.width}×${activePreview.height}` : "";
    metaText.textContent = [activeSlot?.label ?? activePreview.slotId, dimLabel].filter(Boolean).join(" · ");
    statusWrap.append(dot, statusText, metaText);

    const actions = document.createElement("div");
    actions.className = "pm-slot-preview-bar-actions";

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "pm-slot-btn-tonal pm-slot-btn-compact";
    undoBtn.dataset.slotBarAction = "undo";
    undoBtn.textContent = t("slotAdopt.btnUndoRestore");
    undoBtn.disabled = localBusy || status === "saving";
    undoBtn.addEventListener("click", () => void undoActivePreview());

    actions.appendChild(undoBtn);

    if (activePreview.persistedInSession) {
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "pm-slot-btn-primary pm-slot-btn-compact";
      saveBtn.dataset.slotBarAction = "save";
      saveBtn.textContent = status === "saving" ? t("slotAdopt.statusSaving") : t("slotAdopt.btnSaveVersion");
      saveBtn.disabled = localBusy || status === "saving";
      saveBtn.addEventListener("click", () => void savePreviewAsNewVersion());
      actions.appendChild(saveBtn);
    }

    previewBar.replaceChildren(statusWrap, actions);
  }

  function positionPopover(): void {
    if (!popoverOpen) return;
    const fallbackAnchor = !chipBtn.classList.contains("hidden") ? chipBtn : opts.selectionChip;
    const anchorEl = activeAnchorEl && activeAnchorEl.isConnected ? activeAnchorEl : fallbackAnchor;
    const rect = anchorEl.getBoundingClientRect();
    const anchor =
      rect.width > 0 && rect.height > 0
        ? rect
        : { top: 56, bottom: 86, left: Math.max(16, window.innerWidth - 360), right: window.innerWidth - 16, width: 120, height: 30 };
    const popRect = popover.getBoundingClientRect();
    const layout = computeSlotAdoptionPopoverLayout(
      anchor,
      {
        width: SLOT_ADOPT_POPOVER_WIDTH_PX,
        height: popRect.height > 0 ? popRect.height : 360,
      },
      { width: window.innerWidth, height: window.innerHeight },
      12,
      8,
    );
    popover.style.left = `${layout.left}px`;
    popover.style.top = `${layout.top}px`;
    popover.style.width = `${layout.width}px`;
    popover.dataset.placement = layout.placement;
  }

  function formatSpecSubtitle(slot: AssetSlotEntry): string {
    if (slot.kind === "model3d") {
      return "当前游戏中的 3D 模型";
    }
    if (slot.expectedWidth && slot.expectedHeight) {
      return t("slotAdopt.specSummary", {
        slotId: slot.slotId,
        width: slot.expectedWidth,
        height: slot.expectedHeight,
      });
    }
    return t("slotAdopt.specSummaryAny", { slotId: slot.slotId });
  }

  function open3dAiGeneratorForSlot(slot: AssetSlotEntry, switchOnly = false): void {
    const genCtx = buildModel3dAiGeneratorContext(slot);
    closePopover();
    if (!switchOnly && opts.onOpen3dAiGenerator) {
      opts.onOpen3dAiGenerator(genCtx);
      return;
    }
    opts.onOpenAssetsWorkshop();
    if (typeof window !== "undefined" && typeof CustomEvent === "function") {
      window.dispatchEvent(
        new CustomEvent(OPEN_3D_AI_GENERATOR_EVENT, {
          detail: switchOnly ? { slotId: slot.slotId, switchOnly: true } : genCtx,
        }),
      );
    }
  }

  function buildModel3dSummaryCard(
    slot: AssetSlotEntry,
    baseline?: { dataUrl?: string; bytes?: number; triangleCount?: number },
  ): HTMLElement {
    const summary = buildModel3dSlotSummary(slot, {
      ...(baseline?.bytes !== undefined ? { bytes: baseline.bytes } : {}),
      ...(baseline?.triangleCount !== undefined ? { triangleCount: baseline.triangleCount } : {}),
      statusLabel: status === "saved" && savedInfo ? `已保存 v${savedInfo.revision}` : "已接入舞台",
    });

    const card = document.createElement("div");
    card.className = "pm-slot-model3d-card";
    card.dataset.model3dSummary = slot.slotId;

    const visual = document.createElement("div");
    visual.className = "pm-slot-model3d-visual";
    if (baseline?.dataUrl) {
      const img = document.createElement("img");
      img.className = "pm-slot-model3d-thumb";
      img.src = baseline.dataUrl;
      img.alt = summary.title;
      visual.appendChild(img);
    } else {
      const emblem = document.createElement("div");
      emblem.className = "pm-slot-model3d-emblem";
      emblem.appendChild(createModel3dEmblemSvg(28));
      visual.appendChild(emblem);
    }

    const info = document.createElement("div");
    info.className = "pm-slot-model3d-info";

    const headRow = document.createElement("div");
    headRow.className = "pm-slot-model3d-head";
    const nameEl = document.createElement("strong");
    nameEl.className = "pm-slot-model3d-name";
    nameEl.textContent = summary.title;
    const sourceTag = document.createElement("span");
    sourceTag.className = "pm-slot-model3d-source-tag";
    sourceTag.textContent = summary.sourceTag;
    headRow.append(nameEl, sourceTag);

    const metaEl = document.createElement("div");
    metaEl.className = "pm-slot-model3d-meta";
    metaEl.textContent = summary.metaLine;

    const fileEl = document.createElement("div");
    fileEl.className = "pm-slot-model3d-file";
    fileEl.textContent = summary.fileName;
    fileEl.title = slot.adoptedPath;

    info.append(headRow, metaEl, fileEl);
    card.append(visual, info);
    return card;
  }

  function buildArtCell(
    labelText: string,
    metaText: string,
    dataUrl: string | null,
    emptyText: string,
    isModel3d = false,
  ): HTMLElement {
    const cell = document.createElement("div");
    cell.className = "pm-slot-art-cell";
    const frame = document.createElement("div");
    frame.className = `pm-slot-art-frame${isModel3d ? " is-model3d" : ""}`;
    if (dataUrl) {
      const img = document.createElement("img");
      img.className = "pm-slot-art-img";
      img.src = dataUrl;
      img.alt = labelText;
      frame.appendChild(img);
    } else if (isModel3d) {
      const emblem = document.createElement("div");
      emblem.className = "pm-slot-model3d-emblem is-compact";
      emblem.appendChild(createModel3dEmblemSvg(24));
      const tag = document.createElement("span");
      tag.className = "pm-slot-model3d-emblem-label";
      tag.textContent = emptyText;
      emblem.appendChild(tag);
      frame.appendChild(emblem);
    } else {
      const empty = document.createElement("span");
      empty.className = "pm-slot-art-empty";
      empty.textContent = emptyText;
      frame.appendChild(empty);
    }
    const caption = document.createElement("div");
    caption.className = "pm-slot-art-caption";
    const strong = document.createElement("strong");
    strong.textContent = labelText;
    const meta = document.createElement("span");
    meta.textContent = metaText;
    caption.append(strong, meta);
    cell.append(frame, caption);
    return cell;
  }

  function renderPopover(): void {
    popover.setAttribute("aria-label", t("slotAdopt.popoverAria"));
    if (!popoverOpen || !activeSlot) {
      popover.classList.add("hidden");
      popover.replaceChildren();
      return;
    }

    const slot = activeSlot;
    const snap = projectState.snapshot;
    const isBusy = localBusy || status === "validating" || status === "saving";
    const baseline = snap ? baselineThumbCache.get(baselineCacheKey(snap.projectSessionId, slot)) : undefined;
    const showSplit = Boolean(
      activePreview &&
      activePreview.slotId === slot.slotId &&
      (status === "previewing" || status === "reference_only" || status === "saving"),
    );

    popover.classList.remove("hidden");
    popover.dataset.slotId = slot.slotId;
    popover.dataset.status = status;

    const fragment = document.createDocumentFragment();

    // Header
    const head = document.createElement("div");
    head.className = "pm-slot-pop-head";
    const titleGroup = document.createElement("div");
    titleGroup.className = "pm-slot-pop-title-group";
    const titleRow = document.createElement("div");
    titleRow.className = "pm-slot-pop-title-row";
    const titleEl = document.createElement("strong");
    titleEl.className = "pm-slot-pop-title";
    titleEl.textContent = slot.label;

    const statusPill = document.createElement("span");
    statusPill.className = "pm-slot-status-pill";
    const dot = document.createElement("span");
    dot.className = "pm-slot-dot";
    const statusText = document.createElement("span");
    if (status === "previewing") {
      statusPill.classList.add("is-previewing");
      dot.classList.add("is-previewing");
      statusText.textContent = t("slotAdopt.statusPreviewing");
    } else if (status === "reference_only") {
      statusPill.classList.add("is-previewing");
      dot.classList.add("is-previewing");
      statusText.textContent = t("slotAdopt.statusReferenceOnly");
    } else if (status === "validating") {
      dot.classList.add("is-busy");
      statusText.textContent = t("slotAdopt.statusValidating");
    } else if (status === "saving") {
      dot.classList.add("is-busy");
      statusText.textContent = t("slotAdopt.statusSaving");
    } else if (status === "saved" && savedInfo) {
      statusPill.classList.add("is-saved");
      dot.classList.add("is-saved");
      statusText.textContent = t("slotAdopt.statusSaved", { version: savedInfo.revision });
    } else {
      statusText.textContent = t("slotAdopt.statusIdle");
    }
    statusPill.append(dot, statusText);
    titleRow.append(titleEl, statusPill);

    const subEl = document.createElement("div");
    subEl.className = "pm-slot-pop-sub";
    subEl.textContent = formatSpecSubtitle(slot);
    titleGroup.append(titleRow, subEl);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pm-slot-close-btn";
    closeBtn.setAttribute("aria-label", t("slotAdopt.closeAria"));
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => closePopover());
    head.append(titleGroup, closeBtn);
    fragment.appendChild(head);

    // Artwork Compare Card (or Apple Craft 3D Model Summary Card for model3d)
    const compare = document.createElement("div");
    compare.className = `pm-slot-compare${showSplit ? " is-split" : ""}`;
    if (slot.kind === "model3d" && !showSplit) {
      compare.appendChild(buildModel3dSummaryCard(slot, baseline));
    } else if (slot.kind === "model3d" && showSplit && activePreview) {
      const origSummary = buildModel3dSlotSummary(slot, {
        ...(baseline?.bytes !== undefined ? { bytes: baseline.bytes } : {}),
        ...(baseline?.triangleCount !== undefined ? { triangleCount: baseline.triangleCount } : {}),
      });
      compare.appendChild(
        buildArtCell(
          t("slotAdopt.beforeLabel"),
          origSummary.sizeLabel || formatShortHash(slot.adoptedHash),
          baseline?.dataUrl ?? null,
          origSummary.sourceTag,
          true,
        ),
      );
      const nextMeta = formatSlotBytes(activePreview.bytes) || formatShortHash(activePreview.contentHash);
      compare.appendChild(
        buildArtCell(
          t("slotAdopt.afterLabel"),
          nextMeta,
          activePreview.dataUrl || null,
          activePreview.sourceLabel,
          true,
        ),
      );
    } else {
      const origMeta = [
        baseline?.width && baseline?.height
          ? `${baseline.width}×${baseline.height}`
          : slot.expectedWidth && slot.expectedHeight
            ? `${slot.expectedWidth}×${slot.expectedHeight}`
            : "",
        formatShortHash(slot.adoptedHash),
      ]
        .filter(Boolean)
        .join(" · ");
      compare.appendChild(
        buildArtCell(
          t("slotAdopt.beforeLabel"),
          origMeta,
          baseline?.dataUrl ?? null,
          slot.slotId,
        ),
      );
      if (showSplit && activePreview) {
        const nextMeta = [
          activePreview.width && activePreview.height ? `${activePreview.width}×${activePreview.height}` : "",
          formatSlotBytes(activePreview.bytes) || formatShortHash(activePreview.contentHash),
        ]
          .filter(Boolean)
          .join(" · ");
        compare.appendChild(
          buildArtCell(
            t("slotAdopt.afterLabel"),
            nextMeta,
            activePreview.dataUrl || null,
            activePreview.sourceLabel,
          ),
        );
      }
    }
    fragment.appendChild(compare);

    // Inline Error Banner (if any)
    if (errorMessage) {
      const errEl = document.createElement("div");
      errEl.className = "pm-slot-error";
      errEl.setAttribute("role", "alert");
      errEl.textContent = errorMessage;
      fragment.appendChild(errEl);
    }

    // Source Selection Controls
    if (status === "idle" || status === "saved" || status === "reference_only") {
      const sourceRow = document.createElement("div");
      sourceRow.className = `pm-slot-source-actions${slot.kind === "model3d" ? " is-model3d-stack" : ""}`;

      if (slot.kind === "model3d") {
        const ai3dBtn = document.createElement("button");
        ai3dBtn.type = "button";
        ai3dBtn.className = "pm-slot-btn-primary";
        ai3dBtn.dataset.slotAction = "ai-generate-3d";
        const ai3dLabel = document.createElement("span");
        ai3dLabel.textContent = "用 AI 生成备选模型";
        ai3dBtn.append(createSparkIconSvg(), ai3dLabel);
        ai3dBtn.disabled = isBusy;
        ai3dBtn.addEventListener("click", () => open3dAiGeneratorForSlot(slot, false));
        sourceRow.appendChild(ai3dBtn);

        const pickBtn = document.createElement("button");
        pickBtn.type = "button";
        pickBtn.className = "pm-slot-btn-tonal";
        pickBtn.dataset.slotAction = "pick-local";
        pickBtn.textContent = "导入本地 3D 模型…";
        pickBtn.disabled = isBusy;
        pickBtn.addEventListener("click", () => void pickAndPreviewLocalAsset());
        sourceRow.appendChild(pickBtn);
      } else {
        const pickBtn = document.createElement("button");
        pickBtn.type = "button";
        pickBtn.className = "pm-slot-btn-primary";
        pickBtn.dataset.slotAction = "pick-local";
        pickBtn.textContent = t("slotAdopt.pickLocalImage");
        pickBtn.disabled = isBusy;
        pickBtn.addEventListener("click", () => void pickAndPreviewLocalAsset());
        sourceRow.appendChild(pickBtn);

        if (
          status === "reference_only" &&
          activeReferenceCandidate &&
          opts.isImageGenReady?.() &&
          typeof desktop.generateAndAdoptAsset === "function"
        ) {
          const genBtn = document.createElement("button");
          genBtn.type = "button";
          genBtn.className = "pm-slot-btn-tonal";
          genBtn.dataset.slotAction = "generate-from-ref";
          genBtn.textContent = t("slotAdopt.btnGenerateFromRef");
          genBtn.disabled = isBusy;
          genBtn.addEventListener("click", () => {
            if (activeReferenceCandidate) void generatePreviewFromReference(activeReferenceCandidate);
          });
          sourceRow.appendChild(genBtn);
        }
      }

      fragment.appendChild(sourceRow);
    }

    // Session Reference Images (when raster slot & session has attached/stream reference images)
    if (isRasterSlotKind(slot.kind)) {
      const refs = getSessionReferences();
      if (refs.length > 0 && status !== "saving") {
        const refsSec = document.createElement("div");
        refsSec.className = "pm-slot-refs-section";
        const refsHead = document.createElement("div");
        refsHead.className = "pm-slot-refs-head";
        const refsTitle = document.createElement("span");
        refsTitle.className = "pm-slot-refs-title";
        refsTitle.textContent = t("slotAdopt.sessionRefsTitle");
        const refsHint = document.createElement("span");
        refsHint.className = "pm-slot-refs-hint";
        refsHint.textContent = t("slotAdopt.sessionRefsHint");
        refsHead.append(refsTitle, refsHint);

        const refsGrid = document.createElement("div");
        refsGrid.className = "pm-slot-refs-grid";
        for (const ref of refs) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "pm-slot-ref-thumb";
          btn.dataset.refId = ref.id;
          btn.dataset.refSource = ref.source;
          btn.title = ref.name;
          btn.disabled = isBusy;
          const img = document.createElement("img");
          img.src = ref.dataUrl;
          img.alt = ref.name;
          const tag = document.createElement("span");
          tag.className = "pm-slot-ref-tag";
          tag.textContent =
            ref.source === "composer"
              ? t("slotAdopt.refSourceComposer")
              : ref.source === "stream-generated"
                ? t("slotAdopt.refSourceGenerated")
                : t("slotAdopt.refSourceStream");
          btn.append(img, tag);
          btn.addEventListener("click", () => void applySessionReferenceImage(ref));
          refsGrid.appendChild(btn);
        }
        refsSec.append(refsHead, refsGrid);
        fragment.appendChild(refsSec);
      }
    }

    // Footer Actions
    const foot = document.createElement("div");
    foot.className = "pm-slot-pop-foot";

    if (status === "previewing" || status === "saving") {
      const actionsRow = document.createElement("div");
      actionsRow.className = "pm-slot-foot-actions";

      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "pm-slot-btn-tonal";
      undoBtn.dataset.slotAction = "undo";
      undoBtn.textContent = t("slotAdopt.btnUndoRestore");
      undoBtn.disabled = isBusy;
      undoBtn.addEventListener("click", () => void undoActivePreview());

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "pm-slot-btn-primary";
      saveBtn.dataset.slotAction = "save";
      saveBtn.textContent = status === "saving" ? t("slotAdopt.statusSaving") : t("slotAdopt.btnSaveVersion");
      saveBtn.disabled = isBusy;
      saveBtn.addEventListener("click", () => void savePreviewAsNewVersion());

      actionsRow.append(undoBtn, saveBtn);
      foot.appendChild(actionsRow);

      // Secondary row for compare toggle & pick another
      const auxRow = document.createElement("div");
      auxRow.className = "pm-slot-pop-foot";
      auxRow.style.borderTop = "0";
      auxRow.style.paddingTop = "0";
      const cmpBtn = document.createElement("button");
      cmpBtn.type = "button";
      cmpBtn.className = `pm-slot-btn-ghost${comparingOriginal ? " is-active" : ""}`;
      cmpBtn.dataset.slotAction = "toggle-compare";
      cmpBtn.textContent = comparingOriginal ? t("slotAdopt.comparingOriginal") : t("slotAdopt.compareOriginal");
      cmpBtn.disabled = isBusy;
      cmpBtn.addEventListener("click", () => {
        comparingOriginal = !comparingOriginal;
        updateStageProxyGeometry(activeEntity);
        renderPopover();
      });

      const anotherBtn = document.createElement("button");
      anotherBtn.type = "button";
      anotherBtn.className = "pm-slot-btn-ghost";
      anotherBtn.dataset.slotAction = "pick-another";
      anotherBtn.textContent = t("slotAdopt.pickAnother");
      anotherBtn.disabled = isBusy;
      anotherBtn.addEventListener("click", () => void pickAndPreviewLocalAsset());

      auxRow.append(cmpBtn, anotherBtn);
      fragment.append(foot, auxRow);
    } else if (status === "reference_only") {
      const actionsRow = document.createElement("div");
      actionsRow.className = "pm-slot-foot-actions";
      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "pm-slot-btn-tonal";
      undoBtn.dataset.slotAction = "undo";
      undoBtn.textContent = t("slotAdopt.btnUndoRestore");
      undoBtn.disabled = isBusy;
      undoBtn.addEventListener("click", () => void undoActivePreview());
      actionsRow.appendChild(undoBtn);
      foot.appendChild(actionsRow);
      fragment.appendChild(foot);
    } else if (status === "saved" && savedInfo) {
      const revertBtn = document.createElement("button");
      revertBtn.type = "button";
      revertBtn.className = "pm-slot-btn-tonal";
      revertBtn.dataset.slotAction = "revert-saved";
      revertBtn.textContent = t("slotAdopt.btnRevertSaved", { version: savedInfo.previousRevision });
      revertBtn.disabled = isBusy;
      revertBtn.addEventListener("click", () => void revertSavedRevision());

      const workshopBtn = document.createElement("button");
      workshopBtn.type = "button";
      workshopBtn.className = "pm-slot-btn-ghost";
      workshopBtn.dataset.slotAction = "open-workshop";
      workshopBtn.textContent = t("slotAdopt.btnOpenWorkshop");
      workshopBtn.addEventListener("click", () => {
        if (slot.kind === "model3d") {
          open3dAiGeneratorForSlot(slot, true);
        } else {
          closePopover();
          opts.onOpenAssetsWorkshop();
        }
      });
      foot.append(revertBtn, workshopBtn);
      fragment.appendChild(foot);
    } else {
      const note = document.createElement("span");
      note.className = "pm-slot-foot-note";
      note.textContent = t("slotAdopt.previewFallbackNote");
      const workshopBtn = document.createElement("button");
      workshopBtn.type = "button";
      workshopBtn.className = "pm-slot-btn-ghost";
      workshopBtn.dataset.slotAction = "open-workshop";
      workshopBtn.textContent = t("slotAdopt.btnOpenWorkshop");
      workshopBtn.addEventListener("click", () => {
        if (slot.kind === "model3d") {
          open3dAiGeneratorForSlot(slot, true);
        } else {
          closePopover();
          opts.onOpenAssetsWorkshop();
        }
      });
      foot.append(note, workshopBtn);
      fragment.appendChild(foot);
    }

    popover.replaceChildren(fragment);
    positionPopover();
  }

  function renderAll(): void {
    syncStageSelectionChip();
    syncComposerQuickApply();
    updateStageProxyGeometry(activeEntity);
    renderStagePreviewBar();
    renderPopover();
  }

  function assertMutationAllowed(): StudioProjectSnapshot | null {
    const snap = projectState.snapshot;
    const guard = canMutateSlotAdoption({
      snapshot: snap,
      projectSwitching: projectState.projectSwitching,
      isAnyWriteRunning: opts.isAnyWriteRunning(),
      isAbCompareActive: Boolean(stage.getAbState()?.active),
      isSyncPending: opts.isSyncPendingSnapshot(snap),
    });
    if (!guard.ok) {
      errorMessage = guard.reason === "busy" ? t("slotAdopt.errWriteBusy") : t("slotAdopt.errProjectUnavailable");
      renderPopover();
      return null;
    }
    return snap;
  }

  async function pickAndPreviewLocalAsset(): Promise<void> {
    if (localBusy || !activeSlot || !activeEntity) return;
    const snap = assertMutationAllowed();
    if (!snap || snap.pointers.previewRev === null) return;

    const slot = activeSlot;
    const entity = activeEntity;
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const seq = ++opSeq;
    const token = makeTurnToken("slot-preview");
    errorMessage = null;

    let picked: { canceled: boolean; path?: string } | undefined;
    try {
      localBusy = true;
      renderAll();
      picked = slot.kind === "model3d"
        ? await desktop.pickLocalAssetFile?.("model3d")
        : await desktop.pickLocalImage();
    } catch (err) {
      if (isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
        localBusy = false;
        errorMessage = t("slotAdopt.errGeneric", { reason: err instanceof Error ? err.message : String(err) });
        renderAll();
      }
      return;
    }

    if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
      if (seq === opSeq) localBusy = false;
      return;
    }
    if (!picked || picked.canceled || !picked.path) {
      localBusy = false;
      renderAll();
      return;
    }

    // Re-verify write availability after picker returns
    const latestBeforeAdopt = projectState.snapshot;
    if (
      !latestBeforeAdopt ||
      latestBeforeAdopt.pointers.previewRev !== snap.pointers.previewRev ||
      latestBeforeAdopt.pointers.casVersion !== snap.pointers.casVersion ||
      stageState.selectedObject?.objectId !== entity.objectId ||
      opts.isAnyWriteRunning() ||
      stage.getAbState()?.active ||
      opts.isSyncPendingSnapshot(latestBeforeAdopt)
    ) {
      localBusy = false;
      errorMessage = t("slotAdopt.errProjectUnavailable");
      renderAll();
      return;
    }

    status = "validating";
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = `${t("slotAdopt.statusValidating")} (${slot.label})`;
    opts.updateStatusChrome();
    renderAll();

    try {
      const res = await desktop.importAndAdoptLocalAsset({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        slotId: slot.slotId,
        sourceFilePath: picked.path,
        expectedRevision: latestBeforeAdopt.pointers.previewRev,
        expectedCasVersion: latestBeforeAdopt.pointers.casVersion,
        promoteToRevision: false,
        turnToken: token,
      });
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;

      const sessionAdoption = extractSessionAdoption(res);
      if (sessionAdoption && sessionAdoption.result.status === "accepted") {
        if (keepExistingPreviewIfUnchanged(sessionAdoption)) return;
        await opts.creatorSession?.syncFromProject(projectState.snapshot);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        savedInfo = null;
        setPreview({
          slotId: slot.slotId,
          entityId: entity.objectId,
          dataUrl: sessionAdoption.previewDataUrl ?? "",
          adoptedPath: sessionAdoption.adoptedPath,
          contentHash: sessionAdoption.contentHash,
          mediaType: sessionAdoption.mediaType ?? (slot.kind === "model3d" ? "model/gltf-binary" : "image/png"),
          ...(sessionAdoption.width !== undefined ? { width: sessionAdoption.width } : {}),
          ...(sessionAdoption.height !== undefined ? { height: sessionAdoption.height } : {}),
          ...(sessionAdoption.bytes !== undefined ? { bytes: sessionAdoption.bytes } : {}),
          sourceLabel: picked.path.split(/[\\/]/).pop() ?? slot.label,
          persistedInSession: true,
          operationId: sessionAdoption.result.operationId,
          originalHash: slot.adoptedHash,
          originalPath: slot.adoptedPath,
          baseRevision: latestBeforeAdopt.pointers.previewRev,
          baseCasVersion: latestBeforeAdopt.pointers.casVersion,
        });
        status = "previewing";
        errorMessage = null;
        opts.showToast(t("slotAdopt.toastPreviewReady", { label: slot.label }), 2800);
        opts.onAfterMutationSync();
        return;
      }

      if (res.committed && res.revision) {
        const refreshed = await opts.refreshSnapshot(fixedSessionId);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        activePreview = null;
        savedInfo = {
          revision: res.revision.revision,
          previousRevision: latestBeforeAdopt.pointers.previewRev,
          slotId: slot.slotId,
        };
        status = "saved";
        errorMessage = null;
        if (refreshed) {
          const updatedSlot = refreshed.assetsManifest?.slots.find((s) => s.slotId === slot.slotId);
          if (updatedSlot) {
            activeSlot = updatedSlot;
            void ensureBaselineThumbLoaded(updatedSlot);
          }
        }
        await opts.mountPreviewRevision({
          projectSessionId: fixedSessionId,
          revision: res.revision.revision,
          captureFreeze: true,
        });
        if (isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
          opts.showToast(t("slotAdopt.toastSaved", { label: slot.label, version: res.revision.revision }), 3200);
          opts.onAfterMutationSync();
        }
        return;
      }

      status = activePreview ? "previewing" : "idle";
      errorMessage = t("slotAdopt.errGeneric", {
        reason: sessionAdoption?.result.reason ?? res.errorMessage ?? "validation failed",
      });
    } catch (err) {
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      status = activePreview ? "previewing" : "idle";
      errorMessage = t("slotAdopt.errGeneric", { reason: err instanceof Error ? err.message : String(err) });
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        opts.updateStatusChrome();
      }
      if (seq === opSeq) {
        localBusy = false;
        renderAll();
      }
    }
  }

  async function applySessionReferenceImage(ref: SessionReferenceImage): Promise<void> {
    if (localBusy || !activeSlot || !activeEntity) return;
    const snap = assertMutationAllowed();
    if (!snap || snap.pointers.previewRev === null) return;

    const slot = activeSlot;
    const entity = activeEntity;
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const seq = ++opSeq;
    errorMessage = null;
    localBusy = true;
    status = "validating";
    renderAll();

    // Validate the prefix and size before asking the browser to decode the reference.
    const preflight = validateReferenceImageDataUrlForSlot(ref.dataUrl, slot);
    const dims = preflight.ok ? await decodeImageDimensions(ref.dataUrl) : null;
    if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
      if (seq === opSeq) localBusy = false;
      return;
    }
    const validated = preflight.ok ? validateReferenceImageDataUrlForSlot(ref.dataUrl, slot, dims) : preflight;
    if (!validated.ok || !dims) {
      localBusy = false;
      status = activePreview ? "previewing" : "idle";
      errorMessage =
        !validated.ok && validated.code === "too_large"
          ? t("slotAdopt.errTooLarge", { maxMb: validated.maxMb ?? 16 })
          : !validated.ok && validated.code === "aspect_mismatch"
            ? t("slotAdopt.errAspectMismatch", {
                actualWidth: validated.actualWidth ?? 0,
                actualHeight: validated.actualHeight ?? 0,
                expectedWidth: validated.expectedWidth ?? 0,
                expectedHeight: validated.expectedHeight ?? 0,
              })
            : t("slotAdopt.errInvalidDataUrl");
      renderAll();
      return;
    }

    if (stageState.selectedObject?.objectId !== entity.objectId || !assertMutationAllowed()) {
      localBusy = false;
      status = activePreview ? "previewing" : "idle";
      renderAll();
      return;
    }

    const token = makeTurnToken("slot-ref");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = `${t("slotAdopt.statusValidating")} (${slot.label})`;
    opts.updateStatusChrome();

    try {
      const common = {
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        slotId: slot.slotId,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        promoteToRevision: false,
        turnToken: token,
      };
      const res = ref.source === "stream-generated" && typeof desktop.adoptInlineGeneratedImage === "function"
        ? await desktop.adoptInlineGeneratedImage({ ...common, dataBase64: validated.base64,
            ...(ref.prompt ? { prompt: ref.prompt } : {}) })
        : await desktop.importAndAdoptLocalAsset({ ...common,
            referenceImageDataUrl: `data:${validated.mediaType};base64,${validated.base64}` });
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;

      const sessionAdoption = extractSessionAdoption(res);
      if (sessionAdoption && sessionAdoption.result.status === "accepted") {
        if (keepExistingPreviewIfUnchanged(sessionAdoption)) return;
        await opts.creatorSession?.syncFromProject(projectState.snapshot);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        savedInfo = null;
        setPreview({
          slotId: slot.slotId,
          entityId: entity.objectId,
          dataUrl: sessionAdoption.previewDataUrl || ref.dataUrl,
          adoptedPath: sessionAdoption.adoptedPath,
          contentHash: sessionAdoption.contentHash,
          mediaType: sessionAdoption.mediaType ?? validated.mediaType,
          ...(sessionAdoption.width !== undefined
            ? { width: sessionAdoption.width }
            : dims
              ? { width: dims.width }
              : {}),
          ...(sessionAdoption.height !== undefined
            ? { height: sessionAdoption.height }
            : dims
              ? { height: dims.height }
              : {}),
          bytes: sessionAdoption.bytes ?? validated.estimatedBytes,
          sourceLabel: ref.name,
          persistedInSession: true,
          operationId: sessionAdoption.result.operationId,
          originalHash: slot.adoptedHash,
          originalPath: slot.adoptedPath,
          baseRevision: snap.pointers.previewRev,
          baseCasVersion: snap.pointers.casVersion,
        });
        status = "previewing";
        errorMessage = null;
        opts.showToast(t("slotAdopt.toastPreviewReady", { label: slot.label }), 2800);
        opts.onAfterMutationSync();
        return;
      }

      if (res.committed && res.revision) {
        await opts.refreshSnapshot(fixedSessionId);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        activePreview = null;
        savedInfo = {
          revision: res.revision.revision,
          previousRevision: snap.pointers.previewRev,
          slotId: slot.slotId,
        };
        status = "saved";
        errorMessage = null;
        await opts.mountPreviewRevision({
          projectSessionId: fixedSessionId,
          revision: res.revision.revision,
          captureFreeze: true,
        });
        if (isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
          opts.showToast(t("slotAdopt.toastSaved", { label: slot.label, version: res.revision.revision }), 3200);
          opts.onAfterMutationSync();
        }
        return;
      }

      status = activePreview ? "previewing" : "idle";
      errorMessage = t("slotAdopt.errGeneric", {
        reason: sessionAdoption?.result.reason ?? res.errorMessage ?? "validation failed",
      });
    } catch (err) {
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (isUnverifiedInlineRejection(msg) && !activePreview?.persistedInSession) {
        activeReferenceCandidate = ref;
        comparingOriginal = false;
        activePreview = {
          slotId: slot.slotId,
          entityId: entity.objectId,
          dataUrl: ref.dataUrl,
          adoptedPath: slot.adoptedPath,
          contentHash: "",
          mediaType: validated.mediaType,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
          bytes: validated.estimatedBytes,
          sourceLabel: ref.name,
          persistedInSession: false,
          originalHash: slot.adoptedHash,
          originalPath: slot.adoptedPath,
          baseRevision: snap.pointers.previewRev,
          baseCasVersion: snap.pointers.casVersion,
        };
        status = "reference_only";
        errorMessage = t("slotAdopt.errReferenceNeedLocal");
      } else {
        status = activePreview ? "previewing" : "idle";
        errorMessage = t("slotAdopt.errGeneric", { reason: msg });
      }
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        opts.updateStatusChrome();
      }
      if (seq === opSeq) {
        localBusy = false;
        renderAll();
      }
    }
  }

  async function generatePreviewFromReference(ref: SessionReferenceImage): Promise<void> {
    if (localBusy || !activeSlot || !activeEntity || typeof desktop.generateAndAdoptAsset !== "function") return;
    const snap = assertMutationAllowed();
    if (!snap || snap.pointers.previewRev === null) return;

    const validated = validateReferenceImageDataUrlForSlot(ref.dataUrl, activeSlot);
    if (!validated.ok) {
      errorMessage = t("slotAdopt.errInvalidDataUrl");
      renderPopover();
      return;
    }

    const slot = activeSlot;
    const entity = activeEntity;
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const seq = ++opSeq;
    const token = makeTurnToken("slot-gen-ref");
    localBusy = true;
    status = "validating";
    errorMessage = null;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = `${t("slotAdopt.btnGenerateFromRef")} (${slot.label})`;
    opts.updateStatusChrome();
    renderAll();

    try {
      const generated = await desktop.generateAndAdoptAsset({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        slotId: slot.slotId,
        prompt: `Create clean game-ready asset for ${slot.label} faithfully matching the reference style and silhouette.`,
        referenceImageBase64: validated.base64,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        previewOnly: true,
        turnToken: token,
      });
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      if (!generated.candidateId) {
        throw new Error(generated.errorMessage ?? "Candidate generation returned no candidateId");
      }
      const staged = await desktop.generateAndAdoptAsset({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        slotId: slot.slotId,
        previewCandidateId: generated.candidateId,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        promoteToRevision: false,
        turnToken: token,
      });
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      const sessionAdoption = extractSessionAdoption(staged);
      if (sessionAdoption && sessionAdoption.result.status === "accepted") {
        if (keepExistingPreviewIfUnchanged(sessionAdoption)) return;
        await opts.creatorSession?.syncFromProject(projectState.snapshot);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        setPreview({
          slotId: slot.slotId,
          entityId: entity.objectId,
          dataUrl: sessionAdoption.previewDataUrl ?? generated.previewDataUrl ?? ref.dataUrl,
          adoptedPath: sessionAdoption.adoptedPath,
          contentHash: sessionAdoption.contentHash,
          mediaType: sessionAdoption.mediaType ?? "image/png",
          ...(sessionAdoption.width !== undefined ? { width: sessionAdoption.width } : {}),
          ...(sessionAdoption.height !== undefined ? { height: sessionAdoption.height } : {}),
          ...(sessionAdoption.bytes !== undefined ? { bytes: sessionAdoption.bytes } : {}),
          sourceLabel: slot.label,
          persistedInSession: true,
          operationId: sessionAdoption.result.operationId,
          originalHash: slot.adoptedHash,
          originalPath: slot.adoptedPath,
          baseRevision: snap.pointers.previewRev,
          baseCasVersion: snap.pointers.casVersion,
        });
        status = "previewing";
        errorMessage = null;
        opts.showToast(t("slotAdopt.toastPreviewReady", { label: slot.label }), 2800);
        opts.onAfterMutationSync();
        return;
      }
      status = "reference_only";
      errorMessage = t("slotAdopt.errGeneric", {
        reason: sessionAdoption?.result.reason ?? staged.errorMessage ?? "preview staging rejected",
      });
    } catch (err) {
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      status = "reference_only";
      errorMessage = t("slotAdopt.errGeneric", { reason: err instanceof Error ? err.message : String(err) });
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        opts.updateStatusChrome();
      }
      if (seq === opSeq) {
        localBusy = false;
        renderAll();
      }
    }
  }

  async function savePreviewAsNewVersion(): Promise<void> {
    if (localBusy || !activePreview || !activePreview.persistedInSession) return;
    const snap = assertMutationAllowed();
    if (!snap || snap.pointers.previewRev === null) return;

    const preview = activePreview;
    if (snap.pointers.previewRev !== preview.baseRevision || snap.pointers.casVersion !== preview.baseCasVersion) {
      errorMessage = t("slotAdopt.errProjectUnavailable");
      renderAll();
      return;
    }
    const slotLabel = activeSlot?.label ?? preview.slotId;
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const baseRev = snap.pointers.previewRev;
    const seq = ++opSeq;
    const token = makeTurnToken("slot-save");

    localBusy = true;
    status = "saving";
    errorMessage = null;
    renderAll();

    try {
      await opts.creatorSession?.flushPendingEdits();
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;

      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = `${t("slotAdopt.statusSaving")} (${slotLabel})`;
      opts.updateStatusChrome();

      const checkpoint = {
        label: `替换槽位 ${slotLabel}`,
        promoteToRevision: true,
        turnToken: token,
        expectedSlotPreview: {
          revision: preview.baseRevision,
          casVersion: preview.baseCasVersion,
          slotId: preview.slotId,
          adoptedHash: preview.contentHash,
          adoptedPath: preview.adoptedPath,
        },
      };
      const promoted = opts.creatorSession?.isSupported()
        ? await opts.creatorSession.createCheckpoint(checkpoint)
        : await desktop.createCreatorCheckpoint?.({
            ...checkpoint,
            projectId: fixedProjectId,
            projectSessionId: fixedSessionId,
          });
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;

      if (promoted?.ok && promoted.committedRevision !== null) {
        activePreview = null;
        earlierPreviews.length = 0;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        savedInfo = {
          revision: promoted.committedRevision,
          previousRevision: baseRev,
          slotId: preview.slotId,
        };
        status = "saved";
        errorMessage = null;
        const latestSnap = await opts.refreshSnapshot(fixedSessionId);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        const nextSlot = latestSnap?.assetsManifest?.slots.find((s) => s.slotId === preview.slotId);
        if (nextSlot?.adoptedHash === preview.contentHash && preview.dataUrl) {
          rememberBaseline(baselineCacheKey(fixedSessionId, nextSlot), {
            dataUrl: preview.dataUrl,
            ...(preview.width !== undefined ? { width: preview.width } : {}),
            ...(preview.height !== undefined ? { height: preview.height } : {}),
          });
        }
        if (nextSlot) activeSlot = nextSlot;
        preservingPopoverForOp = seq;
        try {
          await opts.mountPreviewRevision({
            projectSessionId: fixedSessionId,
            revision: promoted.committedRevision,
            captureFreeze: true,
          });
        } finally {
          if (preservingPopoverForOp === seq) preservingPopoverForOp = null;
        }
        if (isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
          opts.onReselectEntityAfterMount?.(preview.entityId);
          opts.showToast(t("slotAdopt.toastSaved", { label: slotLabel, version: promoted.committedRevision }), 3200);
          opts.onAfterMutationSync();
        }
      } else {
        status = "previewing";
        errorMessage = t("slotAdopt.errGeneric", {
          reason: promoted?.reason ?? "checkpoint promotion rejected",
        });
      }
    } catch (err) {
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      if (activePreview) status = "previewing";
      errorMessage = t(activePreview ? "slotAdopt.errGeneric" : "slotAdopt.errPreviewReload", {
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        opts.updateStatusChrome();
      }
      if (seq === opSeq) {
        localBusy = false;
        renderAll();
      }
    }
  }

  async function undoActivePreview(): Promise<void> {
    if (localBusy || !activePreview) return;
    const preview = activePreview;
    const slotLabel = activeSlot?.label ?? preview.slotId;

    if (!preview.persistedInSession) {
      activePreview = null;
      activeReferenceCandidate = null;
      comparingOriginal = false;
      status = "idle";
      errorMessage = null;
      renderAll();
      opts.showToast(t("slotAdopt.toastUndone", { label: slotLabel }), 2400);
      return;
    }

    const snap = assertMutationAllowed();
    if (!snap || !preview.operationId) return;
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const seq = ++opSeq;
    localBusy = true;
    errorMessage = null;
    renderAll();

    try {
      await opts.creatorSession?.flushPendingEdits();
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;

      let accepted = false;
      let rejectReason = "";
      if (opts.creatorSession?.isSupported()) {
        const undone = await opts.creatorSession.undo(preview.operationId);
        accepted = undone.ok || undone.result?.status === "accepted";
        rejectReason = undone.reason ?? undone.result?.reason ?? "";
      } else if (typeof desktop.undoEditCommand === "function") {
        const undone = await desktop.undoEditCommand({
          projectId: fixedProjectId,
          projectSessionId: fixedSessionId,
          expectedOperationId: preview.operationId,
        });
        accepted = undone.result.status === "accepted";
        rejectReason = undone.result.reason ?? "";
      }
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;

      if (accepted) {
        activePreview = earlierPreviews.pop() ?? null;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        savedInfo = null;
        status = activePreview ? "previewing" : "idle";
        errorMessage = null;
        opts.updateStatusChrome();
        opts.onAfterMutationSync();
        opts.showToast(t("slotAdopt.toastUndone", { label: slotLabel }), 2600);
      } else {
        errorMessage = t("slotAdopt.errGeneric", { reason: rejectReason || "undo rejected" });
      }
    } catch (err) {
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      errorMessage = t("slotAdopt.errGeneric", { reason: err instanceof Error ? err.message : String(err) });
    } finally {
      if (seq === opSeq) {
        localBusy = false;
        renderAll();
      }
    }
  }

  async function revertSavedRevision(): Promise<void> {
    if (localBusy || !savedInfo) return;
    const snap = assertMutationAllowed();
    if (!snap || snap.pointers.previewRev === null) return;
    if (snap.pointers.previewRev !== savedInfo.revision) {
      savedInfo = null;
      status = "idle";
      errorMessage = t("slotAdopt.errProjectUnavailable");
      renderAll();
      return;
    }

    const { previousRevision, slotId } = savedInfo;
    const slotLabel = activeSlot?.label ?? slotId;
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const seq = ++opSeq;
    const token = makeTurnToken("slot-revert");

    localBusy = true;
    errorMessage = null;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = t("slotAdopt.btnRevertSaved", { version: previousRevision });
    opts.updateStatusChrome();
    renderAll();

    try {
      const res = await desktop.submitRollback({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        targetRevision: previousRevision,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: token,
      });
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      if (res.committed && res.revision) {
        savedInfo = null;
        status = "idle";
        const latestSnap = await opts.refreshSnapshot(fixedSessionId);
        if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
        const restoredSlot = latestSnap?.assetsManifest?.slots.find((s) => s.slotId === slotId);
        if (restoredSlot) {
          activeSlot = restoredSlot;
          void ensureBaselineThumbLoaded(restoredSlot);
        }
        await opts.mountPreviewRevision({
          projectSessionId: fixedSessionId,
          revision: res.revision.revision,
          captureFreeze: true,
        });
        if (isCurrentOp(fixedProjectId, fixedSessionId, seq)) {
          opts.showToast(t("slotAdopt.toastReverted", { version: previousRevision, label: slotLabel }), 3000);
          opts.onAfterMutationSync();
        }
      } else {
        errorMessage = t("slotAdopt.errGeneric", { reason: res.errorMessage ?? "rollback rejected" });
      }
    } catch (err) {
      if (!isCurrentOp(fixedProjectId, fixedSessionId, seq)) return;
      errorMessage = t(savedInfo ? "slotAdopt.errGeneric" : "slotAdopt.errPreviewReload", {
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        opts.updateStatusChrome();
      }
      if (seq === opSeq) {
        localBusy = false;
        renderAll();
      }
    }
  }

  function openForSelectedObject(anchorEl?: HTMLElement | null): void {
    const obj = stageState.selectedObject;
    const slot = getResolvedExplicitSlot(obj);
    if (!obj || !slot) return;
    if (localBusy || (activePreview?.persistedInSession && activePreview.slotId !== slot.slotId)) return;
    if (activeSlot?.slotId !== slot.slotId) {
      errorMessage = null;
      if (!activePreview || activePreview.slotId !== slot.slotId) {
        activePreview = null;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        savedInfo = null;
        status = "idle";
      }
    }
    activeEntity = obj;
    activeSlot = slot;
    activeAnchorEl = anchorEl ?? chipBtn;
    popoverOpen = true;
    void ensureBaselineThumbLoaded(slot);
    renderAll();
  }

  function closePopover(): void {
    if (!popoverOpen) return;
    popoverOpen = false;
    activeAnchorEl = null;
    renderAll();
  }

  function resetForProjectChange(): void {
    opSeq += 1;
    localBusy = false;
    preservingPopoverForOp = null;
    popoverOpen = false;
    activeAnchorEl = null;
    activeSlot = null;
    activeEntity = null;
    activePreview = null;
    earlierPreviews.length = 0;
    activeReferenceCandidate = null;
    comparingOriginal = false;
    savedInfo = null;
    errorMessage = null;
    status = "idle";
    baselineThumbCache.clear();
    renderAll();
  }

  function syncProjectSession(snapshot: StudioProjectSnapshot | null): void {
    const nextSessionId = snapshot?.projectSessionId ?? null;
    if (nextSessionId !== boundProjectSessionId) {
      boundProjectSessionId = nextSessionId;
      resetForProjectChange();
    } else if (snapshot && activeSlot) {
      const updatedSlot = resolveExplicitStageSlot({
        selectedObject: activeEntity ?? stageState.selectedObject,
        manifestSlots: snapshot.assetsManifest?.slots ?? [],
        sessionSlots: opts.creatorSession?.getSnapshot()?.documentView.assetSlots ?? [],
      });
      if (updatedSlot) activeSlot = updatedSlot;
      renderAll();
    } else {
      syncStageSelectionChip();
      syncComposerQuickApply();
    }
  }

  function syncSelectedObject(obj: ProjectedStageObject | null): void {
    syncProjectSession(projectState.snapshot);
    const slot = getResolvedExplicitSlot(obj);
    if (!obj) {
      if (preservingPopoverForOp !== null) return;
      activeEntity = null;
      if (popoverOpen) popoverOpen = false;
      renderAll();
      return;
    }
    if (slot && (!activePreview?.persistedInSession || activePreview.slotId === slot.slotId)) {
      if (localBusy) return;
      if (activeSlot?.slotId !== slot.slotId) {
        activePreview = null;
        activeReferenceCandidate = null;
        comparingOriginal = false;
        savedInfo = null;
        errorMessage = null;
        status = "idle";
      }
      activeEntity = obj;
      if (!activePreview || activePreview.slotId === slot.slotId) {
        activeSlot = slot;
      }
      void ensureBaselineThumbLoaded(slot);
    } else if (popoverOpen) {
      popoverOpen = false;
    }
    renderAll();
  }

  function onStageProjection(proj: StageProjectionSnapshot): void {
    if (projectState.snapshot?.projectSessionId !== boundProjectSessionId) {
      syncProjectSession(projectState.snapshot);
    }
    if (activePreview) {
      const tracked = proj.objects.find((o) => o.objectId === activePreview?.entityId) ?? null;
      if (tracked) {
        activeEntity = tracked;
        updateStageProxyGeometry(tracked);
      }
    }
  }

  // Event Wiring
  chipBtn.addEventListener("click", () => {
    if (popoverOpen && activeAnchorEl === chipBtn) {
      closePopover();
    } else {
      openForSelectedObject(chipBtn);
    }
  });

  composerApplyBtn.addEventListener("click", () => {
    const refs = getSessionReferences().filter((r) => r.source === "composer");
    const primaryRef = refs[0];
    if (!primaryRef) return;
    openForSelectedObject(composerApplyBtn);
    if (popoverOpen && activeAnchorEl === composerApplyBtn && activeEntity?.objectId === stageState.selectedObject?.objectId) {
      void applySessionReferenceImage(primaryRef);
    }
  });

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && popoverOpen && !localBusy) {
      ev.stopPropagation();
      closePopover();
    }
  };

  const onDocumentPointerDown = (ev: MouseEvent) => {
    if (!popoverOpen || localBusy) return;
    const target = ev.target;
    if (!(target instanceof Node)) return;
    if (
      popover.contains(target) ||
      chipBtn.contains(target) ||
      composerApplyBtn.contains(target) ||
      previewBar.contains(target)
    ) {
      return;
    }
    closePopover();
  };

  const onWindowResize = () => {
    if (popoverOpen) positionPopover();
  };

  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("mousedown", onDocumentPointerDown);
  window.addEventListener("resize", onWindowResize);

  const observerCb = () => {
    syncComposerQuickApply();
    if (popoverOpen) renderPopover();
  };
  const attachmentsObserver = typeof MutationObserver === "function" ? new MutationObserver(observerCb) : null;
  attachmentsObserver?.observe(opts.composerAttachmentsRow, { childList: true, subtree: true, attributes: true });

  const streamObserver = typeof MutationObserver === "function" ? new MutationObserver(observerCb) : null;
  streamObserver?.observe(opts.chatScroll, { childList: true, subtree: true });

  const localeObserver =
    typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement
      ? new MutationObserver(() => renderAll())
      : null;
  if (localeObserver && document.documentElement) {
    localeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  }

  const unsubSession = opts.creatorSession?.subscribe(() => {
    if (projectState.snapshot?.projectSessionId !== boundProjectSessionId) {
      syncProjectSession(projectState.snapshot);
    } else {
      syncStageSelectionChip();
      syncComposerQuickApply();
      if (popoverOpen) renderPopover();
    }
  });

  return {
    syncProjectSession,
    syncSelectedObject,
    onStageProjection,
    openForSelectedObject,
    closePopover,
    isPopoverOpen: () => popoverOpen,
    hasActivePreview: () => Boolean(activePreview),
    pauseForInactiveTab: () => {
      stageTabActive = false;
      closePopover();
      renderStagePreviewBar();
      updateStageProxyGeometry(null);
    },
    resumeForActiveTab: () => {
      stageTabActive = true;
      renderStagePreviewBar();
      updateStageProxyGeometry(activeEntity);
    },
    resetForProjectChange,
    dispose: () => {
      resetForProjectChange();
      boundProjectSessionId = null;
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onDocumentPointerDown);
      window.removeEventListener("resize", onWindowResize);
      attachmentsObserver?.disconnect();
      streamObserver?.disconnect();
      localeObserver?.disconnect();
      unsubSession?.();
      chipBtn.remove();
      composerApplyBtn.remove();
      stageProxy.remove();
      previewBar.remove();
      popover.remove();
    },
  };
}
