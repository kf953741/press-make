import {
  MAX_VOXA_PROMPT_CHARS,
  MediaOperationIdSchema,
  type GlbRuntimeProfile,
  type MediaOperationKind,
} from "@pressmake/protocol";
import { decodeMediaModelRef } from "../ai-config.js";
import { formatBytes, makeTurnToken } from "../state.js";
import type {
  StudioProjectSnapshot,
  WorkbenchMediaJobReadyNotice,
  WorkshopAssetWriteRequest,
  WorkshopAssetWriteResult,
} from "../types.js";
import {
  readMediaTaskQueue,
  removeMediaTask,
  upsertMediaTask,
  writeMediaTaskQueue,
  type PersistedMediaTask,
} from "../workshop-helpers.js";
import {
  mediaOperationStatus,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type AudioStageItem,
  type Studio3dActiveModel,
} from "./types.js";

export interface MediaTasksAndAiGenCallbacks {
  loadModelIntoInlineViewport(model: Studio3dActiveModel): void;
  loadAudioIntoWaveformStage(
    item: AudioStageItem,
    opts?: { autoPlay?: boolean; fallbackAudioEl?: HTMLAudioElement },
  ): Promise<void>;
  renderStudio3dShelf(): void;
  renderAudioStudioShelf(): void;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createMediaTasksAndAiGenController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: MediaTasksAndAiGenCallbacks,
) {
  const { dom, desktop, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  function workshopRequest(scope: keyof typeof localState.requestSeq, sessionId: string | undefined): () => boolean {
    const sequence = ++localState.requestSeq[scope];
    return () => localState.requestSeq[scope] === sequence && projectState.snapshot?.projectSessionId === sessionId;
  }

  function mediaOperationStorageKey(projectId: string, kind: MediaOperationKind): string {
    return `pressmake.media-operation.${projectId}.${kind}`;
  }

  function readMediaOperationId(projectId: string, kind: MediaOperationKind): string {
    try {
      return window.localStorage.getItem(mediaOperationStorageKey(projectId, kind)) ?? "";
    } catch {
      return "";
    }
  }

  function rememberMediaOperationId(projectId: string, kind: MediaOperationKind, operationId: string): void {
    try {
      window.localStorage.setItem(mediaOperationStorageKey(projectId, kind), operationId);
    } catch {
      // The host still records the operation before making the provider request.
    }
  }

  function readProjectMediaTasks(projectId: string): PersistedMediaTask[] {
    let tasks = readMediaTaskQueue(window.localStorage, projectId);
    if (tasks.length === 0) {
      for (const kind of ["model3d", "sfx", "music"] as const) {
        const legacyId = readMediaOperationId(projectId, kind).trim();
        if (legacyId) {
          tasks = upsertMediaTask(tasks, {
            operationId: legacyId,
            kind,
            label: kind === "model3d" ? "上次 3D 生成任务" : kind === "music" ? "上次 AI 背景音乐任务" : "上次 AI 音效任务",
            status: "pending",
          });
        }
      }
      if (tasks.length > 0) {
        writeMediaTaskQueue(window.localStorage, projectId, tasks);
      }
    }
    return tasks;
  }

  function recordMediaTask(
    projectId: string,
    entry: Omit<PersistedMediaTask, "createdAt" | "updatedAt">,
  ): void {
    const current = readProjectMediaTasks(projectId);
    const next = upsertMediaTask(current, entry);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    renderMediaTaskStrips();
  }

  function deleteMediaTask(projectId: string, operationId: string, kind: PersistedMediaTask["kind"]): void {
    const current = readProjectMediaTasks(projectId);
    const next = removeMediaTask(current, operationId, kind);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    if (kind === "model3d" && dom.ai3dOperationId.value.trim() === operationId) {
      dom.ai3dOperationId.value = "";
    } else if ((kind === "sfx" || kind === "music") && dom.aiAudioOperationId.value.trim() === operationId) {
      dom.aiAudioOperationId.value = "";
    }
    renderMediaTaskStrips();
  }

  function renderTaskStripForContainer(
    container: HTMLElement | null,
    projectId: string | undefined,
    tasks: readonly PersistedMediaTask[],
    onRecover: (task: PersistedMediaTask) => void,
    busy: boolean,
  ): void {
    if (!container) return;
    container.replaceChildren();
    if (!projectId || tasks.length === 0) {
      container.classList.add("hidden");
      return;
    }
    container.classList.remove("hidden");
    const statusLabels: Record<PersistedMediaTask["status"], string> = {
      pending: "后台生成中",
      ready: "已就绪",
      completed: "已完成",
      failed: "待核对",
    };
    for (const task of tasks.slice(0, 4)) {
      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.justifyContent = "space-between";
      row.style.gap = "8px";
      row.style.width = "100%";

      const info = document.createElement("div");
      info.style.display = "flex";
      info.style.alignItems = "center";
      info.style.gap = "6px";
      info.style.minWidth = "0";
      info.style.flex = "1";

      const badge = document.createElement("span");
      badge.className = `secret-badge${task.status === "ready" || task.status === "completed" ? " saved" : task.status === "failed" ? " warn" : ""}`;
      badge.textContent = statusLabels[task.status];

      const text = document.createElement("span");
      text.style.overflow = "hidden";
      text.style.textOverflow = "ellipsis";
      text.style.whiteSpace = "nowrap";
      text.style.fontSize = "12px";
      text.textContent = task.detail ? `${task.label} · ${task.detail}` : task.label;
      text.title = `${task.label} (${task.operationId})`;

      info.append(badge, text);

      const actions = document.createElement("div");
      actions.style.display = "flex";
      actions.style.alignItems = "center";
      actions.style.gap = "6px";
      actions.style.flexShrink = "0";

      const recoverBtn = document.createElement("button");
      recoverBtn.type = "button";
      recoverBtn.className = task.status === "ready" ? "primary-btn" : "outline-btn";
      recoverBtn.style.height = "24px";
      recoverBtn.style.fontSize = "11px";
      recoverBtn.textContent = "恢复 / 拉取结果";
      recoverBtn.disabled = busy;
      recoverBtn.addEventListener("click", () => onRecover(task));

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "quiet-btn";
      clearBtn.style.height = "24px";
      clearBtn.style.fontSize = "11px";
      clearBtn.textContent = "清除";
      clearBtn.disabled = busy;
      clearBtn.addEventListener("click", () => deleteMediaTask(projectId, task.operationId, task.kind));

      actions.append(recoverBtn, clearBtn);
      row.append(info, actions);
      container.appendChild(row);
    }
  }

  function renderMediaTaskStrips(): void {
    const projectId = projectState.snapshot?.project.projectId;
    const allTasks = projectId ? readProjectMediaTasks(projectId) : [];
    const model3dTasks = allTasks.filter((t) => t.kind === "model3d");
    const audioTasks = allTasks.filter((t) => t.kind === "sfx" || t.kind === "music");
    renderTaskStripForContainer(
      document.getElementById("studio3d-task-strip"),
      projectId,
      model3dTasks,
      (task) => {
        if (task.assetProfile) dom.ai3dProfileSelect.value = task.assetProfile;
        dom.ai3dOperationId.value = task.operationId;
        void handleAi3d(true, task.label);
      },
      localState.ai3dBusy,
    );
    renderTaskStripForContainer(
      document.getElementById("ai-audio-task-strip"),
      projectId,
      audioTasks,
      (task) => {
        dom.aiAudioKindSelect.value = task.kind === "music" ? "music" : "sfx";
        dom.aiAudioOperationId.value = task.operationId;
        void handleAiAudio(true, task.label);
      },
      localState.aiAudioBusy,
    );
    callbacks.renderStudio3dShelf();
    callbacks.renderAudioStudioShelf();
  }

  function aiAudioKind(): "sfx" | "music" {
    return dom.aiAudioKindSelect.value === "music" ? "music" : "sfx";
  }

  function setAiAudioBusy(busy: boolean): void {
    localState.aiAudioBusy = busy;
    dom.aiAudioOperationId.disabled = busy;
    dom.btnAiAudioGenerate.disabled = busy;
    dom.btnAiAudioResume.disabled = busy;
  }

  function syncAiAudioKind(): void {
    localState.requestSeq.audio++;
    setAiAudioBusy(false);
    const music = aiAudioKind() === "music";
    dom.aiAudioDurationInput.min = music ? "3" : "0.5";
    dom.aiAudioDurationInput.max = music ? "180" : "30";
    dom.aiAudioDurationInput.value = music ? "10" : "2.5";
    const projectId = projectState.snapshot?.project.projectId;
    dom.aiAudioOperationId.value = projectId ? readMediaOperationId(projectId, aiAudioKind()) : "";
    dom.aiAudioStatusHint.textContent = "";
    dom.aiAudioPreviewBox.classList.add("hidden");
    dom.aiAudioPreviewAudio.pause();
    dom.aiAudioPreviewAudio.removeAttribute("src");
    dom.aiAudioPreviewAudio.load();
    dom.aiAudioPreviewMeta.textContent = "";
  }

  function showPendingMediaStatus(
    kind: "model3d" | "sfx" | "music",
    operationId: string,
    result: Parameters<typeof mediaOperationStatus>[0],
  ): void {
    const notice = localState.mediaNotices.get(kind);
    const status = notice?.operationId === operationId && result.outcome === "pending" ? notice : result;
    const element = kind === "model3d" ? dom.ai3dStatusHint : dom.aiAudioStatusHint;
    element.textContent = status.outcome === "completed"
      ? (kind === "model3d" ? "后台 3D 模型已就绪，点击「读取结果」预览" : "后台音频已就绪，点击「读取结果」试听")
      : mediaOperationStatus(status);
  }

  function handleMediaJobReadyNotice(notice: WorkbenchMediaJobReadyNotice): void {
    const snap = projectState.snapshot;
    if (
      !snap ||
      projectState.projectSwitching ||
      notice.projectId !== snap.project.projectId ||
      notice.projectSessionId !== snap.projectSessionId
    ) {
      return;
    }
    if (notice.kind === "model3d" || notice.kind === "sfx" || notice.kind === "music") {
      const nextStatus = notice.outcome === "completed" ? "ready" : "failed";
      const existingTask = readProjectMediaTasks(snap.project.projectId).find(
        (t) => t.operationId === notice.operationId && t.kind === notice.kind,
      );
      const fallbackLabel =
        notice.kind === "model3d" ? "后台 3D 模型" : notice.kind === "music" ? "后台背景音乐" : "后台游戏音效";
      recordMediaTask(snap.project.projectId, {
        operationId: notice.operationId,
        kind: notice.kind,
        label: existingTask?.label ?? fallbackLabel,
        status: nextStatus,
        ...(notice.errorMessage ? { detail: notice.errorMessage } : {}),
      });
      if (notice.outcome === "completed") {
        shell.showToast(
          notice.kind === "model3d"
            ? "后台 3D 模型已就绪，点击「恢复 / 拉取结果」即可 360° 预览"
            : "后台音频已就绪，点击「恢复 / 拉取结果」即可试听",
          3600,
        );
      }
    }
    if (
      (notice.kind === "model3d" && dom.ai3dOperationId.value.trim() === notice.operationId) ||
      (notice.kind === aiAudioKind() && dom.aiAudioOperationId.value.trim() === notice.operationId)
    ) {
      localState.mediaNotices.set(notice.kind, notice);
      showPendingMediaStatus(notice.kind, notice.operationId, notice);
    }
  }

  async function handleAiAudio(resume: boolean, taskLabelOverride?: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || localState.aiAudioBusy) return;
    const kind = aiAudioKind();
    const generate = kind === "music" ? desktop.generateMusicAsset : desktop.generateSfxAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此音频操作");
      return;
    }
    const prompt = dom.aiAudioPromptInput.value.trim();
    if (!resume && !prompt) {
      shell.showToast("请先输入音效或音乐提示词");
      return;
    }
    const duration = dom.aiAudioDurationInput;
    const durationSec = duration.value === "" ? (kind === "music" ? 10 : 2.5) : duration.valueAsNumber;
    if (!resume && (!Number.isFinite(durationSec) || durationSec < Number(duration.min) || durationSec > Number(duration.max))) {
      shell.showToast(`时长须为 ${duration.min}–${duration.max} 秒`);
      return;
    }
    const id = MediaOperationIdSchema.safeParse(resume ? dom.aiAudioOperationId.value : crypto.randomUUID());
    if (!id.success) {
      shell.showToast("请输入有效的音频任务 ID");
      return;
    }
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const isCurrent = workshopRequest("audio", projectSessionId);
    const operationId = id.data;
    const taskLabel = taskLabelOverride || prompt || (kind === "music" ? "AI 背景音乐" : "AI 音效");
    rememberMediaOperationId(projectId, kind, operationId);
    dom.aiAudioOperationId.value = operationId;
    localState.mediaNotices.delete(kind);
    dom.aiAudioPreviewBox.classList.add("hidden");
    dom.aiAudioPreviewAudio.pause();
    dom.aiAudioPreviewAudio.removeAttribute("src");
    dom.aiAudioPreviewAudio.load();
    setAiAudioBusy(true);
    recordMediaTask(projectId, {
      operationId,
      kind,
      label: taskLabel,
      status: "pending",
    });
    dom.aiAudioStatusHint.textContent = resume ? "正在读取任务结果…" : kind === "music" ? "正在生成 AI 背景音乐…" : "正在生成 AI 音效…";
    try {
      const loop = dom.aiAudioLoopCheck.checked;
      const session = { projectId, projectSessionId };
      const recovered = resume ? await recover!({ ...session, kind, operationId, waitSeconds: 0 }) : undefined;
      const res = recovered
        ? (recovered.kind === kind ? recovered.result : null)
        : await generate!({ ...session, idempotencyKey: operationId, prompt, durationSec, loop, waitSeconds: 0, ...(kind === "music" ? { instrumental: loop } : {}) });
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        recordMediaTask(projectId, {
          operationId,
          kind,
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          detail: mediaOperationStatus(res),
        });
        showPendingMediaStatus(kind, operationId, res);
        return;
      }
      const aiAudioDataUrl = `data:${res.mediaType};base64,${res.bytesBase64}`;
      dom.aiAudioPreviewAudio.src = aiAudioDataUrl;
      dom.aiAudioPreviewAudio.classList.remove("hidden");
      const budget = res.budget ? ` · ${res.budget.kb.toFixed(1)} KB (${res.budget.budgetStatus})` : "";
      const aiAudioMetaText = `${res.provider} / ${res.model} · ${res.durationSec.toFixed(1)}s${budget}`;
      dom.aiAudioPreviewMeta.textContent = aiAudioMetaText;
      dom.aiAudioPreviewBox.classList.remove("hidden");
      dom.aiAudioStatusHint.textContent = "音频已就绪";
      const aiAudioStageItem: AudioStageItem = {
        key: "mem:ai-audio",
        title: taskLabel.slice(0, 24) || (kind === "music" ? "AI 背景音乐" : "AI 音效"),
        dataUrl: aiAudioDataUrl,
        durationSec: res.durationSec,
        meta: aiAudioMetaText,
        sourceKind: "ai-audio",
      };
      localState.aiAudioLastPreview = aiAudioStageItem;
      void callbacks.loadAudioIntoWaveformStage(aiAudioStageItem, { autoPlay: false, fallbackAudioEl: dom.aiAudioPreviewAudio });
      recordMediaTask(projectId, {
        operationId,
        kind,
        label: taskLabel,
        status: "completed",
        detail: `${res.durationSec.toFixed(1)}s`,
      });
    } catch (err) {
      if (isCurrent()) {
        const errMsg = err instanceof Error ? err.message : String(err);
        dom.aiAudioStatusHint.textContent = `音频任务失败：${errMsg}`;
        recordMediaTask(projectId, {
          operationId,
          kind,
          label: taskLabel,
          status: "failed",
          detail: errMsg,
        });
      }
    } finally {
      if (isCurrent()) {
        setAiAudioBusy(false);
        renderMediaTaskStrips();
      }
    }
  }

  function syncAi3dPromptLimit(): boolean {
    const caps = context.settings.getEffectiveMediaCapabilities();
    const selection = decodeMediaModelRef(localState.ai3dModelOverride);
    const selected = selection && caps.availableModels.model3d.find(
      (option) => option.providerId === selection.providerId && option.modelId === selection.modelId);
    const model = selected ?? caps.resolvedDefaults.model3d ?? caps.availableModels.model3d[0];
    const isVoxa = model?.protocol === "voxa-3d-mcp";
    const length = dom.ai3dPromptInput.value.trim().length;
    const tooLong = isVoxa && length > MAX_VOXA_PROMPT_CHARS;
    dom.ai3dPromptLimit.hidden = !isVoxa;
    dom.ai3dPromptLimit.textContent = isVoxa
      ? `Voxa3D 描述 ${length}/${MAX_VOXA_PROMPT_CHARS}${tooLong ? " · 超长，缩短后才能提交" : ""}`
      : "";
    if (tooLong) dom.ai3dPromptInput.setAttribute("aria-invalid", "true");
    else dom.ai3dPromptInput.removeAttribute("aria-invalid");
    dom.btnAi3dGenerate.disabled = localState.ai3dBusy || tooLong;
    return tooLong;
  }

  function setAi3dBusy(busy: boolean): void {
    localState.ai3dBusy = busy;
    dom.ai3dModelSelect.disabled = busy || dom.ai3dModelSelect.options.length <= 1;
    dom.ai3dOperationId.disabled = busy;
    dom.ai3dProfileSelect.disabled = busy;
    syncAi3dPromptLimit();
    dom.btnAi3dResume.disabled = busy;
  }

  async function handleAi3d(resume: boolean, taskLabelOverride?: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || localState.ai3dBusy) return;
    const generate = desktop.generateModel3dAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此 3D 操作");
      return;
    }
    const prompt = dom.ai3dPromptInput.value.trim();
    if (!resume && !context.settings.getEffectiveMediaCapabilities().model3dAvailable) {
      shell.showToast("请先连接 AI 3D 服务商，或切换到「免费程序化 3D」", 3400);
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "model3d" });
      return;
    }
    if (!resume && !prompt) {
      shell.showToast("请先输入 3D 模型描述");
      dom.ai3dPromptInput.focus();
      return;
    }
    if (!resume && syncAi3dPromptLimit()) return;
    const id = MediaOperationIdSchema.safeParse(resume ? dom.ai3dOperationId.value : crypto.randomUUID());
    if (!id.success) {
      shell.showToast("请输入有效的 3D 任务 ID");
      return;
    }
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const isCurrent = workshopRequest("model3d", projectSessionId);
    const operationId = id.data;
    const assetProfile = dom.ai3dProfileSelect.value as GlbRuntimeProfile;
    const taskLabel = taskLabelOverride || prompt || "AI 3D 模型";
    rememberMediaOperationId(projectId, "model3d", operationId);
    dom.ai3dOperationId.value = operationId;
    localState.mediaNotices.delete("model3d");
    setAi3dBusy(true);
    recordMediaTask(projectId, {
      operationId,
      kind: "model3d",
      label: taskLabel,
      status: "pending",
      assetProfile,
    });
    dom.ai3dStatusHint.textContent = resume ? "正在读取 3D 任务结果…" : "正在生成 3D 模型…";
    try {
      const session = { projectId, projectSessionId };
      const recovered = resume ? await recover!({ ...session, kind: "model3d", operationId, assetProfile, waitSeconds: 0 }) : undefined;
      const selected3dRef = localState.ai3dModelOverride
        ? decodeMediaModelRef(localState.ai3dModelOverride)
        : null;
      const res = recovered
        ? (recovered.kind === "model3d" ? recovered.result : null)
        : await generate!({
            ...session, idempotencyKey: operationId, prompt, assetProfile, waitSeconds: 0,
            ...(selected3dRef ? { providerId: selected3dRef.providerId, modelId: selected3dRef.modelId } : {}),
            targetPolycount: Number(dom.ai3dPolySelect.value) || 10000,
            texture: true, pbr: dom.ai3dPbrCheck.checked,
          });
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        const progressPct =
          "progressPct" in res && typeof res.progressPct === "number" && Number.isFinite(res.progressPct)
            ? Math.max(0, Math.min(100, Math.round(res.progressPct)))
            : undefined;
        recordMediaTask(projectId, {
          operationId,
          kind: "model3d",
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          detail: mediaOperationStatus(res),
          assetProfile,
          ...(progressPct !== undefined ? { progressPct } : {}),
        });
        showPendingMediaStatus("model3d", operationId, res);
        return;
      }
      const meta = `${res.provider} · ${res.model} · ${formatBytes(res.bytes)}`;
      const r = res.readiness;
      if (r) {
        const reasons: Record<(typeof r.issues)[number], string> = {
          "not-self-contained": "依赖外部资源或 GLB 无效",
          "no-drawable-geometry": "无可渲染几何",
          "triangle-budget": "超过实时面数预算",
          "byte-budget": "超过实时体积预算",
          "texture-dimension-budget": "超过实时贴图尺寸预算",
          "missing-humanoid-rig": "未检测到可用人体骨骼",
          "missing-independent-wheels": "没有四个独立车轮",
          "unverified-compressed-geometry": "包含未解码的压缩几何（如 Draco/Meshopt），需先规范化为通用运行资产",
        };
        const stats = `${r.actual.triangles.toLocaleString("zh-CN")} 三角面 · ${formatBytes(r.actual.bytes)}`;
        dom.ai3dStatusHint.textContent = r.status === "source-only"
          ? `已生成 · 仅作源模型（${r.issues.map(issue => reasons[issue] ?? issue).join("、")}） · ${stats}`
          : `已生成 · 通过导入检查，仍需在游戏里验收 · ${stats}`;
      } else {
        dom.ai3dStatusHint.textContent = `3D 模型已生成（${meta}）${res.readinessUnavailable ? " · 无法确认导入条件" : ""}`;
      }
      const glbDataUrl = `data:model/gltf-binary;base64,${res.glbBase64}`;
      const modelTitle = resume ? taskLabel.slice(0, 24) : prompt.slice(0, 28);
      const providerLabel = /voxa/i.test(res.provider) ? "Voxa3D" : res.provider;
      localState.ai3dLastPreview = {
        title: modelTitle,
        meta,
        glbDataUrl,
        bytes: res.bytes,
        prompt: taskLabel,
        operationId,
        providerLabel,
      };
      recordMediaTask(projectId, {
        operationId,
        kind: "model3d",
        label: taskLabel,
        status: "completed",
        detail: formatBytes(res.bytes),
        assetProfile,
        progressPct: 100,
        providerLabel,
      });
      callbacks.loadModelIntoInlineViewport({
        key: "mem:ai3d",
        title: modelTitle,
        glbDataUrl,
        bytes: res.bytes,
        promptHint: taskLabel,
        operationId,
        metaFallback: meta,
      });
      shell.showToast("3D 模型已就绪，点击「添加到对话」即可带入对话接入场景", 3000);
    } catch (err) {
      if (isCurrent()) {
        const errMsg = err instanceof Error ? err.message : String(err);
        dom.ai3dStatusHint.textContent = `3D 任务失败：${errMsg}`;
        recordMediaTask(projectId, {
          operationId,
          kind: "model3d",
          label: taskLabel,
          status: "failed",
          detail: errMsg,
          assetProfile,
        });
      }
    } finally {
      if (isCurrent()) {
        setAi3dBusy(false);
        renderMediaTaskStrips();
      }
    }
  }

  function setBlenderBusy(busy: boolean): void {
    dom.btnBlenderProbe.disabled = busy;
    dom.btnBlenderConvert.disabled = busy;
  }

  async function handleProbeBlender(): Promise<void> {
    if (!desktop.probeBlenderStatus || dom.btnBlenderProbe.disabled) return;
    const isCurrent = workshopRequest("blender", projectState.snapshot?.projectSessionId);
    dom.blenderStatusHint.textContent = "正在检测本机 Blender 4.0+ CLI…";
    setBlenderBusy(true);
    try {
      const status = await desktop.probeBlenderStatus();
      if (!isCurrent()) return;
      dom.blenderStatusHint.textContent = status.found && status.compatible
        ? `已检测到 Blender ${status.version ?? ""}（${status.binaryPath ?? ""}）`
        : `未检测到可用 Blender 4.0+：${status.diagnostic ?? "请安装 Blender 4.0 或更高版本"}`;
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = `检测失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function runVerifiedAssetWrite<T>(
    snap: StudioProjectSnapshot,
    label: string,
    isCurrent: () => boolean,
    run: (req: WorkshopAssetWriteRequest) => Promise<WorkshopAssetWriteResult<T>>,
  ): Promise<{ asset: T; revision: number; syncPending: boolean } | null> {
    if (shell.isAnyWriteRunning()) throw new Error("当前有其他写入任务正在运行，请稍候");
    const turnToken = makeTurnToken("asset");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = label;
    shell.updateStatusChrome();
    try {
      const res = await run({
        projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
        expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion, turnToken,
      });
      if (!isCurrent()) return null;
      const latest = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent()) return null;
      if (!res.committed || !res.revision || !res.assetResult) {
        throw new Error(res.errorMessage ?? "资产变更未通过验证");
      }
      const syncPending = Boolean(res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest));
      if (syncPending) projectState.workspaceSyncPending = true;
      callbacks.resetWorkspaceMedia();
      callbacks.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void callbacks.refreshWorkspaceMediaSection();
      if (!syncPending) await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      return isCurrent() ? { asset: res.assetResult, revision: res.revision.revision, syncPending } : null;
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
    }
  }

  async function handleConvertBlend(): Promise<void> {
    const snap = projectState.snapshot;
    const convert = desktop.convertBlendToGlb;
    if (!snap || !convert || dom.btnBlenderConvert.disabled) return;
    const inputRelPath = dom.blenderInputPath.value.trim();
    const outputRelPath = dom.blenderOutputPath.value.trim();
    if (!inputRelPath || !outputRelPath) {
      shell.showToast("请填写工作区内 .blend 输入路径与 .glb 输出路径");
      return;
    }
    const isCurrent = workshopRequest("blender", snap.projectSessionId);
    setBlenderBusy(true);
    dom.blenderStatusHint.textContent = "正在转换并验证 .glb…";
    try {
      const saved = await runVerifiedAssetWrite(snap, "Blender 转换", isCurrent, (req) =>
        convert({ ...req, inputRelPath, outputRelPath }));
      if (!saved || !isCurrent()) return;
      dom.blenderStatusHint.textContent = `已保存 ${saved.asset.outputPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`;
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = `转换失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function handleRefreshAssetLibrary(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.searchAssetLibrary) return;
    const isCurrent = workshopRequest("librarySearch", snap.projectSessionId);
    dom.libraryResultsList.replaceChildren();
    dom.libraryStatusHint.textContent = "正在检索本地资产库…";
    try {
      const query = dom.librarySearchInput.value.trim();
      const rawKind = dom.libraryKindSelect.value;
      const kind = rawKind === "image" || rawKind === "audio" || rawKind === "model3d" ? rawKind : "all";
      const { items } = await desktop.searchAssetLibrary({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(query ? { query } : {}),
        kind,
        limit: 40,
      });
      if (!isCurrent()) return;
      dom.libraryResultsList.replaceChildren();
      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "agent-muted";
        empty.textContent = "未找到匹配资产。点击「导入到资产库」可跨项目沉淀常用素材。";
        dom.libraryResultsList.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement("div");
          card.className = "media-asset-card";
          const info = document.createElement("div");
          const title = document.createElement("strong");
          title.textContent = item.path;
          const meta = document.createElement("div");
          meta.className = "agent-muted";
          const lic = item.attribution?.license ? ` · ${item.attribution.license}` : "";
          meta.textContent = `${item.source === "library" ? "全局库" : "当前项目"} · ${item.kind} · ${formatBytes(item.bytes)}${lic}`;
          info.append(title, meta);
          const btnUse = document.createElement("button");
          btnUse.type = "button";
          btnUse.className = "outline-btn";
          btnUse.textContent = "导入当前项目";
          btnUse.disabled = item.source === "workspace" || !desktop.useAssetFromLibrary;
          btnUse.addEventListener("click", async () => {
            if (!isCurrent() || btnUse.disabled) return;
            const use = desktop.useAssetFromLibrary;
            const latest = projectState.snapshot;
            if (!use || !latest) return;
            if (shell.isAnyWriteRunning()) {
              shell.showToast("当前有其他写入任务正在运行，请稍候");
              return;
            }
            const isUseCurrent = workshopRequest("libraryUse", snap.projectSessionId);
            const fileName = item.path.split("/").pop() || "imported-asset";
            btnUse.disabled = true;
            try {
              const saved = await runVerifiedAssetWrite(latest, "资产库导入", isUseCurrent, (req) =>
                use({ ...req, assetId: item.id, targetPath: `assets/library/${fileName}` }));
              if (saved && isUseCurrent()) {
                shell.showToast(`已保存 ${saved.asset.targetPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`);
              }
            } catch (err) {
              if (isUseCurrent()) shell.showToast(err instanceof Error ? err.message : String(err));
            } finally {
              if (isCurrent() && isUseCurrent()) btnUse.disabled = false;
            }
          });
          card.append(info, btnUse);
          dom.libraryResultsList.appendChild(card);
        }
      }
      dom.libraryStatusHint.textContent = `共检索到 ${items.length} 项跨项目资产`;
    } catch (err) {
      if (isCurrent()) dom.libraryStatusHint.textContent = `检索失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function handleImportLocalToLibrary(): Promise<void> {
    if (!desktop.pickLocalAssetFile || !desktop.importAssetToUserLibrary) return;
    const isCurrent = workshopRequest("libraryImport", projectState.snapshot?.projectSessionId);
    const picked = await desktop.pickLocalAssetFile();
    if (picked.canceled || !picked.path) return;
    const baseName = picked.path.split(/[\\/]/).pop() || "asset.bin";
    const ext = baseName.split(".").pop()?.toLowerCase() ?? "";
    const folder = ext === "glb" ? "models" : ext === "wav" || ext === "mp3" || ext === "ogg" ? "audio" : "images";
    try {
      const entry = await desktop.importAssetToUserLibrary({
        sourcePath: picked.path,
        targetRelPath: `${folder}/${baseName}`,
        tags: [folder],
        attribution: { license: "Creator Imported (Local)" },
      });
      if (!isCurrent()) return;
      shell.showToast(`已收录到跨项目资产库：${entry.path}`);
      void handleRefreshAssetLibrary();
    } catch (err) {
      if (isCurrent()) shell.showToast(`入库失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    handleAi3d,
    handleAiAudio,
    handleConvertBlend,
    handleImportLocalToLibrary,
    handleMediaJobReadyNotice,
    handleProbeBlender,
    handleRefreshAssetLibrary,
    readMediaOperationId,
    readProjectMediaTasks,
    renderMediaTaskStrips,
    setAi3dBusy,
    setBlenderBusy,
    syncAi3dPromptLimit,
    syncAiAudioKind,
  };
}
