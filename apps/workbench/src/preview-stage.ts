import type { WorkbenchAppContext } from "./app-context.js";
import {
  clientPointToNormalizedStageCoords,
  computeStageProfilerSample,
  type BridgeMode,
} from "./bridge-client.js";
import { getSelectedObjectAssetSlot, getSelectedObjectTuningKeys } from "./creator-flow.js";
import { el } from "./dom.js";
import { SingleStageController } from "./stage-controller.js";
import { StageClipRecorder } from "./stage-recorder.js";
import { isPortraitSkeleton } from "./template-catalog.js";
import { buildRuntimeConsoleRepairPrompt } from "./turn-diagnosis.js";
import type {
  DraftPreviewRequest,
  PreviewSessionInfo,
  ProjectedStageObject,
  StageProfilerHealth,
  StageProfilerSample,
  StageViewportPreset,
  StudioProjectSnapshot,
} from "./types.js";

export const STAGE_VIEWPORT_PRESETS = [
  { id: "desktop-16x9", label: "16:9 桌面" },
  { id: "mobile-9x16", label: "9:16 竖屏手机" },
  { id: "mobile-landscape", label: "16:9 横屏手机 (667×375)" },
  { id: "square-1x1", label: "1:1 方形" },
] as const;

export function isStageViewportPreset(value: string): value is StageViewportPreset {
  return (
    value === "desktop-16x9" ||
    value === "mobile-9x16" ||
    value === "mobile-landscape" ||
    value === "square-1x1"
  );
}

export function formatQrSvgDataUrl(qrSvg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`;
}

interface DeferredAbCommit {
  reqSeq: number;
  revA: number;
  revB: number;
  side: "A" | "B";
  seed: number;
  sceneId: string;
  displayedConfigValues: Record<string, number | boolean>;
}

interface PreviewMountOptions {
  projectSessionId?: string;
  revision?: number;
  seed?: number;
  sceneId?: string;
  captureFreeze?: boolean;
  preview?: PreviewSessionInfo;
  abCommit?: DeferredAbCommit;
}

interface DeferredMountRequest extends PreviewMountOptions {
  requestSeq: number;
  projectSessionId: string;
}

interface ActiveStageRecording {
  recorder: StageClipRecorder;
  projectId: string;
  projectSessionId: string;
  projectName: string;
  started: boolean;
  finalizing: Promise<void> | null;
}

type PreviewStageContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "stream" | "tuning" | "turns"
>;

export function createPreviewStage(context: PreviewStageContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    shell: shellState,
    project: projectState,
    stage: stageState,
    tuning: tuningState,
  } = state;

  const localState = {
    pickMode: false,
    consoleOpen: false,
    consoleFilter: "all" as "all" | "error" | "warn" | "log",
    mountRequestSeq: 0,
    pendingMount: null as DeferredMountRequest | null,
    draftRequest: null as DeferredMountRequest | null,
    abRequestSeq: 0,
    diagnosticsOpen: false,
    stageRecordingSec: 0,
    viewportPreset: "desktop-16x9" as StageViewportPreset,
    profilerSample: null as StageProfilerSample | null,
    profilerProjectSessionId: null as string | null,
  };

  function renderRecordingControl(currentPreview: PreviewSessionInfo | null): void {
    const recordingActive = Boolean(stageRecording?.started && !stageRecording.finalizing);
    const recordParent = stageRecording
      ? (stageState.stageFullscreen ? dom.btnExitFullscreen.parentElement! : dom.btnStageMore.parentElement!)
      : dom.stageMorePopover;
    if (dom.btnRecordClip.parentElement !== recordParent) {
      const before = recordParent === dom.stageMorePopover ? dom.btnConsoleToggle
        : stageState.stageFullscreen ? dom.btnExitFullscreen : dom.btnStageMore;
      recordParent.insertBefore(dom.btnRecordClip, before);
    }
    dom.btnRecordClip.disabled = projectState.projectSwitching || (stageRecording
      ? !recordingActive : !currentPreview);
    dom.btnRecordClip.classList.toggle("is-recording", recordingActive);
    dom.btnRecordClip.classList.toggle("fullscreen-record", Boolean(stageRecording && stageState.stageFullscreen));
    dom.btnRecordClip.textContent = recordingActive
      ? `停止录制 · ${formatRecordingTimer(localState.stageRecordingSec)}`
      : stageRecording?.finalizing ? "正在保存录屏…" : stageRecording ? "正在启动录屏…" : "录制";
  }

  function resumeDeferredMount(): void {
    if (localState.pendingMount) {
      const deferred = localState.pendingMount;
      window.requestAnimationFrame(() => {
        if (localState.pendingMount !== deferred || !hasUsableStageBox()) return;
        localState.pendingMount = null;
        void mountPreviewRequest(deferred).catch((err) => {
          if (isCurrentMount(deferred) && !/superseded/i.test(String(err))) {
            shell.showToast(`预览启动失败：${err instanceof Error ? err.message : String(err)}`, 3600);
          }
        });
      });
    }
  }

  function deferMountForInactiveTab(): void {
    if (mountingStage) {
      const { request, controller } = mountingStage;
      if (isCurrentMount(request)) localState.pendingMount = request;
      controller.abort();
    }
  }

  let stageRecording: ActiveStageRecording | null = null;

  let mountingStage: { request: DeferredMountRequest; controller: AbortController } | null = null;

  function hasUsableStageBox(): boolean {
    if (shellState.activeTab !== "game") return false;
    const rect = dom.stageFrameBox.getBoundingClientRect();
    return rect.width >= 16 && rect.height >= 16 && getComputedStyle(dom.stageFrameBox).visibility === "visible";
  }

  function applyStageViewportPreset(preset: StageViewportPreset): void {
    const portrait = preset === "mobile-9x16";
    localState.viewportPreset = preset;
    stageState.mobileAspect = portrait;
    dom.stageFrameBox.dataset.stagePreset = preset;
    dom.stageFrameBox.classList.toggle("mobile-aspect", portrait);
    dom.btnAspectToggle.classList.toggle("active", portrait);
    dom.diagStagePresetSelect.value = preset;
  }

  function applyStageAspectForSkeleton(skeletonId?: string): void {
    const portrait = isPortraitSkeleton(projectState.engineCatalog, skeletonId);
    applyStageViewportPreset(portrait ? "mobile-9x16" : "desktop-16x9");
  }

  function renderStageConsoleDrawer(): void {
    const entries = stage.getConsoleEntries();
    const errCount = entries.filter((e) => e.level === "error").length;
    const warnCount = entries.filter((e) => e.level === "warn").length;

    dom.btnConsoleToggle.classList.toggle("active", localState.consoleOpen);
    dom.consoleErrBadge.textContent = String(errCount);
    dom.consoleErrBadge.classList.toggle("hidden", errCount === 0);
    dom.consoleWarnBadge.textContent = String(warnCount);
    dom.consoleWarnBadge.classList.toggle("hidden", warnCount === 0);
    dom.stageMoreErrBadge.textContent = String(errCount);
    dom.stageMoreErrBadge.classList.toggle("hidden", errCount === 0);
    dom.stageMoreWarnBadge.textContent = String(warnCount);
    dom.stageMoreWarnBadge.classList.toggle("hidden", warnCount === 0);
    const counts = [errCount ? `${errCount} 条运行错误` : "", warnCount ? `${warnCount} 条警告` : ""].filter(Boolean);
    dom.btnStageMore.setAttribute("aria-label", ["更多舞台工具", ...counts].join("，"));
    dom.stageConsoleDrawer.classList.toggle("hidden", !localState.consoleOpen);

    for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
      pill.classList.toggle("active", pill.dataset.consoleFilter === localState.consoleFilter);
    }

    const canFix = Boolean(
      (errCount > 0 || warnCount > 0) &&
        projectState.snapshot &&
        !shell.isAnyWriteRunning() &&
        !stage.getAbState()?.active,
    );
    dom.btnConsoleSendAi.disabled = !canFix;

    if (!localState.consoleOpen) return;

    const filtered = entries.filter((e) => {
      if (localState.consoleFilter === "all") return true;
      if (localState.consoleFilter === "log") return e.level === "log" || e.level === "info";
      return e.level === localState.consoleFilter;
    });

    dom.stageConsoleList.innerHTML = "";
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "console-empty";
      empty.textContent =
        entries.length === 0 ? "当前预览无运行期日志或报错。" : "当前筛选条件下暂无日志。";
      dom.stageConsoleList.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const row = document.createElement("div");
      row.className = `console-entry level-${item.level}`;

      const top = document.createElement("div");
      top.className = "console-entry-top";

      const timeEl = document.createElement("span");
      timeEl.className = "console-time";
      const parsed = new Date(item.timestamp);
      timeEl.textContent = Number.isNaN(parsed.getTime())
        ? ""
        : parsed.toTimeString().slice(0, 8);

      const lvlEl = document.createElement("span");
      lvlEl.className = "console-level-tag";
      lvlEl.textContent =
        item.level === "error"
          ? "ERR"
          : item.level === "warn"
            ? "WARN"
            : item.level === "info"
              ? "INFO"
              : "LOG";

      const msgEl = document.createElement("span");
      msgEl.className = "console-entry-msg";
      msgEl.textContent = item.message;

      top.append(timeEl, lvlEl, msgEl);

      if (item.filename) {
        const locEl = document.createElement("span");
        locEl.className = "console-entry-loc";
        const shortFile = item.filename.split("/").pop() ?? item.filename;
        locEl.textContent = `${shortFile}${item.lineno !== undefined ? `:${item.lineno}` : ""}${item.colno !== undefined ? `:${item.colno}` : ""}`;
        top.appendChild(locEl);
      }

      row.appendChild(top);

      if (item.stack) {
        const pre = document.createElement("pre");
        pre.className = "console-entry-stack";
        pre.textContent = item.stack;
        row.appendChild(pre);
      }

      dom.stageConsoleList.appendChild(row);
    }
    dom.stageConsoleList.scrollTop = dom.stageConsoleList.scrollHeight;
  }

  async function handleSendConsoleErrorsToAi(): Promise<void> {
    const prompt = buildRuntimeConsoleRepairPrompt(stage.getConsoleEntries());
    if (!prompt) {
      shell.showToast("当前没有可发送给 AI 的报错或警告");
      return;
    }
    if (!context.settings.isAiReady()) {
      shell.showToast("请先连接 AI 引擎再发送运行期报错修复");
      void context.settings.openAiSettingsModal();
      return;
    }
    const errCount = stage.getConsoleEntries().filter((e) => e.level === "error").length;
    context.turns.setComposerMode("execute");
    context.stream.addNote("user", `修复运行期控制台报错（${errCount > 0 ? `${errCount} 条错误` : "运行期警告"}）`);
    await context.turns.runAiAgentTurn(prompt);
  }

  function setStageMoreOpen(open: boolean): void {
    if (open) {
      const anchor = dom.btnStageMore.getBoundingClientRect();
      dom.stageMorePopover.style.top = `${anchor.bottom + 7}px`;
      dom.stageMorePopover.style.right = `${Math.max(12, window.innerWidth - anchor.right)}px`;
      dom.stageMorePopover.showPopover();
    } else if (dom.stageMorePopover.matches(":popover-open")) {
      dom.stageMorePopover.hidePopover();
    }
    dom.stageMorePopover.classList.toggle("open", open);
    dom.btnStageMore.setAttribute("aria-expanded", String(open));
  }

  function setStageFullscreen(enabled: boolean): void {
    if (enabled && !stage.getCurrentPreview()) return;
    if (stageState.stageFullscreen === enabled) return;
    stageState.stageFullscreen = enabled;
    dom.appWindow.classList.toggle("stage-fullscreen", enabled);
    dom.btnExitFullscreen.classList.toggle("hidden", !enabled);
    dom.btnStageFullscreen.classList.toggle("active", enabled);
    setStageMoreOpen(false);
    shell.updateStatusChrome();
    if (enabled) {
      const reqFs = dom.appWindow.requestFullscreen?.bind(dom.appWindow);
      if (reqFs) {
        void Promise.resolve(reqFs()).catch(() => {});
      }
    } else if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
  }

  function renderLanPreviewModal(): void {
    const info = stageState.lanPreview;
    if (!info || !info.active) {
      dom.lanQrCard.classList.add("hidden");
      dom.lanUrlControls.classList.add("hidden");
      dom.lanQrImg.removeAttribute("src");
      return;
    }
    const revTxt = info.revision !== null ? `v${info.revision}` : "草稿";
    const expLabel = info.expiresAt
      ? ` · ${new Date(info.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 自动过期`
      : "";
    dom.lanMetaLabel.textContent = `当前共享：${revTxt} · seed=${info.seed} · 场景 ${info.sceneId}${expLabel}`;
    dom.lanStatusText.textContent = "已启用一次性会话令牌，同一局域网下的手机或平板扫码即可只读试玩（30 分钟后自动停服）";
    dom.lanQrImg.src = formatQrSvgDataUrl(info.qrSvg);
    dom.lanQrCard.classList.remove("hidden");
    dom.lanUrlControls.classList.remove("hidden");

    const urls = info.allUrls.length > 0 ? info.allUrls : [info.url];
    dom.lanUrlSelect.innerHTML = "";
    for (const u of urls) {
      const opt = document.createElement("option");
      opt.value = u;
      opt.textContent = u === info.url ? `${u}（主推荐）` : u;
      dom.lanUrlSelect.appendChild(opt);
    }
    dom.lanUrlSelect.value = info.url;
    dom.lanUrlSelectWrap.classList.toggle("hidden", urls.length <= 1);
    dom.lanUrlInput.value = info.url;
    dom.lanAltIpHint.classList.add("hidden");
    dom.lanAltIpHint.textContent = "";
  }

  async function openLanPreviewModal(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    if (typeof desktop.startLanPreview !== "function") {
      shell.showToast("当前宿主暂不支持局域网扫码试玩");
      return;
    }
    dom.lanPreviewModal.classList.add("open");
    dom.lanPreviewModal.setAttribute("aria-hidden", "false");
    dom.lanStatusText.textContent = "正在启动局域网预览服务并生成二维码…";
    dom.lanQrCard.classList.add("hidden");
    dom.lanUrlControls.classList.add("hidden");

    try {
      const cur = stage.getCurrentPreview();
      const rev = cur?.revision ?? snap.pointers.previewRev ?? undefined;
      const info = await desktop.startLanPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(rev !== undefined ? { revision: rev } : {}),
        ...(cur ? { seed: cur.seed, sceneId: cur.sceneId } : {}),
      });
      stageState.lanPreview = info;
      renderLanPreviewModal();
      shell.updateStatusChrome();
    } catch (err) {
      stageState.lanPreview = null;
      dom.lanStatusText.textContent = `启动局域网预览失败：${err instanceof Error ? err.message : String(err)}`;
      shell.updateStatusChrome();
    }
  }

  function closeLanPreviewModal(): void {
    dom.lanPreviewModal.classList.remove("open");
    dom.lanPreviewModal.setAttribute("aria-hidden", "true");
  }

  async function stopLanPreviewSession(): Promise<void> {
    try {
      if (typeof desktop.stopLanPreview === "function") {
        await desktop.stopLanPreview();
      }
      stageState.lanPreview = null;
      closeLanPreviewModal();
      shell.updateStatusChrome();
      shell.showToast("已停止局域网扫码共享");
    } catch (err) {
      shell.showToast(`停止局域网共享失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function applyProfilerHealthClass(target: HTMLElement, health: StageProfilerHealth): void {
    target.classList.toggle("good", health === "good");
    target.classList.toggle("warn", health === "warn");
    target.classList.toggle("bad", health === "bad");
  }

  function formatProfilerFps(fps: number): string {
    const rounded = Math.round(fps * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  function renderProfilerReadouts(sample: StageProfilerSample | null): void {
    const health: StageProfilerHealth = sample?.health ?? "unknown";
    const estimated = sample?.source === "estimated";
    dom.diagFps.textContent = sample && sample.fps !== null
      ? `${formatProfilerFps(sample.fps)} ${estimated ? "tick/s" : "FPS"}`
      : "--";
    dom.diagFps.title =
      sample?.source === "estimated"
        ? "每秒模拟 Tick（估算）"
        : sample?.source === "perf"
          ? "游戏报告的渲染帧率"
          : "暂无渲染或模拟速率数据";
    dom.diagFrametime.textContent =
      sample && sample.frameTimeMs !== null
        ? `${sample.frameTimeMs.toFixed(1)} ${estimated ? "ms/tick" : "ms"}`
        : "--";
    dom.diagFrametime.title = estimated ? "每个模拟 Tick 的估算耗时" : "每帧渲染耗时";
    dom.diagMemory.textContent =
      sample !== null && sample.heapUsedMb !== null ? `${sample.heapUsedMb.toFixed(1)} MB` : "--";
    applyProfilerHealthClass(dom.diagFps, health);
    applyProfilerHealthClass(dom.diagFrametime, health);
  }

  function resetStageProfiler(): void {
    localState.profilerSample = null;
    renderProfilerReadouts(null);
  }

  function renderDiagnosticsDrawer(): void {
    const inAb = Boolean(stage.getAbState()?.active);
    renderDraftPreviewBar();
    const sessionId = projectState.snapshot?.projectSessionId ?? null;
    if (sessionId !== localState.profilerProjectSessionId) {
      localState.profilerProjectSessionId = sessionId;
      resetStageProfiler();
    }
    if (stageState.mobileAspect && localState.viewportPreset !== "mobile-9x16") {
      localState.viewportPreset = "mobile-9x16";
      dom.stageFrameBox.dataset.stagePreset = "mobile-9x16";
    } else if (!stageState.mobileAspect && localState.viewportPreset === "mobile-9x16") {
      localState.viewportPreset = "desktop-16x9";
      dom.stageFrameBox.dataset.stagePreset = "desktop-16x9";
    }
    dom.diagStagePresetSelect.value = localState.viewportPreset;
    dom.diagStagePresetSelect.disabled = inAb;
    dom.stageDiagDrawer.classList.toggle("hidden", !localState.diagnosticsOpen);
    dom.btnDiagnosticsToggle.classList.toggle("active", localState.diagnosticsOpen);
    if (!localState.diagnosticsOpen) return;
    const curPrev = stage.getCurrentPreview();
    const proj = curPrev ? stage.getLastProjection() : null;
    dom.diagRevision.textContent = curPrev ? (curPrev.isDraft || curPrev.revision === null ? "草稿" : `v${curPrev.revision}`) : "--";
    dom.diagPhase.textContent = proj?.phase ?? "--";
    dom.diagScene.textContent = proj?.sceneId ?? curPrev?.sceneId ?? "--";
    dom.diagTick.textContent = String(proj?.tick ?? 0);
    dom.diagSeed.textContent = String(proj?.seed ?? curPrev?.seed ?? "--");
    dom.diagScore.textContent = String(proj?.score ?? 0);
    dom.diagObjects.textContent = String(proj?.objects?.length ?? 0);
    dom.diagViewport.textContent = proj?.viewport
      ? `${proj.viewport.cssWidth}×${proj.viewport.cssHeight} @${proj.viewport.dpr}x`
      : "--";
    dom.diagBridge.textContent = stage.getBridgeMode();
    if (!curPrev || !proj) {
      resetStageProfiler();
    } else {
      if (!localState.profilerSample) {
        localState.profilerSample = computeStageProfilerSample(null, proj, performance.now());
      }
      renderProfilerReadouts(localState.profilerSample);
    }
  }

  async function captureStageFreezeUrl(): Promise<string | null> {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    const res = await desktop.captureStageFrame({
      rect: {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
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

  function isCurrentMount(request: DeferredMountRequest): boolean {
    return request.requestSeq === localState.mountRequestSeq &&
      request.projectSessionId === projectState.snapshot?.projectSessionId &&
      (!request.abCommit || request.abCommit.reqSeq === localState.abRequestSeq);
  }

  async function mountPreviewRevision(opts: PreviewMountOptions = {}): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    if (!snap) return null;
    if (opts.projectSessionId && opts.projectSessionId !== snap.projectSessionId) {
      return null;
    }
    if (opts.abCommit && opts.abCommit.reqSeq !== localState.abRequestSeq) {
      return null;
    }
    localState.pendingMount = null;
    return mountPreviewRequest({
      ...opts,
      requestSeq: ++localState.mountRequestSeq,
      projectSessionId: snap.projectSessionId,
    });
  }

  function renderDraftPreviewBar(): void {
    const sessionId = projectState.snapshot?.projectSessionId;
    const pending = Boolean(localState.draftRequest && isCurrentMount(localState.draftRequest));
    const mounted = stage.getCurrentPreview();
    const showingDraft = Boolean(mounted?.isDraft && mounted.projectSessionId === sessionId);
    dom.draftPreviewBar.classList.toggle("hidden", !pending && !showingDraft);
    dom.draftPreviewStatus.textContent = pending ? "正在构建草稿…" : "草稿预览 · 未保存";
    dom.btnStopDraftPreview.textContent = pending ? "取消构建" : "退出预览";
  }

  async function startDraftPreview(edits: NonNullable<DraftPreviewRequest["edits"]>): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.startDraftPreview || !desktop.stopDraftPreview) return;
    const request: DeferredMountRequest = {
      requestSeq: ++localState.mountRequestSeq,
      projectSessionId: snap.projectSessionId,
      captureFreeze: Boolean(stage.getCurrentPreview()),
    };
    localState.draftRequest = request;
    localState.pendingMount = null;
    renderDraftPreviewBar();
    try {
      const info = await desktop.startDraftPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        expectedBaseRevision: snap.pointers.previewRev ?? 0,
        expectedBaseCasVersion: snap.pointers.casVersion,
        edits,
        tuningPatch: context.tuning.getDirtyPatch(),
      });
      if (info.superseded || !isCurrentMount(request)) return;
      request.preview = { ...info, revision: info.baseRevision, isPrebuiltSample: false };
      shell.setActiveTab("game");
      await mountPreviewRequest(request);
    } catch (err) {
      if (isCurrentMount(request) && !/superseded/i.test(String(err))) {
        shell.showToast(`草稿预览失败：${err instanceof Error ? err.message : String(err)}`, 3600);
      }
    } finally {
      if (localState.draftRequest === request) localState.draftRequest = null;
      renderDraftPreviewBar();
    }
  }

  async function stopDraftPreview(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.stopDraftPreview) return;
    const restorePreview = Boolean(
      stage.getCurrentPreview()?.isDraft || localState.draftRequest?.preview || localState.pendingMount?.preview?.isDraft,
    );
    const requestSequence = ++localState.mountRequestSeq;
    localState.draftRequest = null;
    localState.pendingMount = null;
    mountingStage?.controller.abort();
    renderDraftPreviewBar();
    try {
      const stopped = await desktop.stopDraftPreview({ projectId: snap.project.projectId, projectSessionId: snap.projectSessionId });
      if ((restorePreview || stopped.stoppedActiveDraft) &&
          requestSequence === localState.mountRequestSeq && shell.isCurrentWorkspaceRevision(snap)) {
        if (snap.pointers.previewRev === null && snap.project.skeletonId === "blank") {
          await stage.unmount(dom.stageFrame);
          context.projects.renderBlankStageBanner();
          shell.updateStatusChrome();
        } else {
          await mountPreviewRevision({ projectSessionId: snap.projectSessionId, captureFreeze: true });
        }
      }
    } catch (err) {
      if (requestSequence === localState.mountRequestSeq && shell.isCurrentWorkspaceRevision(snap)) {
        shell.showToast(`退出草稿预览失败：${err instanceof Error ? err.message : String(err)}`, 3600);
      }
    }
  }

  async function playLatestAiRevision(snap: StudioProjectSnapshot): Promise<void> {
    if (!shell.isCurrentWorkspaceRevision(snap) || snap.pointers.previewRev === null || shell.isAnyWriteRunning()) return;
    shell.setActiveTab("game");
    try {
      if (stage.getAbState()?.active) {
        await exitAbCompare();
      } else {
        await mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: snap.pointers.previewRev, captureFreeze: true });
      }
    } catch (err) {
      if (shell.isCurrentWorkspaceRevision(snap)) {
        shell.showToast(`试玩启动失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async function mountPreviewRequest(request: DeferredMountRequest): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    const canMount = () => {
      if (!isCurrentMount(request)) return false;
      if (hasUsableStageBox()) return true;
      localState.pendingMount = request;
      return false;
    };
    if (!snap || !canMount()) return null;

    const preview = request.preview ?? await desktop.startPreview({
      projectId: snap.project.projectId,
      projectSessionId: request.projectSessionId,
      ...(request.revision !== undefined ? { revision: request.revision } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.sceneId !== undefined ? { sceneId: request.sceneId } : {}),
    });
    request.preview = preview;
    if (preview.projectSessionId !== request.projectSessionId || !canMount()) return null;

    dom.welcomeOverlay.classList.add("hidden");
    dom.godotStageBanner.classList.add("hidden");
    if (preview.isDraft) dom.blankStageBanner.classList.add("hidden");
    clearSelectionUi();
    resetStageProfiler();

    const controller = new AbortController();
    mountingStage = { request, controller };
    const ab = request.abCommit;
    const viewingWorkspaceRevision = preview.revision === snap.pointers.previewRev;
    const tuningSpecs = viewingWorkspaceRevision ? snap.config?.specs : undefined;
    let mounted: Awaited<ReturnType<SingleStageController["mount"]>>;
    try {
      mounted = await stage.mount(dom.stageFrame, {
        preview,
        enableBridge: true,
        captureFreezeFrame: Boolean(request.captureFreeze),
        onFreezeFrame: setFreezeFrame,
        captureRect: captureStageFreezeUrl,
        canMount,
        signal: controller.signal,
        ...(tuningSpecs ? { tuningSpecs } : {}),
        ...(ab ? {
          abState: {
            active: true,
            revA: ab.revA,
            revB: ab.revB,
            showing: ab.side,
            seed: ab.seed,
            sceneId: ab.sceneId,
            displayedConfigValues: { ...ab.displayedConfigValues },
          },
        } : {}),
      });
    } finally {
      if (mountingStage?.controller === controller) mountingStage = null;
    }
    if (!mounted.mounted || !isCurrentMount(request)) return null;
    if (!ab && mounted.bridge.mode === "connected" && (viewingWorkspaceRevision || !stageState.aiPreviewPending)) {
      const dirty = context.tuning.getDirtyPatch();
      if (Object.keys(dirty).length > 0 && !stage.getAbState()?.active) {
        await stage.bridge.tune(dirty);
        if (!isCurrentMount(request)) return null;
      }
    }

    if (!ab && !preview.isDraft && stageState.aiPreviewPending && preview.revision === projectState.snapshot?.pointers.previewRev) {
      stageState.aiPreviewPending = false;
      context.stream.renderStream();
    }
    shell.updateStatusChrome();
    context.tuning.renderTuningPanel();
    context.revisions.renderVersionPopover();
    return preview;
  }

  async function mountAbSide(
    reqSeq: number,
    side: "A" | "B",
    revA: number,
    revB: number,
    seed: number,
    sceneId: string,
  ): Promise<boolean> {
    const snap = projectState.snapshot;
    if (!snap) return false;
    const targetRev = side === "A" ? revA : revB;

    try {
      const summary = await desktop.getRevisionSummary({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        revision: targetRev,
        includeFileDiff: false,
      });
      if (reqSeq !== localState.abRequestSeq || projectState.snapshot?.projectSessionId !== snap.projectSessionId) {
        return false;
      }

      const preview = await mountPreviewRevision({
        projectSessionId: snap.projectSessionId,
        revision: targetRev,
        seed,
        sceneId,
        captureFreeze: true,
        abCommit: {
          reqSeq,
          revA,
          revB,
          side,
          seed,
          sceneId,
          displayedConfigValues: { ...summary.configValues },
        },
      });
      return Boolean(preview);
    } catch (err) {
      if (reqSeq !== localState.abRequestSeq || /superseded/i.test(String(err))) {
        return false;
      }
      shell.showToast(`A/B 切换失败：${err instanceof Error ? err.message : String(err)}`, 3600);
      return false;
    }
  }

  async function startAbCompare(revA: number, revB: number): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || revA === revB || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap)) return;
    const curPreview = stage.getCurrentPreview();
    const seed = curPreview?.seed ?? 42;
    const sceneId = curPreview?.sceneId ?? "cove-main";

    // Snapshot user's editable draft before locking into read-only A/B compare
    if (!tuningState.savedPreAbDraft) {
      tuningState.savedPreAbDraft = {
        draftValues: { ...tuningState.draftValues },
        dirtyKeys: [...tuningState.dirtyKeys],
      };
    }

    const reqSeq = ++localState.abRequestSeq;
    shell.setActiveTab("game");
    stage.setAbState({
      active: true,
      revA,
      revB,
      showing: "A",
      seed,
      sceneId,
      displayedConfigValues: null,
    });
    context.tuning.renderTuningPanel();
    shell.updateStatusChrome();

    // Wait a frame if tab just became visible so stage box has real dimensions
    await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
    const ok = await mountAbSide(reqSeq, "A", revA, revB, seed, sceneId);
    if (ok) {
      shell.showToast(`单舞台只读 A/B 对比中：v${revA} ↔ v${revB}（同 seed=${seed}）`);
    }
  }

  async function switchAbSide(side: "A" | "B"): Promise<void> {
    const ab = stage.getAbState();
    if (!ab || !ab.active) return;
    const reqSeq = ++localState.abRequestSeq;
    await mountAbSide(reqSeq, side, ab.revA, ab.revB, ab.seed, ab.sceneId);
  }

  async function exitAbCompare(): Promise<void> {
    const snap = projectState.snapshot;
    const ab = stage.getAbState();
    localState.abRequestSeq++;
    stage.setAbState(null);

    if (tuningState.savedPreAbDraft) {
      tuningState.draftValues = { ...tuningState.savedPreAbDraft.draftValues };
      tuningState.dirtyKeys = new Set(tuningState.savedPreAbDraft.dirtyKeys);
      tuningState.savedPreAbDraft = null;
    }

    context.tuning.renderTuningPanel();
    shell.updateStatusChrome();
    if (snap && snap.pointers.previewRev !== null && ab) {
      await mountPreviewRevision({
        revision: snap.pointers.previewRev,
        seed: ab.seed,
        sceneId: ab.sceneId,
        captureFreeze: true,
      });
    }
  }

  async function handleCaptureProjectCover(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || stageState.coverCaptureBusy || projectState.projectSwitching) return;
    if (typeof desktop.saveProjectCover !== "function") {
      shell.showToast("当前桌面桥接暂不支持保存项目封面", 3000);
      return;
    }
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    stageState.coverCaptureBusy = true;
    shell.updateStatusChrome();
    try {
      const pngDataUrl = await captureStageFreezeUrl();
      if (!pngDataUrl) {
        shell.showToast("未能截取到舞台画面，请确保游戏正在试玩页运行", 3200);
        return;
      }
      if (projectState.snapshot?.projectSessionId !== fixedSessionId) return;
      await desktop.saveProjectCover({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        pngDataUrl,
      });
      await context.projects.refreshManagedProjects();
      if (dom.projectsHubModal.classList.contains("open")) context.projects.renderProjectsHubGrid();
      if (projectState.snapshot?.projectSessionId === fixedSessionId) {
        shell.showToast("已更新项目封面（将显示在项目中心）", 3200);
      }
    } catch (err) {
      shell.showToast(`封面抓拍失败：${err instanceof Error ? err.message : String(err)}`, 3600);
    } finally {
      stageState.coverCaptureBusy = false;
      shell.updateStatusChrome();
    }
  }

  function formatRecordingTimer(sec: number): string {
    const safe = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(safe / 60)).padStart(2, "0");
    const ss = String(safe % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function isCurrentRecording(recording: ActiveStageRecording): boolean {
    return stageRecording === recording && shellState.activeTab === "game" && !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === recording.projectSessionId;
  }

  function cancelStageRecording(): void {
    if (!stageRecording) return;
    const { recorder } = stageRecording;
    stageRecording = null;
    recorder.cancel();
    localState.stageRecordingSec = 0;
    shell.updateStatusChrome();
  }

  function finalizeStageRecording(recording: ActiveStageRecording): Promise<void> {
    if (recording.finalizing) return recording.finalizing;
    if (!isCurrentRecording(recording)) return Promise.resolve();
    recording.finalizing = Promise.resolve().then(async () => {
      try {
        if (!isCurrentRecording(recording)) return;
        const clip = await recording.recorder.stop();
        if (!isCurrentRecording(recording)) return;
        if (!clip) {
          shell.showToast("录屏时长过短或已取消", 2400);
          return;
        }
        if (typeof desktop.pickExportClipPath !== "function" || typeof desktop.saveStageClip !== "function") {
          shell.showToast("当前桌面桥接暂不支持保存录屏", 3000);
          return;
        }
        const slug = recording.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake";
        const picked = await desktop.pickExportClipPath(`${slug}-clip.webm`);
        if (picked.canceled || !isCurrentRecording(recording)) return;

        const saved = await desktop.saveStageClip({
          projectId: recording.projectId,
          projectSessionId: recording.projectSessionId,
          outClipPath: picked.path,
          bytesBase64: clip.bytesBase64,
        });
        if (isCurrentRecording(recording)) {
          shell.showToast(`已保存实机录屏（${clip.durationSec}s，${Math.round(saved.bytes / 1024)} KB）`, 3600);
        }
      } catch (err) {
        if (isCurrentRecording(recording)) {
          shell.showToast(`保存录屏失败：${err instanceof Error ? err.message : String(err)}`, 4000);
        }
      } finally {
        if (isCurrentRecording(recording)) cancelStageRecording();
      }
    });
    shell.updateStatusChrome();
    return recording.finalizing;
  }

  async function handleToggleStageRecording(): Promise<void> {
    if (stageRecording) {
      if (stageRecording.started) await finalizeStageRecording(stageRecording);
      return;
    }
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || shellState.activeTab !== "game" || projectState.projectSwitching) return;

    const recorder = new StageClipRecorder({
      captureFrame: () => isCurrentRecording(recording) ? captureStageFreezeUrl() : Promise.resolve(null),
      fps: 12,
      maxDurationSec: 30,
      onTick: (sec) => {
        if (!isCurrentRecording(recording) || recording.finalizing) return;
        localState.stageRecordingSec = sec;
        shell.updateStatusChrome();
      },
      onAutoStop: () => {
        if (isCurrentRecording(recording)) void finalizeStageRecording(recording);
      },
    });
    const recording: ActiveStageRecording = {
      recorder,
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      projectName: snap.project.name,
      started: false,
      finalizing: null,
    };
    stageRecording = recording;
    localState.stageRecordingSec = 0;
    shell.updateStatusChrome();
    try {
      const started = await recorder.start();
      if (!isCurrentRecording(recording)) {
        recorder.cancel();
        return;
      }
      if (!started) {
        cancelStageRecording();
        return;
      }
      recording.started = true;
      shell.updateStatusChrome();
      shell.showToast("开始录制舞台实机画面（最长 30 秒，再次点击停止保存）", 2600);
    } catch (err) {
      if (!isCurrentRecording(recording)) return;
      cancelStageRecording();
      shell.showToast(`无法启动录屏：${err instanceof Error ? err.message : String(err)}`, 3600);
    }
  }

  function setPickMode(active: boolean): void {
    localState.pickMode = active;
    dom.pickOverlay.classList.toggle("active", active);
    dom.btnPickMode.classList.toggle("active", active);
    if (!active) {
      dom.pickReticle.classList.remove("visible");
    }
  }

  function renderSelectedObjectUi(obj: ProjectedStageObject | null): void {
    if (stageState.selectedObject?.objectId !== obj?.objectId) stageState.creatorTarget = null;
    stageState.selectedObject = obj;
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
    const preview = stage.getCurrentPreview();
    const hit = await stage.bridge.pick(normX, normY);
    if (stage.getCurrentPreview() !== preview) return null;
    renderSelectedObjectUi(hit);
    if (hit) {
      setPickMode(false);
    } else {
      shell.showToast("该位置未命中可选对象，试试点击游戏里的角色或道具");
    }
    return hit;
  }

  function focusCreatorTarget(target: HTMLElement): void {
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reducedMotion ? "instant" : "smooth", block: "nearest" });
  }

  function jumpToSelectedObject(tab: "tuning" | "assets"): void {
    const object = stageState.selectedObject;
    if (!object) return;
    const snap = projectState.snapshot;
    if (tab === "tuning") {
      stageState.creatorTarget = { tab, keys: getSelectedObjectTuningKeys(object, snap?.config?.specs ?? []) };
      shell.setActiveTab(tab);
      context.tuning.renderTuningPanel();
      focusCreatorTarget(dom.fullTuneList.querySelector<HTMLElement>(".creator-target-focus") ?? dom.fullTuneList);
    } else {
      const slots = (snap?.assetsManifest?.slots ?? []).filter((slot) => context.assets.isVisualSlotKind(slot.kind));
      stageState.creatorTarget = { tab, slotId: getSelectedObjectAssetSlot(object, slots) };
      context.assets.selectVisualCategory();
      shell.setActiveTab(tab);
      context.assets.renderAssetsPanel();
      focusCreatorTarget(dom.assetSlotGrid.querySelector<HTMLElement>(".creator-target-focus") ?? dom.assetSlotGrid);
    }
  }

  function bindEvents(): void {
    window.addEventListener("resize", () => setStageMoreOpen(false));
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && stageState.stageFullscreen) {
        setStageFullscreen(false);
      }
    });
    const restartStage = async () => {
      const cur = stage.getCurrentPreview();
      if (!cur) return;
      if (stage.getBridgeMode() === "connected") {
        const ok = await stage.bridge.restart(cur.seed, true);
        if (ok) return;
      }
      await mountPreviewRevision({
        ...(cur.isDraft ? { preview: cur } : cur.revision !== null ? { revision: cur.revision } : {}),
        seed: cur.seed,
        sceneId: cur.sceneId,
        captureFreeze: true,
      });
    };
    const returnToGameTitleScreen = async () => {
      const cur = stage.getCurrentPreview();
      if (!cur) return;
      await mountPreviewRevision({
        ...(cur.isDraft ? { preview: cur } : cur.revision !== null ? { revision: cur.revision } : {}),
        seed: cur.seed,
        sceneId: cur.sceneId,
        captureFreeze: true,
      });
    };
    dom.btnStageTitle.addEventListener("click", () => void returnToGameTitleScreen());
    dom.btnStageRestart.addEventListener("click", () => void restartStage());
    dom.btnStopDraftPreview.addEventListener("click", () => void stopDraftPreview());
    dom.btnStageMore.addEventListener("click", () => setStageMoreOpen(!dom.stageMorePopover.classList.contains("open")));
    dom.stageMorePopover.addEventListener("click", (ev) => {
      if (ev.target instanceof Element && ev.target.closest("button:not(:disabled)")) {
        setStageMoreOpen(false);
        dom.btnStageMore.focus();
      }
    }, { capture: true });
    dom.btnAspectToggle.addEventListener("click", () => {
      if (stage.getAbState()?.active) return;
      applyStageViewportPreset(stageState.mobileAspect ? "desktop-16x9" : "mobile-9x16");
    });
    dom.diagStagePresetSelect.addEventListener("change", () => {
      if (stage.getAbState()?.active) {
        dom.diagStagePresetSelect.value = localState.viewportPreset;
        return;
      }
      const picked = dom.diagStagePresetSelect.value;
      if (isStageViewportPreset(picked)) {
        applyStageViewportPreset(picked);
      }
    });
    dom.btnPickMode.addEventListener("click", () => {
      setPickMode(!localState.pickMode);
    });
    dom.pickOverlay.addEventListener("click", (ev) => {
      const rect = dom.stageFrameBox.getBoundingClientRect();
      const mapped = clientPointToNormalizedStageCoords(rect, ev.clientX, ev.clientY);
      if (!mapped.inside) return;
      void handlePickAtNormalized(mapped.normX, mapped.normY);
    });
    dom.btnSelClear.addEventListener("click", () => clearSelectionUi());
    dom.btnClearComposerSelection.addEventListener("click", () => clearSelectionUi());
    dom.btnSelTune.addEventListener("click", () => jumpToSelectedObject("tuning"));
    dom.btnSelAsset.addEventListener("click", () => jumpToSelectedObject("assets"));
    el("btn-jump-art-bible").addEventListener("click", () => {
      context.assets.selectVisualCategory();
      shell.setActiveTab("assets");
      context.assets.applyAssetsCategoryFilter();
      focusCreatorTarget(dom.assetsArtBibleSection);
    });
    el("btn-jump-creator-rules").addEventListener("click", () => {
      shell.setActiveTab("tuning");
      focusCreatorTarget(el("guardrails-section"));
    });
    dom.btnAbToggle.addEventListener("click", () => {
      const ab = stage.getAbState();
      if (ab?.active) {
        void exitAbCompare();
        return;
      }
      const snap = projectState.snapshot;
      if (!snap || snap.revisions.length < 2) return;
      const sorted = [...snap.revisions].sort((a, b) => a.revision - b.revision);
      const revB = sorted[sorted.length - 1]!.revision;
      const revA = sorted[sorted.length - 2]!.revision;
      void startAbCompare(revA, revB);
    });
    dom.btnAbA.addEventListener("click", () => void switchAbSide("A"));
    dom.btnAbB.addEventListener("click", () => void switchAbSide("B"));
    dom.btnAbClose.addEventListener("click", () => void exitAbCompare());
    dom.btnCaptureCover.addEventListener("click", () => void handleCaptureProjectCover());
    dom.btnRecordClip.addEventListener("click", () => void handleToggleStageRecording());
    dom.btnDiagnosticsToggle.addEventListener("click", () => {
      localState.diagnosticsOpen = !localState.diagnosticsOpen;
      renderDiagnosticsDrawer();
    });
    // Fullscreen Playtest
    dom.btnStageFullscreen.addEventListener("click", () => {
      setStageFullscreen(!stageState.stageFullscreen);
    });
    dom.btnExitFullscreen.addEventListener("click", () => {
      setStageFullscreen(false);
    });
    // LAN QR Code Mobile Playtest Modal
    dom.btnLanPreview.addEventListener("click", () => void openLanPreviewModal());
    dom.btnCloseLanModal.addEventListener("click", () => void stopLanPreviewSession());
    dom.btnLanCloseKeep.addEventListener("click", () => closeLanPreviewModal());
    dom.lanPreviewModal.addEventListener("click", (e) => {
      if (e.target === dom.lanPreviewModal) closeLanPreviewModal();
    });
    dom.btnLanStop.addEventListener("click", () => void stopLanPreviewSession());
    dom.lanUrlSelect.addEventListener("change", () => {
      const pickedUrl = dom.lanUrlSelect.value;
      dom.lanUrlInput.value = pickedUrl;
      const isPrimary = !stageState.lanPreview || pickedUrl === stageState.lanPreview.url;
      dom.lanAltIpHint.classList.toggle("hidden", isPrimary);
      if (!isPrimary) {
        dom.lanAltIpHint.textContent = "已切换备选局域网地址：上方二维码对应主推荐 IP，可点右侧「复制链接」发送到手机打开。";
      }
    });
    dom.btnLanCopyUrl.addEventListener("click", async () => {
      const text = dom.lanUrlInput.value.trim();
      if (!text) return;
      try {
        await shell.writeClipboardText(text);
        shell.showToast("已复制局域网试玩链接");
      } catch {
        dom.lanUrlInput.select();
        shell.showToast("请按 Cmd/Ctrl+C 复制链接");
      }
    });
    // Live Runtime Console / JS Error Drawer
    dom.btnConsoleToggle.addEventListener("click", () => {
      localState.consoleOpen = !localState.consoleOpen;
      renderStageConsoleDrawer();
    });
    for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
      pill.addEventListener("click", () => {
        const f = pill.dataset.consoleFilter as "all" | "error" | "warn" | "log" | undefined;
        if (!f) return;
        localState.consoleFilter = f;
        renderStageConsoleDrawer();
      });
    }
    dom.btnConsoleClear.addEventListener("click", () => {
      stage.clearConsoleEntries();
      renderStageConsoleDrawer();
    });
    dom.btnConsoleCopy.addEventListener("click", async () => {
      const entries = stage.getConsoleEntries();
      if (entries.length === 0) {
        shell.showToast("控制台当前没有可复制的日志");
        return;
      }
      const text = entries
        .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}${e.stack ? `\n${e.stack}` : ""}`)
        .join("\n\n");
      try {
        await shell.writeClipboardText(text);
        shell.showToast(`已复制 ${entries.length} 条控制台日志`);
      } catch {
        shell.showToast("复制失败，请检查系统剪贴板权限");
      }
    });
    dom.btnConsoleSendAi.addEventListener("click", () => void handleSendConsoleErrorsToAi());
    stage.bridge.onProjection((proj) => {
      const sessionId = projectState.snapshot?.projectSessionId ?? null;
      if (sessionId !== localState.profilerProjectSessionId) {
        localState.profilerProjectSessionId = sessionId;
        localState.profilerSample = null;
      }
      localState.profilerSample = computeStageProfilerSample(
        localState.profilerSample,
        proj,
        performance.now(),
      );
      if (localState.diagnosticsOpen) {
        renderDiagnosticsDrawer();
      }
      if (stageState.selectedObject && proj.selectedObjectId === stageState.selectedObject.objectId) {
        const updated = proj.objects.find((o) => o.objectId === stageState.selectedObject?.objectId);
        if (updated) {
          renderSelectedObjectUi(updated);
        }
      }
    });
    stage.bridge.onModeChange((mode: BridgeMode) => {
      if (mode !== "connected") {
        resetStageProfiler();
      }
      shell.updateStatusChrome();
      context.tuning.renderTuningPanel();
    });
    stage.onConsoleEntry(() => {
      renderStageConsoleDrawer();
    });
    stage.onConsoleReset(() => {
      renderStageConsoleDrawer();
    });
  }

  function discardDeferredMount(): void {
    localState.pendingMount = null;
    resetStageProfiler();
  }

  function resetLanPreview(): void {
    stageState.lanPreview = null;
    closeLanPreviewModal();
  }

  return {
    resetLanPreview,
    discardDeferredMount,
    applyStageAspectForSkeleton,
    applyStageViewportPreset,
    bindEvents,
    cancelStageRecording,
    captureStageFreezeUrl,
    clearSelectionUi,
    closeLanPreviewModal,
    deferMountForInactiveTab,
    exitAbCompare,
    handlePickAtNormalized,
    hasUsableStageBox,
    mountPreviewRevision,
    startDraftPreview,
    stopDraftPreview,
    playLatestAiRevision,
    renderDiagnosticsDrawer,
    renderRecordingControl,
    renderStageConsoleDrawer,
    resumeDeferredMount,
    setFreezeFrame,
    setPickMode,
    setStageFullscreen,
    setStageMoreOpen,
    startAbCompare,
    switchAbSide,
  };
}
