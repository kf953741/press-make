import {
  scrubCredentialPatterns,
  type AiRequestErrorDiagnosis,
  type ChatHistoryItem,
  type DirectorSpec,
  type FailedPlaytestDiagnosis,
  type InterruptedTurnSummary,
  type StableObjectRef,
  type UserPromptImageAttachment,
  type WorkspaceEditConflict,
} from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import type { I18nKey } from "./i18n.js";
import {
  createCraftEmptyStreamIntro,
  createCraftVerifyIcon,
  resolveTimelineToneClass,
} from "./creator-craft/index.js";
import { auditedActionEvidenceFrames, buildPlaytestPolishPrompt, evidenceFrameLabel, selectPlayableEvidenceFrames, summarizeRevisionEvidence } from "./evidence.js";
import { projectSafeStreamingText, renderSafeMarkdown, sanitizeLocalPathsForDisplay } from "./markdown.js";
import type { SettingsModalTab } from "./settings-modal.js";
import type { StreamNote, TurnTimelineStep } from "./state.js";
import { applyStarterPrompt, resolveStarterPromptRecipes } from "./template-catalog.js";
import { buildFailureDiagnosisRepairPayload, buildFriendlyDiagnosisItems, humanizeDiagnosisItemZh } from "./turn-diagnosis.js";
import { loadWelcomeDraftAttachments } from "./composer-attachments.js";
import { resolveInterruptedTurnOriginalAttachments } from "./welcome-original.js";
import type { RevisionEvidenceResponse, StudioProjectSnapshot } from "./types.js";

type StreamViewContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "tuning" | "turns"
>;

export function createPlanDirectorSpecElement(
  spec: DirectorSpec | undefined,
  t: (key: I18nKey) => string,
): HTMLDetailsElement | null {
  if (!spec) return null;
  const sections: Array<{ label: string; text?: string; items?: readonly string[]; isChecklist?: boolean }> = [];
  const cleanSpecText = (raw: string | undefined): string =>
    raw ? sanitizeLocalPathsForDisplay(raw).trim() : "";
  const openingShot = cleanSpecText(spec.openingShot);
  if (openingShot) {
    sections.push({ label: t("plan.specOpeningShot"), text: openingShot });
  }
  const paletteAndLighting = cleanSpecText(spec.paletteAndLighting);
  if (paletteAndLighting) {
    sections.push({ label: t("plan.specPaletteLighting"), text: paletteAndLighting });
  }
  const landmarks = (spec.landmarksAndLife ?? []).map((item) => cleanSpecText(item)).filter(Boolean);
  if (landmarks.length > 0) {
    sections.push({ label: t("plan.specLandmarksLife"), items: landmarks });
  }
  const silhouettes = (spec.distinctSilhouettes ?? []).map((item) => cleanSpecText(item)).filter(Boolean);
  if (silhouettes.length > 0) {
    sections.push({ label: t("plan.specSilhouettes"), items: silhouettes });
  }
  const feelAndSecondaryMotion = cleanSpecText(spec.feelAndSecondaryMotion);
  if (feelAndSecondaryMotion) {
    sections.push({ label: t("plan.specFeelMotion"), text: feelAndSecondaryMotion });
  }
  const moduleContract = cleanSpecText(spec.moduleContract);
  if (moduleContract) {
    sections.push({ label: t("plan.specModuleContract"), text: moduleContract });
  }
  const checklist = (spec.verificationChecklist ?? []).map((item) => cleanSpecText(item)).filter(Boolean);
  if (checklist.length > 0) {
    sections.push({ label: t("plan.specVerificationChecklist"), items: checklist, isChecklist: true });
  }
  if (sections.length === 0) return null;

  const details = document.createElement("details");
  details.className = "plan-director-spec";
  details.open = true;

  const summary = document.createElement("summary");
  summary.className = "plan-director-spec-summary";
  const titleSpan = document.createElement("span");
  titleSpan.textContent = t("plan.directorSpecTitle");
  const countBadge = document.createElement("span");
  countBadge.className = "plan-director-spec-count";
  countBadge.textContent = `${sections.length}`;
  summary.append(titleSpan, countBadge);
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "plan-director-spec-body";
  for (const section of sections) {
    const itemEl = document.createElement("div");
    itemEl.className = "plan-director-spec-item";
    const labelEl = document.createElement("div");
    labelEl.className = "plan-director-spec-label";
    labelEl.textContent = section.label;
    itemEl.appendChild(labelEl);
    if (section.text) {
      const textEl = document.createElement("div");
      textEl.className = "plan-director-spec-text";
      textEl.textContent = section.text;
      itemEl.appendChild(textEl);
    } else if (section.items?.length) {
      const listEl = document.createElement("ul");
      listEl.className = section.isChecklist ? "plan-director-spec-list is-checklist" : "plan-director-spec-list";
      for (const entry of section.items) {
        const li = document.createElement("li");
        li.textContent = entry;
        listEl.appendChild(li);
      }
      itemEl.appendChild(listEl);
    }
    body.appendChild(itemEl);
  }
  details.appendChild(body);
  return details;
}

export function createStreamView(context: StreamViewContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    project: projectState,
    settings: settingsState,
    turn: turnState,
    stage: stageState,
  } = state;

  const localState = {
    boundProjectSessionId: null as string | null,
    fencedLiveTurnToken: null as string | null,
    restoredChatHistory: [] as ChatHistoryItem[],
    restoredInterruptedTurn: null as InterruptedTurnSummary | null,
    dismissedInterruptedAttemptIds: new Set<string>(),
    restoredChatHistorySeq: 0,
    streamNotes: [] as StreamNote[],
    liveTimelineExpanded: true,
    liveTimelineFollowBottom: true,
    liveTimelineScrollTop: 0,
    expandedTimelineNoteIds: new Set<string>(),
    expandedTurnVerifyNoteIds: new Set<string>(),
    turnVerifyEvidenceCache: new Map<string, RevisionEvidenceResponse>(),
    staleFailureAttemptIds: new Set<string>(),
    questionnaireAnswersById: new Map<string, Record<string, string | string[]>>(),
    submittedQuestionnaireIds: new Set<string>(),
    approvedPlanIds: new Set<string>(),
    submissionNoteIds: new Map<string, string>(),
    noteSubmissionKeyById: new Map<string, string>(),
    interruptedMissingAttachmentAttempts: new Set<string>(),
  };

  function resetSessionScopedState(nextSessionId: string | null): void {
    localState.boundProjectSessionId = nextSessionId;
    localState.restoredChatHistory = [];
    localState.restoredInterruptedTurn = null;
    localState.dismissedInterruptedAttemptIds.clear();
    localState.restoredChatHistorySeq++;
    localState.streamNotes = [];
    localState.expandedTimelineNoteIds.clear();
    localState.expandedTurnVerifyNoteIds.clear();
    localState.turnVerifyEvidenceCache.clear();
    localState.questionnaireAnswersById.clear();
    localState.submittedQuestionnaireIds.clear();
    localState.approvedPlanIds.clear();
    localState.submissionNoteIds.clear();
    localState.noteSubmissionKeyById.clear();
    localState.interruptedMissingAttachmentAttempts.clear();
    fenceLiveTurn();
  }

  function syncBoundProjectSession(snap: StudioProjectSnapshot | null): void {
    const nextSessionId = snap?.projectSessionId ?? null;
    if (localState.boundProjectSessionId !== null && localState.boundProjectSessionId !== nextSessionId) {
      resetSessionScopedState(nextSessionId);
      return;
    }
    if (nextSessionId !== null) {
      localState.boundProjectSessionId = nextSessionId;
    }
  }

  function addNote(
    role: "user" | "agent" | "divider",
    text: string,
    opts?: Partial<
      Pick<
        StreamNote,
        | "subtext"
        | "aiRevision"
        | "images"
        | "userAttachments"
        | "plan"
        | "questionnaire"
        | "planPrompt"
        | "planSelectedObject"
        | "planUserAttachments"
        | "failedDiagnosis"
        | "failedIntent"
        | "aiErrorDiagnosis"
        | "retryAction"
        | "resumeAction"
        | "timeline"
        | "timelineDurationSec"
        | "timelineStatus"
        | "actionLabel"
        | "onAction"
        | "secondaryActionLabel"
        | "onSecondaryAction"
        | "extraActions"
      >
    > & { submissionKey?: string },
  ): void {
    syncBoundProjectSession(projectState.snapshot);
    const submissionKey = opts?.submissionKey?.trim() || undefined;
    if (submissionKey) {
      const existingId = localState.submissionNoteIds.get(submissionKey);
      if (existingId) {
        const existingIdx = localState.streamNotes.findIndex((n) => n.id === existingId);
        if (existingIdx >= 0) {
          const prev = localState.streamNotes[existingIdx]!;
          localState.streamNotes[existingIdx] = {
            ...prev,
            role,
            text,
            ...(opts?.subtext ? { subtext: opts.subtext } : {}),
            ...(opts?.userAttachments?.length
              ? { userAttachments: opts.userAttachments }
              : prev.userAttachments
                ? { userAttachments: prev.userAttachments }
                : {}),
          };
          renderStream();
          return;
        }
      }
    }
    const id = `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    localState.streamNotes.push({
      id,
      role,
      text,
      ...(opts?.subtext ? { subtext: opts.subtext } : {}),
      ...(opts?.aiRevision !== undefined ? { aiRevision: opts.aiRevision } : {}),
      ...(opts?.images?.length ? { images: opts.images } : {}),
      ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
      ...(opts?.plan ? { plan: opts.plan } : {}),
      ...(opts?.questionnaire ? { questionnaire: opts.questionnaire } : {}),
      ...(opts?.planPrompt ? { planPrompt: opts.planPrompt } : {}),
      ...(opts?.planSelectedObject ? { planSelectedObject: opts.planSelectedObject } : {}),
      ...(opts?.planUserAttachments?.length ? { planUserAttachments: opts.planUserAttachments } : {}),
      ...(opts?.failedDiagnosis ? { failedDiagnosis: opts.failedDiagnosis } : {}),
      ...(opts?.failedIntent ? { failedIntent: opts.failedIntent } : {}),
      ...(opts?.aiErrorDiagnosis ? { aiErrorDiagnosis: opts.aiErrorDiagnosis } : {}),
      ...(opts?.retryAction ? { retryAction: opts.retryAction } : {}),
      ...(opts?.timeline?.length ? { timeline: opts.timeline } : {}),
      ...(opts?.timelineDurationSec !== undefined ? { timelineDurationSec: opts.timelineDurationSec } : {}),
      ...(opts?.timelineStatus ? { timelineStatus: opts.timelineStatus } : {}),
      ...(opts?.actionLabel && opts?.onAction
        ? { actionLabel: opts.actionLabel, onAction: opts.onAction }
        : {}),
      ...(opts?.secondaryActionLabel && opts?.onSecondaryAction
        ? { secondaryActionLabel: opts.secondaryActionLabel, onSecondaryAction: opts.onSecondaryAction }
        : {}),
      ...(opts?.extraActions?.length ? { extraActions: opts.extraActions } : {}),
    });
    if (submissionKey) {
      localState.submissionNoteIds.set(submissionKey, id);
      localState.noteSubmissionKeyById.set(id, submissionKey);
    }
    if (localState.streamNotes.length > 40) {
      const removed = localState.streamNotes.splice(0, localState.streamNotes.length - 40);
      for (const note of removed) {
        const key = localState.noteSubmissionKeyById.get(note.id);
        if (key) {
          localState.noteSubmissionKeyById.delete(note.id);
          if (localState.submissionNoteIds.get(key) === note.id) {
            localState.submissionNoteIds.delete(key);
          }
        }
      }
    }
    renderStream();
  }

  function removeNoteBySubmissionKey(submissionKey: string): void {
    const clean = submissionKey.trim();
    if (!clean) return;
    const id = localState.submissionNoteIds.get(clean);
    if (!id) return;
    localState.submissionNoteIds.delete(clean);
    localState.noteSubmissionKeyById.delete(id);
    const idx = localState.streamNotes.findIndex((n) => n.id === id);
    if (idx >= 0) {
      localState.streamNotes.splice(idx, 1);
      renderStream();
    }
  }

  function showWorkspaceEditConflict(snap: StudioProjectSnapshot, conflict: WorkspaceEditConflict): void {
    const { changedFiles, changedFileCount, reason } = conflict;
    const hiddenCount = changedFileCount - changedFiles.length;
    const files = changedFiles.length
      ? `涉及 ${changedFileCount} 个文件：${changedFiles.join("、")}${hiddenCount > 0 ? `，另有 ${hiddenCount} 个` : ""}。`
      : "";
    const isCurrent = () => projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching;
    const reveal = () => {
      if (isCurrent()) {
        void desktop.revealProjectInFolder({ workspaceDir: snap.workspaceDir }).catch((err) => {
          shell.showToast(`无法显示项目目录：${err instanceof Error ? err.message : String(err)}`);
        });
      }
    };
    const openCode = () => {
      if (!isCurrent()) return;
      const codePath = changedFiles.find((file) => /\.(?:[cm]?[jt]sx?|gd|json|md|txt|html|css|godot|tscn)$/i.test(file));
      if (codePath) void context.revisions.jumpToCodeFile(codePath, snap.projectSessionId);
      else shell.setActiveTab("code");
    };

    const canResolveOneClick =
      reason === "changed" && typeof desktop.resolveExternalWorkspaceChanges === "function";

    const resolveExternal = async (mode: "adopt" | "restore"): Promise<void> => {
      if (!isCurrent() || shell.isAnyWriteRunning() || !desktop.resolveExternalWorkspaceChanges) return;
      const curSnap = projectState.snapshot;
      if (!curSnap || curSnap.projectSessionId !== snap.projectSessionId) return;
      const origSessionId = curSnap.projectSessionId;
      const token = `ext-${Date.now().toString(36)}`;
      const capturedRetry =
        turnState.pendingConflictRetry?.projectSessionId === origSessionId
          ? turnState.pendingConflictRetry
          : null;
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = mode === "adopt" ? "同步外部修改并验收" : "备份并恢复上一版本";
      shell.updateStatusChrome();
      renderStream();
      let resumedRetry: (() => void) | null = null;
      try {
        const res = await desktop.resolveExternalWorkspaceChanges({
          projectId: curSnap.project.projectId,
          projectSessionId: origSessionId,
          expectedCasVersion: curSnap.pointers.casVersion,
          mode,
          turnToken: token,
        });
        if (projectState.snapshot?.projectSessionId !== origSessionId || projectState.projectSwitching) return;
        const latest = await context.projects.refreshSnapshot(origSessionId);
        if (projectState.snapshot?.projectSessionId !== origSessionId || projectState.projectSwitching) return;

        if (res.ok) {
          if (mode === "adopt" && res.revision && latest) {
            stage.setAbState(null);
            await context.preview.mountPreviewRevision({
              projectSessionId: origSessionId,
              revision: res.revision,
              captureFreeze: true,
            });
          } else if (mode === "restore") {
            context.revisions.resetWorkspaceCode({ keepDirtyDrafts: true });
          }
          const msg = mode === "adopt"
            ? (res.unchanged
                ? "工作区已同步，无需重复处理"
                : res.revision
                  ? `已保留外部修改并保存为 v${res.revision}`
                  : "已保留外部修改，可以继续操作")
            : (res.unchanged
                ? "工作区已是最新保存版本"
                : "已自动备份外部改动并恢复为上次版本");
          shell.showToast(msg, 3200);
          addNote("agent", msg, {
            ...(res.backupDir ? { subtext: `备份目录：${res.backupDir}` } : {}),
          });
          if (capturedRetry) {
            resumedRetry = capturedRetry.retry;
            if (turnState.pendingConflictRetry === capturedRetry) {
              turnState.pendingConflictRetry = null;
            }
          }
        } else if (res.turnResult?.failedDiagnosis) {
          addNote("agent", "外部修改暂时未能通过试玩检查，可以让 AI 帮你直接修好，或恢复到上次版本。", {
            failedDiagnosis: res.turnResult.failedDiagnosis,
            failedIntent: "修复我在外部编辑器中的修改，让游戏正常编译并通过试玩检查。",
          });
          shell.showToast("外部修改未通过试玩检查，已提供一键 AI 修复", 4000);
        } else {
          const detail = res.turnResult?.errorMessage ?? "无法完成同步";
          shell.showToast(`同步未完成：${detail}`, 4000);
        }
      } catch (err) {
        if (projectState.snapshot?.projectSessionId === origSessionId) {
          shell.showToast(`同步失败：${err instanceof Error ? err.message : String(err)}`, 4000);
        }
      } finally {
        if (turnState.activeTurnToken === token) {
          turnState.isMutatingTurn = false;
          turnState.activeTurnToken = null;
          turnState.activeTurnPhase = null;
          shell.updateStatusChrome();
        }
        if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
          context.tuning.renderTuningPanel();
          context.assets.renderAssetsPanel();
          context.revisions.renderVersionPopover();
          renderStream();
        }
      }
      if (resumedRetry) {
        resumedRetry();
      } else {
        context.turns.drainPromptQueueIfIdle();
      }
    };

    const title = reason === "sync_pending"
      ? "工作区待同步，本次操作已暂停。"
      : reason === "unverifiable"
        ? "无法确认工作区文件，本次操作已暂停。"
        : canResolveOneClick
          ? "发现项目文件在外部被改动了，已先帮你保住这些改动"
          : "检测到外部文件修改，本次操作已暂停。";
    const subtext = canResolveOneClick
      ? `${files}不用担心，你的修改都完好保留着；点下面任意一个按钮即可一键继续：`
      : `${files}磁盘上的文件已保留。可打开项目目录，先备份外部修改。`;

    if (canResolveOneClick) {
      addNote("agent", title, {
        subtext,
        extraActions: [
          {
            label: "保留外部修改并继续",
            variant: "primary",
            onClick: () => void resolveExternal("adopt"),
          },
          {
            label: "恢复上次版本并继续",
            variant: "outline",
            onClick: () => void resolveExternal("restore"),
          },
          {
            label: "在代码中查看",
            variant: "quiet",
            onClick: openCode,
          },
          {
            label: "打开项目目录",
            variant: "quiet",
            onClick: reveal,
          },
        ],
      });
    } else {
      addNote("agent", title, {
        subtext,
        actionLabel: "打开项目目录",
        onAction: reveal,
        ...(reason !== "sync_pending" ? {
          secondaryActionLabel: "在代码中查看",
          onSecondaryAction: openCode,
        } : {}),
      });
    }
    shell.showToast(title, 4200);
  }

  function showWorkspaceRecoveryBackup(snap: StudioProjectSnapshot): void {
    const backupDir = snap.workspaceBackupDir;
    if (!backupDir) return;
    const backupPath = `${snap.workspaceDir.replace(/[/\\]$/, "")}/${backupDir}`;
    addNote("agent", "工作区已恢复同步，同步前的文件已保留。", {
      subtext: backupPath,
      actionLabel: "复制备份路径",
      onAction: () => void shell.copyTextWithToast(backupPath, "工作区备份路径"),
    });
  }

  function openSafeExternalLink(url: string): void {
    if (typeof desktop.openExternalUrl === "function") {
      void desktop.openExternalUrl({ url }).catch((err) => {
        shell.showToast(`打开链接失败：${err instanceof Error ? err.message : String(err)}`);
      });
    } else {
      void shell.copyTextWithToast(url, "外部链接");
    }
  }

  function renderProse(container: HTMLElement, text: string): void {
    container.classList.add("md-prose");
    renderSafeMarkdown(container, text, openSafeExternalLink);
  }

  function formatLiveTimerWithActivity(elapsedSec: number): string {
    const base = formatElapsedShort(elapsedSec);
    const lastMs = turnState.lastActivityAtMs;
    if (!lastMs) return base;
    const idleSec = Math.max(0, Math.floor((Date.now() - lastMs) / 1000));
    if (idleSec < 5) return `${base} · 刚刚活跃`;
    return `${base} · ${formatElapsedShort(idleSec)}前活跃`;
  }

  async function refreshChatHistory(snap: StudioProjectSnapshot): Promise<void> {
    syncBoundProjectSession(projectState.snapshot);
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === snap.projectSessionId &&
      projectState.snapshot.project.projectId === snap.project.projectId &&
      projectState.snapshot.pointers.casVersion === snap.pointers.casVersion;
    if (!isCurrent() || typeof desktop.getChatHistory !== "function") return;
    const reqSeq = ++localState.restoredChatHistorySeq;
    try {
      const res = await desktop.getChatHistory({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (
        reqSeq !== localState.restoredChatHistorySeq ||
        localState.boundProjectSessionId !== snap.projectSessionId ||
        !isCurrent() || res.revision !== (snap.pointers.previewRev ?? 0)
      ) {
        return;
      }
      localState.restoredChatHistory = Array.isArray(res.items) ? res.items : [];
      localState.restoredInterruptedTurn = res.interruptedTurn ?? null;
      // Reconcile any provisional submission-keyed user bubbles against authoritative chat history
      // so the same submission never appears twice after history reload.
      if (localState.restoredChatHistory.length > 0 && localState.submissionNoteIds.size > 0) {
        const restoredUserTexts = new Set(
          localState.restoredChatHistory
            .filter((item) => item.role === "user")
            .map((item) => item.text.trim()),
        );
        localState.streamNotes = localState.streamNotes.filter((note) => {
          if (note.role !== "user") return true;
          const key = localState.noteSubmissionKeyById.get(note.id);
          if (!key) return true;
          if (!restoredUserTexts.has(note.text.trim())) return true;
          localState.noteSubmissionKeyById.delete(note.id);
          if (localState.submissionNoteIds.get(key) === note.id) {
            localState.submissionNoteIds.delete(key);
          }
          return false;
        });
      }
      renderStream();
    } catch {
      // Keep any conversation already visible when a history read fails.
    }
  }

  function formatElapsedShort(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    if (s < 60) return `${String(s).padStart(2, "0")}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m${String(rem).padStart(2, "0")}s`;
  }

  function formatDurationMs(ms: number): string {
    if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function createTimelineStepElement(step: TurnTimelineStep): HTMLDivElement {
    const row = document.createElement("div");
    row.className = `timeline-step ${step.status}`;

    const top = document.createElement("div");
    top.className = "timeline-step-row";

    const icon = document.createElement("span");
    icon.className = "timeline-icon";
    icon.textContent = step.status === "running" ? "▸" : step.status === "error" ? "✕" : "✓";

    const lbl = document.createElement("span");
    lbl.className = "timeline-step-label";
    lbl.textContent = sanitizeLocalPathsForDisplay(step.label) || "处理中";
    top.append(icon, lbl);

    const safeTarget = step.target ? sanitizeLocalPathsForDisplay(step.target) : "";
    if (safeTarget) {
      const tgt = document.createElement("span");
      tgt.className = "timeline-step-target";
      tgt.textContent = safeTarget;
      tgt.title = safeTarget;
      top.appendChild(tgt);
    }

    const meta = document.createElement("span");
    meta.className = "timeline-step-meta";
    if (step.durationMs !== undefined && step.status !== "running") {
      const dur = document.createElement("span");
      dur.textContent = formatDurationMs(step.durationMs);
      meta.appendChild(dur);
    }
    if (step.kind === "tool" && step.status !== "running") {
      const badge = document.createElement("span");
      badge.className = `timeline-ok-badge ${step.status === "done" ? "ok" : "fail"}`;
      badge.textContent = step.status === "done" ? "OK" : "FAIL";
      meta.appendChild(badge);
    }
    if (meta.childElementCount > 0) {
      top.appendChild(meta);
    }

    row.appendChild(top);

    const rawDetailText = step.summary || step.snippet;
    const detailText = rawDetailText ? sanitizeLocalPathsForDisplay(rawDetailText) : "";
    if (detailText) {
      const det = document.createElement("div");
      det.className = "timeline-step-detail";
      det.textContent = detailText;
      row.appendChild(det);
    }
    return row;
  }

  function createTimelineCardElement(opts: {
    steps: readonly TurnTimelineStep[];
    isLive: boolean;
    expanded: boolean;
    headline: string;
    elapsedSec: number;
    overallStatus: "running" | "done" | "error" | "cancelled";
    onToggle: () => void;
  }): HTMLDivElement {
    const card = document.createElement("div");
    card.className = `timeline-card pm-craft-step-capsule ${resolveTimelineToneClass(opts.overallStatus)}${opts.isLive ? " is-live" : ""}`;

    const head = document.createElement("button");
    head.type = "button";
    head.className = "timeline-head";
    head.setAttribute("aria-expanded", String(opts.expanded));

    const left = document.createElement("span");
    left.className = "timeline-head-left";
    const dot = document.createElement("span");
    dot.className =
      opts.overallStatus === "running"
        ? "status-dot pulse"
        : opts.overallStatus === "error"
          ? "status-dot rose"
          : opts.overallStatus === "cancelled"
            ? "status-dot amber"
            : "status-dot";
    const titleEl = document.createElement("span");
    titleEl.className = "timeline-headline";
    titleEl.textContent = opts.headline;
    left.append(dot, titleEl);

    const right = document.createElement("span");
    right.className = "timeline-head-right";
    const timerEl = document.createElement("span");
    timerEl.className = "timeline-timer";
    timerEl.textContent = formatElapsedShort(opts.elapsedSec);
    const countEl = document.createElement("span");
    countEl.className = "timeline-count-pill";
    countEl.textContent = `${opts.steps.length} 步`;
    const chev = document.createElement("span");
    chev.textContent = opts.expanded ? "▾" : "▸";
    right.append(timerEl, countEl, chev);

    head.append(left, right);
    head.addEventListener("click", opts.onToggle);
    card.appendChild(head);

    if (opts.expanded && opts.steps.length > 0) {
      const body = document.createElement("div");
      body.className = "timeline-body";
      for (const step of opts.steps) {
        body.appendChild(createTimelineStepElement(step));
      }
      card.appendChild(body);
    }

    return card;
  }

  function createFailureDiagnosisCardElement(
    diagnosis: FailedPlaytestDiagnosis,
    opts?: { selectedObject?: StableObjectRef; originalIntent?: string; userAttachments?: UserPromptImageAttachment[] },
  ): HTMLDivElement {
    const card = document.createElement("div");
    card.className = "failure-diagnosis-card";

    const head = document.createElement("div");
    head.className = "failure-diag-head";
    const stageBadge = document.createElement("span");
    stageBadge.className = "failure-stage-badge";
    stageBadge.textContent =
      diagnosis.stage === "validation"
        ? "静态校验未通过"
        : diagnosis.stage === "build"
          ? "构建编译失败"
          : "试玩验收未通过";
    const safeBadge = document.createElement("span");
    safeBadge.className = "failure-safe-badge";
    safeBadge.textContent = "已安全保留上一可玩版本";
    const headline = document.createElement("strong");
    headline.className = "failure-diag-headline";
    const safeHeadlineZh = diagnosis.headlineZh ? sanitizeLocalPathsForDisplay(diagnosis.headlineZh).trim() : "";
    headline.textContent =
      safeHeadlineZh ||
      (diagnosis.stage === "build"
        ? "这一版代码构建未通过"
        : diagnosis.stage === "validation"
          ? "这一版项目配置校验未通过"
          : "这一版试玩验收未通过");
    head.append(stageBadge, safeBadge, headline);
    card.appendChild(head);

    const rawSummary = diagnosis.summaryZh ? sanitizeLocalPathsForDisplay(diagnosis.summaryZh).trim() : "";
    const summaryText =
      rawSummary && /[\u4e00-\u9fff]/.test(rawSummary) && !/^\[(?:Gate|PageError|ConsoleError)\]/i.test(rawSummary)
        ? rawSummary
        : (rawSummary ? sanitizeLocalPathsForDisplay(humanizeDiagnosisItemZh(rawSummary)).trim() : "") ||
          "本轮改动暂未通过自动检查，上一可玩版本已安全保留，可点击下方按钮让 AI 自动修复。";
    const summary = document.createElement("div");
    summary.className = "failure-diag-summary";
    summary.textContent = summaryText;
    card.appendChild(summary);

    const friendlyItems = buildFriendlyDiagnosisItems(diagnosis)
      .map((item) => sanitizeLocalPathsForDisplay(item).trim())
      .filter(Boolean);
    if (friendlyItems.length > 0) {
      const ul = document.createElement("ul");
      ul.className = "failure-diag-list";
      for (const item of friendlyItems) {
        const li = document.createElement("li");
        li.textContent = item;
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }

    if (diagnosis.frames.length > 0) {
      const grid = document.createElement("div");
      grid.className = "failure-frames-grid";
      for (const frame of diagnosis.frames) {
        const vpLabel =
          frame.viewportId === "mobile" || /mobile/i.test(frame.name) ? "移动端" : "桌面端";
        const frameName = sanitizeLocalPathsForDisplay(frame.name);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "failure-frame-btn";
        btn.title = `点击放大查看${vpLabel}失败截图${frameName ? `（${frameName}）` : ""}`;
        const img = document.createElement("img");
        img.src = frame.dataUrl;
        img.alt = `${vpLabel}失败截图`;
        const badge = document.createElement("span");
        badge.className = "failure-frame-badge";
        badge.textContent = vpLabel;
        btn.append(img, badge);
        btn.addEventListener("click", () => {
          context.assets.openAssetLightbox(
            `${vpLabel}失败截图`,
            [safeHeadlineZh || "失败截图", frameName].filter(Boolean).join(" · "),
            frame.dataUrl,
          );
        });
        grid.appendChild(btn);
      }
      card.appendChild(grid);
    }

    const rawSeen = new Set<string>();
    const rawLines: string[] = [];
    const pushRawLine = (prefix: string, raw: string) => {
      const trimmed = sanitizeLocalPathsForDisplay(raw).trim();
      if (!trimmed) return;
      const formatted = /^\[(?:Gate|PageError|ConsoleError|Build|Validation)\]/i.test(trimmed)
        ? trimmed
        : `${prefix} ${trimmed}`;
      if (rawSeen.has(formatted)) return;
      rawSeen.add(formatted);
      rawLines.push(formatted);
    };
    for (const r of diagnosis.rawReasons) pushRawLine("[Gate]", r);
    for (const e of diagnosis.pageErrors) pushRawLine("[PageError]", e);
    for (const e of diagnosis.consoleErrors) pushRawLine("[ConsoleError]", e);
    if (rawLines.length > 0) {
      const details = document.createElement("details");
      details.className = "failure-raw-details";
      details.open = false;
      const sum = document.createElement("summary");
      sum.textContent = `查看技术详情（${rawLines.length} 条原始日志）`;
      const pre = document.createElement("pre");
      pre.className = "failure-raw-pre";
      pre.textContent = rawLines.join("\n");
      details.append(sum, pre);
      card.appendChild(details);
    }

    const actions = document.createElement("div");
    actions.className = "failure-diag-actions";
    const repairBtn = document.createElement("button");
    repairBtn.type = "button";
    repairBtn.className = "primary-btn failure-repair-btn";
    const canResume = () => {
      const snap = projectState.snapshot;
      const baseline = diagnosis.baseline;
      if (!snap || !baseline || !diagnosis.candidateSourceRev || localState.staleFailureAttemptIds.has(baseline.attemptId)) return false;
      const revision = snap.pointers.previewRev ?? 0;
      const source = revision > 0
        ? snap.revisions.find((record) => record.revision === revision)?.sourceRev
        : snap.syncState.baselineSourceRev;
      return baseline.baseRevision === revision && baseline.baseCasVersion === snap.pointers.casVersion &&
        baseline.baseSourceRev === source;
    };
    const resumesCandidate = canResume();
    const currentRev = projectState.snapshot?.pointers.previewRev;
    repairBtn.textContent = resumesCandidate ? "带上报错让 AI 定向续修"
      : currentRev ? `基于当前 v${currentRev} 重新修改` : "基于当前项目重新修改";
    if (!resumesCandidate && diagnosis.candidateSourceRev) {
      const hint = document.createElement("div");
      hint.className = "agent-muted";
      hint.textContent = "旧候选无法在当前版本续修。可以带上原诊断，从当前代码开始修改。";
      card.appendChild(hint);
    }
    repairBtn.disabled = shell.isAnyWriteRunning() || Boolean(stage.getAbState()?.active);
    repairBtn.addEventListener("click", () => {
      if (resumesCandidate && !canResume()) {
        renderStream();
        shell.showToast("项目版本已变更，请基于当前版本重新修改。");
        return;
      }
      if (!context.turns.getTurnReadyProject()) return;
      if (!context.settings.isAiReady()) {
        shell.showToast("请先连接 AI 引擎再发起定向续修");
        void context.settings.openAiSettingsModal();
        return;
      }
      const { prompt, ...resume } = buildFailureDiagnosisRepairPayload(diagnosis, resumesCandidate, opts?.originalIntent);
      context.turns.setComposerMode("execute");
      addNote("user", `${repairBtn.textContent}：${safeHeadlineZh || "试玩验收未通过"}`);
      void context.turns.runAiAgentTurn(prompt, {
        ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
        ...(opts?.originalIntent ? { originalIntent: opts.originalIntent } : {}),
        ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
        ...resume,
      });
    });
    actions.appendChild(repairBtn);
    card.appendChild(actions);

    return card;
  }

  function getCurrentAiErrorContext(): {
    engine: string;
    providerId?: string;
    modelId?: string;
  } {
    const s = settingsState.aiSettings;
    if (s.activeEngine === "codex-cli") {
      return {
        engine: "codex-cli",
        providerId: "codex-cli",
        ...(s.codex.modelId ? { modelId: s.codex.modelId } : {}),
      };
    }
    if (s.activeEngine === "claude-code") {
      return {
        engine: "claude-code",
        providerId: "claude-code",
        ...(s.claudeCode?.modelId ? { modelId: s.claudeCode.modelId } : {}),
      };
    }
    if (s.activeEngine === "acp-cli") {
      const agentId = s.acp?.activeAgentId || "antigravity";
      const agentCfg = s.acp?.agents?.[agentId];
      return {
        engine: "acp-cli",
        providerId: agentId === "antigravity" ? "antigravity-cli" : agentId,
        ...(agentCfg?.modelId ? { modelId: agentCfg.modelId } : {}),
      };
    }
    return {
      engine: "pi-byok",
      providerId: s.byok.providerId,
      modelId: s.byok.modelId,
    };
  }

  function getAiErrorCategoryLabelZh(category: AiRequestErrorDiagnosis["category"]): string {
    switch (category) {
      case "auth":
        return "鉴权失败";
      case "quota":
        return "额度不足";
      case "rate_limit":
        return "频率限制";
      case "context_length":
        return "上下文超限";
      case "network":
        return "网络异常";
      case "cli_unavailable":
        return "本机 CLI";
      case "provider_disabled":
        return "服务商已停用";
      case "server":
        return "服务端异常";
      default:
        return "AI 异常";
    }
  }

  function createAiErrorDiagnosisCardElement(
    diag: AiRequestErrorDiagnosis,
    onRetry?: () => void,
    onResume?: () => void,
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = "ai-error-card";

    const head = document.createElement("div");
    head.className = "ai-error-head";
    const badge = document.createElement("span");
    badge.className = "ai-error-badge";
    badge.textContent =
      diag.category === "network" && /超时/.test(diag.titleZh)
        ? "响应超时"
        : getAiErrorCategoryLabelZh(diag.category);
    const title = document.createElement("strong");
    title.className = "ai-error-title";
    title.textContent = sanitizeLocalPathsForDisplay(diag.titleZh) || "AI 请求异常";
    head.append(badge, title);
    if (diag.httpStatus) {
      const statusBadge = document.createElement("span");
      statusBadge.className = "ai-error-status";
      statusBadge.textContent = `HTTP ${diag.httpStatus}`;
      head.appendChild(statusBadge);
    }
    card.appendChild(head);

    const guidance = document.createElement("div");
    guidance.className = "ai-error-guidance";
    guidance.textContent = sanitizeLocalPathsForDisplay(diag.guidanceZh);
    card.appendChild(guidance);

    const safeRawMessage = sanitizeLocalPathsForDisplay(diag.rawMessage);
    const snippetText = safeRawMessage.replace(/\s+/g, " ").trim();
    const needsFullDetails = safeRawMessage.length > 220 || safeRawMessage.includes("\n");
    if (snippetText) {
      const snippet = document.createElement("div");
      snippet.className = "ai-error-raw-snippet";
      snippet.textContent = needsFullDetails ? `${snippetText.slice(0, 220)}…` : snippetText;
      card.appendChild(snippet);
    }

    const actions = document.createElement("div");
    actions.className = "ai-error-actions";
    if (diag.suggestedSettingsTab) {
      const settingsBtn = document.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "primary-btn";
      settingsBtn.textContent =
        diag.suggestedSettingsTab === "providers"
          ? "打开「服务商」设置"
          : diag.suggestedSettingsTab === "godot"
            ? "打开 Godot 设置"
            : "打开「对话大脑」设置";
      settingsBtn.addEventListener("click", () => {
        const target: SettingsModalTab =
          diag.suggestedSettingsTab === "godot" ? "godot-4" : diag.suggestedSettingsTab!;
        void context.settings.openAiSettingsModal(target);
      });
      actions.appendChild(settingsBtn);
    }
    if (diag.category === "context_length") {
      const compactBtn = document.createElement("button");
      compactBtn.type = "button";
      compactBtn.className = "primary-btn";
      compactBtn.textContent = "一键压缩上下文";
      compactBtn.disabled = shell.isAnyWriteRunning();
      compactBtn.addEventListener("click", () => {
        void context.turns.handleCompactChatSession();
      });
      actions.appendChild(compactBtn);
    }
    if (onResume) {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.className = "primary-btn";
      resumeBtn.textContent = "继续上次进度";
      resumeBtn.disabled = shell.isAnyWriteRunning();
      resumeBtn.addEventListener("click", onResume);
      actions.appendChild(resumeBtn);
    }
    if (onRetry) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "outline-btn";
      retryBtn.textContent = "重试本轮";
      retryBtn.disabled = shell.isAnyWriteRunning();
      retryBtn.addEventListener("click", onRetry);
      actions.appendChild(retryBtn);
    }
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "outline-btn";
    copyBtn.textContent = "复制脱敏诊断";
    copyBtn.addEventListener("click", () => {
      void shell.writeClipboardText(scrubCredentialPatterns(sanitizeLocalPathsForDisplay(diag.diagnosticText)))
        .then(() => shell.showToast("已复制脱敏诊断信息"))
        .catch(() => shell.showToast("复制失败，请展开下方原始报错手动复制", 3200));
    });
    actions.appendChild(copyBtn);
    card.appendChild(actions);

    if (needsFullDetails) {
      const details = document.createElement("details");
      details.className = "failure-raw-details";
      const sum = document.createElement("summary");
      sum.textContent = "展开完整原始错误详情";
      const pre = document.createElement("pre");
      pre.className = "failure-raw-pre";
      pre.textContent = safeRawMessage;
      details.append(sum, pre);
      card.appendChild(details);
    }

    return card;
  }

  let liveAssistant: {
    sessionId: string | null;
    turnToken: string | null;
    card: HTMLDivElement;
    prose: HTMLDivElement;
    timeline?: HTMLDivElement;
    timelineHead?: HTMLButtonElement;
    timelineHeadline?: HTMLSpanElement;
    timelineTimer?: HTMLSpanElement;
    timelineCount?: HTMLSpanElement;
    timelineChev?: HTMLSpanElement;
    timelineWait?: HTMLDivElement;
    timelineBody?: HTMLDivElement;
    syncingTimelineScroll?: boolean;
  } | null = null;

  function formatAgentWaitLabel(wait: NonNullable<typeof turnState.liveWaitState>): string {
    if (wait.state === "extended") {
      if (wait.phase === "tool") return "当前工具耗时较长，仍在运行中";
      if (wait.phase === "approval") return "等待本机权限确认耗时较长";
      return "这一步耗时较长，仍在等待结果";
    }
    if (wait.phase === "tool") return "工具仍在运行中，正在等待返回…";
    if (wait.phase === "approval") return "正在等待本机权限确认…";
    return "正在等待 AI 返回，可能在生成代码或工具参数…";
  }

  function syncLiveWaitBanner(live: NonNullable<typeof liveAssistant>): void {
    const el = live.timelineWait;
    if (!el) return;
    const wait = turnState.liveWaitState;
    if (wait) {
      el.hidden = false;
      el.classList.toggle("is-extended", wait.state === "extended");
      el.dataset.waitState = wait.state;
      el.dataset.waitPhase = wait.phase;
      el.textContent = formatAgentWaitLabel(wait);
      return;
    }
    if (turnState.isMutatingTurn && !turnState.liveStreamText) {
      const refMs = turnState.lastActivityAtMs ?? turnState.activeTurnStartedAtMs;
      const silentMs = refMs ? Math.max(0, Date.now() - refMs) : 0;
      if (silentMs >= 10_000) {
        const isExtended = silentMs >= 30_000;
        el.hidden = false;
        el.classList.toggle("is-extended", isExtended);
        el.dataset.waitState = isExtended ? "extended" : "quiet";
        el.dataset.waitPhase = "provider";
        el.textContent = isExtended
          ? "这一步耗时较长，仍在等待结果"
          : "正在等待 AI 返回，可能在生成代码或工具参数…";
        return;
      }
    }
    el.hidden = true;
    el.classList.remove("is-extended");
    delete el.dataset.waitState;
    delete el.dataset.waitPhase;
    el.textContent = "";
  }

  function isChatNearBottom(): boolean {
    const chat = dom.chatScroll;
    return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 64;
  }

  function isTimelineBodyNearBottom(body: HTMLDivElement): boolean {
    return body.scrollHeight - body.scrollTop - body.clientHeight <= 24;
  }

  function syncLiveTimelineBodyScroll(live: NonNullable<typeof liveAssistant>): void {
    const body = live.timelineBody;
    if (!body || body.hidden) return;
    live.syncingTimelineScroll = true;
    if (localState.liveTimelineFollowBottom) {
      body.scrollTop = body.scrollHeight;
      localState.liveTimelineScrollTop = body.scrollTop;
    } else {
      const maxTop = Math.max(0, body.scrollHeight - body.clientHeight);
      body.scrollTop = Math.min(localState.liveTimelineScrollTop, maxTop);
    }
    live.syncingTimelineScroll = false;
  }

  function ensureLiveTimelineElements(live: NonNullable<typeof liveAssistant>): void {
    if (live.timeline) return;
    const timeline = document.createElement("div");
    timeline.className = "timeline-card pm-craft-step-capsule is-running is-live";

    const head = document.createElement("button");
    head.type = "button";
    head.className = "timeline-head";

    const left = document.createElement("span");
    left.className = "timeline-head-left";
    const dot = document.createElement("span");
    dot.className = "status-dot pulse";
    const titleEl = document.createElement("span");
    titleEl.className = "timeline-headline";
    left.append(dot, titleEl);

    const right = document.createElement("span");
    right.className = "timeline-head-right";
    const timerEl = document.createElement("span");
    timerEl.className = "timeline-timer";
    const countEl = document.createElement("span");
    countEl.className = "timeline-count-pill";
    const chev = document.createElement("span");
    right.append(timerEl, countEl, chev);

    head.append(left, right);
    head.addEventListener("click", () => {
      localState.liveTimelineExpanded = !localState.liveTimelineExpanded;
      if (localState.liveTimelineExpanded) {
        localState.liveTimelineFollowBottom = true;
      }
      renderLiveStream("timeline");
    });

    const waitEl = document.createElement("div");
    waitEl.className = "timeline-wait-banner";
    waitEl.hidden = true;

    const body = document.createElement("div");
    body.className = "timeline-body";
    body.hidden = true;
    body.addEventListener(
      "scroll",
      () => {
        if (live.syncingTimelineScroll) return;
        localState.liveTimelineFollowBottom = isTimelineBodyNearBottom(body);
        localState.liveTimelineScrollTop = body.scrollTop;
      },
      { passive: true },
    );

    timeline.append(head, waitEl, body);
    live.card.prepend(timeline);
    live.timeline = timeline;
    live.timelineHead = head;
    live.timelineHeadline = titleEl;
    live.timelineTimer = timerEl;
    live.timelineCount = countEl;
    live.timelineChev = chev;
    live.timelineWait = waitEl;
    live.timelineBody = body;
  }

  function discardLiveAssistant(): void {
    liveAssistant?.card.remove();
    liveAssistant = null;
  }

  function fenceLiveTurn(): void {
    // The controller owns the accumulated text. A render or timer can still run
    // before the controller settles, so discarding only the DOM is insufficient.
    const token = liveAssistant?.turnToken ?? turnState.activeTurnToken;
    if (token) localState.fencedLiveTurnToken = token;
    discardLiveAssistant();
  }

  function renderLiveStream(update: "all" | "timeline" | "text" | "tick" | "wait" = "all"): void {
    const snap = projectState.snapshot;
    syncBoundProjectSession(snap);
    const turnToken = turnState.activeTurnToken;
    if (turnState.activeTurnCancelledLocally) {
      fenceLiveTurn();
      return;
    }
    if (
      !snap ||
      projectState.projectSwitching ||
      !turnToken ||
      localState.fencedLiveTurnToken === turnToken ||
      !turnState.isMutatingTurn ||
      (!turnState.liveStreamText && !turnState.liveTimeline.length && !turnState.liveStreamSteps.length)
    ) {
      discardLiveAssistant();
      return;
    }
    if (
      liveAssistant &&
      (liveAssistant.sessionId !== snap.projectSessionId ||
        liveAssistant.turnToken !== turnToken)
    ) {
      discardLiveAssistant();
    }
    const follow = isChatNearBottom();
    if (!liveAssistant) {
      const card = document.createElement("div");
      card.className = "live-stream-card";
      const prose = document.createElement("div");
      prose.className = "agent-prose";
      prose.hidden = true;
      card.appendChild(prose);
      liveAssistant = {
        sessionId: snap.projectSessionId,
        turnToken,
        card,
        prose,
      };
    }
    const live = liveAssistant;
    const reattached = live.card.parentElement !== dom.chatScroll;
    if (reattached) dom.chatScroll.appendChild(live.card);

    const elapsedSec = turnState.activeTurnStartedAtMs
      ? Math.max(0, Math.floor((Date.now() - turnState.activeTurnStartedAtMs) / 1000))
      : 0;

    if (update === "tick" && live.timeline && live.timelineTimer) {
      live.timelineTimer.textContent = formatLiveTimerWithActivity(elapsedSec);
      syncLiveWaitBanner(live);
      if (reattached) syncLiveTimelineBodyScroll(live);
      return;
    }

    if (update === "wait" && live.timeline && live.timelineWait) {
      syncLiveWaitBanner(live);
      return;
    }

    if (update !== "text" || !live.timeline) {
      const hadLiveTimeline = Boolean(live.timeline);
      ensureLiveTimelineElements(live);
      const body = live.timelineBody!;
      if (hadLiveTimeline && !reattached && !body.hidden && body.scrollHeight > body.clientHeight + 2) {
        localState.liveTimelineFollowBottom = isTimelineBodyNearBottom(body);
        localState.liveTimelineScrollTop = body.scrollTop;
      }

      const activeStep =
        [...turnState.liveTimeline].reverse().find((s) => s.status === "running") ??
        turnState.liveTimeline[turnState.liveTimeline.length - 1];
      const safeActiveLabel = activeStep ? sanitizeLocalPathsForDisplay(activeStep.label) || "AI 正在处理…" : "";
      const safeActiveTarget = activeStep?.target ? sanitizeLocalPathsForDisplay(activeStep.target) : "";
      const safeActivePhase = turnState.activeTurnPhase ? sanitizeLocalPathsForDisplay(turnState.activeTurnPhase) : "";
      const headline = activeStep
        ? safeActiveTarget
          ? `${safeActiveLabel} · ${safeActiveTarget}`
          : safeActiveLabel
        : safeActivePhase
          ? `正在${safeActivePhase}…`
          : "AI 正在处理…";

      const timelineSteps: TurnTimelineStep[] =
        turnState.liveTimeline.length > 0
          ? turnState.liveTimeline
          : turnState.liveStreamSteps.map((s, idx, arr) => ({
              id: `legacy-step-${idx}`,
              kind: "phase",
              label: s,
              status: idx === arr.length - 1 ? "running" : "done",
              startedAtMs: turnState.activeTurnStartedAtMs ?? Date.now(),
            }));

      live.timelineHead!.setAttribute("aria-expanded", String(localState.liveTimelineExpanded));
      live.timelineHeadline!.textContent = headline;
      live.timelineTimer!.textContent = formatLiveTimerWithActivity(elapsedSec);
      live.timelineCount!.textContent = `${timelineSteps.length} 步`;
      live.timelineChev!.textContent = localState.liveTimelineExpanded ? "▾" : "▸";
      syncLiveWaitBanner(live);

      const showBody = localState.liveTimelineExpanded && timelineSteps.length > 0;
      body.hidden = !showBody;
      if (showBody) {
        body.replaceChildren(...timelineSteps.map((step) => createTimelineStepElement(step)));
        syncLiveTimelineBodyScroll(live);
        if (localState.liveTimelineFollowBottom) {
          requestAnimationFrame(() => {
            if (liveAssistant === live && localState.liveTimelineFollowBottom) {
              syncLiveTimelineBodyScroll(live);
            }
          });
        }
      }
    } else if (reattached) {
      syncLiveTimelineBodyScroll(live);
    }

    if (update !== "timeline") {
      const safeLiveText = projectSafeStreamingText(turnState.liveStreamText);
      live.prose.hidden = !safeLiveText;
      live.prose.textContent = safeLiveText;
    }
    if (follow) dom.chatScroll.scrollTop = dom.chatScroll.scrollHeight;
  }

  function populateProofDrawer(
    drawer: HTMLElement,
    snap: StudioProjectSnapshot,
    rev: StudioProjectSnapshot["revisions"][number],
    cached: RevisionEvidenceResponse | undefined,
  ): void {
    if (!cached) {
      const loading = document.createElement("div");
      loading.className = "agent-muted";
      loading.textContent = "正在加载试玩截图…";
      drawer.appendChild(loading);
      return;
    }
    const proof = summarizeRevisionEvidence(cached.evidence);
    const thumbs = document.createElement("div");
    thumbs.className = "proof-thumbs";
    const playableFrames = selectPlayableEvidenceFrames(cached.frames);
    const displayed = playableFrames.length
      ? playableFrames.map((f) => ({ label: evidenceFrameLabel(f.name), dataUrl: f.dataUrl }))
      : context.revisions.selectFourEvidenceFrames(cached.frames);
    for (const frame of [...displayed, ...auditedActionEvidenceFrames(cached)]) {
      const box = document.createElement("button");
      box.type = "button";
      box.className = "pthumb";
      box.setAttribute("aria-label", "放大 " + frame.label);
      const img = document.createElement("img");
      img.src = frame.dataUrl;
      img.alt = "";
      const cap = document.createElement("span");
      cap.textContent = frame.label;
      box.append(img, cap);
      const draftFeedback = rev.revision !== snap.pointers.previewRev ? undefined : () => {
        if (!shell.isCurrentWorkspaceRevision(snap)) {
          shell.showToast("当前试玩版本已变更，请打开最新版本的试玩帧。");
          return;
        }
        const attachment = context.turns.addComposerDataUrlAttachment(
          frame.dataUrl, `v${rev.revision}-${frame.label}.png`,
        );
        if (!attachment.ok) {
          shell.showToast(attachment.reason);
          return;
        }
        context.assets.closeAssetLightbox();
        if (dom.composerInput.value.trim()) dom.composerInput.focus();
        else context.turns.setComposerPromptText(
          `请看附件中 v${rev.revision} 的「${frame.label}」这帧。保留原有玩法；我实际遇到的问题是：`,
        );
      };
      box.addEventListener("click", () => {
        context.assets.openInspectionLightbox(
          `v${rev.revision} · ${frame.label}`, "自动试玩原图 · 手机为模拟触控",
          frame.dataUrl, box, draftFeedback,
        );
      });
      thumbs.appendChild(box);
    }
    drawer.appendChild(thumbs);

    const meta = document.createElement("div");
    meta.className = "proof-meta";
    const passed = cached.evidence.assertions.filter((a) => a.passed).length;
    const total = cached.evidence.assertions.length;
    const leftTxt = document.createElement("span");
    leftTxt.textContent = `自动断言 ${passed}/${total} · ${cached.frames.length} 帧 · 点击看原图`;
    meta.append(leftTxt);
    if (proof.qualityGaps.length) {
      const gaps = document.createElement("p");
      gaps.className = "agent-muted";
      gaps.textContent = "待验证：" + proof.qualityGaps.join("、");
      drawer.appendChild(gaps);
    }
    const probe = cached.evidence.experienceProbe;
    if (probe) {
      const intent = document.createElement("p");
      intent.textContent = probe.action + " · " + probe.expected;
      drawer.appendChild(intent);
    }
    if (playableFrames.length && rev.revision === snap.pointers.previewRev) {
      const polish = document.createElement("button");
      polish.className = "outline-btn";
      polish.textContent = "用试玩画面打磨";
      polish.disabled = shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap);
      polish.addEventListener("click", () => {
        if (!shell.isCurrentWorkspaceRevision(snap) || shell.isAnyWriteRunning()) return;
        const userAttachments = playableFrames.map((frame, index) => ({
          id: "proof-v" + rev.revision + "-" + index, name: frame.name, mediaType: "image/png" as const, dataUrl: frame.dataUrl,
        }));
        const prompt = buildPlaytestPolishPrompt(cached.evidence, playableFrames);
        void context.turns.runAiAgentTurn(prompt, {
          userAttachments, onStarted: () => addNote("user", "用试玩画面打磨 v" + rev.revision, { userAttachments }),
        });
      });
      meta.append(polish);
    }
    drawer.appendChild(meta);
  }

  type VerifyPillStatus = "passed" | "unchecked" | "failed";

  function resolveVerifyPillState(
    rev: StudioProjectSnapshot["revisions"][number],
    evidence: RevisionEvidenceResponse | undefined,
  ): { label: string; status: VerifyPillStatus } {
    const reusedSuffix = rev.artifactSourceRev ? "（沿用）" : "";
    const ev = evidence?.evidence;
    if (ev) {
      const proof = summarizeRevisionEvidence(ev);
      const hasMandatoryFailure = Array.isArray(ev.assertions) && ev.assertions.some((a) => a.mandatory && !a.passed);
      const hasRuntimeError = (ev.pageErrors?.length ?? 0) > 0 || (ev.consoleErrors?.length ?? 0) > 0;
      if (ev.verificationLevel === "failed" || ev.promotable === false || hasMandatoryFailure || hasRuntimeError) {
        return { label: "自动检查未通过", status: "failed" };
      }
      if (ev.verificationLevel === "boot_smoke_only") {
        return { label: `仅启动检查通过${reusedSuffix}`, status: "passed" };
      }
      if (ev.verificationLevel === "gameplay_verified") {
        if (proof.qualityGaps.length > 0 && ev.qualityAssessment?.tier === "graybox_rejected") {
          return { label: "自动检查未通过", status: "failed" };
        }
        const viewports = new Set((ev.environments ?? []).map((item) => item.viewportId));
        const isDualViewport =
          viewports.has("desktop") &&
          viewports.has("mobile") &&
          ev.verificationTrack !== "fast_tweak" &&
          !ev.needsFullShipCheck &&
          rev.verificationTrack !== "fast_tweak" &&
          !rev.needsFullShipCheck;
        return {
          label: `${isDualViewport ? "双视口自动检查通过" : "玩法自动检查通过"}${reusedSuffix}`,
          status: "passed",
        };
      }
      if (ev.promotable) {
        const viewports = new Set((ev.environments ?? []).map((item) => item.viewportId));
        const isDualViewport =
          (viewports.has("desktop") && viewports.has("mobile")) ||
          (rev.verificationTrack === "full_gate" && !rev.needsFullShipCheck);
        return {
          label: `${isDualViewport ? "双视口自动检查通过" : "玩法自动检查通过"}${reusedSuffix}`,
          status: "passed",
        };
      }
      return { label: "自动检查未通过", status: "failed" };
    }

    if (!rev.evidenceId?.trim()) {
      return { label: "未运行自动检查", status: "unchecked" };
    }
    if (rev.verificationTrack === "full_gate" && !rev.needsFullShipCheck) {
      return { label: `双视口自动检查通过${reusedSuffix}`, status: "passed" };
    }
    if (rev.verificationTrack === "fast_tweak" || rev.needsFullShipCheck) {
      return { label: `玩法自动检查通过${reusedSuffix}`, status: "passed" };
    }
    return { label: "未运行自动检查", status: "unchecked" };
  }

  function createVerifyStatusIcon(status: VerifyPillStatus): HTMLSpanElement {
    return createCraftVerifyIcon(status);
  }

  function createAiRevisionActions(snap: StudioProjectSnapshot, rev: StudioProjectSnapshot["revisions"][number]): HTMLElement {
    const quickActions = document.createElement("div");
    quickActions.className = "card-quick-actions ai-revision-actions";
    quickActions.dataset.revision = String(rev.revision);
    const isCurrent = () => shell.isCurrentWorkspaceRevision(snap) && !shell.isAnyWriteRunning() && !shell.isSyncPendingSnapshot(projectState.snapshot);
    const actions = [{
      label: `试玩 v${rev.revision}`, primary: true,
      run: () => void context.preview.playLatestAiRevision(snap),
    }];
    if (rev.parentRevision !== null) {
      const parent = rev.parentRevision;
      actions.push({
        label: "同起点对比", primary: false,
        run: () => void context.preview.startAbCompare(parent, rev.revision),
      }, {
        label: "撤回", primary: false,
        run: () => void context.tuning.handleRollback(parent, { ...stageState.aiRevisionDraft?.unapplied, ...context.tuning.getDirtyPatch() }),
      });
    }
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = action.primary && stageState.aiPreviewPending
        ? "primary-btn pm-craft-action-btn"
        : "outline-btn pm-craft-action-btn";
      button.textContent = action.label;
      button.disabled = !isCurrent();
      button.addEventListener("click", () => { if (isCurrent()) action.run(); });
      quickActions.appendChild(button);
    }
    return quickActions;
  }

  function renderStream(): void {
    const snap = projectState.snapshot;
    syncBoundProjectSession(snap);
    const follow = isChatNearBottom();
    const scrollTop = dom.chatScroll.scrollTop;
    dom.chatScroll.replaceChildren();

    if (!snap) {
      liveAssistant = null;
      const intro = createCraftEmptyStreamIntro("用右侧的精选模板开玩和调参。连接 AI 后，也可以用对话从空白开始。");
      dom.chatScroll.appendChild(intro);
      return;
    }

    const hasAiCompletionNote = localState.streamNotes.some((note) =>
      note.aiRevision !== undefined && note.aiRevision === snap.pointers.previewRev,
    );
    for (const rev of snap.revisions) {
      const card = document.createElement("div");
      card.className = "msg-agent";

      const prose = document.createElement("div");
      prose.className = "agent-prose";
      renderProse(prose, rev.summary);
      card.appendChild(prose);

      const proofRow = document.createElement("div");
      proofRow.className = "proof-line-row";

      const proofBtn = document.createElement("button");
      proofBtn.type = "button";
      const { isProofOpen: isOpen, evidence: drawerEvidence, isDiffOpen, diff: cachedDiff } =
        context.revisions.readRevisionDrawers(snap.projectSessionId, rev.revision);
      const evidence =
        drawerEvidence ?? localState.turnVerifyEvidenceCache.get(`${snap.projectSessionId}:${rev.revision}`);
      const verifyState = resolveVerifyPillState(rev, evidence);
      proofBtn.className = `proof-line turn-verify-pill is-verify-${verifyState.status}`;
      proofBtn.dataset.verifyStatus = verifyState.status;
      proofBtn.setAttribute("aria-expanded", String(isOpen));
      const leftWrap = document.createElement("span");
      leftWrap.className = "turn-verify-left";
      const statusIcon = createVerifyStatusIcon(verifyState.status);
      const verifyText = document.createElement("span");
      verifyText.className = "turn-verify-text";
      verifyText.textContent = verifyState.label;
      const vtag = document.createElement("span");
      vtag.className = "vtag";
      vtag.textContent = `v${rev.revision}`;
      leftWrap.append(statusIcon, verifyText, vtag);
      const detailHint = document.createElement("span");
      detailHint.className = "turn-verify-detail";
      detailHint.textContent = `详情 ${isOpen ? "▾" : "›"}`;
      proofBtn.append(leftWrap, detailHint);
      proofBtn.addEventListener("click", () => {
        void context.revisions.toggleProofDrawer(rev.revision);
      });
      proofRow.appendChild(proofBtn);

      const diffBtn = document.createElement("button");
      diffBtn.type = "button";
      diffBtn.className = "proof-line rev-diff-btn";
      diffBtn.dataset.devOnly = "true";
      const diffLabel = document.createElement("span");
      diffLabel.textContent = cachedDiff?.fileDiff
        ? `文件变更 (${cachedDiff.fileDiff.filesChanged}) ${isDiffOpen ? "▾" : "›"}`
        : `文件变更 ${isDiffOpen ? "▾" : "›"}`;
      diffBtn.appendChild(diffLabel);
      if (cachedDiff?.fileDiff && (cachedDiff.fileDiff.totalAdded > 0 || cachedDiff.fileDiff.totalRemoved > 0)) {
        const addSpan = document.createElement("span");
        addSpan.className = "rev-diff-stat-add";
        addSpan.textContent = `+${cachedDiff.fileDiff.totalAdded}`;
        const delSpan = document.createElement("span");
        delSpan.className = "rev-diff-stat-del";
        delSpan.textContent = `-${cachedDiff.fileDiff.totalRemoved}`;
        diffBtn.append(addSpan, delSpan);
      }
      diffBtn.addEventListener("click", () => {
        void context.revisions.toggleRevisionDiffDrawer(rev.revision);
      });
      proofRow.appendChild(diffBtn);
      card.appendChild(proofRow);

      if (isDiffOpen) {
        const diffDrawer = document.createElement("div");
        diffDrawer.className = "proof-drawer open";
        if (!cachedDiff) {
          const loading = document.createElement("div");
          loading.className = "agent-muted";
          loading.textContent = "正在计算该版本文件变更…";
          diffDrawer.appendChild(loading);
        } else if (cachedDiff.fileDiff) {
          diffDrawer.appendChild(context.revisions.renderCodeDiffFilesElement(cachedDiff.fileDiff, snap, rev.revision, { compact: true }));
        } else {
          const empty = document.createElement("div");
          empty.className = "agent-muted";
          empty.textContent = "暂无文件级变更记录。";
          diffDrawer.appendChild(empty);
        }
        card.appendChild(diffDrawer);
      }

      const drawer = document.createElement("div");
      drawer.className = `proof-drawer${isOpen ? " open" : ""}`;
      if (isOpen) {
        populateProofDrawer(drawer, snap, rev, evidence);
      }
      card.appendChild(drawer);

      const quickActions = document.createElement("div");
      quickActions.className = "card-quick-actions";
      if (snap.pointers.previewRev === rev.revision && (stageState.aiPreviewPending || stageState.aiRevisionDraft?.revision === rev.revision)) {
        if (!hasAiCompletionNote) card.appendChild(createAiRevisionActions(snap, rev));
      } else if (rev.parentRevision && snap.pointers.previewRev === rev.revision) {
        const cmpPrevBtn = document.createElement("button");
        cmpPrevBtn.type = "button";
        cmpPrevBtn.className = "outline-btn pm-craft-action-btn";
        cmpPrevBtn.textContent = `对比 v${rev.parentRevision}`;
        cmpPrevBtn.addEventListener("click", () => {
          void context.preview.startAbCompare(rev.parentRevision!, rev.revision);
        });
        const undoBtn = document.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "outline-btn pm-craft-action-btn";
        undoBtn.textContent = `撤销回 v${rev.parentRevision}`;
        undoBtn.addEventListener("click", () => {
          void context.tuning.handleRollback(rev.parentRevision!);
        });
        quickActions.append(cmpPrevBtn, undoBtn);
      } else if (snap.pointers.previewRev && snap.pointers.previewRev !== rev.revision) {
        const cmpBtn = document.createElement("button");
        cmpBtn.type = "button";
        cmpBtn.className = "outline-btn pm-craft-action-btn";
        cmpBtn.textContent = `对比 v${rev.revision}`;
        cmpBtn.addEventListener("click", () => {
          void context.preview.startAbCompare(rev.revision, snap.pointers.previewRev!);
        });
        const rbBtn = document.createElement("button");
        rbBtn.type = "button";
        rbBtn.className = "outline-btn pm-craft-action-btn";
        rbBtn.textContent = `回到 v${rev.revision}`;
        rbBtn.addEventListener("click", () => {
          void context.tuning.handleRollback(rev.revision);
        });
        quickActions.append(cmpBtn, rbBtn);
      }
      if (quickActions.childElementCount > 0) {
        card.appendChild(quickActions);
      }

      dom.chatScroll.appendChild(card);
    }

    if (localState.restoredChatHistory.length > 0) {
      const histDiv = document.createElement("div");
      histDiv.className = "stream-divider-chip";
      const histTitle = document.createElement("div");
      histTitle.className = "stream-divider-title";
      histTitle.textContent = `已恢复上次对话记录（${localState.restoredChatHistory.length} 条）`;
      histDiv.appendChild(histTitle);
      dom.chatScroll.appendChild(histDiv);

      for (const item of localState.restoredChatHistory) {
        if (item.role === "compaction" || item.role === "reset") {
          const compDiv = document.createElement("div");
          compDiv.className = "stream-divider-chip";
          const t = document.createElement("div");
          t.className = "stream-divider-title";
          t.textContent = item.role === "reset"
            ? sanitizeLocalPathsForDisplay(item.text) || "已开启新对话"
            : "历史上下文压缩摘要";
          compDiv.appendChild(t);
          if (item.role === "compaction") {
            const safeCompaction = sanitizeLocalPathsForDisplay(item.text);
            if (safeCompaction) {
              const s = document.createElement("div");
              s.className = "stream-divider-summary";
              s.textContent = safeCompaction;
              compDiv.appendChild(s);
            }
          }
          dom.chatScroll.appendChild(compDiv);
        } else if (item.role === "user") {
          const bubble = document.createElement("div");
          bubble.className = "msg-user is-restored";
          const body = document.createElement("div");
          body.className = "msg-user-body";
          body.textContent = item.text;
          bubble.appendChild(body);
          dom.chatScroll.appendChild(bubble);
        } else {
          const wrap = document.createElement("div");
          wrap.className = "msg-agent is-restored";
          const prose = document.createElement("div");
          prose.className = "agent-prose";
          renderProse(prose, item.text);
          wrap.appendChild(prose);
          const safeToolSummary = item.toolSummary ? sanitizeLocalPathsForDisplay(item.toolSummary) : "";
          if (safeToolSummary) {
            const pill = document.createElement("span");
            pill.className = "history-tool-pill";
            pill.textContent = safeToolSummary;
            wrap.appendChild(pill);
          }
          dom.chatScroll.appendChild(wrap);
        }
      }
    }

    const interrupted = localState.restoredInterruptedTurn;
    if (
      interrupted &&
      !turnState.isMutatingTurn &&
      !localState.dismissedInterruptedAttemptIds.has(interrupted.attemptId)
    ) {
      const card = document.createElement("div");
      card.className = "interrupted-turn-card";
      const head = document.createElement("div");
      head.className = "interrupted-turn-head";
      const title = document.createElement("strong");
      title.textContent = interrupted.status === "cancelled" ? "上次 AI 修改未完成（已中断/取消）" : "上次 AI 修改意外中断";
      const durSec =
        interrupted.finishedAt && Date.parse(interrupted.finishedAt) >= Date.parse(interrupted.startedAt)
          ? Math.floor((Date.parse(interrupted.finishedAt) - Date.parse(interrupted.startedAt)) / 1000)
          : null;
      const meta = document.createElement("span");
      meta.className = "agent-muted";
      const currentRev = snap.pointers.previewRev ?? 0;
      meta.textContent = [
        interrupted.baseRevision > 0 ? `原基线 v${interrupted.baseRevision}` : "原基线为空白项目",
        durSec !== null ? `已运行 ${formatElapsedShort(durSec)}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      head.append(title, meta);
      card.appendChild(head);

      const promptBox = document.createElement("div");
      promptBox.className = "interrupted-turn-prompt";
      promptBox.textContent = interrupted.prompt;
      card.appendChild(promptBox);

      const attachmentMatch = resolveInterruptedTurnOriginalAttachments({
        projectId: snap.project.projectId,
        workspaceDir: snap.workspaceDir,
        previewRev: snap.pointers.previewRev,
        interruptedAttemptId: interrupted.attemptId,
        interruptedBaseRevision: interrupted.baseRevision,
        interruptedPrompt: interrupted.prompt,
      });
      const attachmentMissingConfirmed =
        attachmentMatch.status === "missing_or_ambiguous" ||
        localState.interruptedMissingAttachmentAttempts.has(interrupted.attemptId);

      if (attachmentMatch.status === "matched" && !attachmentMissingConfirmed) {
        if (attachmentMatch.attachmentCount) {
          const attHint = document.createElement("div");
          attHint.className = "interrupted-turn-meta";
          attHint.textContent = `包含 ${attachmentMatch.attachmentCount} 张参考图（点击重试或填入后恢复）`;
          card.appendChild(attHint);
        }
      } else if (attachmentMissingConfirmed) {
        const missingHint = document.createElement("div");
        missingHint.className = "interrupted-turn-meta is-warning";
        const countSuffix =
          attachmentMatch.status === "missing_or_ambiguous" && attachmentMatch.expectedCount
            ? `（原 ${attachmentMatch.expectedCount} 张）`
            : "";
        missingHint.textContent = `原请求包含参考图${countSuffix}，但未能自动恢复或匹配。可填入输入框后重新添加参考图，或明确选择仅用文字重试。`;
        card.appendChild(missingHint);
      }

      const resolveInterruptedAttachments = async (): Promise<
        { ok: true; attachments?: UserPromptImageAttachment[] } | { ok: false }
      > => {
        if (attachmentMatch.status === "no_attachments") return { ok: true };
        if (attachmentMatch.status === "missing_or_ambiguous") return { ok: false };
        const loaded = await loadWelcomeDraftAttachments(attachmentMatch.attachmentDraftKey, {
          ...(attachmentMatch.attachmentCount ? { expectedCount: attachmentMatch.attachmentCount } : {}),
        });
        if (loaded.ok) {
          return { ok: true, attachments: loaded.attachments };
        }
        return { ok: false };
      };

      const dismissInterrupted = () => {
        localState.interruptedMissingAttachmentAttempts.delete(interrupted.attemptId);
        localState.dismissedInterruptedAttemptIds.add(interrupted.attemptId);
        localState.restoredInterruptedTurn = null;
        renderStream();
      };
      const withInterruptedAttachments = (
        apply: (result: Awaited<ReturnType<typeof resolveInterruptedAttachments>>) => void,
      ) => {
        const navGen = shell.getSurfaceNavGen?.();
        void resolveInterruptedAttachments().then((result) => {
          if (shell.getSurface?.() !== undefined && shell.getSurface() !== "workspace") return;
          if (shell.getSurfaceNavGen?.() !== navGen || !shell.isCurrentWorkspaceRevision(snap) ||
              shell.isAnyWriteRunning() || localState.restoredInterruptedTurn?.attemptId !== interrupted.attemptId ||
              localState.dismissedInterruptedAttemptIds.has(interrupted.attemptId)) return;
          apply(result);
        });
      };
      const sendInterrupted = (
        opts?: Parameters<typeof context.turns.runAiAgentTurn>[1],
        allowTextOnlyFallback = false,
      ) => {
        if (allowTextOnlyFallback) {
          dismissInterrupted();
          void context.turns.runAiAgentTurn(interrupted.prompt, {
            ...opts,
            onAttemptStarted: (attemptId: string) =>
              context.projects.recordWelcomeOriginalAttemptId(
                snap.project.projectId,
                attemptId,
                attachmentMatch.status !== "no_attachments" ? attachmentMatch.creationId : undefined,
              ),
          });
          return;
        }
        withInterruptedAttachments((result) => {
          if (!result.ok) {
            localState.interruptedMissingAttachmentAttempts.add(interrupted.attemptId);
            shell.showToast("上次参考图暂时无法恢复。可填入输入框重新添加参考图，或明确点击「仅用文字重试」。", 4800);
            renderStream();
            return;
          }
          dismissInterrupted();
          void context.turns.runAiAgentTurn(interrupted.prompt, {
            ...opts,
            ...(result.attachments?.length ? {
              userAttachments: result.attachments,
              onAttemptStarted: (attemptId: string) =>
                context.projects.recordWelcomeOriginalAttemptId(
                  snap.project.projectId,
                  attemptId,
                  attachmentMatch.status !== "no_attachments" ? attachmentMatch.creationId : undefined,
                ),
            } : {}),
          });
        });
      };

      const actions = document.createElement("div");
      actions.className = "card-quick-actions";
      const canResumeDraft = Boolean(
        interrupted.candidateSourceRev &&
        interrupted.baseSourceRev &&
        interrupted.baseCasVersion !== undefined &&
        currentRev === interrupted.baseRevision &&
        snap.pointers.casVersion === interrupted.baseCasVersion &&
        !localState.staleFailureAttemptIds.has(interrupted.attemptId),
      );
      if (canResumeDraft && !attachmentMissingConfirmed) {
        const resumeBtn = document.createElement("button");
        resumeBtn.type = "button";
        resumeBtn.className = "primary-btn";
        resumeBtn.style.height = "24px";
        resumeBtn.style.fontSize = "11px";
        resumeBtn.textContent = "继续上次进度";
        resumeBtn.disabled = shell.isAnyWriteRunning();
        resumeBtn.addEventListener("click", () => {
          sendInterrupted({
            resumeFromCandidateSourceRev: interrupted.candidateSourceRev!,
            resumeCandidateBaseline: {
              attemptId: interrupted.attemptId,
              baseRevision: interrupted.baseRevision,
              baseCasVersion: interrupted.baseCasVersion!,
              baseSourceRev: interrupted.baseSourceRev!,
            },
          });
        });
        actions.appendChild(resumeBtn);
      }

      if (attachmentMissingConfirmed) {
        const refillBtn = document.createElement("button");
        refillBtn.type = "button";
        refillBtn.className = "primary-btn";
        refillBtn.style.height = "24px";
        refillBtn.style.fontSize = "11px";
        refillBtn.textContent = "填入输入框并重新添加参考图";
        refillBtn.addEventListener("click", () => {
          context.turns.setComposerPromptText(interrupted.prompt, true);
          shell.showToast("文字已填入输入框，请重新添加参考图后发送。", 4200);
          dismissInterrupted();
        });
        const textOnlyRetryBtn = document.createElement("button");
        textOnlyRetryBtn.type = "button";
        textOnlyRetryBtn.className = "outline-btn";
        textOnlyRetryBtn.style.height = "24px";
        textOnlyRetryBtn.style.fontSize = "11px";
        textOnlyRetryBtn.textContent = "仅用文字重试";
        textOnlyRetryBtn.disabled = shell.isAnyWriteRunning();
        textOnlyRetryBtn.addEventListener("click", () => {
          sendInterrupted(
            canResumeDraft
              ? {
                  resumeFromCandidateSourceRev: interrupted.candidateSourceRev!,
                  resumeCandidateBaseline: {
                    attemptId: interrupted.attemptId,
                    baseRevision: interrupted.baseRevision,
                    baseCasVersion: interrupted.baseCasVersion!,
                    baseSourceRev: interrupted.baseSourceRev!,
                  },
                }
              : undefined,
            true,
          );
        });
        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "text-link";
        dismissBtn.textContent = "忽略";
        dismissBtn.addEventListener("click", dismissInterrupted);
        actions.append(refillBtn, textOnlyRetryBtn, dismissBtn);
      } else {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = canResumeDraft ? "outline-btn" : "primary-btn";
        retryBtn.style.height = "24px";
        retryBtn.style.fontSize = "11px";
        retryBtn.textContent =
          currentRev > 0
            ? currentRev !== interrupted.baseRevision
              ? `基于当前 v${currentRev} 重试`
              : `重新发送（基于 v${currentRev}）`
            : "重新发送";
        retryBtn.disabled = shell.isAnyWriteRunning();
        retryBtn.addEventListener("click", () => sendInterrupted());

        const fillBtn = document.createElement("button");
        fillBtn.type = "button";
        fillBtn.className = "outline-btn";
        fillBtn.style.height = "24px";
        fillBtn.style.fontSize = "11px";
        fillBtn.textContent = "填入输入框";
        fillBtn.addEventListener("click", () => {
          const originalText = dom.composerInput.value;
          const originalImages = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? [];
          withInterruptedAttachments((result) => {
            const images = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? [];
            if (dom.composerInput.value !== originalText || images.length !== originalImages.length ||
                images.some((image, index) => image !== originalImages[index]) ||
                context.turns.isReadingDraftAttachments?.(snap.projectSessionId)) return;
            context.turns.setComposerPromptText(interrupted.prompt);
            if (result.ok && result.attachments?.length) {
              context.turns.setDraftAttachments?.(snap.projectSessionId, result.attachments);
            } else if (!result.ok) {
              shell.showToast("文字已填入。若要沿用上次参考图，请重新添加。", 4200);
            }
            dismissInterrupted();
          });
        });

        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "text-link";
        dismissBtn.textContent = "忽略";
        dismissBtn.addEventListener("click", dismissInterrupted);

        actions.append(retryBtn, fillBtn, dismissBtn);
      }
      card.appendChild(actions);
      dom.chatScroll.appendChild(card);
    }

    for (const note of localState.streamNotes) {
      if (note.role === "divider") {
        const div = document.createElement("div");
        div.className = "stream-divider-chip";
        const title = document.createElement("div");
        title.className = "stream-divider-title";
        title.textContent = sanitizeLocalPathsForDisplay(note.text);
        div.appendChild(title);
        const safeSubtext = note.subtext ? sanitizeLocalPathsForDisplay(note.subtext) : "";
        if (safeSubtext) {
          const sum = document.createElement("div");
          sum.className = "stream-divider-summary";
          sum.textContent = safeSubtext;
          div.appendChild(sum);
        }
        dom.chatScroll.appendChild(div);
      } else if (note.role === "user") {
        const bubble = document.createElement("div");
        bubble.className = "msg-user";
        const body = document.createElement("div");
        body.className = "msg-user-body";
        body.textContent = note.text;
        bubble.appendChild(body);
        if (note.userAttachments?.length) {
          const row = document.createElement("div");
          row.className = "msg-user-attachments";
          for (const att of note.userAttachments) {
            const thumbBtn = document.createElement("button");
            thumbBtn.type = "button";
            thumbBtn.className = "msg-user-thumb-btn";
            thumbBtn.title = att.name ?? "参考图（点击放大）";
            const img = document.createElement("img");
            img.src = att.dataUrl;
            img.alt = att.name ?? "参考图";
            thumbBtn.appendChild(img);
            thumbBtn.addEventListener("click", () => {
              context.assets.openAssetLightbox(att.name ?? "参考图", att.mediaType, att.dataUrl);
            });
            row.appendChild(thumbBtn);
          }
          bubble.appendChild(row);
        }
        dom.chatScroll.appendChild(bubble);
      } else {
        const wrap = document.createElement("div");
        wrap.className = "msg-agent";
        if (note.timeline?.length) {
          const expanded = localState.expandedTimelineNoteIds.has(note.id);
          const lastStep = note.timeline[note.timeline.length - 1];
          const status = note.timelineStatus ?? "done";
          const safeLastStepLabel = lastStep?.label ? sanitizeLocalPathsForDisplay(lastStep.label) : "";
          const headline =
            status === "error"
              ? `执行过程（未通过：${safeLastStepLabel || "已终止"}）`
              : status === "cancelled"
                ? "执行过程（已取消）"
                : `思考与工具轨迹（共 ${note.timeline.length} 步）`;
          wrap.appendChild(
            createTimelineCardElement({
              steps: note.timeline,
              isLive: false,
              expanded,
              headline,
              elapsedSec: note.timelineDurationSec ?? 0,
              overallStatus: status,
              onToggle: () => {
                if (localState.expandedTimelineNoteIds.has(note.id)) {
                  localState.expandedTimelineNoteIds.delete(note.id);
                } else {
                  localState.expandedTimelineNoteIds.add(note.id);
                }
                renderStream();
              },
            }),
          );
        }
        if (!note.aiErrorDiagnosis) {
          const prose = document.createElement("div");
          prose.className = "agent-prose";
          renderProse(prose, note.text);
          wrap.appendChild(prose);
          const safeSubtext = note.subtext ? sanitizeLocalPathsForDisplay(note.subtext) : "";
          if (safeSubtext) {
            const sub = document.createElement("div");
            sub.className = "agent-muted";
            sub.textContent = safeSubtext;
            wrap.appendChild(sub);
          }
        }
        if (note.aiRevision !== undefined && !note.aiErrorDiagnosis && !note.failedDiagnosis) {
          const rev = snap.revisions.find((record) => record.revision === note.aiRevision);
          if (rev) {
            const cacheKey = `${snap.projectSessionId}:${rev.revision}`;
            const cachedEvidence =
              localState.turnVerifyEvidenceCache.get(cacheKey) ??
              context.revisions.readRevisionDrawers(snap.projectSessionId, rev.revision).evidence;
            const isVerifyOpen = localState.expandedTurnVerifyNoteIds.has(note.id);
            const verifyState = resolveVerifyPillState(rev, cachedEvidence);
            const verifyPill = document.createElement("button");
            verifyPill.type = "button";
            verifyPill.className = `turn-verify-pill is-verify-${verifyState.status}`;
            verifyPill.dataset.verifyStatus = verifyState.status;
            verifyPill.setAttribute("aria-expanded", String(isVerifyOpen));
            const pillLeft = document.createElement("span");
            pillLeft.className = "turn-verify-left";
            const pillIcon = createVerifyStatusIcon(verifyState.status);
            const pillText = document.createElement("span");
            pillText.className = "turn-verify-text";
            pillText.textContent = verifyState.label;
            const pillRev = document.createElement("span");
            pillRev.className = "vtag";
            pillRev.textContent = `v${rev.revision}`;
            pillLeft.append(pillIcon, pillText, pillRev);
            const pillDetail = document.createElement("span");
            pillDetail.className = "turn-verify-detail";
            pillDetail.textContent = `详情 ${isVerifyOpen ? "▾" : "›"}`;
            verifyPill.append(pillLeft, pillDetail);
            verifyPill.addEventListener("click", () => {
              if (localState.expandedTurnVerifyNoteIds.has(note.id)) {
                localState.expandedTurnVerifyNoteIds.delete(note.id);
                renderStream();
                return;
              }
              localState.expandedTurnVerifyNoteIds.add(note.id);
              renderStream();
              if (!cachedEvidence && typeof desktop.getRevisionEvidence === "function") {
                const reqSessionId = snap.projectSessionId;
                void desktop.getRevisionEvidence({
                  projectId: snap.project.projectId,
                  projectSessionId: reqSessionId,
                  revision: rev.revision,
                }).then((res) => {
                  if (projectState.snapshot?.projectSessionId !== reqSessionId) return;
                  localState.turnVerifyEvidenceCache.set(cacheKey, res);
                  if (localState.expandedTurnVerifyNoteIds.has(note.id)) {
                    renderStream();
                  }
                }).catch(() => {});
              }
            });
            wrap.appendChild(verifyPill);
            if (isVerifyOpen) {
              const verifyDrawer = document.createElement("div");
              verifyDrawer.className = "proof-drawer open";
              populateProofDrawer(verifyDrawer, snap, rev, cachedEvidence);
              wrap.appendChild(verifyDrawer);
            }
            if (note.aiRevision === snap.pointers.previewRev) {
              wrap.appendChild(createAiRevisionActions(snap, rev));
            }
          }
        }
        if (note.aiErrorDiagnosis) {
          wrap.appendChild(
            createAiErrorDiagnosisCardElement(note.aiErrorDiagnosis, note.retryAction, note.resumeAction),
          );
        }
        if (note.failedDiagnosis) {
          wrap.appendChild(
            createFailureDiagnosisCardElement(note.failedDiagnosis, {
              ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
              ...(note.failedIntent ? { originalIntent: note.failedIntent } : {}),
              ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
            }),
          );
        }
        if (note.images?.length) {
          const imgGrid = document.createElement("div");
          imgGrid.className = "card-inline-images";
          const defaultSlot = projectState.snapshot?.assetsManifest?.slots[0];
          for (const img of note.images) {
            const box = document.createElement("div");
            box.className = "inline-gen-card";
            const imgEl = document.createElement("img");
            imgEl.src = `data:${img.mediaType};base64,${img.dataBase64}`;
            imgEl.alt = img.prompt ?? img.filename;
            box.appendChild(imgEl);
            if (defaultSlot) {
              const adoptBtn = document.createElement("button");
              adoptBtn.className = "outline-btn";
              adoptBtn.style.fontSize = "11px";
              adoptBtn.style.height = "22px";
              adoptBtn.textContent = `采纳到 ${defaultSlot.label}`;
              adoptBtn.addEventListener("click", () => {
                void context.assets.handleAdoptInlineGeneratedImage(defaultSlot.slotId, img);
              });
              box.appendChild(adoptBtn);
            }
            imgGrid.appendChild(box);
          }
          wrap.appendChild(imgGrid);
        }
        if (note.questionnaire) {
          const q = note.questionnaire;
          const qCard = document.createElement("div");
          qCard.className = "questionnaire-card";
          const qHead = document.createElement("div");
          qHead.className = "q-card-head";
          const qTitle = document.createElement("strong");
          qTitle.textContent = (q.title ? sanitizeLocalPathsForDisplay(q.title) : "") || "先确认几个创作细节";
          const qBadge = document.createElement("span");
          qBadge.className = "plan-rev-badge";
          qBadge.textContent = `${q.questions.length} 个问题`;
          qHead.append(qTitle, qBadge);
          qCard.appendChild(qHead);

          const isSubmitted = localState.submittedQuestionnaireIds.has(q.questionnaireId);
          let answers = localState.questionnaireAnswersById.get(q.questionnaireId);
          if (!answers) {
            answers = {};
            localState.questionnaireAnswersById.set(q.questionnaireId, answers);
          }

          for (const item of q.questions) {
            const itemBox = document.createElement("div");
            itemBox.className = "q-item";
            const qLabel = document.createElement("div");
            qLabel.className = "q-item-label";
            qLabel.textContent = `${sanitizeLocalPathsForDisplay(item.question)}${item.multiSelect ? "（可多选）" : ""}`;
            itemBox.appendChild(qLabel);

            const optRow = document.createElement("div");
            optRow.className = "q-options";
            const currentVal = answers[item.id];
            for (const opt of item.options) {
              const btn = document.createElement("button");
              btn.type = "button";
              const selected = item.multiSelect
                ? Array.isArray(currentVal) && currentVal.includes(opt)
                : currentVal === opt;
              btn.className = `q-opt-btn${selected ? " selected" : ""}`;
              btn.textContent = sanitizeLocalPathsForDisplay(opt) || "选项";
              btn.disabled = isSubmitted || shell.isAnyWriteRunning();
              btn.addEventListener("click", () => {
                if (item.multiSelect) {
                  const prev = Array.isArray(answers![item.id]) ? [...(answers![item.id] as string[])] : [];
                  const idx = prev.indexOf(opt);
                  if (idx >= 0) prev.splice(idx, 1);
                  else prev.push(opt);
                  answers![item.id] = prev;
                } else {
                  answers![item.id] = opt;
                }
                renderStream();
              });
              optRow.appendChild(btn);
            }
            itemBox.appendChild(optRow);
            qCard.appendChild(itemBox);
          }

          const qActions = document.createElement("div");
          qActions.className = "card-quick-actions";
          const submitQBtn = document.createElement("button");
          submitQBtn.className = "primary-btn";
          submitQBtn.style.height = "24px";
          submitQBtn.style.fontSize = "11px";
          submitQBtn.textContent = isSubmitted ? "已提交回答" : "提交回答并生成方案";
          const allAnswered = q.questions.every((item) => {
            const v = answers![item.id];
            return item.multiSelect ? Array.isArray(v) && v.length > 0 : typeof v === "string" && v.length > 0;
          });
          submitQBtn.disabled = isSubmitted || shell.isAnyWriteRunning() || !allAnswered;
          submitQBtn.addEventListener("click", () => {
            localState.submittedQuestionnaireIds.add(q.questionnaireId);
            renderStream();
            void context.turns.runAiPlanTurn(note.planPrompt ?? note.text, {
              ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
              ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
              questionnaireAnswers: { ...answers! },
              questionnaireQuestions: Object.fromEntries(q.questions.map((item) => [item.id, item.question])),
            }).then((submitted) => {
              if (!submitted) {
                localState.submittedQuestionnaireIds.delete(q.questionnaireId);
                renderStream();
              }
            });
          });
          qActions.appendChild(submitQBtn);
          qCard.appendChild(qActions);
          wrap.appendChild(qCard);
        }
        if (note.plan) {
          const plan = note.plan;
          const pCard = document.createElement("div");
          pCard.className = "plan-card";
          const pHead = document.createElement("div");
          pHead.className = "plan-card-head";
          const pTitle = document.createElement("strong");
          pTitle.textContent = sanitizeLocalPathsForDisplay(plan.title);
          const pBadge = document.createElement("span");
          pBadge.className = "plan-rev-badge";
          pBadge.textContent = plan.baseRevision > 0 ? `基于 v${plan.baseRevision}` : "基于空白项目";
          pHead.append(pTitle, pBadge);
          pCard.appendChild(pHead);

          const pSummary = document.createElement("div");
          pSummary.className = "agent-muted";
          pSummary.textContent = sanitizeLocalPathsForDisplay(plan.summary);
          pCard.appendChild(pSummary);

          const directorSpecEl = createPlanDirectorSpecElement(plan.directorSpec, context.settings.t);
          if (directorSpecEl) {
            pCard.appendChild(directorSpecEl);
          }

          const stepList = document.createElement("ol");
          stepList.className = "plan-step-list";
          for (const s of plan.steps) {
            const li = document.createElement("li");
            const strong = document.createElement("strong");
            strong.textContent = sanitizeLocalPathsForDisplay(s.title);
            li.append(strong, document.createTextNode(`：${sanitizeLocalPathsForDisplay(s.detail)}`));
            stepList.appendChild(li);
          }
          pCard.appendChild(stepList);

          const alreadyApproved = localState.approvedPlanIds.has(plan.planId);
          const pActions = document.createElement("div");
          pActions.className = "card-quick-actions";
          const approveBtn = document.createElement("button");
          approveBtn.className = "primary-btn";
          approveBtn.style.height = "24px";
          approveBtn.style.fontSize = "11px";
          approveBtn.textContent = alreadyApproved ? "已批准执行" : "批准并开始执行";
          approveBtn.disabled = alreadyApproved || shell.isAnyWriteRunning();
          approveBtn.addEventListener("click", () => {
            localState.approvedPlanIds.add(plan.planId);
            context.turns.setComposerMode("execute");
            renderStream();
            void context.turns.runAiAgentTurn(plan.prompt, {
              ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
              ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
              approvedPlanId: plan.planId,
            });
          });
          pActions.appendChild(approveBtn);
          pCard.appendChild(pActions);
          wrap.appendChild(pCard);
        }
        if ((note.actionLabel && note.onAction) || note.extraActions?.length) {
          const actRow = document.createElement("div");
          actRow.className = "card-quick-actions";
          if (note.actionLabel && note.onAction) {
            const actBtn = document.createElement("button");
            actBtn.type = "button";
            actBtn.className = "outline-btn";
            actBtn.textContent = note.actionLabel;
            actBtn.addEventListener("click", note.onAction);
            actRow.appendChild(actBtn);
          }
          if (note.secondaryActionLabel && note.onSecondaryAction) {
            const secBtn = document.createElement("button");
            secBtn.type = "button";
            secBtn.className = "outline-btn";
            secBtn.textContent = note.secondaryActionLabel;
            secBtn.addEventListener("click", note.onSecondaryAction);
            actRow.appendChild(secBtn);
          }
          for (const extra of note.extraActions ?? []) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className =
              extra.variant === "primary"
                ? "primary-btn"
                : extra.variant === "quiet"
                  ? "quiet-btn"
                  : "outline-btn";
            btn.textContent = extra.label;
            btn.disabled = shell.isAnyWriteRunning();
            btn.addEventListener("click", extra.onClick);
            actRow.appendChild(btn);
          }
          wrap.appendChild(actRow);
        }
        dom.chatScroll.appendChild(wrap);
      }
    }

    renderLiveStream();

    const hasUserInteraction =
      localState.restoredChatHistory.length > 0 || localState.streamNotes.some((n) => n.role === "user");
    if (!hasUserInteraction && !turnState.isMutatingTurn) {
      const guide = document.createElement("div");
      guide.className = "chat-guide-card";
      const guideTitle = document.createElement("div");
      guideTitle.className = "chat-guide-title";
      guideTitle.textContent = "怎么修改这个游戏？";
      const guideList = document.createElement("div");
      guideList.className = "chat-guide-list";
      for (const tip of [
        "右侧直接试玩，点击顶部「调手感」边玩边微调参数",
        "点顶部「指点画面」可直接选角色或画圈标注",
        "连接 AI 后用中文提需求，试玩验好再保存",
      ]) {
        const row = document.createElement("div");
        row.className = "chat-guide-row";
        const dot = document.createElement("span");
        dot.className = "chat-guide-dot";
        const txt = document.createElement("span");
        txt.textContent = tip;
        row.append(dot, txt);
        guideList.appendChild(row);
      }
      guide.append(guideTitle, guideList);
      if (!context.settings.isAiReady()) {
        const nudge = document.createElement("div");
        nudge.className = "chat-ai-nudge";
        const nudgeText = document.createElement("span");
        nudgeText.textContent = "还没连接 AI？接入后即可用中文改游戏";
        const nudgeBtn = document.createElement("button");
        nudgeBtn.type = "button";
        nudgeBtn.className = "primary-btn pm-craft-action-btn";
        nudgeBtn.textContent = "去连接";
        nudgeBtn.addEventListener("click", () => void context.settings.openAiSettingsModal());
        nudge.append(nudgeText, nudgeBtn);
        guide.appendChild(nudge);
      }
      dom.chatScroll.appendChild(guide);

      const recipes = resolveStarterPromptRecipes(projectState.engineCatalog, snap.project.skeletonId);
      if (recipes.length > 0) {
        const box = document.createElement("div");
        box.className = "starter-recipes-card";
        const head = document.createElement("div");
        head.className = "starter-recipes-head";
        const headText = document.createElement("span");
        headText.textContent = "点一下填入改造灵感";
        head.append(headText);
        const list = document.createElement("div");
        list.className = "starter-recipes-list";
        for (const prompt of recipes) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "starter-recipe-chip";
          chip.textContent = prompt;
          chip.addEventListener("click", () => {
            const value = applyStarterPrompt(dom.composerInput.value, prompt, recipes);
            dom.composerInput.value = value;
            dom.composerInput.focus();
            dom.composerInput.setSelectionRange(value.length, value.length);
          });
          list.appendChild(chip);
        }
        box.append(head, list);
        dom.chatScroll.appendChild(box);
      }
    }

    dom.chatScroll.scrollTop = follow ? dom.chatScroll.scrollHeight : scrollTop;
  }

  function clearStaleFailureAttempts(): void {
    localState.staleFailureAttemptIds.clear();
  }

  function markStaleFailureAttempt(attemptId: string): void {
    localState.staleFailureAttemptIds.add(attemptId);
  }

  function noteCount(): number {
    return localState.streamNotes.length;
  }

  function clearHistory({ invalidateLoad = true } = {}): void {
    localState.restoredChatHistory = [];
    localState.restoredInterruptedTurn = null;
    if (invalidateLoad) localState.restoredChatHistorySeq++;
    if (!turnState.isMutatingTurn || liveAssistant?.sessionId !== projectState.snapshot?.projectSessionId) {
      discardLiveAssistant();
    }
  }

  function clearNotes(): void {
    localState.streamNotes = [];
    localState.submissionNoteIds.clear();
    localState.noteSubmissionKeyById.clear();
    localState.expandedTimelineNoteIds.clear();
    localState.expandedTurnVerifyNoteIds.clear();
    localState.turnVerifyEvidenceCache.clear();
    localState.dismissedInterruptedAttemptIds.clear();
    localState.questionnaireAnswersById.clear();
    localState.submittedQuestionnaireIds.clear();
    localState.approvedPlanIds.clear();
    localState.interruptedMissingAttachmentAttempts.clear();
    fenceLiveTurn();
    localState.boundProjectSessionId = projectState.snapshot?.projectSessionId ?? null;
  }

  function collapseSavedTimelines(): void {
    localState.expandedTimelineNoteIds.clear();
  }

  function expandLiveTimeline(): void {
    localState.liveTimelineExpanded = true;
    localState.liveTimelineFollowBottom = true;
    localState.liveTimelineScrollTop = 0;
  }

  function retainFailureNotesAfterRollback(): void {
    localState.streamNotes = localState.streamNotes.filter((note) => note.failedDiagnosis);
    clearHistory({ invalidateLoad: false });
    collapseSavedTimelines();
  }

  return {
    retainFailureNotesAfterRollback,
    expandLiveTimeline,
    collapseSavedTimelines,
    clearNotes,
    clearHistory,
    noteCount,
    markStaleFailureAttempt,
    clearStaleFailureAttempts,
    addNote,
    removeNoteBySubmissionKey,
    getCurrentAiErrorContext,
    refreshChatHistory,
    renderLiveStream,
    renderStream,
    showWorkspaceEditConflict,
    showWorkspaceRecoveryBackup,
  };
}
