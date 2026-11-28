import {
  clientPointToNormalizedStageCoords,
  shouldSubmitComposerKeydown,
  type BridgeMode,
} from "./bridge-client.js";
import { SingleStageController } from "./stage-controller.js";
import type {
  DesktopInfo,
  ManagedProjectSummary,
  PreviewSessionInfo,
  ProjectedStageObject,
  RevisionDiffSummary,
  RevisionEvidenceResponse,
  StudioProjectSnapshot,
  TurnExecutionResult,
  WorkbenchTab,
  WorkbenchTheme,
} from "./types.js";

const desktop = window.pressmakeDesktop;
const stage = new SingleStageController();

interface StreamNote {
  id: string;
  role: "user" | "agent";
  text: string;
  subtext?: string;
}

const state = {
  theme: "dark" as WorkbenchTheme,
  desktopInfo: null as DesktopInfo | null,
  managedProjects: [] as ManagedProjectSummary[],
  snapshot: null as StudioProjectSnapshot | null,
  activeTab: "game" as WorkbenchTab,
  draftValues: {} as Record<string, number | boolean>,
  dirtyKeys: new Set<string>(),
  pickMode: false,
  mobileAspect: false,
  selectedObject: null as ProjectedStageObject | null,
  evidenceCache: new Map<number, RevisionEvidenceResponse>(),
  openProofRevs: new Set<number>(),
  streamNotes: [] as StreamNote[],
  lastRollbackBadge: "",
  activeTurnPhase: null as string | null,
  isBootstrapping: false,
  isBusyTurn: false,
  imeComposing: false,
};

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing workbench DOM node #${id}`);
  return node as T;
}

const dom = {
  appWindow: el<HTMLDivElement>("appWindow"),
  topProjectName: el<HTMLSpanElement>("top-project-name"),
  topProjectEngine: el<HTMLSpanElement>("top-project-engine"),
  stageStatePill: el<HTMLSpanElement>("stage-state-pill"),
  stageStateDot: el<HTMLSpanElement>("stage-state-dot"),
  stageStateText: el<HTMLSpanElement>("stage-state-text"),
  btnThemeToggle: el<HTMLButtonElement>("btn-theme-toggle"),
  verBtn: el<HTMLButtonElement>("verBtn"),
  verBtnDot: el<HTMLSpanElement>("verBtnDot"),
  verBtnLabel: el<HTMLSpanElement>("verBtnLabel"),
  btnTopRestart: el<HTMLButtonElement>("btn-top-restart"),
  btnExportZip: el<HTMLButtonElement>("btn-export-zip"),
  btnOpenProjectTop: el<HTMLButtonElement>("btn-open-project-top"),
  railProjects: el<HTMLDivElement>("rail-projects"),
  btnRailNew: el<HTMLButtonElement>("btn-rail-new"),
  btnRailOpen: el<HTMLButtonElement>("btn-rail-open"),
  bridgeIcon: el<HTMLButtonElement>("bridgeIcon"),
  bridgePopover: el<HTMLDivElement>("bridgePopover"),
  bridgePopTitle: el<HTMLElement>("bridge-pop-title"),
  bridgePopBody: el<HTMLParagraphElement>("bridge-pop-body"),
  historyShortcut: el<HTMLButtonElement>("historyShortcut"),
  turnProgressBanner: el<HTMLDivElement>("turn-progress-banner"),
  turnProgressLabel: el<HTMLSpanElement>("turn-progress-label"),
  btnCancelTurn: el<HTMLButtonElement>("btn-cancel-turn"),
  chatScroll: el<HTMLDivElement>("chat-scroll"),
  composerSelectionChip: el<HTMLDivElement>("composer-selection-chip"),
  composerSelectionLabel: el<HTMLSpanElement>("composer-selection-label"),
  btnClearComposerSelection: el<HTMLButtonElement>("btn-clear-composer-selection"),
  composerInput: el<HTMLTextAreaElement>("composer-input"),
  btnComposerSend: el<HTMLButtonElement>("btn-composer-send"),
  stageTabs: el<HTMLDivElement>("stage-tabs"),
  btnAbToggle: el<HTMLButtonElement>("btn-ab-toggle"),
  btnAspectToggle: el<HTMLButtonElement>("btn-aspect-toggle"),
  btnPickMode: el<HTMLButtonElement>("btn-pick-mode"),
  btnStageRestart: el<HTMLButtonElement>("btn-stage-restart"),
  abBar: el<HTMLDivElement>("ab-bar"),
  btnAbA: el<HTMLButtonElement>("btn-ab-a"),
  btnAbB: el<HTMLButtonElement>("btn-ab-b"),
  abSeedLabel: el<HTMLSpanElement>("ab-seed-label"),
  btnAbClose: el<HTMLButtonElement>("btn-ab-close"),
  stageFrameBox: el<HTMLDivElement>("stage-frame-box"),
  stageFrame: el<HTMLIFrameElement>("stage-frame"),
  freezeOverlay: el<HTMLImageElement>("freeze-overlay"),
  pickOverlay: el<HTMLDivElement>("pick-overlay"),
  pickReticle: el<HTMLDivElement>("pick-reticle"),
  selectionChip: el<HTMLDivElement>("selection-chip"),
  selectionChipText: el<HTMLSpanElement>("selection-chip-text"),
  btnSelTune: el<HTMLButtonElement>("btn-sel-tune"),
  btnSelAsset: el<HTMLButtonElement>("btn-sel-asset"),
  btnSelClear: el<HTMLButtonElement>("btn-sel-clear"),
  welcomeOverlay: el<HTMLDivElement>("welcome-overlay"),
  btnWelcomeStart: el<HTMLButtonElement>("btn-welcome-start"),
  btnWelcomeOpen: el<HTMLButtonElement>("btn-welcome-open"),
  quickTurnRate: el<HTMLInputElement>("quick-turnRate"),
  quickTurnRateVal: el<HTMLSpanElement>("quick-turnRate-val"),
  quickBoost: el<HTMLInputElement>("quick-boostMultiplier"),
  quickBoostVal: el<HTMLSpanElement>("quick-boostMultiplier-val"),
  btnQuickReset: el<HTMLButtonElement>("btn-quick-reset"),
  btnQuickSave: el<HTMLButtonElement>("btn-quick-save"),
  fullTuneList: el<HTMLDivElement>("full-tune-list"),
  tuningFootHint: el<HTMLSpanElement>("tuning-foot-hint"),
  btnFullReset: el<HTMLButtonElement>("btn-full-reset"),
  btnFullSave: el<HTMLButtonElement>("btn-full-save"),
  assetSlotGrid: el<HTMLDivElement>("asset-slot-grid"),
  diffHeading: el<HTMLHeadingElement>("diff-heading"),
  diffMeta: el<HTMLSpanElement>("diff-meta"),
  diffBody: el<HTMLDivElement>("diff-body"),
  verPopover: el<HTMLDivElement>("verPopover"),
  verList: el<HTMLDivElement>("ver-list"),
  rollbackLatencyBadge: el<HTMLSpanElement>("rollback-latency-badge"),
  toast: el<HTMLDivElement>("toast"),
};

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(message: string, durationMs = 2800): void {
  dom.toast.textContent = message;
  dom.toast.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.remove("visible"), durationMs);
}

function addNote(role: "user" | "agent", text: string, subtext?: string): void {
  state.streamNotes.push({
    id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role,
    text,
    ...(subtext ? { subtext } : {}),
  });
  if (state.streamNotes.length > 32) {
    state.streamNotes.splice(0, state.streamNotes.length - 32);
  }
  renderStream();
}

async function applyTheme(theme: WorkbenchTheme): Promise<void> {
  state.theme = theme;
  dom.appWindow.setAttribute("data-theme", theme);
  dom.btnThemeToggle.textContent = theme === "dark" ? "暖白" : "暗色";
  try {
    window.localStorage.setItem("pressmake.theme", theme);
  } catch {
    // ignore
  }
  await desktop.setWindowTheme({ theme }).catch(() => {});
}

function setActiveTab(tab: WorkbenchTab): void {
  state.activeTab = tab;
  for (const btn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  const views: Record<WorkbenchTab, string> = {
    game: "view-game",
    tuning: "view-tuning",
    assets: "view-assets",
    diff: "view-diff",
  };
  for (const [k, id] of Object.entries(views)) {
    el(id).classList.toggle("active", k === tab);
  }
  if (tab === "diff") {
    void refreshDiffPanel();
  }
}

function formatSpecValue(value: number | boolean, unit?: string): string {
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, "");
  return unit ? `${rounded}${unit === "x" ? "x" : ` ${unit}`}` : rounded;
}

function syncDraftFromSnapshot(): void {
  const cfg = state.snapshot?.config;
  state.draftValues = cfg ? { ...cfg.values } : {};
  state.dirtyKeys.clear();
}

function getEffectiveValue(key: string, fallback: number | boolean): number | boolean {
  if (key in state.draftValues) return state.draftValues[key]!;
  if (state.snapshot?.config && key in state.snapshot.config.values) {
    return state.snapshot.config.values[key]!;
  }
  return fallback;
}

function getDirtyPatch(): Record<string, number | boolean> {
  const patch: Record<string, number | boolean> = {};
  for (const key of state.dirtyKeys) {
    if (key in state.draftValues) {
      patch[key] = state.draftValues[key]!;
    }
  }
  return patch;
}

function updateStatusChrome(): void {
  const snap = state.snapshot;
  const currentPreview = stage.getCurrentPreview();
  const rev = currentPreview?.revision ?? snap?.pointers.previewRev ?? null;
  const hasDirty = state.dirtyKeys.size > 0;
  const hasProject = Boolean(snap);
  const canCommit = Boolean(snap && snap.pointers.previewRev !== null && !state.isBusyTurn);

  dom.topProjectName.textContent = snap ? snap.project.name : "Press Make";
  dom.topProjectEngine.textContent = snap ? snap.project.engineId : "Phaser 2D";

  dom.verBtn.disabled = !hasProject || (snap?.revisions.length ?? 0) === 0;
  dom.verBtnLabel.textContent = rev !== null ? `v${rev}` : "草稿";
  dom.btnTopRestart.disabled = !currentPreview;
  dom.btnStageRestart.disabled = !currentPreview;
  dom.btnPickMode.disabled = !currentPreview || stage.getBridgeMode() !== "connected";
  dom.btnExportZip.disabled = !snap || snap.pointers.previewRev === null || state.isBusyTurn;
  dom.btnAbToggle.disabled = !snap || snap.revisions.length < 2 || state.isBusyTurn;

  // Clear 3-state indicator: 正在验证 / 试玩草稿 / 已保存 vN
  dom.stageStateDot.className = "status-dot";
  if (!snap) {
    dom.stageStateText.textContent = "准备就绪";
  } else if (snap.needsRepair) {
    dom.stageStateDot.classList.add("rose");
    dom.stageStateText.textContent = "需要修复";
  } else if (state.isBusyTurn || state.isBootstrapping) {
    dom.stageStateDot.classList.add("pulse");
    dom.stageStateText.textContent = state.activeTurnPhase
      ? `正在验证（${state.activeTurnPhase}）`
      : "正在验证…";
  } else if (hasDirty || currentPreview?.isPrebuiltSample || rev === null) {
    dom.stageStateDot.classList.add("amber");
    dom.stageStateText.textContent =
      rev === null ? "试玩草稿（等待 v1 验证）" : `试玩草稿（基于 v${rev}）`;
  } else {
    dom.stageStateText.textContent = `已保存 v${rev}`;
  }

  dom.verBtnDot.className =
    hasDirty || rev === null ? "status-dot amber" : "status-dot";

  // Turn progress banner
  const showProgress = Boolean(state.isBusyTurn || state.isBootstrapping);
  dom.turnProgressBanner.classList.toggle("open", showProgress);
  if (showProgress) {
    dom.turnProgressLabel.textContent = state.activeTurnPhase
      ? `后台验证中：${state.activeTurnPhase}`
      : "正在构建与双视口试玩验收…";
  }

  // Quick strip controls
  const slidersEnabled = Boolean(currentPreview && snap && !state.isBusyTurn);
  dom.quickTurnRate.disabled = !slidersEnabled;
  dom.quickBoost.disabled = !slidersEnabled;
  const turnVal = Number(getEffectiveValue("turnRate", 3.1));
  const boostVal = Number(getEffectiveValue("boostMultiplier", 1.65));
  dom.quickTurnRate.value = String(turnVal);
  dom.quickTurnRateVal.textContent = formatSpecValue(turnVal, "rad/s");
  dom.quickBoost.value = String(boostVal);
  dom.quickBoostVal.textContent = formatSpecValue(boostVal, "x");

  const nextRevNum = Math.max(0, ...(snap?.revisions.map((r) => r.revision) ?? [])) + 1;
  dom.btnQuickReset.disabled = !hasDirty || state.isBusyTurn;
  dom.btnQuickSave.disabled = !hasDirty || !canCommit;
  dom.btnQuickSave.textContent = canCommit ? `保存为 v${nextRevNum}` : "等待 v1 就绪";

  dom.btnFullReset.disabled = !hasDirty || state.isBusyTurn;
  dom.btnFullSave.disabled = !hasDirty || !canCommit;
  dom.btnFullSave.textContent = canCommit ? `保存为 v${nextRevNum}` : "等待 v1 就绪";

  // A/B compare bar
  const ab = stage.getAbState();
  dom.abBar.classList.toggle("open", Boolean(ab?.active));
  dom.btnAbToggle.classList.toggle("active", Boolean(ab?.active));
  if (ab?.active) {
    dom.btnAbA.textContent = `A · v${ab.revA}`;
    dom.btnAbB.textContent = `B · v${ab.revB}`;
    dom.btnAbA.classList.toggle("active", ab.showing === "A");
    dom.btnAbB.classList.toggle("active", ab.showing === "B");
    dom.abSeedLabel.textContent = `同起点 seed=${ab.seed} · scene=${ab.sceneId}`;
  }
}

function renderRail(): void {
  dom.railProjects.innerHTML = "";
  const activeId = state.snapshot?.project.projectId;
  for (const proj of state.managedProjects.slice(0, 8)) {
    const btn = document.createElement("button");
    btn.className = "game-thumb";
    if (proj.projectId === activeId) btn.classList.add("active");
    btn.title = `${proj.name} · ${proj.engineId}`;
    btn.textContent = (proj.name.trim()[0] || "S").toUpperCase();
    btn.addEventListener("click", () => {
      if (proj.projectId === state.snapshot?.project.projectId) return;
      void openProjectByPath(proj.workspaceDir);
    });
    dom.railProjects.appendChild(btn);
  }
}

function renderTuningPanel(): void {
  dom.fullTuneList.innerHTML = "";
  const specs = state.snapshot?.config?.specs ?? [];
  if (specs.length === 0) {
    const p = document.createElement("p");
    p.className = "agent-muted";
    p.textContent = "打开或创建项目后即可热调全部手感与关卡参数。";
    dom.fullTuneList.appendChild(p);
    return;
  }

  for (const spec of specs) {
    const item = document.createElement("div");
    item.className = "tune-item";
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
      check.addEventListener("change", () => {
        valSpan.textContent = formatSpecValue(check.checked);
        void handleLiveParamChange(spec.key, check.checked);
      });
      item.appendChild(check);
    } else {
      const slider = document.createElement("input");
      slider.className = "tune-slider";
      slider.type = "range";
      slider.min = String(spec.min ?? 0);
      slider.max = String(spec.max ?? 100);
      slider.step = String(spec.step ?? 0.1);
      slider.value = String(curVal);
      slider.dataset.tuneKey = spec.key;
      slider.addEventListener("input", () => {
        const nextNum = Number(slider.value);
        valSpan.textContent = formatSpecValue(nextNum, spec.unit);
        void handleLiveParamChange(spec.key, nextNum);
      });
      item.appendChild(slider);
    }

    dom.fullTuneList.appendChild(item);
  }
}

function renderAssetsPanel(): void {
  dom.assetSlotGrid.innerHTML = "";
  const slots = state.snapshot?.assetsManifest?.slots ?? [];
  if (slots.length === 0) {
    const p = document.createElement("p");
    p.className = "agent-muted";
    p.textContent = "当前项目暂无可替换资产槽位。";
    dom.assetSlotGrid.appendChild(p);
    return;
  }

  for (const slot of slots) {
    const row = document.createElement("div");
    row.className = "slot-row";

    const left = document.createElement("div");
    left.className = "slot-left";
    const swatch = document.createElement("div");
    swatch.className = "slot-swatch";
    const info = document.createElement("div");
    const title = document.createElement("div");
    title.className = "slot-title";
    title.textContent = `${slot.label} · ${slot.adoptedPath}`;
    const sub = document.createElement("div");
    sub.className = "slot-sub";
    sub.textContent = `${slot.slotId} · #${slot.adoptedHash.slice(0, 8)} · ${slot.provenance.source} · ${slot.expectedWidth}×${slot.expectedHeight}`;
    info.append(title, sub);
    left.append(swatch, info);

    const actions = document.createElement("div");
    actions.className = "slot-actions";
    const importBtn = document.createElement("button");
    importBtn.className = "outline-btn";
    importBtn.textContent = "导入本地图片并采纳";
    importBtn.disabled = state.isBusyTurn || !state.snapshot || state.snapshot.pointers.previewRev === null;
    importBtn.addEventListener("click", () => {
      void handleImportAsset(slot.slotId);
    });
    actions.appendChild(importBtn);

    row.append(left, actions);
    dom.assetSlotGrid.appendChild(row);
  }
}

async function refreshDiffPanel(): Promise<void> {
  const snap = state.snapshot;
  const revNum = stage.getCurrentPreview()?.revision ?? snap?.pointers.previewRev ?? null;
  if (!snap || revNum === null) {
    dom.diffHeading.textContent = "版本变更摘要";
    dom.diffBody.textContent = "尚未生成已验证版本，等待 v1 验收完成后即可查看差异。";
    return;
  }

  dom.diffHeading.textContent = `v${revNum} 变更摘要`;
  dom.diffBody.textContent = "正在读取版本配置与资产差异…";
  try {
    const summary: RevisionDiffSummary = await desktop.getRevisionSummary({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      revision: revNum,
    });
    dom.diffMeta.textContent = summary.previousRevision
      ? `对比 v${summary.previousRevision.revision} → v${summary.revision.revision} · 产物 ${summary.revision.artifactDigestLabel}`
      : `初始版本 v${summary.revision.revision} · 产物 ${summary.revision.artifactDigestLabel}`;

    dom.diffBody.innerHTML = "";
    const header = document.createElement("div");
    header.style.color = "var(--pm-text-3)";
    header.textContent = `src/config.json · ${summary.revision.summary}`;
    dom.diffBody.appendChild(header);

    const keys = new Set([
      ...Object.keys(summary.configValues),
      ...Object.keys(summary.previousConfigValues ?? {}),
    ]);
    let changedCount = 0;
    for (const key of [...keys].sort()) {
      const nextVal = summary.configValues[key];
      const prevVal = summary.previousConfigValues?.[key];
      if (summary.previousConfigValues && prevVal !== nextVal) {
        changedCount++;
        const delLine = document.createElement("div");
        delLine.className = "diff-del";
        delLine.textContent = `- ${key}: ${String(prevVal)}`;
        const addLine = document.createElement("div");
        addLine.className = "diff-add";
        addLine.textContent = `+ ${key}: ${String(nextVal)}`;
        dom.diffBody.append(delLine, addLine);
      } else {
        const eqLine = document.createElement("div");
        eqLine.textContent = `  ${key}: ${String(nextVal)}`;
        dom.diffBody.appendChild(eqLine);
      }
    }

    const assetHeader = document.createElement("div");
    assetHeader.style.color = "var(--pm-text-3)";
    assetHeader.style.marginTop = "8px";
    assetHeader.textContent = "src/assets.manifest.json";
    dom.diffBody.appendChild(assetHeader);

    const prevSlotMap = new Map(
      (summary.previousAssetSlots ?? []).map((s) => [s.slotId, s]),
    );
    for (const slot of summary.assetSlots) {
      const prevSlot = prevSlotMap.get(slot.slotId);
      const line = document.createElement("div");
      if (prevSlot && prevSlot.adoptedHash !== slot.adoptedHash) {
        changedCount++;
        line.className = "diff-add";
        line.textContent = `+ ${slot.slotId}: #${slot.adoptedHash.slice(0, 8)} (${slot.source})`;
      } else {
        line.textContent = `  ${slot.slotId}: #${slot.adoptedHash.slice(0, 8)} (${slot.source})`;
      }
      dom.diffBody.appendChild(line);
    }

    if (summary.previousRevision && changedCount === 0) {
      const note = document.createElement("div");
      note.style.marginTop = "6px";
      note.style.color = "var(--pm-text-3)";
      note.textContent = "（本版本为版本回退或无配置字段变更的重建提交）";
      dom.diffBody.appendChild(note);
    }
  } catch (err) {
    dom.diffBody.textContent = `读取差异失败：${err instanceof Error ? err.message : String(err)}`;
  }
}

function renderVersionPopover(): void {
  dom.verList.innerHTML = "";
  dom.rollbackLatencyBadge.textContent = state.lastRollbackBadge;
  const snap = state.snapshot;
  if (!snap || snap.revisions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "pop-row";
    empty.textContent = "暂无已验证版本";
    dom.verList.appendChild(empty);
    return;
  }

  const currentRev = stage.getCurrentPreview()?.revision ?? snap.pointers.previewRev;
  const sorted = [...snap.revisions].sort((a, b) => b.revision - a.revision);
  for (const rev of sorted) {
    const row = document.createElement("div");
    row.className = "pop-row";
    if (rev.revision === currentRev) row.classList.add("current");

    const main = document.createElement("div");
    main.className = "pop-main";
    const strong = document.createElement("strong");
    strong.textContent = `v${rev.revision} · ${rev.summary}`;
    const sub = document.createElement("span");
    sub.textContent =
      rev.revision === snap.pointers.previewRev
        ? `当前线上版本 · ${rev.artifactDigestLabel}`
        : `已通过试玩验收 · ${rev.artifactDigestLabel}`;
    main.append(strong, sub);

    const actions = document.createElement("div");
    actions.className = "pop-actions";

    if (snap.revisions.length >= 2 && rev.revision !== currentRev && currentRev !== null) {
      const abBtn = document.createElement("button");
      abBtn.className = "outline-btn";
      abBtn.style.height = "21px";
      abBtn.style.padding = "0 7px";
      abBtn.style.fontSize = "10px";
      abBtn.textContent = "A/B";
      abBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dom.verPopover.classList.remove("open");
        void startAbCompare(rev.revision, currentRev);
      });
      actions.appendChild(abBtn);
    }

    if (rev.revision === snap.pointers.previewRev) {
      const dot = document.createElement("span");
      dot.className = "status-dot";
      actions.appendChild(dot);
    } else {
      const rbBtn = document.createElement("button");
      rbBtn.className = "outline-btn";
      rbBtn.style.height = "21px";
      rbBtn.style.padding = "0 7px";
      rbBtn.style.fontSize = "10px";
      rbBtn.textContent = "回退";
      rbBtn.disabled = state.isBusyTurn;
      rbBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dom.verPopover.classList.remove("open");
        void handleRollback(rev.revision);
      });
      actions.appendChild(rbBtn);
    }

    row.append(main, actions);
    dom.verList.appendChild(row);
  }
}

function selectFourEvidenceFrames(
  frames: Array<{ name: string; dataUrl: string }>,
): Array<{ label: string; dataUrl: string }> {
  const desktopFrames = frames.filter((f) => f.name.includes("desktop"));
  const pool = desktopFrames.length >= 4 ? desktopFrames : frames;
  const picks = pool.slice(0, 4);
  const labels = ["开局", "输入", "动作", "重开✓"];
  return picks.map((f, idx) => ({
    label: labels[idx] ?? f.name.replace(/\.png$/i, ""),
    dataUrl: f.dataUrl,
  }));
}

async function toggleProofDrawer(revNum: number): Promise<void> {
  if (state.openProofRevs.has(revNum)) {
    state.openProofRevs.delete(revNum);
    renderStream();
    return;
  }
  state.openProofRevs.add(revNum);
  renderStream();

  const snap = state.snapshot;
  if (!snap || state.evidenceCache.has(revNum)) return;
  try {
    const res = await desktop.getRevisionEvidence({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      revision: revNum,
    });
    state.evidenceCache.set(revNum, res);
    renderStream();
  } catch (err) {
    showToast(`加载 v${revNum} 验收帧失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function renderStream(): void {
  dom.chatScroll.innerHTML = "";
  const snap = state.snapshot;

  if (!snap) {
    const intro = document.createElement("div");
    intro.className = "msg-agent";
    intro.innerHTML = `<div class="agent-prose">欢迎来到 <strong>Press Make</strong>。点击右侧「立即开玩（免 Key）」即可在本地 60 秒内试玩并打磨 <strong>Sunlit Cove</strong>。</div>`;
    dom.chatScroll.appendChild(intro);
    return;
  }

  for (const rev of snap.revisions) {
    const card = document.createElement("div");
    card.className = "msg-agent";

    const proofBtn = document.createElement("button");
    proofBtn.className = "proof-line";
    const isOpen = state.openProofRevs.has(rev.revision);
    const dot = document.createElement("span");
    dot.className = "status-dot";
    const vtag = document.createElement("span");
    vtag.className = "vtag";
    vtag.textContent = `v${rev.revision}`;
    const label = document.createElement("span");
    label.textContent = `已通过试玩验收 · 展开 4 帧证据 ${isOpen ? "▾" : "›"}`;
    proofBtn.append(dot, vtag, label);
    proofBtn.addEventListener("click", () => {
      void toggleProofDrawer(rev.revision);
    });
    card.appendChild(proofBtn);

    const drawer = document.createElement("div");
    drawer.className = `proof-drawer${isOpen ? " open" : ""}`;
    if (isOpen) {
      const cached = state.evidenceCache.get(rev.revision);
      if (!cached) {
        const loading = document.createElement("div");
        loading.className = "agent-muted";
        loading.textContent = "正在通过 IPC 安全加载 4 帧实机截图…";
        drawer.appendChild(loading);
      } else {
        const thumbs = document.createElement("div");
        thumbs.className = "proof-thumbs";
        for (const frame of selectFourEvidenceFrames(cached.frames)) {
          const box = document.createElement("div");
          box.className = "pthumb";
          const img = document.createElement("img");
          img.src = frame.dataUrl;
          img.alt = frame.label;
          const cap = document.createElement("span");
          cap.textContent = frame.label;
          box.append(img, cap);
          thumbs.appendChild(box);
        }
        drawer.appendChild(thumbs);

        const meta = document.createElement("div");
        meta.className = "proof-meta";
        const passed = cached.evidence.assertions.filter((a) => a.passed).length;
        const total = cached.evidence.assertions.length;
        const leftTxt = document.createElement("span");
        leftTxt.textContent = `断言 ${passed}/${total} · 帧数 ${cached.frames.length}`;

        const actWrap = document.createElement("div");
        actWrap.className = "proof-actions";
        if (snap.revisions.length >= 2 && snap.pointers.previewRev && snap.pointers.previewRev !== rev.revision) {
          const cmpBtn = document.createElement("button");
          cmpBtn.className = "text-link";
          cmpBtn.textContent = `对比 v${rev.revision}`;
          cmpBtn.addEventListener("click", () => {
            void startAbCompare(rev.revision, snap.pointers.previewRev!);
          });
          actWrap.appendChild(cmpBtn);
        }
        if (snap.pointers.previewRev !== rev.revision) {
          const rbLink = document.createElement("button");
          rbLink.className = "text-link";
          rbLink.textContent = `回退 v${rev.revision}`;
          rbLink.addEventListener("click", () => {
            void handleRollback(rev.revision);
          });
          actWrap.appendChild(rbLink);
        }
        meta.append(leftTxt, actWrap);
        drawer.appendChild(meta);
      }
    }
    card.appendChild(drawer);

    const prose = document.createElement("div");
    prose.className = "agent-prose";
    prose.textContent = rev.summary;
    card.appendChild(prose);

    dom.chatScroll.appendChild(card);
  }

  for (const note of state.streamNotes) {
    if (note.role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "msg-user";
      bubble.textContent = note.text;
      dom.chatScroll.appendChild(bubble);
    } else {
      const wrap = document.createElement("div");
      wrap.className = "msg-agent";
      const prose = document.createElement("div");
      prose.className = "agent-prose";
      prose.textContent = note.text;
      wrap.appendChild(prose);
      if (note.subtext) {
        const sub = document.createElement("div");
        sub.className = "agent-muted";
        sub.textContent = note.subtext;
        wrap.appendChild(sub);
      }
      dom.chatScroll.appendChild(wrap);
    }
  }

  dom.chatScroll.scrollTop = dom.chatScroll.scrollHeight;
}

async function captureStageFreezeUrl(): Promise<string | null> {
  const rect = dom.stageFrameBox.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return null;
  const res = await desktop.captureStageFrame({
    rect: {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    },
  });
  return res.dataUrl;
}

function setFreezeFrame(dataUrl: string | null): void {
  if (dataUrl) {
    dom.freezeOverlay.src = dataUrl;
    dom.freezeOverlay.classList.add("visible");
  } else {
    dom.freezeOverlay.classList.remove("visible");
  }
}

async function mountPreviewRevision(opts?: {
  revision?: number;
  seed?: number;
  sceneId?: string;
  captureFreeze?: boolean;
}): Promise<PreviewSessionInfo | null> {
  const snap = state.snapshot;
  if (!snap) return null;

  const preview = await desktop.startPreview({
    projectId: snap.project.projectId,
    projectSessionId: snap.projectSessionId,
    ...(opts?.revision !== undefined ? { revision: opts.revision } : {}),
    ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts?.sceneId !== undefined ? { sceneId: opts.sceneId } : {}),
  });

  dom.welcomeOverlay.classList.add("hidden");
  clearSelectionUi();

  const mountRes = await stage.mount(dom.stageFrame, {
    preview,
    enableBridge: true,
    captureFreezeFrame: Boolean(opts?.captureFreeze),
    onFreezeFrame: setFreezeFrame,
    captureRect: captureStageFreezeUrl,
  });

  if (mountRes.mounted && mountRes.bridge.mode === "connected") {
    const dirty = getDirtyPatch();
    if (Object.keys(dirty).length > 0 && !stage.getAbState()?.active) {
      await stage.bridge.tune(dirty);
    }
  }

  updateStatusChrome();
  renderVersionPopover();
  return preview;
}

async function refreshSnapshot(): Promise<StudioProjectSnapshot | null> {
  try {
    const snap = await desktop.getProjectState();
    state.snapshot = snap;
    return snap;
  } catch {
    state.snapshot = null;
    return null;
  }
}

async function refreshManagedProjects(): Promise<void> {
  state.managedProjects = await desktop.listManagedProjects().catch(() => []);
  renderRail();
}

async function startZeroKeyQuickStart(): Promise<void> {
  if (state.isBusyTurn) return;
  try {
    state.isBusyTurn = true;
    state.isBootstrapping = true;
    state.activeTurnPhase = "初始化草稿";
    updateStatusChrome();

    const snap = await desktop.createManagedProject({
      name: "Sunlit Cove",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    state.snapshot = snap;
    state.evidenceCache.clear();
    state.openProofRevs.clear();
    state.streamNotes = [];
    syncDraftFromSnapshot();
    renderTuningPanel();
    renderAssetsPanel();
    renderStream();
    await refreshManagedProjects();

    // Immediately launch instant draft preview (~300ms) so the user sails right away!
    addNote(
      "agent",
      "Sunlit Cove 试玩草稿已启动！你可以立刻使用 WASD / 方向键开船、空格冲刺，或拖动下方滑条实时调手感。",
      "后台正在自动完成构建与双视口试玩验收（v1）…",
    );
    await mountPreviewRevision({ captureFreeze: false });

    // Bootstrap verified v1 in background without interrupting live play
    state.activeTurnPhase = "后台验收 v1";
    updateStatusChrome();
    const res = await desktop.ensureV1Bootstrapped({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });

    await refreshSnapshot();
    state.isBootstrapping = false;
    state.isBusyTurn = false;
    state.activeTurnPhase = null;

    if (res?.committed && res.revision) {
      addNote(
        "agent",
        `已锁定首个可回退版本 v${res.revision.revision}（双视口试玩验收全部通过）。`,
        state.dirtyKeys.size > 0
          ? "你当前的滑条草稿已保留，点击「保存为 v2」即可生成你的专属版本。"
          : "你可以继续微调手感、点击「点选」图标框选舞台对象，或导出 itch.io HTML5 ZIP。",
      );
      if (state.dirtyKeys.size === 0 && stage.getCurrentPreview()?.isPrebuiltSample) {
        // Keep current play smooth; upgrade preview seamlessly only if still on title screen
        const phase = stage.getLastProjection()?.phase;
        if (!phase || phase === "title") {
          await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
        }
      }
    } else if (res?.cancelled) {
      addNote("agent", "后台 v1 初始化已取消（草稿仍可继续试玩）。");
    } else if (res?.errorMessage) {
      showToast(`v1 验证未通过：${res.errorMessage}`, 4200);
    }

    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
  } catch (err) {
    state.isBootstrapping = false;
    state.isBusyTurn = false;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`启动失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function openProjectByPath(projectDir: string): Promise<void> {
  if (state.isBusyTurn) return;
  try {
    const snap = await desktop.openProject({ projectDir, autoBootstrapV1: false });
    state.snapshot = snap;
    state.evidenceCache.clear();
    state.openProofRevs.clear();
    state.streamNotes = [];
    stage.setAbState(null);
    syncDraftFromSnapshot();
    renderRail();
    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    await mountPreviewRevision({ captureFreeze: false });
    if (snap.pointers.previewRev === null && !snap.needsRepair) {
      state.isBootstrapping = true;
      state.isBusyTurn = true;
      updateStatusChrome();
      await desktop.ensureV1Bootstrapped({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      await refreshSnapshot();
      state.isBootstrapping = false;
      state.isBusyTurn = false;
      renderVersionPopover();
      renderStream();
    }
    updateStatusChrome();
  } catch (err) {
    state.isBootstrapping = false;
    state.isBusyTurn = false;
    updateStatusChrome();
    showToast(`打开项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function handleLiveParamChange(key: string, value: number | boolean): Promise<void> {
  state.draftValues[key] = value;
  const savedVal = state.snapshot?.config?.values[key];
  if (savedVal === value) {
    state.dirtyKeys.delete(key);
  } else {
    state.dirtyKeys.add(key);
  }

  // Keep full-panel slider synced if changed from quick strip
  const panelSlider = dom.fullTuneList.querySelector<HTMLInputElement>(
    `input[data-tune-key="${CSS.escape(key)}"]`,
  );
  if (panelSlider && panelSlider.value !== String(value)) {
    panelSlider.value = String(value);
    const valNode = panelSlider.parentElement?.querySelector(".tune-row span:last-child");
    const spec = state.snapshot?.config?.specs.find((s) => s.key === key);
    if (valNode) {
      valNode.textContent = formatSpecValue(
        value,
        spec && spec.type === "number" ? spec.unit : undefined,
      );
    }
  }

  updateStatusChrome();

  // Hot-patch over MessageChannel with ZERO iframe reload!
  if (stage.getBridgeMode() === "connected") {
    await stage.bridge.tune({ [key]: value });
  }
}

async function handleResetDraft(): Promise<void> {
  syncDraftFromSnapshot();
  renderTuningPanel();
  updateStatusChrome();
  if (stage.getBridgeMode() === "connected" && state.snapshot?.config) {
    await stage.bridge.tune(state.snapshot.config.values);
  }
  showToast("已还原至最近保存的已验证参数");
}

async function handleSaveTuning(customPrompt?: string): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.pointers.previewRev === null || state.isBusyTurn) return;
  const patch = getDirtyPatch();
  if (Object.keys(patch).length === 0) return;

  try {
    state.isBusyTurn = true;
    state.activeTurnPhase = "构建与试玩验证";
    updateStatusChrome();

    const res: TurnExecutionResult = await desktop.submitTuningSave({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      tuningPatch: patch,
      ...(customPrompt ? { prompt: customPrompt } : {}),
    });

    await refreshSnapshot();
    state.isBusyTurn = false;
    state.activeTurnPhase = null;

    if (res.committed && res.revision) {
      syncDraftFromSnapshot();
      stage.setAbState(null);
      await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      showToast(`已保存并通过试玩验收：v${res.revision.revision}`);
    } else if (res.cancelled) {
      showToast("本次验证已取消，主舞台未受影响");
    } else {
      addNote("agent", `尝试修改被试玩门禁拦截（未覆盖主舞台）：${res.errorMessage ?? "断言未通过"}`);
      showToast(`验收未通过，已保持原版本：${res.errorMessage ?? ""}`, 4000);
    }

    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
    if (state.activeTab === "diff") void refreshDiffPanel();
  } catch (err) {
    state.isBusyTurn = false;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 4000);
  }
}

async function handleRollback(targetRevision: number): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.pointers.previewRev === null || state.isBusyTurn) return;

  try {
    state.isBusyTurn = true;
    state.activeTurnPhase = `回退至 v${targetRevision}`;
    updateStatusChrome();

    const res = await desktop.submitRollback({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      targetRevision,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
    });

    await refreshSnapshot();
    state.isBusyTurn = false;
    state.activeTurnPhase = null;

    if (res.committed && res.revision) {
      syncDraftFromSnapshot();
      stage.setAbState(null);
      if (res.rollbackTimingMs) {
        state.lastRollbackBadge = `SQL ${res.rollbackTimingMs.sqlCommitMs}ms / 总 ${res.rollbackTimingMs.totalMs}ms`;
      }
      await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      showToast(
        res.rollbackTimingMs
          ? `已秒级回退至 v${targetRevision}（新版本 v${res.revision.revision} · SQL ${res.rollbackTimingMs.sqlCommitMs}ms）`
          : `已回退至 v${targetRevision}（新版本 v${res.revision.revision}）`,
      );
    } else {
      showToast(`回退失败：${res.errorMessage ?? "未知错误"}`, 4000);
    }

    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
    if (state.activeTab === "diff") void refreshDiffPanel();
  } catch (err) {
    state.isBusyTurn = false;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`回退异常：${err instanceof Error ? err.message : String(err)}`, 4000);
  }
}

async function startAbCompare(revA: number, revB: number): Promise<void> {
  const snap = state.snapshot;
  if (!snap || revA === revB) return;
  const curPreview = stage.getCurrentPreview();
  const seed = curPreview?.seed ?? 42;
  const sceneId = curPreview?.sceneId ?? "cove-main";
  stage.setAbState({
    active: true,
    revA,
    revB,
    showing: "A",
    seed,
    sceneId,
  });
  setActiveTab("game");
  updateStatusChrome();
  await mountPreviewRevision({ revision: revA, seed, sceneId, captureFreeze: true });
  showToast(`单舞台 A/B 对比中：v${revA} ↔ v${revB}（同 seed=${seed}）`);
}

async function switchAbSide(side: "A" | "B"): Promise<void> {
  const ab = stage.getAbState();
  if (!ab || !ab.active || ab.showing === side) return;
  const targetRev = side === "A" ? ab.revA : ab.revB;
  stage.setAbState({ ...ab, showing: side });
  updateStatusChrome();
  await mountPreviewRevision({
    revision: targetRev,
    seed: ab.seed,
    sceneId: ab.sceneId,
    captureFreeze: true,
  });
}

async function exitAbCompare(): Promise<void> {
  const snap = state.snapshot;
  const ab = stage.getAbState();
  stage.setAbState(null);
  updateStatusChrome();
  if (snap && snap.pointers.previewRev !== null && ab) {
    await mountPreviewRevision({
      revision: snap.pointers.previewRev,
      seed: ab.seed,
      sceneId: ab.sceneId,
      captureFreeze: true,
    });
  }
}

async function handleImportAsset(slotId: string): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.pointers.previewRev === null || state.isBusyTurn) return;

  const picked = await desktop.pickLocalImage();
  if (picked.canceled) return;

  try {
    state.isBusyTurn = true;
    state.activeTurnPhase = `校验并采纳 ${slotId}`;
    updateStatusChrome();

    const res = await desktop.importAndAdoptLocalAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      slotId,
      sourceFilePath: picked.path,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
    });

    await refreshSnapshot();
    state.isBusyTurn = false;
    state.activeTurnPhase = null;

    if (res.committed && res.revision) {
      await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      showToast(`已采纳本地图片并生成已验证版本 v${res.revision.revision}`);
    } else {
      showToast(`导图采纳未通过：${res.errorMessage ?? "校验失败"}`, 4200);
    }

    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
  } catch (err) {
    state.isBusyTurn = false;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`导图失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function handleExportZip(): Promise<void> {
  const snap = state.snapshot;
  const fixedRev = stage.getCurrentPreview()?.revision ?? snap?.pointers.previewRev ?? null;
  if (!snap || fixedRev === null) return;
  // Capture projectId, sessionId, and revision BEFORE opening native dialog!
  const fixedProjectId = snap.project.projectId;
  const fixedSessionId = snap.projectSessionId;
  const slug = snap.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "sunlit-cove";
  const picked = await desktop.pickExportZipPath(`${slug}-v${fixedRev}-itch.zip`);
  if (picked.canceled) return;

  try {
    const res = await desktop.exportRevisionZip({
      projectId: fixedProjectId,
      projectSessionId: fixedSessionId,
      revision: fixedRev,
      outZipPath: picked.path,
    });
    addNote(
      "agent",
      `已导出 itch.io HTML5 ZIP（v${fixedRev}，${res.fileCount} 个文件，${Math.round(res.zipBytes / 1024)} KB），并通过相对路径与离线完整性校验。`,
      res.outZipPath,
    );
    showToast(`导出成功并通过 itch.io 校验（${res.fileCount} 个文件）`, 3600);
  } catch (err) {
    showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

function setPickMode(active: boolean): void {
  state.pickMode = active;
  dom.pickOverlay.classList.toggle("active", active);
  dom.btnPickMode.classList.toggle("active", active);
  if (!active) {
    dom.pickReticle.classList.remove("visible");
  }
}

function renderSelectedObjectUi(obj: ProjectedStageObject | null): void {
  state.selectedObject = obj;
  if (!obj) {
    dom.pickReticle.classList.remove("visible");
    dom.selectionChip.classList.remove("visible");
    dom.composerSelectionChip.classList.remove("open");
    return;
  }

  const b = obj.screenBounds;
  if (b && b.w > 0 && b.h > 0) {
    dom.pickReticle.style.left = `${(b.x * 100).toFixed(2)}%`;
    dom.pickReticle.style.top = `${(b.y * 100).toFixed(2)}%`;
    dom.pickReticle.style.width = `${(b.w * 100).toFixed(2)}%`;
    dom.pickReticle.style.height = `${(b.h * 100).toFixed(2)}%`;
    dom.pickReticle.classList.add("visible");
  } else {
    dom.pickReticle.classList.remove("visible");
  }

  dom.selectionChipText.textContent = `已选中：${obj.label} (${obj.objectId})`;
  dom.selectionChip.classList.add("visible");

  dom.composerSelectionLabel.textContent = `舞台选中：${obj.label}`;
  dom.composerSelectionChip.classList.add("open");
}

function clearSelectionUi(): void {
  setPickMode(false);
  renderSelectedObjectUi(null);
  if (stage.getBridgeMode() === "connected") {
    void stage.bridge.select(null);
  }
}

async function handlePickAtNormalized(normX: number, normY: number): Promise<ProjectedStageObject | null> {
  if (stage.getBridgeMode() !== "connected") return null;
  const hit = await stage.bridge.pick(normX, normY);
  renderSelectedObjectUi(hit);
  if (hit) {
    setPickMode(false);
  } else {
    showToast("该位置未命中可交互游戏对象，请点击帆船、灯塔、光圈或岛屿");
  }
  return hit;
}

function parseZeroKeyLocalFeelIntent(text: string): {
  patch: Record<string, number | boolean>;
  explanation: string;
} | null {
  const patch: Record<string, number | boolean> = {};
  const notes: string[] = [];
  const curTurn = Number(getEffectiveValue("turnRate", 3.1));
  const curBoost = Number(getEffectiveValue("boostMultiplier", 1.65));
  const curSpeed = Number(getEffectiveValue("cruiseSpeed", 230));

  if (/转向.*(快|灵|轻|敏)|turn.*fast|snappier/i.test(text)) {
    const v = Math.min(4.8, Number((curTurn + 0.5).toFixed(1)));
    patch.turnRate = v;
    notes.push(`舵向灵敏度 → ${v} rad/s`);
  } else if (/转向.*(慢|稳|重)|turn.*slow/i.test(text)) {
    const v = Math.max(1.8, Number((curTurn - 0.5).toFixed(1)));
    patch.turnRate = v;
    notes.push(`舵向灵敏度 → ${v} rad/s`);
  }

  if (/冲刺.*(快|强|猛|高)|boost.*(fast|strong|more)/i.test(text)) {
    const v = Math.min(2.2, Number((curBoost + 0.2).toFixed(2)));
    patch.boostMultiplier = v;
    notes.push(`冲刺倍率 → ${v}x`);
  } else if (/冲刺.*(慢|弱|低)|boost.*(slow|less)/i.test(text)) {
    const v = Math.max(1.25, Number((curBoost - 0.2).toFixed(2)));
    patch.boostMultiplier = v;
    notes.push(`冲刺倍率 → ${v}x`);
  }

  if (/船速.*(快|提)|巡航.*(快|高)|faster/i.test(text)) {
    const v = Math.min(340, Math.round((curSpeed + 30) / 10) * 10);
    patch.cruiseSpeed = v;
    notes.push(`巡航船速 → ${v} px/s`);
  } else if (/船速.*(慢|降)|slower/i.test(text)) {
    const v = Math.max(150, Math.round((curSpeed - 30) / 10) * 10);
    patch.cruiseSpeed = v;
    notes.push(`巡航船速 → ${v} px/s`);
  }

  if (/减弱.*(晃|震|闪)|reduced\s*motion/i.test(text)) {
    patch.reducedMotion = true;
    notes.push("减弱镜头震动 → 开启");
  }

  if (Object.keys(patch).length === 0) return null;
  return { patch, explanation: notes.join("，") };
}

async function handleComposerSubmit(): Promise<void> {
  const raw = dom.composerInput.value.trim();
  if (!raw) return;
  dom.composerInput.value = "";
  const ctxPrefix = state.selectedObject ? `[${state.selectedObject.label}] ` : "";
  addNote("user", `${ctxPrefix}${raw}`);

  if (!state.snapshot) {
    addNote("agent", "请先点击「立即开玩（免 Key）」或打开一个本地项目。");
    return;
  }

  const intent = parseZeroKeyLocalFeelIntent(raw);
  if (intent) {
    for (const [k, v] of Object.entries(intent.patch)) {
      await handleLiveParamChange(k, v);
    }
    addNote(
      "agent",
      `已在本地免 Key 模式下即时热调：${intent.explanation}。`,
      "现在即可直接试玩手感，满意后点击「保存为已验证版本」锁定不可变快照。",
    );
    return;
  }

  addNote(
    "agent",
    "当前处于 M1 免 Key 本地模式：你可以直接通过「转向轻一点 / 冲刺更快 / 船速快一点」快捷调参、拖动滑条热调，或在 Assets 标签页导入本地贴图。",
    "自然语言自由改代码与多轮 BYOK 大模型创作将在 M2 接入。",
  );
}

function wireEvents(): void {
  dom.btnThemeToggle.addEventListener("click", () => {
    void applyTheme(state.theme === "dark" ? "light" : "dark");
  });

  dom.btnWelcomeStart.addEventListener("click", () => void startZeroKeyQuickStart());
  dom.btnRailNew.addEventListener("click", () => void startZeroKeyQuickStart());

  const openPickerFlow = async () => {
    const picked = await desktop.pickProjectDirectory();
    if (!picked.canceled) {
      await openProjectByPath(picked.path);
    }
  };
  dom.btnWelcomeOpen.addEventListener("click", () => void openPickerFlow());
  dom.btnRailOpen.addEventListener("click", () => void openPickerFlow());
  dom.btnOpenProjectTop.addEventListener("click", () => void openPickerFlow());

  dom.verBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    dom.bridgePopover.classList.remove("open");
    renderVersionPopover();
    dom.verPopover.classList.toggle("open");
  });
  dom.historyShortcut.addEventListener("click", (e) => {
    e.stopPropagation();
    dom.bridgePopover.classList.remove("open");
    renderVersionPopover();
    dom.verPopover.classList.toggle("open");
  });
  dom.bridgeIcon.addEventListener("click", (e) => {
    e.stopPropagation();
    dom.verPopover.classList.remove("open");
    dom.bridgePopover.classList.toggle("open");
  });
  document.addEventListener("click", (e) => {
    const target = e.target as Node | null;
    if (target && !dom.verPopover.contains(target) && target !== dom.verBtn) {
      dom.verPopover.classList.remove("open");
    }
    if (target && !dom.bridgePopover.contains(target) && target !== dom.bridgeIcon) {
      dom.bridgePopover.classList.remove("open");
    }
  });

  for (const tabBtn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
    tabBtn.addEventListener("click", () => {
      const tab = tabBtn.dataset.tab as WorkbenchTab | undefined;
      if (tab) setActiveTab(tab);
    });
  }

  dom.quickTurnRate.addEventListener("input", () => {
    void handleLiveParamChange("turnRate", Number(dom.quickTurnRate.value));
  });
  dom.quickBoost.addEventListener("input", () => {
    void handleLiveParamChange("boostMultiplier", Number(dom.quickBoost.value));
  });
  dom.btnQuickReset.addEventListener("click", () => void handleResetDraft());
  dom.btnFullReset.addEventListener("click", () => void handleResetDraft());
  dom.btnQuickSave.addEventListener("click", () => void handleSaveTuning());
  dom.btnFullSave.addEventListener("click", () => void handleSaveTuning());

  const restartStage = async () => {
    const cur = stage.getCurrentPreview();
    if (!cur) return;
    if (stage.getBridgeMode() === "connected") {
      const ok = await stage.bridge.restart(cur.seed, true);
      if (ok) return;
    }
    await mountPreviewRevision({
      ...(cur.revision !== null ? { revision: cur.revision } : {}),
      seed: cur.seed,
      sceneId: cur.sceneId,
      captureFreeze: true,
    });
  };
  dom.btnTopRestart.addEventListener("click", () => void restartStage());
  dom.btnStageRestart.addEventListener("click", () => void restartStage());

  dom.btnAspectToggle.addEventListener("click", () => {
    state.mobileAspect = !state.mobileAspect;
    dom.stageFrameBox.classList.toggle("mobile-aspect", state.mobileAspect);
    dom.btnAspectToggle.classList.toggle("active", state.mobileAspect);
  });

  dom.btnPickMode.addEventListener("click", () => {
    setPickMode(!state.pickMode);
  });

  dom.pickOverlay.addEventListener("click", (ev) => {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    const mapped = clientPointToNormalizedStageCoords(rect, ev.clientX, ev.clientY);
    if (!mapped.inside) return;
    void handlePickAtNormalized(mapped.normX, mapped.normY);
  });

  dom.btnSelClear.addEventListener("click", () => clearSelectionUi());
  dom.btnClearComposerSelection.addEventListener("click", () => clearSelectionUi());
  dom.btnSelTune.addEventListener("click", () => setActiveTab("tuning"));
  dom.btnSelAsset.addEventListener("click", () => setActiveTab("assets"));

  dom.btnAbToggle.addEventListener("click", () => {
    const ab = stage.getAbState();
    if (ab?.active) {
      void exitAbCompare();
      return;
    }
    const snap = state.snapshot;
    if (!snap || snap.revisions.length < 2) return;
    const sorted = [...snap.revisions].sort((a, b) => a.revision - b.revision);
    const revB = sorted[sorted.length - 1]!.revision;
    const revA = sorted[sorted.length - 2]!.revision;
    void startAbCompare(revA, revB);
  });
  dom.btnAbA.addEventListener("click", () => void switchAbSide("A"));
  dom.btnAbB.addEventListener("click", () => void switchAbSide("B"));
  dom.btnAbClose.addEventListener("click", () => void exitAbCompare());

  dom.btnExportZip.addEventListener("click", () => void handleExportZip());

  dom.btnCancelTurn.addEventListener("click", () => {
    void desktop.cancelActiveTurn().then((res) => {
      if (res.cancelled) showToast("已请求取消当前验证任务");
    });
  });

  // Strict IME composition hygiene for Chinese / Japanese / Korean input methods
  dom.composerInput.addEventListener("compositionstart", () => {
    state.imeComposing = true;
  });
  dom.composerInput.addEventListener("compositionend", () => {
    state.imeComposing = false;
  });
  dom.composerInput.addEventListener("keydown", (ev) => {
    if (
      shouldSubmitComposerKeydown({
        key: ev.key,
        shiftKey: ev.shiftKey,
        isComposing: ev.isComposing,
        keyCode: ev.keyCode,
        imeComposingState: state.imeComposing,
      })
    ) {
      ev.preventDefault();
      void handleComposerSubmit();
    }
  });
  dom.btnComposerSend.addEventListener("click", () => void handleComposerSubmit());

  // Bridge projection updates keep selection reticle live as the sailboat moves!
  stage.bridge.onProjection((proj) => {
    if (state.selectedObject && proj.selectedObjectId === state.selectedObject.objectId) {
      const updated = proj.objects.find((o) => o.objectId === state.selectedObject?.objectId);
      if (updated) {
        renderSelectedObjectUi(updated);
      }
    }
  });
  stage.bridge.onModeChange((_mode: BridgeMode) => {
    updateStatusChrome();
  });

  // Subscribe to real-time UtilityProcess studio events
  desktop.onStudioEvent((seqEv) => {
    const type = String(seqEv.event.type ?? "");
    const phaseMap: Record<string, string> = {
      turn_started: "准备回合",
      build_started: "构建产物",
      playtest_started: "双视口试玩验收",
      turn_committed: "提交不可变快照",
      turn_sync_pending: "同步工作区",
    };
    if (type in phaseMap) {
      state.activeTurnPhase = phaseMap[type]!;
      updateStatusChrome();
    }
  });
}

function exposeTestHook(): void {
  window.__PM_WORKBENCH_TEST__ = {
    getState: () => ({
      theme: state.theme,
      platform: dom.appWindow.getAttribute("data-platform"),
      activeTab: state.activeTab,
      iframeCount: document.querySelectorAll("iframe").length,
      bridgeMode: stage.getBridgeMode(),
      currentPreview: stage.getCurrentPreview(),
      abState: stage.getAbState(),
      selectedObject: state.selectedObject,
      dirtyKeys: [...state.dirtyKeys],
    }),
    setTheme: (theme: WorkbenchTheme) => applyTheme(theme),
    mountPreview: async (preview: PreviewSessionInfo, enableBridge = true) => {
      dom.welcomeOverlay.classList.add("hidden");
      return stage.mount(dom.stageFrame, {
        preview,
        enableBridge,
        captureFreezeFrame: false,
      });
    },
    tuneLive: (patch: Record<string, number | boolean>) => stage.bridge.tune(patch),
    pickAtNormalized: (nx: number, ny: number) => handlePickAtNormalized(nx, ny),
    getLastProjection: () => stage.getLastProjection(),
    swapAb: async (preview: PreviewSessionInfo) => {
      dom.welcomeOverlay.classList.add("hidden");
      return stage.mount(dom.stageFrame, {
        preview,
        enableBridge: true,
        captureFreezeFrame: true,
        onFreezeFrame: setFreezeFrame,
        captureRect: captureStageFreezeUrl,
      });
    },
  };
}

async function init(): Promise<void> {
  wireEvents();
  exposeTestHook();

  const savedTheme = (() => {
    try {
      return window.localStorage.getItem("pressmake.theme") === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  })();
  await applyTheme(savedTheme);

  const info = await desktop.getDesktopInfo().catch(() => null);
  state.desktopInfo = info;
  if (info) {
    dom.appWindow.setAttribute("data-platform", info.platform);
    dom.bridgePopTitle.textContent = `本机算力 · ${info.platform} (${info.arch})`;
    dom.bridgePopBody.textContent = `Electron ${info.electronVersion} · Node ${info.nodeVersion} · 零云端算力，游戏舞台运行在跨源离线沙箱（外联/SW/WebRTC 全阻断）。`;
  }

  await refreshManagedProjects();
  const existing = await refreshSnapshot();
  if (existing) {
    syncDraftFromSnapshot();
    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    await mountPreviewRevision({ captureFreeze: false });
  } else {
    renderStream();
    updateStatusChrome();
  }
}

void init();
