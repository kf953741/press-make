import type { LockedRule } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { rebaseTuningDraft } from "./creator-flow.js";
import { formatRollbackTiming, measureFirstInteractiveMs } from "./rollback-feedback.js";
import { formatSpecValue, makeTurnToken } from "./state.js";
import type { PreviewSessionInfo, TurnExecutionResult } from "./types.js";

export interface SaveTuningReceipt {
  readonly status:
    | "committed"
    | "failed"
    | "cancelled"
    | "sync_pending"
    | "conflict"
    | "superseded"
    | "blocked"
    | "noop";
  readonly projectSessionId: string | null;
  readonly revision: number | null;
  readonly casVersion: number | null;
  readonly artifactDigestHex: string | null;
  readonly artifactDigestLabel: string | null;
  readonly mountedPreview: PreviewSessionInfo | null;
  readonly reason?: string;
}

type TuningPanelContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "revisions" | "shell" | "stage"
  | "state" | "stream" | "turns" | "uiMode"
> & Partial<Pick<WorkbenchAppContext, "creatorSession">>;

const TUNING_FLOATING_STORAGE_KEY = "pressmake.tuningFloatingMode";

export function createTuningPanel(context: TuningPanelContext) {
  const { dom, desktop, stage, shell, state } = context;

  let userOpenedAdvDetails = false;
  let syncingAdvDetails = false;
  let preparingSave = false;
  let sliderDragSeq = 0;
  const activeSliderCoalesceKeys = new Map<string, string>();

  function getSliderCoalesceKey(key: string): string {
    let token = activeSliderCoalesceKeys.get(key);
    if (!token) {
      token = `slider:${key}:${++sliderDragSeq}`;
      activeSliderCoalesceKeys.set(key, token);
    }
    return token;
  }

  function clearSliderCoalesceKey(key: string): void {
    activeSliderCoalesceKeys.delete(key);
  }

  let userFloatingPreference: boolean | null = (() => {
    try {
      const raw = window.localStorage.getItem(TUNING_FLOATING_STORAGE_KEY);
      if (raw === "true") return true;
      if (raw === "false") return false;
    } catch {
      // Ignore storage access restrictions.
    }
    return null;
  })();

  function isFloatingTuningEnabled(): boolean {
    if (userFloatingPreference !== null) return userFloatingPreference;
    return context.uiMode ? context.uiMode.isCreatorMode() : document.documentElement.dataset.uiMode !== "developer";
  }

  function syncTuningBridgeHints(): void {
    const inAb = Boolean(stage.getAbState()?.active);
    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const bridgeMode = stage.getBridgeMode();
    const subEl = document.querySelector<HTMLElement>("#view-tuning .tuning-full-only-sub");
    if (inAb) {
      dom.tuningFootHint.textContent = "版本对比中：已锁定参数与视口，退出对比后恢复编辑";
      if (subEl) subEl.textContent = "版本对比中：已锁定参数，退出对比后恢复编辑";
    } else if (stageState.aiPreviewPending) {
      const hint = `试玩 v${snap?.pointers.previewRev} 后可继续调参`;
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else if (syncPending) {
      const hint = "工作区同步尚未完成，重新打开项目即可自动恢复";
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else if (bridgeMode === "connected") {
      const hint = "拖动即时热调，满意后保存为新版本";
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else {
      const hint = "当前版本暂不支持热调，修改后点保存生成新版本";
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    }
  }

  function clearFloatingTuningInlineStyles(viewTuning: HTMLElement | null): void {
    if (!viewTuning) return;
    viewTuning.style.top = "";
    viewTuning.style.right = "";
    viewTuning.style.maxHeight = "";
  }

  function alignFloatingTuningToFrame(): void {
    const viewTuning = document.getElementById("view-tuning");
    if (
      !viewTuning ||
      !viewTuning.classList.contains("tuning-floating-drawer") ||
      viewTuning.classList.contains("is-tuning-docked")
    ) {
      clearFloatingTuningInlineStyles(viewTuning);
      return;
    }
    const paneRect = dom.stagePane.getBoundingClientRect();
    const frameRect = dom.stageFrameBox.getBoundingClientRect();
    if (frameRect.width >= 160 && frameRect.height >= 160 && paneRect.width >= 160) {
      const topInset = Math.max(12, Math.round(frameRect.top - paneRect.top + 12));
      const rightInset = Math.max(12, Math.round(paneRect.right - frameRect.right + 12));
      const maxH = Math.max(220, Math.round(frameRect.height - 24));
      viewTuning.style.top = `${topInset}px`;
      viewTuning.style.right = `${rightInset}px`;
      viewTuning.style.maxHeight = `${maxH}px`;
    }
  }

  function syncFloatingTuningLayout(): void {
    const viewTuning = document.getElementById("view-tuning");
    const viewGame = document.getElementById("view-game");
    const btnToggle = document.getElementById("btn-tuning-float-toggle") as HTMLButtonElement | null;
    const btnClose = document.getElementById("btn-tuning-float-close") as HTMLButtonElement | null;
    const activeTab = dom.stagePane.dataset.activeTab;
    const isTuningTab = activeTab === "tuning";
    const hasProject = Boolean(projectState.snapshot);
    const inAbCompare = Boolean(stage.getAbState()?.active);
    const floatingEnabled = isFloatingTuningEnabled();
    const activeFloating = isTuningTab && hasProject && floatingEnabled && !inAbCompare;
    const isWideDesktop = typeof window !== "undefined" ? window.innerWidth >= 1080 : true;
    const isMobilePreset = dom.stageFrameBox.dataset.stagePreset === "mobile-9x16";
    const isDocked = activeFloating && isWideDesktop && !isMobilePreset;
    const isOverlay = activeFloating && !isDocked;

    viewTuning?.classList.toggle("tuning-floating-drawer", activeFloating);
    viewTuning?.classList.toggle("is-tuning-docked", isDocked);
    viewTuning?.classList.toggle("is-tuning-overlay", isOverlay);
    dom.stagePane.classList.toggle("is-tuning-floating", activeFloating);
    dom.stagePane.classList.toggle("is-tuning-docked", isDocked);
    dom.stagePane.classList.toggle("is-tuning-overlay", isOverlay);

    if (activeFloating) {
      viewGame?.classList.add("active");
      context.preview.resumeDeferredMount();
      if (isDocked) {
        clearFloatingTuningInlineStyles(viewTuning);
      } else {
        alignFloatingTuningToFrame();
        window.requestAnimationFrame(() => alignFloatingTuningToFrame());
      }
    } else if (isTuningTab) {
      viewGame?.classList.remove("active");
      clearFloatingTuningInlineStyles(viewTuning);
    } else {
      clearFloatingTuningInlineStyles(viewTuning);
    }

    if (btnToggle) {
      btnToggle.disabled = inAbCompare;
      btnToggle.classList.toggle("active", floatingEnabled && !inAbCompare);
      btnToggle.textContent = inAbCompare ? "A/B 对比全页" : floatingEnabled ? "全页显示" : "边玩边调";
      btnToggle.title = inAbCompare
        ? "A/B 版本对比期间参数为只读，已自动切换为全页参数视图"
        : floatingEnabled
          ? "当前为边玩边调视图，点击切换为全屏参数视图"
          : "开启边玩边调视图，在实时试玩画面右侧直接拖动手感滑条";
    }
    if (btnClose) {
      btnClose.classList.toggle("hidden", !activeFloating);
      btnClose.textContent = "×";
      btnClose.setAttribute("aria-label", "关闭实时调手感");
    }
    const advDetails = document.getElementById("tuning-adv-details") as HTMLDetailsElement | null;
    if (advDetails && activeFloating && !userOpenedAdvDetails && advDetails.dataset.userOpened !== "true" && advDetails.open) {
      syncingAdvDetails = true;
      advDetails.open = false;
      syncingAdvDetails = false;
    }
    const tuningTabBtn = dom.stageTabs.querySelector<HTMLButtonElement>('[data-tab="tuning"]');
    tuningTabBtn?.classList.toggle("has-draft", !inAbCompare && tuningState.dirtyKeys.size > 0);
    dom.btnFullReset.textContent = "还原";
    syncTuningBridgeHints();
    const curSaveText = dom.btnFullSave.textContent?.trim() ?? "";
    if (!curSaveText || curSaveText === "保存参数" || curSaveText === "保存版本") {
      const nextRevNum = Math.max(0, ...(projectState.snapshot?.revisions.map((r) => r.revision) ?? [])) + 1;
      dom.btnFullSave.textContent = !inAbCompare && tuningState.dirtyKeys.size > 0 ? `保存为 v${nextRevNum}` : "保存参数";
    }
  }

  const {
    project: projectState,
    tuning: tuningState,
    turn: turnState,
    stage: stageState,
    shell: shellState,
    settings: settingsState,
  } = state;

  function syncDraftFromSnapshot(draft: Record<string, number | boolean> = {}): Record<string, number | boolean> {
    const cfg = projectState.snapshot?.config;
    tuningState.draftValues = cfg ? { ...cfg.values } : {};
    tuningState.dirtyKeys.clear();
    const { compatible, unapplied } = rebaseTuningDraft(draft, cfg?.specs ?? []);
    for (const [key, value] of Object.entries(compatible)) setDraftParam(key, value);
    return unapplied;
  }

  function setDraftParam(key: string, value: number | boolean): void {
    tuningState.draftValues[key] = value;
    if (projectState.snapshot?.config?.values[key] === value) tuningState.dirtyKeys.delete(key);
    else tuningState.dirtyKeys.add(key);
  }

  function getEffectiveValue(key: string, fallback: number | boolean): number | boolean {
    const ab = stage.getAbState();
    if (ab?.active && ab.displayedConfigValues && key in ab.displayedConfigValues) {
      return ab.displayedConfigValues[key]!;
    }
    const sessionSnap = context.creatorSession?.getSnapshot();
    if (sessionSnap && key in sessionSnap.documentView.values) {
      return sessionSnap.documentView.values[key]!;
    }
    if (key in tuningState.draftValues) return tuningState.draftValues[key]!;
    if (projectState.snapshot?.config && key in projectState.snapshot.config.values) {
      return projectState.snapshot.config.values[key]!;
    }
    return fallback;
  }

  function getDirtyPatch(): Record<string, number | boolean> {
    if (context.creatorSession?.getSnapshot()) {
      const sessionDirty = context.creatorSession.getDirtyParamPatch();
      if (Object.keys(sessionDirty).length > 0) return sessionDirty;
    }
    const patch: Record<string, number | boolean> = {};
    for (const key of tuningState.dirtyKeys) {
      if (key in tuningState.draftValues) {
        patch[key] = tuningState.draftValues[key]!;
      }
    }
    return patch;
  }

  interface QuickSliderDescriptor {
    key: string;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    unit?: string;
  }

  const FALLBACK_QUICK_SPECS: readonly QuickSliderDescriptor[] = [
    { key: "turnRate", label: "舵向灵敏度", min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1, unit: "rad/s" },
    { key: "boostMultiplier", label: "冲刺倍率", min: 1.25, max: 2.2, step: 0.05, defaultValue: 1.65, unit: "x" },
  ];

  function getQuickSliderSpecs(): QuickSliderDescriptor[] {
    if (!projectState.snapshot) return [...FALLBACK_QUICK_SPECS];
    const specs = projectState.snapshot.config?.specs ?? [];
    const numeric = specs
      .filter((s): s is Extract<typeof s, { type: "number" }> => s.type === "number")
      .slice(0, 3)
      .map((s) => ({
        key: s.key,
        label: s.label,
        min: s.min,
        max: s.max,
        step: s.step,
        defaultValue: s.defaultValue,
        ...(s.unit ? { unit: s.unit } : {}),
      }));
    if (numeric.length > 0) return numeric;
    return projectState.snapshot.config ? [] : [...FALLBACK_QUICK_SPECS];
  }

  function renderQuickSliders(disabled: boolean): void {
    const descriptors = getQuickSliderSpecs();
    if (descriptors.length === 0) {
      if (dom.quickSliders.dataset.sig !== "__empty__") {
        dom.quickSliders.dataset.sig = "__empty__";
        dom.quickSliders.innerHTML = "";
        const empty = document.createElement("span");
        empty.className = "quick-sliders-empty";
        empty.textContent = "暂无可调参数 · 对话生成或修改玩法后，这里会自动出现实时手感滑条";
        dom.quickSliders.appendChild(empty);
      }
      return;
    }
    const signature = JSON.stringify(descriptors.map((d) => [d.key, d.label, d.unit ?? "", d.min, d.max, d.step]));
    if (dom.quickSliders.dataset.sig !== signature) {
      dom.quickSliders.dataset.sig = signature;
      dom.quickSliders.innerHTML = "";
      for (const d of descriptors) {
        const item = document.createElement("div");
        item.className = "quick-slider-item";
        const label = document.createElement("label");
        label.htmlFor = `quick-${d.key}`;
        label.textContent = d.label;
        const input = document.createElement("input");
        input.id = `quick-${d.key}`;
        input.type = "range";
        input.min = String(d.min);
        input.max = String(d.max);
        input.step = String(d.step);
        input.dataset.quickKey = d.key;
        const valSpan = document.createElement("span");
        valSpan.className = "val";
        valSpan.id = `quick-${d.key}-val`;
        input.addEventListener("input", () => {
          const nextVal = Number(input.value);
          valSpan.textContent = formatSpecValue(nextVal, d.unit);
          void handleLiveParamChange(d.key, nextVal, getSliderCoalesceKey(d.key));
        });
        input.addEventListener("change", () => clearSliderCoalesceKey(d.key));
        input.addEventListener("pointerup", () => clearSliderCoalesceKey(d.key));
        item.append(label, input, valSpan);
        dom.quickSliders.appendChild(item);
      }
    }

    for (const d of descriptors) {
      const input = document.getElementById(`quick-${d.key}`) as HTMLInputElement | null;
      const valSpan = document.getElementById(`quick-${d.key}-val`);
      const curVal = Number(getEffectiveValue(d.key, d.defaultValue));
      if (input) {
        input.disabled = disabled;
        input.value = String(curVal);
      }
      if (valSpan) {
        valSpan.textContent = formatSpecValue(curVal, d.unit);
      }
    }
  }

  function renderGuardrailsSection(): void {
    dom.guardrailsList.innerHTML = "";
    const snap = projectState.snapshot;
    const rules = snap?.constraints?.lockedRules ?? [];
    const canSaveInstructions = Boolean(
      snap?.constraints && !snap.needsRepair && !snap.busyByOtherProcess && !projectState.projectSwitching &&
        !shell.isAnyWriteRunning() &&
        !stage.getAbState()?.active &&
        !shell.isSyncPendingSnapshot(snap),
    );
    const canMutate = canSaveInstructions && snap?.pointers.previewRev !== null;
    dom.btnAddGuardrail.disabled = !canMutate;
    dom.guardrailNewInput.disabled = !canMutate;
    dom.inpProjectCustomInstructions.disabled = !canSaveInstructions;
    dom.btnSaveProjectInstructions.disabled = !canSaveInstructions;
    if (document.activeElement !== dom.inpProjectCustomInstructions) {
      dom.inpProjectCustomInstructions.value = projectState.snapshot?.constraints?.customInstructions ?? "";
    }
    dom.projectInstructionsCount.textContent = `${dom.inpProjectCustomInstructions.value.length} / 4000`;

    if (rules.length === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.textContent = "当前没有钉选护栏，AI 可自由改写玩法与画面。";
      dom.guardrailsList.appendChild(empty);
      return;
    }

    for (const rule of rules) {
      const row = document.createElement("div");
      row.className = "guardrail-item";
      const text = document.createElement("span");
      text.textContent = `${rule.statement}`;
      const unpinBtn = document.createElement("button");
      unpinBtn.className = "text-link";
      unpinBtn.textContent = "解除";
      unpinBtn.disabled = !canMutate;
      unpinBtn.addEventListener("click", () => {
        const remaining = rules.filter((r) => r.id !== rule.id);
        void handleUpdateLockedRules(remaining);
      });
      row.append(text, unpinBtn);
      dom.guardrailsList.appendChild(row);
    }
  }

  function renderTuningPanel(): void {
    const focused = document.activeElement;
    if (focused instanceof HTMLInputElement && focused.type === "range" &&
        dom.fullTuneList.contains(focused)) return;
    syncFloatingTuningLayout();
    dom.fullTuneList.innerHTML = "";
    const specs = projectState.snapshot?.config?.specs ?? [];
    if (specs.length === 0) {
      const p = document.createElement("p");
      p.className = "agent-muted";
      p.textContent = projectState.snapshot
        ? "当前版本暂未暴露可调参数，可直接在左侧对话让 AI 为角色速度、难度或物理手感添加滑条。"
        : "打开或创建项目后即可热调全部手感与关卡参数。";
      dom.fullTuneList.appendChild(p);
      renderGuardrailsSection();
      return;
    }

    const inAb = Boolean(stage.getAbState()?.active);
    const syncPending = shell.isSyncPendingSnapshot(projectState.snapshot);
    const disabled = inAb || turnState.isMutatingTurn || stageState.aiPreviewPending || syncPending || Boolean(projectState.snapshot?.needsRepair);

    for (const spec of specs) {
      const item = document.createElement("div");
      item.className = "tune-item";
      item.dataset.tuningRow = spec.key;
      item.classList.toggle("creator-target-focus", stageState.creatorTarget?.tab === "tuning" && stageState.creatorTarget.keys.includes(spec.key));
      const row = document.createElement("div");
      row.className = "tune-row";

      const label = document.createElement("span");
      label.textContent = spec.label;
      const valSpan = document.createElement("span");
      const curVal = getEffectiveValue(spec.key, spec.defaultValue);
      valSpan.textContent = formatSpecValue(curVal, spec.type === "number" ? spec.unit : undefined);

      row.append(label, valSpan);
      item.appendChild(row);

      if (spec.type === "boolean") {
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = Boolean(curVal);
        check.disabled = disabled;
        check.addEventListener("change", () => {
          valSpan.textContent = formatSpecValue(check.checked);
          void handleLiveParamChange(spec.key, check.checked);
        });
        item.appendChild(check);
      } else {
        const slider = document.createElement("input");
        slider.className = "tune-slider";
        slider.type = "range";
        const minVal = spec.min ?? 0;
        const maxVal = spec.max ?? 100;
        slider.min = String(minVal);
        slider.max = String(maxVal);
        slider.step = String(spec.step ?? 0.1);
        slider.value = String(curVal);
        const setSliderFill = (v: number) => {
          const span = maxVal - minVal;
          const pct = span > 0 ? Math.max(0, Math.min(100, ((v - minVal) / span) * 100)) : 0;
          slider.style.setProperty("--slider-pct", `${pct.toFixed(1)}%`);
        };
        setSliderFill(Number(curVal));
        slider.disabled = disabled;
        slider.dataset.tuneKey = spec.key;
        slider.addEventListener("input", () => {
          const nextNum = Number(slider.value);
          setSliderFill(nextNum);
          valSpan.textContent = formatSpecValue(nextNum, spec.unit);
          void handleLiveParamChange(spec.key, nextNum, getSliderCoalesceKey(spec.key));
        });
        slider.addEventListener("change", () => clearSliderCoalesceKey(spec.key));
        slider.addEventListener("pointerup", () => clearSliderCoalesceKey(spec.key));
        item.appendChild(slider);
      }

      dom.fullTuneList.appendChild(item);
    }
    renderGuardrailsSection();
  }

  async function handleLiveParamChange(
    key: string,
    value: number | boolean,
    coalesceKey?: string,
  ): Promise<void> {
    // P0-3: Strictly forbid mutating parameters during read-only A/B comparison or sync pending!
    if (stage.getAbState()?.active || turnState.isMutatingTurn || stageState.aiPreviewPending || shell.isSyncPendingSnapshot(projectState.snapshot)) {
      shell.updateStatusChrome();
      renderTuningPanel();
      return;
    }

    const panelSlider = dom.fullTuneList.querySelector<HTMLInputElement>(
      `input[data-tune-key="${CSS.escape(key)}"]`,
    );
    if (panelSlider && panelSlider.value !== String(value)) {
      panelSlider.value = String(value);
      const valNode = panelSlider.parentElement?.querySelector(".tune-row span:last-child");
      const spec = projectState.snapshot?.config?.specs.find((s) => s.key === key);
      if (valNode) {
        valNode.textContent = formatSpecValue(
          value,
          spec && spec.type === "number" ? spec.unit : undefined,
        );
      }
    }

    const snap = projectState.snapshot;
    if (snap && context.creatorSession?.isSupported()) {
      const outcome = await context.creatorSession.dispatchEdit({
        target: { kind: "param", key },
        patch: { [key]: value },
        source: "slider",
        ...(coalesceKey ? { coalesceKey } : {}),
        label: key,
      });
      if (outcome.ok && outcome.result?.normalizedPatch && key in outcome.result.normalizedPatch) {
        const appliedVal = outcome.result.normalizedPatch[key];
        if (typeof appliedVal === "number" || typeof appliedVal === "boolean") {
          setDraftParam(key, appliedVal);
        }
      }
      shell.updateStatusChrome();
      return;
    }

    setDraftParam(key, value);
    shell.updateStatusChrome();

    // Legacy fallback when CreatorSession IPC is not mounted (e.g., partial unit test bridge)
    const preview = stage.getCurrentPreview();
    if (snap && !preview?.candidateId && stage.getBridgeMode() === "connected") {
      const res = await stage.bridge.tune({ [key]: value });
      if (res?.tuning && res.appliedKeys.includes(key) && tuningState.draftValues[key] === value &&
          shell.isCurrentWorkspaceRevision(snap) && stage.getCurrentPreview() === preview) {
        setDraftParam(key, res.tuning[key]!);
        shell.updateStatusChrome();
      }
    }
  }

  async function handleResetDraft(): Promise<void> {
    if (context.creatorSession?.isSupported() && projectState.snapshot?.config) {
      await context.creatorSession.dispatchEdit({ target: { kind: "param" },
        patch: projectState.snapshot.config.values, source: "slider", label: "恢复已保存参数" });
      return;
    }
    if (stage.getAbState()?.active || turnState.isMutatingTurn || stageState.aiPreviewPending) return;
    syncDraftFromSnapshot();
    renderTuningPanel();
    shell.updateStatusChrome();
    if (!stage.getCurrentPreview()?.candidateId && stage.getBridgeMode() === "connected" && projectState.snapshot?.config) {
      await stage.bridge.tune(projectState.snapshot.config.values);
    }
    shell.showToast("已还原至最近保存的已验证参数");
  }

  async function handleSaveTuning(): Promise<SaveTuningReceipt> {
    const emptyReceipt = (
      status: SaveTuningReceipt["status"],
      reason?: string,
      extra?: Partial<SaveTuningReceipt>,
    ): SaveTuningReceipt => ({
      status,
      projectSessionId: projectState.snapshot?.projectSessionId ?? null,
      revision: null,
      casVersion: projectState.snapshot?.pointers.casVersion ?? null,
      artifactDigestHex: null,
      artifactDigestLabel: null,
      mountedPreview: null,
      ...(reason ? { reason } : {}),
      ...extra,
    });
    if (preparingSave) return emptyReceipt("blocked", "正在整理未保存修改，请稍候");
    const snap = projectState.snapshot;
    if (!snap) return emptyReceipt("blocked", "当前未打开项目");
    if (snap.pointers.previewRev === null && (snap.project.skeletonId === "blank" || !stage.getCurrentPreview())) {
      return emptyReceipt("blocked", "当前没有可保存的游戏预览");
    }
    if (snap.needsRepair) return emptyReceipt("blocked", "当前项目工作区需要修复");
    if (snap.busyByOtherProcess) return emptyReceipt("blocked", "项目正被其他进程占用");
    if (projectState.projectSwitching) return emptyReceipt("blocked", "正在切换项目");
    if (shell.isAnyWriteRunning()) return emptyReceipt("blocked", "当前已有保存或生成任务正在进行");
    if (stageState.aiPreviewPending) return emptyReceipt("blocked", "请先切换到新版本预览后再保存");
    if (stage.getAbState()?.active) return emptyReceipt("blocked", "请先退出 A/B 版本对比后再保存");
    if (shell.isSyncPendingSnapshot(snap)) return emptyReceipt("sync_pending", "工作区同步尚未完成，请先恢复工作区");

    // Let accepted slider/inspector intents finish before the save busy flag
    // blocks new edits; otherwise the last queued drag sample can be dropped.
    preparingSave = true;
    try { await context.creatorSession?.flushPendingEdits(); }
    finally { preparingSave = false; }
    if (!shell.isCurrentWorkspaceRevision(snap) || shell.isAnyWriteRunning() ||
        projectState.projectSwitching || stageState.aiPreviewPending || stage.getAbState()?.active ||
        shell.isSyncPendingSnapshot(projectState.snapshot)) {
      return emptyReceipt("superseded", "保存前项目状态已变更，请重试", {
        projectSessionId: snap.projectSessionId,
      });
    }
    const patch = getDirtyPatch();
    const hasCreatorDraft = Boolean(context.creatorSession?.hasDirtyDraft());
    const hasDocumentChanges = Boolean(context.creatorSession?.hasEntityOverlayChanges()) ||
      (hasCreatorDraft && Object.keys(patch).length === 0);
    if (Object.keys(patch).length === 0 && !hasCreatorDraft) {
      const curRev = snap.pointers.previewRev;
      const curRecord = curRev !== null ? snap.revisions.find((r) => r.revision === curRev) : undefined;
      return emptyReceipt("noop", undefined, {
        projectSessionId: snap.projectSessionId,
        revision: curRev,
        casVersion: snap.pointers.casVersion,
        artifactDigestHex: curRecord?.artifactDigestHex ?? null,
        artifactDigestLabel: curRecord?.artifactDigestLabel ?? null,
        mountedPreview: stage.getCurrentPreview(),
      });
    }

    const token = makeTurnToken("tune");
    try {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = hasDocumentChanges ? "保存完整作品文档并验证" : "构建与试玩验证";
      shell.updateStatusChrome();

      if (
        context.creatorSession?.isSupported() &&
        typeof desktop.createCreatorCheckpoint === "function" &&
        hasCreatorDraft
      ) {
        const promoted = await context.creatorSession.createCheckpoint({
          label: hasDocumentChanges ? "保存对象与手感正式版本" : "保存手感正式版本",
          promoteToRevision: true,
          turnToken: token,
        });
        const latestSnap = await context.projects.refreshSnapshot(snap.projectSessionId);
        if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || turnState.activeTurnToken !== token) {
          return emptyReceipt("superseded", "保存期间项目已切换或被新操作替代", {
            projectSessionId: snap.projectSessionId,
          });
        }
        if (promoted?.ok && promoted.committedRevision !== null) {
          if (shell.isSyncPendingSnapshot(latestSnap)) {
            projectState.workspaceSyncPending = true;
            const reason = `v${promoted.committedRevision} 已提交但工作区同步待恢复`;
            shell.showToast(reason, 4200);
            return emptyReceipt("sync_pending", reason, {
              projectSessionId: snap.projectSessionId,
              revision: promoted.committedRevision,
              casVersion: latestSnap?.pointers.casVersion ?? null,
            });
          } else {
            syncDraftFromSnapshot();
            stage.setAbState(null);
            shell.setActiveTab("game");
            const mountedPreview = await context.preview.mountPreviewRevision({
              projectSessionId: snap.projectSessionId,
              revision: promoted.committedRevision,
              captureFreeze: true,
            });
            if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || turnState.activeTurnToken !== token) {
              return emptyReceipt("superseded", "挂载新版本期间项目状态已变更", {
                projectSessionId: snap.projectSessionId,
              });
            }
            const effectiveSnap = projectState.snapshot ?? latestSnap;
            const revRecord = effectiveSnap?.revisions.find((r) => r.revision === promoted.committedRevision);
            shell.showToast(promoted.reason ?? `已保存完整正式版本并通过验收：v${promoted.committedRevision}`);
            return emptyReceipt("committed", undefined, {
              projectSessionId: snap.projectSessionId,
              revision: promoted.committedRevision,
              casVersion: effectiveSnap?.pointers.casVersion ?? null,
              artifactDigestHex: revRecord?.artifactDigestHex ?? mountedPreview?.artifactDigestHex ?? null,
              artifactDigestLabel: revRecord?.artifactDigestLabel ?? mountedPreview?.artifactDigestLabel ?? null,
              mountedPreview,
            });
          }
        } else {
          const reason = promoted?.reason ?? "验证门禁未通过";
          const cancelled = /cancel|已取消|取消验证/i.test(reason);
          context.stream.addNote("agent", `保存正式版本未通过验收（草稿已保留）：${reason}`);
          shell.showToast(`验收未通过，草稿已保留：${reason}`, 4000);
          return emptyReceipt(cancelled ? "cancelled" : "failed", reason, {
            projectSessionId: snap.projectSessionId,
            casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
          });
        }
      }

      const res: TurnExecutionResult = await desktop.submitTuningSave({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        tuningPatch: patch,
        turnToken: token,
      });

      const latestSnap = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || turnState.activeTurnToken !== token) {
        return emptyReceipt("superseded", "保存期间项目已切换或被新操作替代", {
          projectSessionId: snap.projectSessionId,
        });
      }

      if (res.committed && res.revision) {
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote(
            "agent",
            `v${res.revision.revision} 已写入账本，但工作区同步失败（待恢复）。`,
            {
              subtext: "请点击下方按钮重新打开项目自动恢复工作区一致性。",
              actionLabel: "重新打开恢复工作区",
              onAction: () => {
                if (latestSnap) void context.projects.openProjectByPath(latestSnap.workspaceDir);
              },
            },
          );
          const reason = `v${res.revision.revision} 已提交但工作区同步待恢复`;
          shell.showToast(reason, 4200);
          return emptyReceipt("sync_pending", reason, {
            projectSessionId: snap.projectSessionId,
            revision: res.revision.revision,
            casVersion: latestSnap?.pointers.casVersion ?? null,
            artifactDigestHex: res.revision.artifactDigestHex ?? null,
            artifactDigestLabel: res.revision.artifactDigestLabel ?? null,
          });
        } else {
          syncDraftFromSnapshot();
          stage.setAbState(null);
          shell.setActiveTab("game");
          const mountedPreview = await context.preview.mountPreviewRevision({
            projectSessionId: snap.projectSessionId,
            revision: res.revision.revision,
            captureFreeze: true,
          });
          if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || turnState.activeTurnToken !== token) {
            return emptyReceipt("superseded", "挂载新版本期间项目状态已变更", {
              projectSessionId: snap.projectSessionId,
            });
          }
          const effectiveSnap = projectState.snapshot ?? latestSnap;
          const revRecord = effectiveSnap?.revisions.find((r) => r.revision === res.revision!.revision);
          shell.showToast(`已保存并通过试玩验收：v${res.revision.revision}`);
          return emptyReceipt("committed", undefined, {
            projectSessionId: snap.projectSessionId,
            revision: res.revision.revision,
            casVersion: effectiveSnap?.pointers.casVersion ?? null,
            artifactDigestHex:
              revRecord?.artifactDigestHex ??
              res.revision.artifactDigestHex ??
              mountedPreview?.artifactDigestHex ??
              null,
            artifactDigestLabel:
              revRecord?.artifactDigestLabel ??
              res.revision.artifactDigestLabel ??
              mountedPreview?.artifactDigestLabel ??
              null,
            mountedPreview,
          });
        }
      } else if (res.errorCode === "TURN_CANCELLED") {
        const reason = "本次验证已取消，主舞台未受影响";
        shell.showToast(reason);
        return emptyReceipt("cancelled", reason, {
          projectSessionId: snap.projectSessionId,
          casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
        });
      } else if (res.workspaceConflict) {
        turnState.pendingConflictRetry = {
          projectSessionId: snap.projectSessionId,
          label: "继续保存手感调整",
          retry: () => void handleSaveTuning(),
        };
        return emptyReceipt("conflict", res.errorMessage ?? "工作区发生变更冲突，请重试保存", {
          projectSessionId: snap.projectSessionId,
          casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
        });
      } else {
        const reason = res.errorMessage ?? "断言未通过";
        context.stream.addNote("agent", `尝试修改被试玩门禁拦截（未覆盖主舞台）：${reason}`);
        shell.showToast(`验收未通过，已保持原版本：${res.errorMessage ?? ""}`, 4000);
        return emptyReceipt("failed", reason, {
          projectSessionId: snap.projectSessionId,
          casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
        });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId) {
        shell.showToast(`保存失败：${reason}`, 4000);
      }
      return emptyReceipt("failed", reason, {
        projectSessionId: snap.projectSessionId,
      });
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.turns.drainPromptQueueIfIdle();
      }
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
        if (shellState.activeTab === "diff") void context.revisions.refreshDiffPanel();
      }
    }
  }

  async function handleRollback(targetRevision: number, draftToKeep?: Record<string, number | boolean>): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || snap.pointers.previewRev === null || snap.needsRepair ||
        snap.busyByOtherProcess || snap.activeTurn || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap) ||
        snap.pointers.previewRev === targetRevision || !snap.revisions.some((rev) => rev.revision === targetRevision)) {
      return;
    }

    const token = makeTurnToken("rb");
    const origSessionId = snap.projectSessionId;
    const isCurrent = () => turnState.activeTurnToken === token &&
      !projectState.projectSwitching && projectState.snapshot?.projectSessionId === origSessionId;
    try {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = `回退至 v${targetRevision}`;
      shell.updateStatusChrome();
      context.assets.renderArtBibleCard();

      const res = await desktop.submitRollback({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        targetRevision,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: token,
      });

      if (!isCurrent()) return;
      if (res.committed) context.assets.holdArtBibleForSnapshot(snap, null);
      const latestSnap = await context.projects.refreshSnapshot(origSessionId);
      if (!isCurrent()) return;

      if (res.committed && res.revision) {
        const revision = res.revision.revision;
        if (!latestSnap || revision !== targetRevision || latestSnap.pointers.previewRev !== revision ||
            latestSnap.pointers.casVersion !== snap.pointers.casVersion + 1) return;
        context.stream.retainFailureNotesAfterRollback();
        context.revisions.closeRevisionDiffs();
        await context.stream.refreshChatHistory(latestSnap);
        if (!isCurrent() || !shell.isCurrentWorkspaceRevision(latestSnap)) return;

        // P0-4: NEVER report rollback success or sync stale workspace sliders if workspaceSyncPending is true!
        const syncPending = Boolean(res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap));
        if (syncPending) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote(
            "agent",
            `账本指针已切回 v${targetRevision}，但本地工作区同步失败（工作区与产物暂不一致）。`,
            {
              subtext: "请点击下方按钮重新打开项目以自动完成工作区恢复，恢复前已暂停进一步写入。",
              actionLabel: "重新打开恢复工作区",
              onAction: () => {
                void context.projects.openProjectByPath(latestSnap.workspaceDir);
              },
            },
          );
          shell.showToast(`账本已切回 v${targetRevision}，但工作区同步待恢复`, 4500);
        } else {
          syncDraftFromSnapshot(draftToKeep);
          stage.setAbState(null);
          tuningState.savedPreAbDraft = null;
          shell.setActiveTab("game");
          const firstInteractiveMs = await measureFirstInteractiveMs(
            () => context.preview.mountPreviewRevision({ projectSessionId: origSessionId, revision, captureFreeze: true }),
            (preview) => context.preview.hasUsableStageBox() && stage.getCurrentPreview() === preview &&
                stage.getBridgeMode() === "connected"
              ? stage.getLastProjection()
              : undefined,
          );
          if (!isCurrent() || !shell.isCurrentWorkspaceRevision(latestSnap)) return;
          const timing = res.rollbackTimingMs && formatRollbackTiming(res.rollbackTimingMs, firstInteractiveMs);
          context.revisions.setRollbackBadge(timing ?? "");
          shell.showToast(`已回退至 v${targetRevision}${timing ? `（${timing}）` : ""}`);
        }
      } else if (res.errorCode === "TURN_CANCELLED") {
        shell.showToast("回退已取消");
      } else {
        shell.showToast(`回退失败：${res.errorMessage ?? (res.workspaceConflict ? "工作区已变更，请刷新后重试" : "未知错误")}`, 4000);
      }

    } catch (err) {
      if (isCurrent()) shell.showToast(`回退异常：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
        if (shellState.activeTab === "diff") void context.revisions.refreshDiffPanel();
      }
    }
  }

  async function handleUpdateLockedRules(
    lockedRules: LockedRule[],
    customInstructions?: string,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap?.constraints || projectState.projectSwitching || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap) ||
        (snap.pointers.previewRev === null && customInstructions === undefined)) return;
    const origSessionId = snap.projectSessionId;
    const turnToken = makeTurnToken("rules");
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === origSessionId &&
      turnState.activeTurnToken === turnToken;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase =
      customInstructions !== undefined ? "保存项目级 AI 指令" : "更新创作护栏";
    shell.updateStatusChrome();
    renderTuningPanel();
    try {
      const res = await desktop.updateLockedRules({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        lockedRules,
        ...(customInstructions !== undefined ? { customInstructions } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (!isCurrent()) return;
      await context.projects.refreshSnapshot(origSessionId);
      if (!isCurrent()) return;
      renderTuningPanel();
      context.revisions.renderVersionPopover();
      if (res.workspaceSyncPending) {
        shell.showToast("已保存项目设置，重新打开项目可恢复本地工作区同步。", 4200);
      } else if (res.committed) {
        shell.showToast(
          customInstructions !== undefined
            ? "已保存项目级 AI 指令"
            : `已更新创作护栏（当前共 ${lockedRules.length} 条）`,
        );
      } else {
        shell.showToast(`更新护栏失败：${res.errorMessage ?? "未知错误"}`);
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`更新护栏失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      const wasCurrent = turnState.activeTurnToken === turnToken;
      if (wasCurrent) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderTuningPanel();
      }
      if (wasCurrent) {
        context.turns.drainPromptQueueIfIdle();
      }
    }
  }

  function bindEvents(): void {
    const stageTabObserver = new MutationObserver(() => {
      syncFloatingTuningLayout();
    });
    stageTabObserver.observe(dom.stagePane, {
      attributes: true,
      attributeFilter: ["data-active-tab", "data-has-project"],
    });
    stageTabObserver.observe(dom.stageFrameBox, {
      attributes: true,
      attributeFilter: ["data-stage-preset"],
    });
    context.uiMode?.subscribe(() => {
      syncFloatingTuningLayout();
    });
    document.getElementById("btn-tuning-float-toggle")?.addEventListener("click", () => {
      const next = !isFloatingTuningEnabled();
      userFloatingPreference = next;
      try {
        window.localStorage.setItem(TUNING_FLOATING_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors.
      }
      syncFloatingTuningLayout();
      shell.showToast(next ? "已开启「边玩边调」悬浮抽屉" : "已切换为全屏手感参数视图", 2000);
    });
    document.getElementById("btn-tuning-float-close")?.addEventListener("click", () => {
      shell.setActiveTab("game");
    });
    const advDetails = document.getElementById("tuning-adv-details") as HTMLDetailsElement | null;
    advDetails?.addEventListener("toggle", () => {
      if (syncingAdvDetails) return;
      userOpenedAdvDetails = advDetails.open;
      advDetails.dataset.userOpened = advDetails.open ? "true" : "false";
    });
    if (typeof ResizeObserver !== "undefined") {
      const stageResizeObserver = new ResizeObserver(() => alignFloatingTuningToFrame());
      stageResizeObserver.observe(dom.stageFrameBox);
      stageResizeObserver.observe(dom.stagePane);
    }
    window.addEventListener("resize", () => syncFloatingTuningLayout());
    syncFloatingTuningLayout();
    dom.btnQuickReset.addEventListener("click", () => void handleResetDraft());
    dom.btnFullReset.addEventListener("click", () => void handleResetDraft());
    dom.btnQuickSave.addEventListener("click", () => void handleSaveTuning());
    dom.btnFullSave.addEventListener("click", () => void handleSaveTuning());
    dom.btnAddGuardrail.addEventListener("click", () => {
      const stmt = dom.guardrailNewInput.value.trim();
      if (!stmt || !projectState.snapshot || projectState.snapshot.pointers.previewRev === null) return;
      dom.guardrailNewInput.value = "";
      const cur = projectState.snapshot.constraints?.lockedRules ?? [];
      const next: LockedRule[] = [
        ...cur,
        {
          id: `pin-${Date.now().toString(36)}`,
          statement: stmt,
          lockedAtRevision: projectState.snapshot.pointers.previewRev,
          category: "rule",
        },
      ];
      void handleUpdateLockedRules(next);
    });
    dom.inpProjectCustomInstructions.addEventListener("input", () => {
      dom.projectInstructionsCount.textContent = `${dom.inpProjectCustomInstructions.value.length} / 4000`;
    });
    dom.btnSaveProjectInstructions.addEventListener("click", () => {
      if (!projectState.snapshot) return;
      const rules = projectState.snapshot.constraints?.lockedRules ?? [];
      void handleUpdateLockedRules(rules, dom.inpProjectCustomInstructions.value.trim());
    });
    dom.inpGlobalCustomInstructions.addEventListener("input", () => {
      dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
    });
    dom.btnSaveGlobalInstructions.addEventListener("click", async () => {
      dom.btnSaveGlobalInstructions.disabled = true;
      try {
        const trimmed = dom.inpGlobalCustomInstructions.value.trim();
        settingsState.aiSettings = await desktop.saveAiSettings({ customInstructions: trimmed });
        dom.inpGlobalCustomInstructions.value = settingsState.aiSettings.customInstructions ?? "";
        dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
        shell.showToast(trimmed ? "已保存全局创作指令（立即对新对话生效）" : "已清空全局创作指令");
      } catch (err) {
        shell.showToast(`保存全局指令失败：${err instanceof Error ? err.message : String(err)}`, 3600);
      } finally {
        dom.btnSaveGlobalInstructions.disabled = false;
      }
    });
  }

  return {
    bindEvents,
    getDirtyPatch,
    handleResetDraft,
    handleRollback,
    handleSaveTuning,
    renderGuardrailsSection,
    renderQuickSliders,
    renderTuningPanel,
    setDraftParam,
    syncDraftFromSnapshot,
    syncFloatingTuningLayout,
  };
}
