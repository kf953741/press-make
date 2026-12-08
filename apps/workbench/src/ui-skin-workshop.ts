import { encodeMediaModelRef, resolveEffectiveImageModel } from "./ai-config.js";
import { makeTurnToken } from "./state.js";
import type {
  StudioProjectSnapshot,
  WorkbenchProduceUiSkinRequest,
  WorkbenchUiSkinBundleDescriptor,
  WorkbenchUiSkinProduceResult,
} from "./types.js";
import { formatSlotImageErrorZh, type AssetsWorkshopContext } from "./workshop/types.js";

export interface UiSkinWorkshopHooks {
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
  resetWorkspaceMedia(): void;
}

interface UiSkinPreviewState {
  readonly candidateId: string;
  readonly casVersion: number;
  readonly revision: number;
  readonly emblemPreviewDataUrl: string;
  readonly framePreviewDataUrl: string;
  readonly emblemAlphaMode?: "native-alpha" | "chroma-keyed";
  readonly frameAlphaMode?: "native-alpha" | "chroma-keyed";
  readonly descriptor: WorkbenchUiSkinBundleDescriptor;
}

interface UiSkinAdoptedState {
  readonly candidateId: string;
  readonly adoptedVia: "creator-session" | "workspace-turn";
  readonly revision: number;
  readonly rollbackTargetRevision?: number;
  readonly descriptor: WorkbenchUiSkinBundleDescriptor;
}

interface UiSkinWorkshopState {
  projectSessionId: string | null;
  panelOpen: boolean;
  themePrompt: string;
  motif: string;
  model: string;
  busyAction: "preview" | "adopt" | "discard" | "rollback" | null;
  error: string | null;
  preview: UiSkinPreviewState | null;
  adopted: UiSkinAdoptedState | null;
}

const MOTIF_OPTIONS: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "", label: "自动匹配游戏风格" },
  { id: "chamfer", label: "硬朗切角 (chamfer)" },
  { id: "ink-seal", label: "东方印章水墨 (ink-seal)" },
  { id: "tactical-bracket", label: "战术框线 (tactical-bracket)" },
  { id: "rounded-craft", label: "手作圆角 (rounded-craft)" },
  { id: "editorial", label: "轻杂志编排 (editorial)" },
];

function shortSha(sha?: string): string {
  return sha ? sha.slice(0, 10) : "—";
}

function alphaLabelZh(mode?: string): string {
  return mode === "chroma-keyed" ? "色键抠图透明" : "原生透明 Alpha";
}

/**
 * Dedicated Image Workshop module for the shared 2-Asset 9-Slice UI Skin workflow
 * (Crest/Emblem PNG + 9-Slice validated Panel/Frame PNG + descriptor JSON).
 *
 * Kept strictly outside frozen `assets-workshop.ts` per `docs/ARCHITECTURE-MVP.md`.
 */
export function createUiSkinWorkshopController(
  context: AssetsWorkshopContext,
  hooks: UiSkinWorkshopHooks,
) {
  const { desktop, shell, state } = context;
  const stateLocal: UiSkinWorkshopState = {
    projectSessionId: null,
    panelOpen: false,
    themePrompt: "",
    motif: "",
    model: "",
    busyAction: null,
    error: null,
    preview: null,
    adopted: null,
  };

  function syncSessionBoundary(snap: StudioProjectSnapshot | null): void {
    const nextSessionId = snap?.projectSessionId ?? null;
    if (stateLocal.projectSessionId !== nextSessionId) {
      stateLocal.projectSessionId = nextSessionId;
      stateLocal.preview = null;
      stateLocal.adopted = null;
      stateLocal.error = null;
      stateLocal.busyAction = null;
      stateLocal.panelOpen = false;
    }
  }

  function isSkinActionDisabled(snap: StudioProjectSnapshot | null, actionsDisabled: boolean): boolean {
    if (!snap || snap.needsRepair || snap.busyByOtherProcess || shell.isSyncPendingSnapshot(snap)) return true;
    if (Boolean(context.stage.getAbState()?.active) || shell.isAnyWriteRunning()) return true;
    if (stateLocal.busyAction !== null) return true;
    return actionsDisabled && snap.pointers.previewRev !== null;
  }

  function isCurrent(snap: StudioProjectSnapshot): boolean {
    return stateLocal.projectSessionId === snap.projectSessionId &&
      (!state || state.project.snapshot?.projectSessionId === snap.projectSessionId);
  }

  function previewMatches(snap: StudioProjectSnapshot, preview: UiSkinPreviewState): boolean {
    return preview.casVersion === snap.pointers.casVersion && preview.revision === (snap.pointers.previewRev ?? 0);
  }

  async function runPreview(snap: StudioProjectSnapshot): Promise<void> {
    if (!isCurrent(snap) || stateLocal.busyAction) return;
    const caps = context.settings.getEffectiveMediaCapabilities();
    if (!caps.imageAvailable) {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
      return;
    }
    const themePrompt = stateLocal.themePrompt.trim() || `${snap.project.name} 游戏界面主题皮肤（徽章 + 九宫格框）`;
    const chosenModel = resolveEffectiveImageModel(caps, stateLocal.model);
    const providerId = chosenModel?.providerId;
    const modelId = chosenModel?.modelId;

    if (typeof desktop.produceUiSkin !== "function") {
      stateLocal.error = "当前客户端版本缺少 UI 皮肤预览功能";
      hooks.renderAssetsPanel();
      return;
    }

    stateLocal.busyAction = "preview";
    stateLocal.error = null;
    hooks.renderAssetsPanel();
    try {
      const req: WorkbenchProduceUiSkinRequest = {
        action: "preview",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        themePrompt,
        ...(stateLocal.motif ? { motif: stateLocal.motif } : {}),
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: makeTurnToken("ui-skin"),
      };
      const res: WorkbenchUiSkinProduceResult = await desktop.produceUiSkin(req);
      if (!isCurrent(snap)) return;
      if (!res.candidateId || !res.descriptor || !res.emblemPreviewDataUrl || !res.framePreviewDataUrl) {
        throw new Error(res.errorMessage ?? "UI 皮肤预览返回不完整");
      }
      const previous = stateLocal.preview;
      stateLocal.preview = {
        candidateId: res.candidateId,
        casVersion: snap.pointers.casVersion,
        revision: snap.pointers.previewRev ?? 0,
        emblemPreviewDataUrl: res.emblemPreviewDataUrl,
        framePreviewDataUrl: res.framePreviewDataUrl,
        ...(res.emblemAlphaMode ? { emblemAlphaMode: res.emblemAlphaMode } : {}),
        ...(res.frameAlphaMode ? { frameAlphaMode: res.frameAlphaMode } : {}),
        descriptor: res.descriptor,
      };
      if (previous && previous.candidateId !== res.candidateId) {
        await desktop.produceUiSkin({
          action: "discard", projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
          previewCandidateId: previous.candidateId,
        }).catch(() => {});
        if (!isCurrent(snap)) return;
      }
      shell.showToast(
        res.descriptor.frameRenderMode === "nine-slice"
          ? "已生成 2 资产 UI 皮肤（九宫格已通过验证），可预览后采用"
          : "已生成 2 资产 UI 皮肤（框体启用安全装饰回退，保留离线可拉伸底框）",
      );
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  async function runAdopt(snap: StudioProjectSnapshot): Promise<void> {
    const preview = stateLocal.preview;
    if (!isCurrent(snap) || stateLocal.busyAction || !preview ||
        !previewMatches(snap, preview) || typeof desktop.produceUiSkin !== "function") return;
    stateLocal.busyAction = "adopt";
    stateLocal.error = null;
    hooks.renderAssetsPanel();
    try {
      const res = await desktop.produceUiSkin({
        action: "adopt",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        previewCandidateId: preview.candidateId,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: makeTurnToken("ui-skin"),
      });
      if (!isCurrent(snap)) return;
      if (!res.adopted && !res.committed) {
        throw new Error(res.errorMessage ?? "采用 UI 皮肤失败");
      }
      stateLocal.adopted = {
        candidateId: res.candidateId ?? preview.candidateId,
        adoptedVia: res.adoptedVia ?? "workspace-turn",
        revision: res.revision?.revision ?? res.keptRevision ?? (snap.pointers.previewRev ?? 0),
        ...(res.rollbackTargetRevision !== undefined ? { rollbackTargetRevision: res.rollbackTargetRevision } : {}),
        descriptor: res.descriptor ?? preview.descriptor,
      };
      stateLocal.preview = null;
      hooks.resetWorkspaceMedia();
      await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent(snap)) return;
      void hooks.refreshWorkspaceMediaSection();
      shell.showToast("已原子采用 2 资产 UI 皮肤（含徽章、框体与校验清单）");
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  async function runDiscard(snap: StudioProjectSnapshot): Promise<void> {
    const preview = stateLocal.preview;
    if (!isCurrent(snap) || stateLocal.busyAction || !preview || typeof desktop.produceUiSkin !== "function") return;
    stateLocal.busyAction = "discard";
    hooks.renderAssetsPanel();
    try {
      const result = await desktop.produceUiSkin({
          action: "discard",
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
          previewCandidateId: preview.candidateId,
      });
      if (!isCurrent(snap)) return;
      if (!result.discarded) throw new Error(result.errorMessage ?? "放弃 UI 皮肤预览失败");
      stateLocal.preview = null;
      stateLocal.error = null;
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  async function runRollback(snap: StudioProjectSnapshot): Promise<void> {
    const adopted = stateLocal.adopted;
    if (!isCurrent(snap) || stateLocal.busyAction || !adopted || adopted.revision !== (snap.pointers.previewRev ?? 0) ||
        typeof desktop.produceUiSkin !== "function") return;
    stateLocal.busyAction = "rollback";
    stateLocal.error = null;
    hooks.renderAssetsPanel();
    try {
      const res = await desktop.produceUiSkin({
        action: "rollback",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        candidateId: adopted.candidateId,
        ...(adopted.rollbackTargetRevision ? { targetRevision: adopted.rollbackTargetRevision } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: makeTurnToken("ui-skin"),
      });
      if (!isCurrent(snap)) return;
      if (!res.rolledBack) {
        throw new Error(res.errorMessage ?? "回退 UI 皮肤失败");
      }
      stateLocal.adopted = null;
      hooks.resetWorkspaceMedia();
      await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent(snap)) return;
      void hooks.refreshWorkspaceMediaSection();
      shell.showToast("已回退 2 资产 UI 皮肤至先前版本");
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  function finishAction(snap: StudioProjectSnapshot): void {
    if (!isCurrent(snap)) return;
    stateLocal.busyAction = null;
    hooks.renderAssetsPanel();
  }

  function buildDrawer(snap: StudioProjectSnapshot, disabled: boolean): HTMLElement {
    const drawer = document.createElement("div");
    drawer.className = "ui-skin-drawer";
    drawer.dataset.uiSkinDrawer = "true";

    const caps = context.settings.getEffectiveMediaCapabilities();
    const imageModels = caps.availableModels.image;

    const head = document.createElement("div");
    head.className = "ui-skin-head";
    const headText = document.createElement("div");
    const hTitle = document.createElement("div");
    hTitle.className = "slot-title";
    hTitle.textContent = "2 资产 9-Slice UI 皮肤工坊（徽章 + 框体）";
    const hSub = document.createElement("div");
    hSub.className = "slot-sub";
    hSub.textContent =
      "一次产出透明徽章 + 正视九宫格框体 + 校验清单；若框体不适拉伸，自动启用安全 ornament-only 装饰回退并保留离线底框、文字对比度与 ≥44px 热区。";
    headText.append(hTitle, hSub);
    head.appendChild(headText);
    drawer.appendChild(head);

    const promptInput = document.createElement("input");
    promptInput.type = "text";
    promptInput.className = "text-field";
    promptInput.dataset.uiSkinPrompt = "true";
    promptInput.value = stateLocal.themePrompt;
    promptInput.disabled = disabled;
    promptInput.setAttribute("aria-label", "描述 UI 皮肤主题与材质");
    promptInput.placeholder = `描述想要的 UI 皮肤材质与氛围（例如：青铜古印与宣纸暗纹，面向「${snap.project.name}」）…`;
    promptInput.addEventListener("input", () => {
      stateLocal.themePrompt = promptInput.value;
      if (stateLocal.error) stateLocal.error = null;
    });
    drawer.appendChild(promptInput);

    const controlsRow = document.createElement("div");
    controlsRow.className = "ui-skin-controls";

    const motifSelect = document.createElement("select");
    motifSelect.className = "text-field";
    motifSelect.dataset.uiSkinMotif = "true";
    motifSelect.disabled = disabled;
    for (const opt of MOTIF_OPTIONS) {
      const optionEl = document.createElement("option");
      optionEl.value = opt.id;
      optionEl.textContent = opt.label;
      motifSelect.appendChild(optionEl);
    }
    motifSelect.value = stateLocal.motif;
    motifSelect.addEventListener("change", () => {
      stateLocal.motif = motifSelect.value;
    });
    controlsRow.appendChild(motifSelect);

    const modelSelect = document.createElement("select");
    modelSelect.className = "text-field";
    modelSelect.dataset.uiSkinModel = "true";
    modelSelect.disabled = disabled || imageModels.length === 0;
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = caps.resolvedDefaults.image
      ? `默认生图：${caps.resolvedDefaults.image.providerName} · ${caps.resolvedDefaults.image.displayName}`
      : "未连接生图模型";
    modelSelect.appendChild(defaultOpt);
    for (const m of imageModels) {
      const opt = document.createElement("option");
      opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
      opt.textContent = `${m.providerName} · ${m.displayName}`;
      modelSelect.appendChild(opt);
    }
    modelSelect.value = stateLocal.model;
    modelSelect.addEventListener("change", () => {
      stateLocal.model = modelSelect.value;
    });
    controlsRow.appendChild(modelSelect);

    const generateBtn = document.createElement("button");
    generateBtn.type = "button";
    generateBtn.className = caps.imageAvailable ? "primary-btn" : "outline-btn";
    generateBtn.dataset.uiSkinGenerateBtn = "true";
    generateBtn.disabled = disabled;
    generateBtn.textContent =
      stateLocal.busyAction === "preview"
        ? "正在生成 2 资产皮肤…"
        : !caps.imageAvailable
          ? "连接生图服务商"
          : stateLocal.preview
            ? "重新生成预览"
            : "生成并预览皮肤";
    generateBtn.addEventListener("click", () => {
      void runPreview(snap);
    });
    controlsRow.appendChild(generateBtn);
    drawer.appendChild(controlsRow);

    // Active atomic preview card (only valid while CAS version matches)
    const activePreview =
      stateLocal.preview && previewMatches(snap, stateLocal.preview)
        ? stateLocal.preview
        : null;

    if (activePreview) {
      const desc = activePreview.descriptor;
      const previewCard = document.createElement("div");
      previewCard.className = "ui-skin-preview-card";
      previewCard.dataset.uiSkinPreviewCard = "true";
      previewCard.dataset.frameRenderMode = desc.frameRenderMode;

      const pairGrid = document.createElement("div");
      pairGrid.className = "ui-skin-pair-grid";

      const makeTile = (label: string, src: string, metaText: string, badgeText: string, badgeTone: "ok" | "warn") => {
        const tile = document.createElement("div");
        tile.className = "ui-skin-tile";
        const img = document.createElement("img");
        img.className = "ui-skin-thumb";
        img.src = src;
        img.alt = label;
        const caption = document.createElement("div");
        caption.className = "ui-skin-tile-title";
        caption.textContent = label;
        const badge = document.createElement("span");
        badge.className = `ui-skin-badge ui-skin-badge-${badgeTone}`;
        badge.textContent = badgeText;
        const meta = document.createElement("div");
        meta.className = "slot-sub";
        meta.textContent = metaText;
        tile.append(img, caption, badge, meta);
        return tile;
      };

      const emblemTile = makeTile(
        "徽章 (Emblem)",
        activePreview.emblemPreviewDataUrl,
        `${desc.emblem.width}×${desc.emblem.height} · ${alphaLabelZh(activePreview.emblemAlphaMode)} · #${shortSha(desc.emblem.sha256)}`,
        "透明徽章就绪",
        "ok",
      );
      const isNineSlice = desc.frameRenderMode === "nine-slice";
      const frameBadge = isNineSlice
        ? `9-Slice 已验证 (${desc.frame.insets.top}/${desc.frame.insets.right}/${desc.frame.insets.bottom}/${desc.frame.insets.left} · ${desc.frame.edgeMode})`
        : "安全装饰回退 (ornament-only)";
      const frameTile = makeTile(
        "面板框体 (Frame)",
        activePreview.framePreviewDataUrl,
        `${desc.frame.width}×${desc.frame.height} · ${alphaLabelZh(activePreview.frameAlphaMode)} · #${shortSha(desc.frame.sha256)}`,
        frameBadge,
        isNineSlice ? "ok" : "warn",
      );
      pairGrid.append(emblemTile, frameTile);
      previewCard.appendChild(pairGrid);

      if (!isNineSlice) {
        const fallbackNote = document.createElement("div");
        fallbackNote.className = "ui-skin-fallback-note";
        fallbackNote.dataset.uiSkinOrnamentNotice = "true";
        fallbackNote.textContent =
          "框体未通过 9-Slice 拉伸校验。采用后单独显示徽章，并保留离线可拉伸底框、文字对比度、键盘焦点环和 ≥44×44 触控热区。";
        previewCard.appendChild(fallbackNote);
      }

      const actionsBar = document.createElement("div");
      actionsBar.className = "ui-skin-actions";

      const adoptBtn = document.createElement("button");
      adoptBtn.type = "button";
      adoptBtn.className = "primary-btn";
      adoptBtn.dataset.uiSkinAdoptBtn = "true";
      adoptBtn.disabled = disabled || activePreview.revision === 0;
      adoptBtn.textContent = activePreview.revision === 0
        ? "先保存一个可玩的版本"
        : stateLocal.busyAction === "adopt" ? "正在采用…" : "采用这套 UI 皮肤";
      adoptBtn.addEventListener("click", () => {
        void runAdopt(snap);
      });

      const discardBtn = document.createElement("button");
      discardBtn.type = "button";
      discardBtn.className = "outline-btn";
      discardBtn.dataset.uiSkinDiscardBtn = "true";
      discardBtn.disabled = disabled;
      discardBtn.textContent = stateLocal.busyAction === "discard" ? "正在放弃…" : "放弃预览";
      discardBtn.addEventListener("click", () => {
        void runDiscard(snap);
      });

      actionsBar.append(adoptBtn, discardBtn);
      previewCard.appendChild(actionsBar);
      drawer.appendChild(previewCard);
    }

    if (stateLocal.adopted && stateLocal.adopted.revision === (snap.pointers.previewRev ?? 0)) {
      const adoptedBanner = document.createElement("div");
      adoptedBanner.className = "ui-skin-adopted-banner";
      adoptedBanner.dataset.uiSkinAdoptedBanner = "true";
      const d = stateLocal.adopted.descriptor;
      const info = document.createElement("div");
      info.className = "slot-sub";
      info.textContent =
        `已采用 UI 皮肤（${d.frameRenderMode === "nine-slice" ? "9-Slice 已验证" : "安全 ornament-only 回退"} · 徽章 #${shortSha(d.emblem.sha256)} · 框体 #${shortSha(d.frame.sha256)}）`;
      adoptedBanner.appendChild(info);

      if (
        stateLocal.adopted.adoptedVia === "creator-session" ||
        (stateLocal.adopted.rollbackTargetRevision ?? 0) > 0
      ) {
        const rbBtn = document.createElement("button");
        rbBtn.type = "button";
        rbBtn.className = "outline-btn";
        rbBtn.dataset.uiSkinRollbackBtn = "true";
        rbBtn.disabled = disabled;
        rbBtn.textContent = stateLocal.busyAction === "rollback" ? "正在回退…" : "撤销 / 回退皮肤";
        rbBtn.addEventListener("click", () => {
          void runRollback(snap);
        });
        adoptedBanner.appendChild(rbBtn);
      }
      drawer.appendChild(adoptedBanner);
    }

    if (stateLocal.error) {
      const errEl = document.createElement("div");
      errEl.className = "ui-skin-error";
      errEl.setAttribute("role", "alert");
      errEl.textContent = stateLocal.error;
      drawer.appendChild(errEl);
    }

    return drawer;
  }

  /**
   * Mounts the 2-Asset UI Skin trigger alongside the poster button on empty projects
   * and renders the expandable 2-Asset UI Skin preview/adopt/rollback drawer below it.
   */
  function renderEmptySkinEntry(
    emptyCard: HTMLElement,
    grid: HTMLElement,
    snap: StudioProjectSnapshot | null,
    actionsDisabled: boolean,
  ): void {
    syncSessionBoundary(snap);
    if (!snap) return;
    const disabled = isSkinActionDisabled(snap, actionsDisabled);
    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.className = "outline-btn";
    triggerBtn.dataset.uiSkinToggleBtn = "true";
    triggerBtn.disabled = disabled;
    triggerBtn.textContent = stateLocal.panelOpen ? "收起 2 资产 UI 皮肤" : "生成 2 资产 UI 皮肤";
    triggerBtn.addEventListener("click", () => {
      stateLocal.panelOpen = !stateLocal.panelOpen;
      hooks.renderAssetsPanel();
    });
    emptyCard.appendChild(triggerBtn);

    if (stateLocal.panelOpen || stateLocal.preview || stateLocal.adopted) {
      grid.appendChild(buildDrawer(snap, disabled));
    }
  }

  /**
   * Renders the compact 2-Asset UI Skin Workshop card on projects that already contain visual slots.
   */
  function renderSkinSection(
    grid: HTMLElement,
    snap: StudioProjectSnapshot | null,
    actionsDisabled: boolean,
  ): void {
    syncSessionBoundary(snap);
    if (!snap) return;
    const disabled = isSkinActionDisabled(snap, actionsDisabled);

    const wrap = document.createElement("div");
    wrap.className = "slot-row slot-row-wrap ui-skin-section-row";
    wrap.dataset.uiSkinSection = "true";

    const topRow = document.createElement("div");
    topRow.className = "ui-skin-section-header";

    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "slot-title";
    title.textContent = "2 资产 9-Slice UI 皮肤（徽章 + 面板框体）";
    const sub = document.createElement("div");
    sub.className = "slot-sub";
    sub.textContent = "支持透明化校验、九宫格检测、安全 ornament-only 回退与一键回退";
    left.append(title, sub);

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "outline-btn";
    toggleBtn.dataset.uiSkinToggleBtn = "true";
    toggleBtn.disabled = disabled;
    toggleBtn.textContent = stateLocal.panelOpen ? "收起 UI 皮肤工坊" : "生成 2 资产 UI 皮肤";
    toggleBtn.addEventListener("click", () => {
      stateLocal.panelOpen = !stateLocal.panelOpen;
      hooks.renderAssetsPanel();
    });

    topRow.append(left, toggleBtn);
    wrap.appendChild(topRow);

    if (stateLocal.panelOpen || stateLocal.preview || stateLocal.adopted) {
      wrap.appendChild(buildDrawer(snap, disabled));
    }

    grid.appendChild(wrap);
  }

  return {
    renderEmptySkinEntry,
    renderSkinSection,
  };
}
