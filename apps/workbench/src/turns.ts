import {
  classifyAiRequestError,
  shouldAutoEnhancePrompt,
  WorkspaceEditConflictSchema,
  type CreatorSessionSnapshot,
  type EditableEntityBinding,
  type FailedCandidateBaseline,
  type FailedPlaytestDiagnosis,
  type NaturalLanguageEditResolution,
  type PostCommitDraftConflictDetail,
  type StableObjectRef,
  type TuningParamSpec,
  type TurnEffortMode,
  type UserPromptImageAttachment,
} from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { hasCompleteStageObjectList } from "./bridge-client.js";
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  appendComposerAttachment,
  MAX_COMPOSER_ATTACHMENTS,
} from "./composer-attachments.js";
import { parseDirectTuning, parseZeroKeyTuning } from "./creator-flow.js";
import {
  PromptQueueController,
  RetryAfterController,
  parseRetryAfterMs,
  type QueuedPromptItem,
  type RetryAfterState,
} from "./prompt-queue.js";
import {
  formatCompactTokens,
  formatSpecValue,
  isBlankUninitializedProject,
  makeTurnToken,
  type TurnTimelineStep,
} from "./state.js";
import {
  buildStageProjectionDeclarationSignature,
  canonicalizeEditablePropSpec,
  getAnnotatedProjectionEntities,
  type ClientNaturalLanguageOutcome,
  type SyncStageProjectionOptions,
} from "./session/creator-session-client.js";
import type { PreviewSessionInfo, StageProjectionSnapshot, StudioProjectSnapshot } from "./types.js";
import type { UiModeController } from "./ui-mode.js";
import { getPendingAiSettingsWrite, waitForAiSettingsWrites } from "./settings/ai-settings-sync.js";
import {
  describePointEditAttachmentHint,
  formatPointEditSummaryLine,
  hasDeclaredLivePointEditProps,
  isCrossVerifiedPointEditHit,
  isPointEditSampleStale,
  matchesStablePointEditProjection,
  normalizePointEditPrompt,
  validatePointEditResolutionScope,
  type PointEditAttachmentHint,
  type StagePointEditAttachmentResult,
  type StagePointEditSample,
  type VerifiedPointEditEntityBinding,
} from "./stage-point-edit.js";

import { readMediaTaskQueue, upsertMediaTask, writeMediaTaskQueue } from "./workshop-helpers.js";
import {
  formatWorkshopAudioNoticeCopy,
  resolveWorkshopAudioProviderName,
  sanitizeWorkshopAudioText,
} from "./workshop/media-tasks-and-ai-gen.js";
import { acceptAudioJobReadyNotice } from "./workshop/types.js";

type TurnControllerContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "revisions" | "settings" | "shell"
  | "skills" | "stage" | "state" | "stream" | "tuning"
> & Partial<Pick<WorkbenchAppContext, "creatorSession" | "liveGrowth">> & {
  readonly uiMode?: UiModeController;
};

export interface WorkbenchTurnAudioNotice {
  readonly dedupeKey: string;
  readonly message: string;
  readonly subtext?: string;
  readonly showProviderAction: boolean;
  readonly showWorkshopAction: boolean;
}

export interface PostCommitDraftNoticeProjection {
  readonly draftToSync: Record<string, number | boolean>;
  readonly unapplied: Record<string, number | boolean>;
  readonly notices: string[];
}

export interface LocalEditDiagnostics {
  runtimeUndeclared: number;
  declarationUnsynced: number;
  frameOrProjectInvalidated: number;
  sentenceUnmatched: number;
  ackMismatch: number;
  confirmedLive: number;
  coldProjectionSyncCount: number;
  lastColdProjectionSyncMs: number | null;
  lastPointToLabelMs: number | null;
  lastPointPhases: { cropMs: number | null; frameAndCropMs: number; attachAndSyncMs: number } | null;
}

function extractUnappliedParamConflicts(
  conflicts: readonly PostCommitDraftConflictDetail[],
): Record<string, number | boolean> {
  const unapplied: Record<string, number | boolean> = {};
  for (const conflict of conflicts) {
    if (
      conflict.kind !== "entity_or_asset_draft" &&
      (typeof conflict.previousValue === "number" || typeof conflict.previousValue === "boolean")
    ) {
      unapplied[conflict.key] = conflict.previousValue;
    }
  }
  return unapplied;
}

function formatConflictLabel(
  conflict: PostCommitDraftConflictDetail,
  previousSpecs: readonly TuningParamSpec[],
): string {
  const spec = previousSpecs.find((item) => item.key === conflict.key);
  const displayName = spec?.label ?? conflict.key;
  if (typeof conflict.previousValue === "number" || typeof conflict.previousValue === "boolean") {
    const formatted = formatSpecValue(
      conflict.previousValue,
      spec?.type === "number" ? spec.unit : undefined,
    );
    return `${displayName} ${formatted}`;
  }
  return displayName;
}

/**
 * Projects honest post-AI-commit draft handoff status from the authoritative `CreatorSessionSnapshot`
 * so Workbench never claims sliders were preserved when drafts were archived or session recovery failed.
 */
export function projectPostCommitDraftHandoff(input: {
  readonly revision: number;
  readonly sessionSnapshot: CreatorSessionSnapshot | null;
  readonly syncErrorMessage?: string | null;
  readonly dirtyParamPatch: Record<string, number | boolean>;
  readonly previousSpecs: readonly TuningParamSpec[];
}): PostCommitDraftNoticeProjection {
  const { revision, sessionSnapshot, syncErrorMessage, dirtyParamPatch, previousSpecs } = input;
  if (!sessionSnapshot) {
    const suffix = syncErrorMessage ? `（${syncErrorMessage}）` : "";
    return {
      draftToSync: {},
      unapplied: {},
      notices: [
        `v${revision} 已保存且可正常试玩，但草稿会话同步失败，无法确认旧滑条草稿的状态${suffix}。`,
      ],
    };
  }

  const handoff = sessionSnapshot.postCommitHandoff;
  if (!handoff || (handoff.committedRevision != null && handoff.committedRevision !== revision)) {
    return { draftToSync: {}, unapplied: {}, notices: [] };
  }
  if (handoff?.status === "reopen_failed") {
    const archivePart = handoff.archivedJournalFile
      ? ` 旧草稿已归档于 ${handoff.archivedJournalFile}。`
      : "";
    const reasonPart = handoff.reason ? `（${handoff.reason}）` : "";
    return {
      draftToSync: {},
      unapplied: extractUnappliedParamConflicts(handoff.conflicts),
      notices: [
        `v${revision} 已保存且可正常试玩，但编辑器草稿会话未能恢复${reasonPart}。${archivePart}`.trim(),
      ],
    };
  }

  const draftToSync = Object.fromEntries(handoff.replayedParamKeys.flatMap((key) => {
    const value = dirtyParamPatch[key];
    return value !== undefined && Object.is(value, sessionSnapshot.documentView.values[key]) ? [[key, value]] : [];
  }));
  if (handoff.status === "replayed" || handoff.status === "rebased") {
    return {
      draftToSync,
      unapplied: {},
      notices: Object.keys(draftToSync).length > 0
        ? ["已保留并迁移独立滑条草稿到新版，支持撤销与重启恢复。"]
        : [],
    };
  }

  if (handoff.status === "archived_conflict") {
    const notices: string[] = [];
    const replayedKeys = Object.keys(draftToSync);
    if (replayedKeys.length > 0) {
      const labels = replayedKeys.map(
        (key) => previousSpecs.find((item) => item.key === key)?.label ?? key,
      );
      notices.push(`已保留未冲突的独立滑条草稿（${labels.join("、")}）。`);
    }
    const conflictItems = handoff.conflicts.slice(0, 8).map((conflict) =>
      formatConflictLabel(conflict, previousSpecs),
    );
    const extraConflicts = (handoff.conflictCount ?? handoff.conflicts.length) - conflictItems.length;
    if (extraConflicts > 0) conflictItems.push(`另有 ${extraConflicts} 项`);
    const archiveRef = handoff.archivedJournalFile
      ? `（归档快照：.pressmake/creator-session/${handoff.archivedJournalFile}）`
      : "";
    if (!archiveRef) {
      notices.push("旧草稿与新版存在冲突，未能确认可恢复的归档快照。");
    } else if (conflictItems.length > 0) {
      notices.push(
        `以下草稿与新版冲突，已归档保护而未覆盖新版${archiveRef}：${conflictItems.join("、")}。`,
      );
    } else {
      notices.push(`旧草稿与新版存在冲突，已归档保护而未覆盖新版${archiveRef}。`);
    }
    return {
      draftToSync,
      unapplied: extractUnappliedParamConflicts(handoff.conflicts),
      notices,
    };
  }

  return { draftToSync: {}, unapplied: {}, notices: [] };
}

const audioTurnNoticeKey = (sessionId: string, kind: "sfx" | "music", operationId: string, outcome: string) =>
  JSON.stringify([sessionId, kind, operationId, outcome]);

export function projectWorkbenchTurnAudioNotice(input: {
  readonly projectSessionId: string;
  readonly kind: "sfx" | "music";
  readonly operationId: string;
  readonly outcome: "completed" | "pending" | "unknown_outcome" | "failed";
  readonly provider?: string;
  readonly model?: string;
  readonly errorMessage?: string;
}): WorkbenchTurnAudioNotice {
  const providerName = resolveWorkshopAudioProviderName(input.provider);
  const isBuiltin = input.provider === "pressmake-procedural";
  const message = formatWorkshopAudioNoticeCopy({
    kind: input.kind,
    outcome: input.outcome,
    providerName,
    ...(input.provider ? { providerId: input.provider } : {}),
  });
  const safeSubtext = input.model?.trim()
    ? `${providerName} · ${sanitizeWorkshopAudioText(input.model.trim())}`
    : undefined;
  return {
    dedupeKey: audioTurnNoticeKey(input.projectSessionId, input.kind, input.operationId, input.outcome),
    message,
    ...(safeSubtext ? { subtext: safeSubtext } : {}),
    showProviderAction: !isBuiltin && input.outcome !== "completed",
    showWorkshopAction: true,
  };
}

function hasCreatorSessionBridgeIpc(desktop: TurnControllerContext["desktop"]): boolean {
  return Boolean(
    typeof desktop.getCreatorSessionState === "function" ||
      typeof desktop.dispatchEditCommand === "function" ||
      typeof desktop.ackStageRevision === "function" ||
      typeof desktop.undoEditCommand === "function" ||
      typeof desktop.redoEditCommand === "function" ||
      typeof desktop.createCreatorCheckpoint === "function" ||
      typeof desktop.resolveDeclaredNaturalLanguageEdit === "function",
  );
}

export function createTurnController(context: TurnControllerContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    project: projectState,
    turn: turnState,
    stage: stageState,
    shell: shellState,
    tuning: tuningState,
  } = state;

  const AUTO_ENHANCE_STORAGE_KEY = "pressmake.autoEnhanceFirstTurn";
  const EFFORT_MODE_STORAGE_KEY = "pressmake.composerEffortMode";
  const CONTEXT_PRESSURE_WARN_TOKENS = 180_000;
  const readAutoEnhancePref = (): boolean => {
    try {
      const saved = globalThis.localStorage?.getItem(AUTO_ENHANCE_STORAGE_KEY);
      if (saved === "0" || saved === "false") return false;
      return true;
    } catch {
      return true;
    }
  };
  const writeAutoEnhancePref = (enabled: boolean): void => {
    try {
      globalThis.localStorage?.setItem(AUTO_ENHANCE_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  };
  const readEffortModePref = (): TurnEffortMode => {
    try {
      const saved = globalThis.localStorage?.getItem(EFFORT_MODE_STORAGE_KEY);
      if (saved === "fast" || saved === "deep" || saved === "auto") return saved;
      return "auto";
    } catch {
      return "auto";
    }
  };
  const writeEffortModePref = (mode: TurnEffortMode): void => {
    try {
      globalThis.localStorage?.setItem(EFFORT_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  };
  const stripLeadingFence = (raw: string): string => raw.replace(/^```[a-zA-Z0-9_-]*\r?\n/, "");
  const getCreatorPolicies = () => context.uiMode?.getPolicies() ?? null;

  const localState = {
    composerAttachments: [] as UserPromptImageAttachment[],
    liveThinkingChars: 0,
    composerMode: "execute" as "execute" | "plan",
    composerEffortMode: readEffortModePref(),
    latestContextTokens: 0,
    contextPressureNotified: false,
    enhancingPrompt: false,
    enhanceRequestSeq: 0,
    activeEnhanceRequestId: null as string | null,
    activeEnhanceOriginalDraft: null as string | null,
    activeEnhanceStreamText: "",
    activeEnhanceChars: 0,
    activeEnhanceSilent: false,
    silentEnhanceBannerActive: false,
    silentEnhanceDisabledSend: false,
    enhanceUndoOriginal: null as string | null,
    autoEnhanceFirstTurn: readAutoEnhancePref(),
  };

  const MAX_AUTO_RETRY_ATTEMPTS = 3;
  const DEFAULT_RATE_LIMIT_RETRY_MS = 15_000;

  const promptQueue = new PromptQueueController({
    onChange: () => renderPromptQueueBar(),
  });

  const retryAfter = new RetryAfterController({
    maxAttempts: MAX_AUTO_RETRY_ATTEMPTS,
    onTick: (retryState) => {
      renderRetryAfterBanner(retryState);
      if (retryState.status === "idle" || retryState.status === "cancelled") scheduleDrainNextQueuedPrompt();
    },
  });

  function toStableSelectedObject(selectedObj: typeof stageState.selectedObject): StableObjectRef | undefined {
    if (!selectedObj) return undefined;
    return {
      sceneId: selectedObj.sceneId ?? stage.getCurrentPreview()?.sceneId ?? "cove-main",
      objectId: selectedObj.objectId,
      label: selectedObj.label,
      kind:
        selectedObj.kind === "player" ||
        selectedObj.kind === "enemy" ||
        selectedObj.kind === "npc" ||
        selectedObj.kind === "prop" ||
        selectedObj.kind === "ui" ||
        selectedObj.kind === "fx" ||
        selectedObj.kind === "platform" ||
        selectedObj.kind === "pickup"
          ? selectedObj.kind
          : "prop",
    };
  }

  function resolveRateLimitRetryDelayMs(errSource: unknown, aiDiagCategory?: string): number | null {
    const direct = parseRetryAfterMs(errSource as Parameters<typeof parseRetryAfterMs>[0]);
    if (direct !== null) return direct;
    if (errSource instanceof Error) {
      const fromMsg = parseRetryAfterMs(errSource.message);
      if (fromMsg !== null) return fromMsg;
    }
    const rawText = errSource instanceof Error ? errSource.message : typeof errSource === "string" ? errSource : "";
    if (aiDiagCategory === "rate_limit" || /\b429\b|rate[\s_-]*limit|too many requests/i.test(rawText)) {
      return DEFAULT_RATE_LIMIT_RETRY_MS;
    }
    return null;
  }

  let dispatchingQueuedPrompt: QueuedPromptItem | null = null;

  type ScheduledRetry = { delayMs: number; attempt: number; reason: string; onReady: () => void };
  function prepareTurnRetry(
    sessionId: string,
    reason: string,
    delayMs: number | null,
    attempt: number,
    rerun: (attempt: number) => void,
  ): { scheduled: ScheduledRetry | null; retryAction: () => void } {
    let dispatched = false;
    const dispatch = (nextAttempt: number) => {
      if (dispatched || projectState.snapshot?.projectSessionId !== sessionId ||
          projectState.projectSwitching || shell.isAnyWriteRunning()) return;
      dispatched = true;
      rerun(nextAttempt);
    };
    return {
      scheduled: delayMs !== null && attempt <= MAX_AUTO_RETRY_ATTEMPTS
        ? { delayMs, attempt, reason, onReady: () => dispatch(attempt) }
        : null,
      retryAction: () => {
        if (projectState.snapshot?.projectSessionId !== sessionId) return;
        retryAfter.cancel("manual_retry");
        dispatch(0);
      },
    };
  }

  function scheduleTurnRetry(sessionId: string, pending: ScheduledRetry | null, cancelled: boolean): void {
    if (pending && !cancelled && !projectState.projectSwitching &&
        projectState.snapshot?.projectSessionId === sessionId && !shell.isAnyWriteRunning()) {
      retryAfter.schedule({
        projectSessionId: sessionId,
        ...pending,
        isTurnLeaseHeld: () => shell.isAnyWriteRunning(),
      });
    } else {
      scheduleDrainNextQueuedPrompt();
    }
  }

  function renderPromptQueueBar(): void {
    const sessionId = projectState.snapshot?.projectSessionId;
    const items = sessionId ? promptQueue.list(sessionId) : [];
    dom.composerQueueBar.classList.toggle("hidden", items.length === 0);
    const t = context.settings.t;
    dom.composerQueueTitle.textContent = t("composer.queueCount", { count: items.length });
    if (items.length === 0) {
      dom.composerQueueList.replaceChildren();
      return;
    }
    const rows: HTMLElement[] = [];
    items.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "composer-queue-item";
      row.dataset.queueId = item.id;

      const modeBadge = document.createElement("span");
      modeBadge.className = "composer-queue-mode";
      modeBadge.textContent = t(item.mode === "plan" ? "composer.modePlan" : "composer.modeExecute");

      const textEl = document.createElement("span");
      textEl.className = "composer-queue-text";
      textEl.textContent = item.prompt;
      textEl.title = item.prompt;

      row.append(modeBadge, textEl);

      if (item.attachments.length > 0 || item.selectedObject) {
        const metaEl = document.createElement("span");
        metaEl.className = "composer-queue-meta";
        const parts: string[] = [];
        if (item.selectedObject) parts.push(item.selectedObject.label);
        if (item.attachments.length > 0) parts.push(t("composer.queueImages", { count: item.attachments.length }));
        metaEl.textContent = parts.join(" · ");
        row.appendChild(metaEl);
      }

      const btnUp = document.createElement("button");
      btnUp.type = "button";
      btnUp.className = "composer-queue-item-btn";
      btnUp.textContent = "↑";
      btnUp.title = t("composer.queueMove");
      btnUp.disabled = index === 0 || items[index - 1]?.id === dispatchingQueuedPrompt?.id;
      btnUp.addEventListener("click", () => {
        promptQueue.moveUp(item.id);
      });

      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "composer-queue-item-btn";
      btnCancel.textContent = "×";
      btnCancel.title = t("composer.queueRemove");
      btnCancel.disabled = item.id === dispatchingQueuedPrompt?.id;
      btnCancel.addEventListener("click", () => {
        promptQueue.remove(item.id);
      });

      row.append(btnUp, btnCancel);
      rows.push(row);
    });
    dom.composerQueueList.replaceChildren(...rows);
  }

  function renderRetryAfterBanner(retryState: RetryAfterState): void {
    const activeSessionId = projectState.snapshot?.projectSessionId ?? null;
    const visible =
      retryState.status === "waiting" &&
      retryState.projectSessionId !== null &&
      retryState.projectSessionId === activeSessionId;
    dom.composerRetryBanner.classList.toggle("hidden", !visible);
    if (!visible) {
      dom.composerRetryText.textContent = "";
      return;
    }
    const seconds = Math.max(1, Math.ceil(retryState.remainingMs / 1000));
    dom.composerRetryText.textContent = context.settings.t("composer.retryDetail", {
      seconds, attempt: retryState.attempt, max: retryState.maxAttempts,
    });
  }

  let drainScheduled = false;
  function scheduleDrainNextQueuedPrompt(): void {
    if (drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      void drainNextQueuedPrompt();
    });
  }

  async function drainNextQueuedPrompt(): Promise<void> {
    const snap = projectState.snapshot;
    retryAfter.cancelIfSessionMismatch(snap?.projectSessionId);
    if (!snap || dispatchingQueuedPrompt || projectState.projectSwitching || shell.isAnyWriteRunning() ||
        retryAfter.isWaiting() || retryAfter.getState().status === "firing") {
      return;
    }
    if (
      snap.busyByOtherProcess ||
      snap.activeTurn ||
      stage.getAbState()?.active ||
      shell.isSyncPendingSnapshot(snap) ||
      snap.needsRepair ||
      (snap.pointers.previewRev === null && snap.project.skeletonId !== "blank")
    ) {
      return;
    }
    const next = promptQueue.peek(snap.projectSessionId);
    if (!next || !context.settings.isAiReady()) return;
    dispatchingQueuedPrompt = next;
    renderPromptQueueBar();
    try {
      await dispatchQueuedPrompt(next);
    } finally {
      if (dispatchingQueuedPrompt === next) {
        dispatchingQueuedPrompt = null;
        renderPromptQueueBar();
        if (promptQueue.peek(snap.projectSessionId)?.id !== next.id) scheduleDrainNextQueuedPrompt();
      }
    }
  }

  async function dispatchQueuedPrompt(item: QueuedPromptItem): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || snap.projectSessionId !== item.projectSessionId || projectState.projectSwitching) {
      return;
    }
    let accepted = false;
    const attachments = [...item.attachments];
    if (!validatePointEditAttachments(attachments, snap)) {
      promptQueue.remove(item.id);
      context.stream.addNote("user", item.prompt, { userAttachments: attachments });
      context.stream.addNote("agent", "排队时选取的画面已失效。请按上面的修改要求重新选区后发送。");
      return;
    }
    const onStarted = () => {
      if (accepted || projectState.snapshot?.projectSessionId !== item.projectSessionId) return;
      accepted = true;
      promptQueue.remove(item.id);
      const ctxPrefix = item.selectedObject ? `[${item.selectedObject.label}] ` : "";
      context.stream.addNote("user", `${ctxPrefix}${item.prompt}`, {
        ...(attachments.length > 0 ? { userAttachments: attachments } : {}),
      });
    };
    const turnOpts = {
      ...(item.selectedObject ? { selectedObject: item.selectedObject } : {}),
      ...(attachments.length > 0 ? { userAttachments: attachments } : {}),
      onStarted,
    };
    if (item.mode === "plan") {
      await runAiPlanTurn(item.prompt, turnOpts);
    } else {
      await runAiAgentTurn(item.prompt, turnOpts);
    }
  }

  function autoResizeComposerInput(): void {
    const input = dom.composerInput;
    if (context.uiMode?.getMode?.() === "creator") {
      if (input.style.height) input.style.height = "";
      return;
    }
    input.style.height = "auto";
    if (!input.value) {
      input.style.height = "";
      return;
    }
    const scrollH = input.scrollHeight;
    if (scrollH > 0) {
      const clamped = Math.min(260, Math.max(44, scrollH));
      input.style.height = `${clamped}px`;
    }
  }

  function syncComposerEnhanceUi(): void {
    const t = context.settings.t;
    const busy = localState.enhancingPrompt;
    const silentBusy = busy && localState.activeEnhanceSilent;
    // Keep button clickable while busy so the creator can cancel immediately!
    dom.btnComposerEnhance.disabled = false;
    dom.btnComposerEnhance.classList.toggle("is-busy", busy);
    dom.composerEnhanceLabel.textContent = busy
      ? silentBusy
        ? "正在理解你的创意…"
        : localState.activeEnhanceChars > 0
          ? t("composer.enhanceStreaming", { chars: localState.activeEnhanceChars })
          : t("composer.enhanceCancel")
      : t("composer.enhance");
    if (silentBusy) {
      if (!localState.silentEnhanceDisabledSend) {
        localState.silentEnhanceDisabledSend = true;
        dom.btnComposerSend.disabled = true;
      }
      if (dom.turnProgressBanner && !turnState.isMutatingTurn) {
        dom.turnProgressBanner.classList.add("open");
        if (dom.turnProgressLabel) dom.turnProgressLabel.textContent = "正在理解你的创意…";
        localState.silentEnhanceBannerActive = true;
      }
    } else {
      if (localState.silentEnhanceDisabledSend) {
        localState.silentEnhanceDisabledSend = false;
        dom.btnComposerSend.disabled = false;
      }
      if (localState.silentEnhanceBannerActive) {
        localState.silentEnhanceBannerActive = false;
        if (!turnState.isMutatingTurn && !shell.isAnyWriteRunning()) {
          dom.turnProgressBanner?.classList.remove("open");
        }
      }
    }
    const hasUndo = !busy && localState.enhanceUndoOriginal !== null;
    dom.btnComposerEnhanceUndo.classList.toggle("hidden", !hasUndo);
    dom.btnComposerEnhanceUndo.disabled = busy;
    if (dom.btnComposerAutoEnhance) {
      dom.btnComposerAutoEnhance.classList.toggle("is-active", localState.autoEnhanceFirstTurn);
      dom.btnComposerAutoEnhance.setAttribute("aria-pressed", String(localState.autoEnhanceFirstTurn));
      dom.btnComposerAutoEnhance.textContent = t("composer.autoEnhance");
    }
    if (dom.chkNewProjAutoEnhance) {
      dom.chkNewProjAutoEnhance.checked = localState.autoEnhanceFirstTurn;
    }
  }

  function syncComposerEffortUi(): void {
    const btn = dom.btnComposerEffort;
    if (!btn) return;
    const t = context.settings.t;
    const mode = localState.composerEffortMode;
    btn.dataset.effortMode = mode;
    btn.textContent =
      mode === "fast"
        ? t("composer.effortFast")
        : mode === "deep"
          ? t("composer.effortDeep")
          : t("composer.effortAuto");
    btn.title = t("composer.effortTitle");
  }

  function setComposerEffortMode(mode: TurnEffortMode, showFeedback = false): void {
    localState.composerEffortMode = mode;
    writeEffortModePref(mode);
    syncComposerEffortUi();
    if (showFeedback) {
      const t = context.settings.t;
      shell.showToast(
        mode === "fast"
          ? t("composer.effortSwitchedFast")
          : mode === "deep"
            ? t("composer.effortSwitchedDeep")
            : t("composer.effortSwitchedAuto"),
      );
    }
  }

  function cycleComposerEffortMode(): void {
    const next: TurnEffortMode =
      localState.composerEffortMode === "auto"
        ? "fast"
        : localState.composerEffortMode === "fast"
          ? "deep"
          : "auto";
    setComposerEffortMode(next, true);
  }

  function syncContextPressureUi(): void {
    const btn = dom.btnChatCompact;
    if (!btn) return;
    const t = context.settings.t;
    const high = localState.latestContextTokens >= CONTEXT_PRESSURE_WARN_TOKENS;
    btn.classList.toggle("is-warning", high);
    btn.textContent = high
      ? t("stream.compactPressure", { tokens: formatCompactTokens(localState.latestContextTokens) })
      : t("stream.compact");
  }

  function resetContextPressure(): void {
    localState.latestContextTokens = 0;
    localState.contextPressureNotified = false;
    syncContextPressureUi();
  }

  function updateContextPressure(contextInputTokens?: number): void {
    if (typeof contextInputTokens !== "number" || !Number.isFinite(contextInputTokens) || contextInputTokens <= 0) {
      return;
    }
    localState.latestContextTokens = Math.round(contextInputTokens);
    syncContextPressureUi();
    if (localState.latestContextTokens >= CONTEXT_PRESSURE_WARN_TOKENS) {
      if (getCreatorPolicies()?.silentAutoCompact) {
        // Creator Mode silently auto-compacts before the next turn instead of nagging.
        return;
      }
      if (!localState.contextPressureNotified) {
        localState.contextPressureNotified = true;
        const t = context.settings.t;
        context.stream.addNote(
          "agent",
          t("stream.compactPressureTip", { tokens: formatCompactTokens(localState.latestContextTokens) }),
          {
            actionLabel: t("stream.compactPressureAction"),
            onAction: () => void handleCompactChatSession(),
          },
        );
      }
    }
  }

  function setAutoEnhanceFirstTurn(enabled: boolean, showFeedback = false): void {
    localState.autoEnhanceFirstTurn = enabled;
    writeAutoEnhancePref(enabled);
    syncComposerEnhanceUi();
    if (showFeedback) {
      shell.showToast(
        enabled ? context.settings.t("composer.autoEnhanceOn") : context.settings.t("composer.autoEnhanceOff"),
      );
    }
  }

  function clearComposerEnhanceUndo(): void {
    if (localState.enhanceUndoOriginal === null) return;
    localState.enhanceUndoOriginal = null;
    syncComposerEnhanceUi();
  }

  function cancelComposerEnhance(showToastMessage = true): void {
    if (!localState.enhancingPrompt) return;
    const reqId = localState.activeEnhanceRequestId;
    const original = localState.activeEnhanceOriginalDraft;
    const wasSilent = localState.activeEnhanceSilent;
    localState.enhanceRequestSeq += 1;
    localState.enhancingPrompt = false;
    localState.activeEnhanceRequestId = null;
    localState.activeEnhanceOriginalDraft = null;
    localState.activeEnhanceStreamText = "";
    localState.activeEnhanceChars = 0;
    localState.activeEnhanceSilent = false;
    if (reqId) {
      void desktop.cancelEnhancePrompt?.({ requestId: reqId }).catch(() => {});
    }
    if (!wasSilent && original !== null) {
      dom.composerInput.value = original;
      autoResizeComposerInput();
      dom.composerInput.focus();
      dom.composerInput.setSelectionRange(original.length, original.length);
    }
    syncComposerEnhanceUi();
    if (showToastMessage) {
      shell.showToast(context.settings.t("composer.enhanceCancelled"));
    }
  }

  function handleComposerEnhanceDelta(requestId: string, delta: string, totalChars: number): void {
    if (!localState.enhancingPrompt || requestId !== localState.activeEnhanceRequestId) return;
    localState.activeEnhanceStreamText += delta;
    localState.activeEnhanceChars = Math.max(totalChars, localState.activeEnhanceStreamText.length);
    if (!localState.activeEnhanceSilent) {
      dom.composerInput.value = stripLeadingFence(localState.activeEnhanceStreamText);
      autoResizeComposerInput();
      if (typeof dom.composerInput.scrollTop === "number" && typeof dom.composerInput.scrollHeight === "number") {
        dom.composerInput.scrollTop = dom.composerInput.scrollHeight;
      }
    }
    syncComposerEnhanceUi();
  }

  async function handleComposerEnhance(): Promise<void> {
    if (localState.enhancingPrompt) {
      cancelComposerEnhance(true);
      return;
    }
    const t = context.settings.t;
    const rawDraft = dom.composerInput.value;
    const trimmed = rawDraft.trim();
    if (!trimmed) {
      shell.showToast(t("composer.enhanceEmpty"));
      dom.composerInput.focus();
      return;
    }
    if (!context.settings.isAiReady()) {
      shell.showToast(t("composer.enhanceNeedAi"), 3600);
      void context.settings.openAiSettingsModal("agent");
      return;
    }
    if (typeof desktop.enhancePrompt !== "function") {
      shell.showToast(t("composer.enhanceUnavailable"));
      return;
    }
    const snap = projectState.snapshot;
    const origSessionId = snap?.projectSessionId ?? null;
    const reqSeq = ++localState.enhanceRequestSeq;
    const requestId = makeTurnToken("enh");
    localState.enhancingPrompt = true;
    localState.activeEnhanceRequestId = requestId;
    localState.activeEnhanceOriginalDraft = rawDraft;
    localState.activeEnhanceStreamText = "";
    localState.activeEnhanceChars = 0;
    localState.activeEnhanceSilent = false;
    syncComposerEnhanceUi();
    try {
      const res = await desktop.enhancePrompt({
        prompt: trimmed,
        requestId,
        ...(snap
          ? {
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              engineId: snap.project.engineId,
              projectName: snap.project.name,
            }
          : {}),
      });
      if (reqSeq !== localState.enhanceRequestSeq) return;
      if ((projectState.snapshot?.projectSessionId ?? null) !== origSessionId) return;
      localState.enhanceUndoOriginal = rawDraft;
      dom.composerInput.value = res.enhancedPrompt;
      autoResizeComposerInput();
      dom.composerInput.focus();
      dom.composerInput.setSelectionRange(res.enhancedPrompt.length, res.enhancedPrompt.length);
      shell.showToast(t("composer.enhanceSuccess"), 3200);
    } catch (err) {
      if (reqSeq !== localState.enhanceRequestSeq) return;
      if (localState.activeEnhanceOriginalDraft !== null) {
        dom.composerInput.value = localState.activeEnhanceOriginalDraft;
        autoResizeComposerInput();
      }
      const isAbort = err instanceof Error && (err.name === "AbortError" || /已取消/.test(err.message));
      if (!isAbort) {
        const msg = err instanceof Error ? err.message : String(err);
        shell.showToast(`扩写失败：${msg}`, 4200);
      }
    } finally {
      if (reqSeq === localState.enhanceRequestSeq) {
        localState.enhancingPrompt = false;
        localState.activeEnhanceRequestId = null;
        localState.activeEnhanceOriginalDraft = null;
        localState.activeEnhanceStreamText = "";
        localState.activeEnhanceChars = 0;
        localState.activeEnhanceSilent = false;
        syncComposerEnhanceUi();
      }
    }
  }

  function handleComposerEnhanceUndo(): void {
    if (localState.enhancingPrompt || localState.enhanceUndoOriginal === null) return;
    const original = localState.enhanceUndoOriginal;
    localState.enhanceUndoOriginal = null;
    dom.composerInput.value = original;
    autoResizeComposerInput();
    dom.composerInput.focus();
    dom.composerInput.setSelectionRange(original.length, original.length);
    syncComposerEnhanceUi();
    shell.showToast(context.settings.t("composer.enhanceUndone"));
  }

  function setComposerMode(mode: "execute" | "plan"): void {
    localState.composerMode = mode;
    dom.btnModeExecute.classList.toggle("active", mode === "execute");
    dom.btnModePlan.classList.toggle("active", mode === "plan");
    dom.composerPlanBanner.classList.toggle("hidden", mode !== "plan");
    syncComposerPlaceholder();
  }

  function showPlanConnectionPrompt(): void {
    context.stream.addNote("agent", "请先在 Agent 设置中连接一个对话引擎，再使用规划模式。", {
      actionLabel: "打开 AI 设置",
      onAction: () => void context.settings.openAiSettingsModal("agent"),
    });
  }

  async function showStalePlan(
    prompt: string,
    projectSessionId: string,
    opts?: { selectedObject?: StableObjectRef; userAttachments?: UserPromptImageAttachment[] },
  ): Promise<void> {
    if (projectState.snapshot?.projectSessionId !== projectSessionId) return;
    const latest = await context.projects.refreshSnapshot(projectSessionId);
    if (latest?.projectSessionId !== projectSessionId) return;
    context.stream.addNote("agent", "该方案已过期。请基于当前版本重新规划。", {
      actionLabel: "基于最新版重新规划",
      onAction: () => {
        if (projectState.snapshot?.projectSessionId !== projectSessionId) return;
        setComposerMode("plan");
        void context.projects.refreshSnapshot(projectSessionId).then((fresh) => {
          if (fresh?.projectSessionId === projectSessionId) {
            void runAiPlanTurn(prompt, {
              ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
              ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
            });
          }
        });
      },
    });
  }

  async function showStaleFailureCandidate(projectSessionId: string, baseline: FailedCandidateBaseline | undefined): Promise<void> {
    if (projectState.snapshot?.projectSessionId !== projectSessionId) return;
    if (baseline) context.stream.markStaleFailureAttempt(baseline.attemptId);
    await context.projects.refreshSnapshot(projectSessionId);
    if (projectState.snapshot?.projectSessionId !== projectSessionId) return;
    context.stream.addNote("agent", "无法载入旧候选。原诊断仍可查看，请在诊断卡片上选择「基于当前版本重新修改」。");
  }

  // Attachment IDs survive queue cloning, Plan cards and retry closures. Keep only
  // the small location record here, scoped to the active project session.
  interface StoredPointEditSample {
    readonly sample: StagePointEditSample;
    readonly stableObjectRef?: StableObjectRef;
    readonly verifiedEntityBinding?: VerifiedPointEditEntityBinding;
    readonly hadDeclaredDocEntity?: boolean;
    readonly attachedSessionEpoch?: number;
    attachmentHint: PointEditAttachmentHint;
    maxSeenTick?: number;
    invalidatedReason?: string | null;
  }
  interface PointEditSessionCheck {
    readonly expectedEpoch?: number;
    readonly expectedDocumentRevision?: number;
    readonly requireLiveEdit?: boolean;
  }
  const pointEditSamples = new Map<string, StoredPointEditSample>();
  const pointEditAttachmentPrefix = "point-edit-att-";

  const localEditDiagnostics: LocalEditDiagnostics = {
    runtimeUndeclared: 0,
    declarationUnsynced: 0,
    frameOrProjectInvalidated: 0,
    sentenceUnmatched: 0,
    ackMismatch: 0,
    confirmedLive: 0,
    coldProjectionSyncCount: 0,
    lastColdProjectionSyncMs: null,
    lastPointToLabelMs: null,
    lastPointPhases: null,
  };
  const getLocalEditDiagnostics = (): LocalEditDiagnostics => ({ ...localEditDiagnostics });
  const resetLocalEditDiagnostics = (): void => {
    localEditDiagnostics.runtimeUndeclared = 0;
    localEditDiagnostics.declarationUnsynced = 0;
    localEditDiagnostics.frameOrProjectInvalidated = 0;
    localEditDiagnostics.sentenceUnmatched = 0;
    localEditDiagnostics.ackMismatch = 0;
    localEditDiagnostics.confirmedLive = 0;
    localEditDiagnostics.coldProjectionSyncCount = 0;
    localEditDiagnostics.lastColdProjectionSyncMs = null;
    localEditDiagnostics.lastPointToLabelMs = null;
    localEditDiagnostics.lastPointPhases = null;
  };
  if (typeof globalThis !== "undefined") {
    (globalThis as Record<string, unknown>).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__ = {
      get: getLocalEditDiagnostics,
      reset: resetLocalEditDiagnostics,
    };
  }

  const unsubscribePointEditProjection =
    typeof stage.bridge?.onProjection === "function"
      ? stage.bridge.onProjection((projection) => {
          // Ensure initial session epoch is loaded before the creator captures a point-edit sample.
          if (
            context.creatorSession?.isSupported() &&
            !context.creatorSession.getSnapshot() &&
            projectState.snapshot &&
            !projectState.projectSwitching
          ) {
            void context.creatorSession.syncFromProject(projectState.snapshot);
          }
          for (const entry of pointEditSamples.values()) {
            const binding = entry.verifiedEntityBinding;
            if (!binding || entry.invalidatedReason) continue;
            if (
              projection.sceneId !== binding.sceneId ||
              projection.seed !== binding.seed ||
              projection.phase !== binding.phase
            ) {
              entry.invalidatedReason = "舞台场景或运行状态已变化，请重新点选目标。";
              continue;
            }
            if (projection.appliedRevision !== binding.appliedRevision) {
              entry.invalidatedReason = "舞台已应用新的编辑版本，请重新点选目标。";
              continue;
            }
            const prevMaxTick = entry.maxSeenTick ?? binding.tick;
            if (projection.tick < prevMaxTick) {
              entry.invalidatedReason = "游戏已重新开始，圈选画面已失效，请重新点选目标。";
              continue;
            }
            if (!matchesStablePointEditProjection(projection, binding.projection, { broadcast: true })) {
              entry.invalidatedReason = "圈选时的对象位置或画面已变化，请重新点选目标。";
              continue;
            }
            entry.maxSeenTick = projection.tick;
          }
        })
      : null;

  function invalidateActivePointEditBindings(reason: string): void {
    for (const entry of pointEditSamples.values()) {
      if (entry.verifiedEntityBinding && !entry.invalidatedReason) {
        entry.invalidatedReason = reason;
      }
    }
  }

  function validateVerifiedPointEditBindingForAttach(
    result: StagePointEditAttachmentResult,
    preview: PreviewSessionInfo | null,
    mountGeneration: number,
  ): VerifiedPointEditEntityBinding | undefined {
    const binding = result.verifiedEntityBinding;
    if (!binding || !preview) return undefined;
    const { sample, stableObjectRef } = result;
    if (
      sample.interactionKind !== "point" ||
      sample.coordSpace !== "game-content" ||
      binding.coordSpace !== "game-content" ||
      !sample.normalizedPoint ||
      binding.normalizedPoint.x !== sample.normalizedPoint.x ||
      binding.normalizedPoint.y !== sample.normalizedPoint.y ||
      binding.projectSessionId !== sample.projectSessionId ||
      binding.projectSessionId !== preview.projectSessionId ||
      binding.artifactDigestHex !== sample.artifactDigestHex ||
      binding.mountGeneration !== sample.mountGeneration ||
      binding.mountGeneration !== mountGeneration ||
      binding.sceneId !== sample.sceneId ||
      binding.seed !== sample.seed ||
      binding.tick !== sample.snapshotTick ||
      binding.phase !== sample.phase ||
      binding.appliedRevision !== sample.appliedRevision ||
      binding.sceneId !== binding.projection.sceneId ||
      binding.seed !== binding.projection.seed ||
      binding.tick !== binding.projection.tick ||
      binding.phase !== binding.projection.phase ||
      binding.appliedRevision !== binding.projection.appliedRevision ||
      !stableObjectRef ||
      binding.entityId !== stableObjectRef.objectId ||
      binding.entityId !== sample.selectedObject?.stableObjectId ||
      binding.entityId !== binding.stableObjectRef.objectId ||
      binding.sceneId !== stableObjectRef.sceneId ||
      binding.sceneId !== binding.stableObjectRef.sceneId ||
      binding.revision !== (sample.revision ?? null) ||
      binding.revision !== preview.revision ||
      binding.isPrebuiltSample !== Boolean(preview.isPrebuiltSample) ||
      binding.isDraft !== Boolean(preview.isDraft) ||
      binding.candidateId !== sample.candidateId ||
      binding.candidateId !== preview.candidateId
    ) {
      return undefined;
    }
    return binding;
  }

  function checkPointEditStaticSessionState(
    snap: StudioProjectSnapshot,
    entry: StoredPointEditSample,
    binding: VerifiedPointEditEntityBinding,
    check: PointEditSessionCheck = {},
  ): { ok: true; sessionSnap: CreatorSessionSnapshot } | { ok: false; reason: string } {
    if (entry.invalidatedReason) {
      return { ok: false, reason: entry.invalidatedReason };
    }
    if (binding.projectSessionId !== snap.projectSessionId || projectState.projectSwitching ||
        !shell.isCurrentWorkspaceRevision(snap) || shell.isSyncPendingSnapshot(snap)) {
      return { ok: false, reason: "项目或工作区状态已变化，请重新点选目标。" };
    }
    if (stage.getAbState()?.active) {
      return { ok: false, reason: "退出版本对比后再使用点选编辑。" };
    }
    if (stageState.aiPreviewPending) {
      return { ok: false, reason: "预览版本正在更新，请重新点选目标。" };
    }
    const preview = stage.getCurrentPreview();
    if (!preview || preview.projectSessionId !== snap.projectSessionId) {
      return { ok: false, reason: "当前预览已切换，请重新点选目标。" };
    }
    if (preview.isPrebuiltSample || binding.isPrebuiltSample || preview.revision === null || binding.revision === null) {
      return { ok: false, reason: "预置示例预览不支持直接点选编辑，请等待已提交版本就绪。" };
    }
    if (preview.isDraft || binding.isDraft || preview.candidateId || binding.candidateId || stage.isCandidatePreview?.()) {
      return { ok: false, reason: "候选预览不支持直接点选编辑，请回到已提交版本重新点选。" };
    }
    if (preview.revision !== binding.revision || preview.revision !== snap.pointers.previewRev) {
      return { ok: false, reason: "预览版本已更新，请重新点选目标。" };
    }
    if (preview.artifactDigestHex !== binding.artifactDigestHex) {
      return { ok: false, reason: "圈选的画面已更新，请重新点选目标。" };
    }
    if (stage.getMountGeneration() !== binding.mountGeneration) {
      return { ok: false, reason: "舞台已重新挂载，请重新点选目标。" };
    }
    if (stage.getBridgeMode() !== "connected") {
      return { ok: false, reason: "舞台实时连接已断开，请重新加载舞台后再试。" };
    }
    const latestProjection = stage.bridge?.getLastProjection?.();
    if (stage.bridge?.hasIncompleteObjectList?.() || (latestProjection && !hasCompleteStageObjectList(latestProjection))) {
      return { ok: false, reason: "舞台对象暂无法唯一确认，请重新点选。" };
    }
    const cs = context.creatorSession;
    if (!cs || !cs.isSupported() || cs.getRecoveryState().degraded ||
        (check.requireLiveEdit !== false && !cs.canEditLive())) {
      return { ok: false, reason: "当前会话为只读或处于恢复状态，暂无法直接点选编辑。" };
    }
    const sessionSnap = cs.getSnapshot();
    if (
      !sessionSnap ||
      sessionSnap.projectSessionId !== snap.projectSessionId ||
      sessionSnap.projectId !== snap.project.projectId
    ) {
      return { ok: false, reason: "编辑会话已切换，请重新点选目标。" };
    }
    if (sessionSnap.projectSessionEpoch !== entry.attachedSessionEpoch) {
      return { ok: false, reason: "编辑会话代际已变更，请重新点选目标。" };
    }
    if (check.expectedEpoch !== undefined && sessionSnap.projectSessionEpoch !== check.expectedEpoch) {
      return { ok: false, reason: "编辑会话已进入新代际，请重新点选目标。" };
    }
    if (
      binding.appliedRevision === undefined ||
      sessionSnap.documentRevision !== binding.appliedRevision ||
      (check.expectedDocumentRevision !== undefined && sessionSnap.documentRevision !== check.expectedDocumentRevision)
    ) {
      return { ok: false, reason: "草稿文档版本已变化，请重新点选目标。" };
    }
    if (
      entry.hadDeclaredDocEntity &&
      !sessionSnap.documentView.entities.some((e) => e.entityId === binding.entityId)
    ) {
      return { ok: false, reason: "圈选的对象已从当前文档中移除，请重新点选。" };
    }
    return { ok: true, sessionSnap };
  }

  function isPointEditPickCurrent(
    frame: StageProjectionSnapshot,
    observedProjection: StageProjectionSnapshot | null | undefined,
  ): boolean {
    const latest = stage.bridge.getLastProjection?.();
    if (stage.bridge.hasIncompleteObjectList?.()) return false;
    // An unchanged cached broadcast precedes the frame read. Any new broadcast
    // must preserve the frame, allowing only forward ticks and the omitted canvas rect.
    return latest === observedProjection || matchesStablePointEditProjection(latest, frame, { broadcast: true });
  }

  async function verifyPointEditLiveFrame(
    snap: StudioProjectSnapshot,
    entry: StoredPointEditSample,
    binding: VerifiedPointEditEntityBinding,
    check: PointEditSessionCheck = {},
  ): Promise<
    | { ok: true; sessionSnap: CreatorSessionSnapshot; frame: StageProjectionSnapshot; observedProjection: StageProjectionSnapshot | null | undefined }
    | { ok: false; reason: string }
  > {
    const initial = checkPointEditStaticSessionState(snap, entry, binding, check);
    if (!initial.ok) return initial;
    const observedProjection = stage.bridge.getLastProjection?.();
    const frame = await stage.bridge.readPointEditFrame?.();
    // Records on the same MessagePort are ordered. This broadcast, if updated
    // during the read, preceded the exact reply and may have a lower tick.
    const broadcastAtReply = stage.bridge.getLastProjection?.();
    const current = checkPointEditStaticSessionState(snap, entry, binding, {
      ...check,
      expectedEpoch: initial.sessionSnap.projectSessionEpoch,
      expectedDocumentRevision: initial.sessionSnap.documentRevision,
    });
    if (!current.ok) return current;
    if (!frame) return { ok: false, reason: "舞台帧已不可用，请重新点选目标。" };
    const lastVerifiedTick = entry.maxSeenTick ?? binding.tick;
    if (frame.tick < lastVerifiedTick) {
      entry.invalidatedReason = "游戏已重新开始，圈选画面已失效，请重新点选目标。";
      return { ok: false, reason: entry.invalidatedReason };
    }
    if (!matchesStablePointEditProjection(frame, binding.projection)) {
      return { ok: false, reason: "圈选时的对象位置或画面已变化，请重新点选目标。" };
    }
    // Capture already qualified the runtime pick against an exact frame. With
    // the entire layout, viewport and declarations still identical, the same
    // normalized coordinate remains on that object as the game tick advances.
    const stageEntity = frame.objects.find((object) => object.objectId === binding.entityId);
    const capturedEntity = binding.projection.objects.find((object) => object.objectId === binding.entityId);
    const broadcastStillMatches = broadcastAtReply === observedProjection || (
      broadcastAtReply && broadcastAtReply.tick >= lastVerifiedTick && broadcastAtReply.tick <= frame.tick &&
      matchesStablePointEditProjection(broadcastAtReply, binding.projection, { broadcast: true })
    );
    if (!isCrossVerifiedPointEditHit(stageEntity, capturedEntity, frame.sceneId, binding.normalizedPoint) ||
        !broadcastStillMatches || stage.bridge.hasIncompleteObjectList?.()) {
      return { ok: false, reason: "未能确认原位置对象，请重新点选。" };
    }
    entry.maxSeenTick = frame.tick;
    return { ok: true, sessionSnap: current.sessionSnap, frame, observedProjection: broadcastAtReply };
  }

  function hasAnnotatedProjectionEntities(frame: StageProjectionSnapshot | null | undefined): boolean {
    return Boolean(frame && getAnnotatedProjectionEntities(frame).length);
  }

  let lastRecordedSyncedDeclKey = "";

  async function ensureProjectionSyncedOnDemand(
    frame: StageProjectionSnapshot,
    opts: SyncStageProjectionOptions,
  ): Promise<CreatorSessionSnapshot | null> {
    const cs = context.creatorSession;
    if (!cs || typeof cs.syncStageProjection !== "function" || !hasAnnotatedProjectionEntities(frame)) {
      return cs?.getSnapshot() ?? null;
    }
    const beforeSnap = cs.getSnapshot();
    const t0 = performance.now();
    const afterSnap = await cs.syncStageProjection(frame, opts);
    // A warm projection with unchanged declarations returns the current immutable snapshot.
    if (beforeSnap === afterSnap) return afterSnap;
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    const beforeEntitiesJson = beforeSnap ? JSON.stringify(beforeSnap.documentView.entities) : "";
    const beforeCameraId = beforeSnap?.documentView.cameraEntityId ?? "";
    const afterEntitiesJson = afterSnap ? JSON.stringify(afterSnap.documentView.entities) : "";
    const afterCameraId = afterSnap?.documentView.cameraEntityId ?? "";
    const afterDeclKey = afterSnap
      ? `${afterSnap.projectId}:${afterSnap.projectSessionId}:${afterSnap.projectSessionEpoch}:${afterCameraId}:${afterEntitiesJson}`
      : "";
    if (
      afterSnap &&
      (afterEntitiesJson !== beforeEntitiesJson || afterCameraId !== beforeCameraId) &&
      afterDeclKey !== lastRecordedSyncedDeclKey
    ) {
      lastRecordedSyncedDeclKey = afterDeclKey;
      localEditDiagnostics.coldProjectionSyncCount += 1;
      localEditDiagnostics.lastColdProjectionSyncMs = elapsedMs;
    }
    return afterSnap;
  }

  function validateRuntimeAndHostResolution(
    resolution: NaturalLanguageEditResolution,
    sessionSnap: CreatorSessionSnapshot,
    liveFrame: StageProjectionSnapshot | null,
    snap: StudioProjectSnapshot,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: "runtime_undeclared" | "policy_or_schema_mismatch" } {
    if (resolution.kind !== "edit_command") return { ok: true };
    const { command } = resolution;
    const target = command.target;
    const patchKeys = Object.keys(command.patch);
    if (patchKeys.length === 0) return { ok: false, reason: "policy_or_schema_mismatch" };

    if (
      target.kind === "entity_prop" ||
      target.kind === "material" ||
      target.kind === "transform" ||
      target.kind === "camera"
    ) {
      if (!liveFrame) return { ok: false, reason: "runtime_undeclared" };
      const entityId =
        target.kind === "camera"
          ? (target.entityId ?? target.cameraId ?? sessionSnap.documentView.cameraEntityId)
          : target.entityId;
      if (!entityId) return { ok: false, reason: "runtime_undeclared" };
      const matchingDoc = sessionSnap.documentView.entities.filter((e) => e.entityId === entityId);
      const matchingStage = liveFrame.objects.filter((o) => o.objectId === entityId);
      if (matchingDoc.length !== 1 || matchingStage.length !== 1) {
        return { ok: false, reason: "runtime_undeclared" };
      }
      const docEntity = matchingDoc[0]!;
      const stageEntity = matchingStage[0]!;
      if (docEntity.sceneId !== liveFrame.sceneId || docEntity.label !== stageEntity.label || docEntity.kind !== stageEntity.kind ||
          (stageEntity.sceneId !== undefined && stageEntity.sceneId !== liveFrame.sceneId) ||
          (target.kind === "entity_prop" && target.sceneId !== undefined && target.sceneId !== liveFrame.sceneId)) {
        return { ok: false, reason: "policy_or_schema_mismatch" };
      }
      if (target.kind === "camera" && (docEntity.kind !== "camera" || stageEntity.kind !== "camera")) {
        return { ok: false, reason: "policy_or_schema_mismatch" };
      }
      for (const key of patchKeys) {
        const docSpecs = docEntity.editableProps.filter((p) => p.key === key);
        const stageSpecs = stageEntity.editableProps?.filter((p) => p.key === key);
        const docSpec = docSpecs[0];
        const stageSpec = stageSpecs?.[0];
        if (docSpecs.length !== 1 || stageSpecs?.length !== 1 || !docSpec || !stageSpec) {
          return { ok: false, reason: "runtime_undeclared" };
        }
        if (
          JSON.stringify(canonicalizeEditablePropSpec(docSpec, docEntity.kind)) !==
            JSON.stringify(canonicalizeEditablePropSpec(stageSpec, stageEntity.kind)) ||
          (docSpec.applyPolicy ?? "live") !== command.applyPolicy ||
          (stageSpec.applyPolicy ?? "live") !== command.applyPolicy
        ) {
          return { ok: false, reason: "policy_or_schema_mismatch" };
        }
      }
      return { ok: true };
    }

    if (target.kind === "param") {
      for (const key of patchKeys) {
        const docSpec = sessionSnap.documentView.specs.find((s) => s.key === key);
        if (!docSpec) return { ok: false, reason: "runtime_undeclared" };
        const runtimeHasTuningKey = Boolean(liveFrame?.objects.some((o) => o.tuningKeys?.includes(key)));
        const configSpec = snap.config?.specs.find((s) => s.key === key);
        const needsRuntimeBinding = /speed$/i.test(key) && !/spin/i.test(key);
        if (!runtimeHasTuningKey && (needsRuntimeBinding || !configSpec)) {
          return { ok: false, reason: "runtime_undeclared" };
        }
        if (configSpec && (configSpec.type !== docSpec.type ||
            (configSpec.type === "number" && docSpec.type === "number" &&
              (configSpec.min !== docSpec.min || configSpec.max !== docSpec.max || configSpec.step !== docSpec.step)))) {
          return { ok: false, reason: "policy_or_schema_mismatch" };
        }
      }
      return { ok: true };
    }

    return { ok: true };
  }

  async function resolvePlainTextLocalEdit(
    snap: StudioProjectSnapshot,
    text: string,
    selectedObj: { readonly objectId: string } | null | undefined,
  ): Promise<ClientNaturalLanguageOutcome> {
    const creatorSession = context.creatorSession!;
    const preview = stage.getCurrentPreview();
    if (stage.getBridgeMode() !== "connected") {
      localEditDiagnostics.runtimeUndeclared += 1;
      return { handled: false, kind: "not_declared" };
    }
    if (
      !preview || !preview.artifactDigestHex ||
      preview.projectSessionId !== snap.projectSessionId ||
        preview.isPrebuiltSample ||
        preview.isDraft ||
        Boolean(preview.candidateId) ||
        stage.isCandidatePreview?.() ||
        preview.revision !== snap.pointers.previewRev
    ) {
      localEditDiagnostics.frameOrProjectInvalidated += 1;
      return { handled: false, kind: "not_declared" };
    }

    const expectedMount = stage.getMountGeneration();
    const expectedDigest = preview.artifactDigestHex;
    const isStillValidContext = (expectedEpoch?: number, expectedDocRev?: number): boolean => {
      const currentPreview = stage.getCurrentPreview();
      const currentSnap = creatorSession.getSnapshot();
      return Boolean(
        !projectState.projectSwitching &&
          projectState.snapshot?.projectSessionId === snap.projectSessionId &&
          projectState.snapshot?.project.projectId === snap.project.projectId &&
          shell.isCurrentWorkspaceRevision(snap) &&
          !shell.isSyncPendingSnapshot(snap) &&
          !stage.getAbState()?.active &&
          !stageState.aiPreviewPending &&
          !stage.isCandidatePreview?.() &&
          stage.getBridgeMode() === "connected" &&
          stage.getMountGeneration() === expectedMount &&
          currentPreview?.projectSessionId === snap.projectSessionId &&
          currentPreview.revision === preview.revision &&
          currentPreview.artifactDigestHex === expectedDigest &&
          (expectedEpoch === undefined || currentSnap?.projectSessionEpoch === expectedEpoch) &&
          (expectedDocRev === undefined || currentSnap?.documentRevision === expectedDocRev),
      );
    };

    const before = creatorSession.getSnapshot() ?? await creatorSession.syncFromProject(snap);
    if (!before) {
      localEditDiagnostics.declarationUnsynced += 1;
      return { handled: false, kind: "not_declared" };
    }
    const isCurrent = () => isStillValidContext(before.projectSessionEpoch, before.documentRevision);
    const cached = stage.bridge?.getLastProjection?.();
    const liveFrame = cached?.appliedRevision === before.documentRevision
      ? cached : await stage.bridge?.readPointEditFrame?.() ?? cached ?? null;
    if (!isCurrent()) {
      localEditDiagnostics.frameOrProjectInvalidated += 1;
      return { handled: true, kind: "not_declared", rejected: true, rejectReason: "舞台画面或项目已变化，请重试。" };
    }
    if (stage.bridge?.hasIncompleteObjectList?.() || (liveFrame && !hasCompleteStageObjectList(liveFrame))) {
      localEditDiagnostics.frameOrProjectInvalidated += 1;
      return { handled: true, kind: "not_declared", rejected: true, rejectReason: "舞台对象暂无法唯一确认，已保留输入，请重试。" };
    }

    if (liveFrame) {
      await ensureProjectionSyncedOnDemand(liveFrame, {
        expectedMountGeneration: expectedMount,
        expectedEpoch: before.projectSessionEpoch,
        expectedDocumentRevision: before.documentRevision,
      });
    }
    if (!isCurrent()) {
      localEditDiagnostics.frameOrProjectInvalidated += 1;
      return { handled: true, kind: "not_declared", rejected: true, rejectReason: "舞台画面或项目已变化，请重试。" };
    }
    const origin = creatorSession.getSnapshot()!;
    const signature = liveFrame ? buildStageProjectionDeclarationSignature(liveFrame) : null;
    const isFrameCurrent = (latest: StageProjectionSnapshot | null | undefined) => !latest || !liveFrame || (
      hasCompleteStageObjectList(latest) &&
      latest.sceneId === liveFrame.sceneId && latest.seed === liveFrame.seed && latest.phase === liveFrame.phase &&
      latest.appliedRevision === liveFrame.appliedRevision && buildStageProjectionDeclarationSignature(latest) === signature
    );

    let rejectDiagnostic: "runtime_undeclared" | "policy_or_schema_mismatch" | null = null;
    const outcome = await creatorSession.resolveAndDispatchNaturalLanguage(text, selectedObj?.objectId ?? null, {
      expectedProjectSessionEpoch: origin.projectSessionEpoch,
      expectedDocumentRevision: origin.documentRevision,
      validateResolution: (resolution, sessionSnap) => {
        if (resolution.kind === "edit_command" && liveFrame?.appliedRevision !== sessionSnap.documentRevision) {
          return { ok: false, fallbackToAgent: false, reason: "舞台仍在同步草稿，已保留输入，请重试。" };
        }
        const verdict = validateRuntimeAndHostResolution(resolution, sessionSnap, liveFrame, snap);
        if (!verdict.ok) {
          rejectDiagnostic = verdict.reason;
          return { ok: false, fallbackToAgent: true };
        }
        return { ok: true };
      },
      beforeDispatch: async () => {
        const observed = stage.bridge?.getLastProjection?.();
        const currentFrame = await stage.bridge?.readPointEditFrame?.() ?? observed;
        if (!isCurrent() || stage.bridge?.hasIncompleteObjectList?.() || !isFrameCurrent(currentFrame)) {
          return { ok: false, reason: "舞台画面或项目已变化，请重试。" };
        }
        return {
          ok: true,
          recheck: () => {
            const latest = stage.bridge?.getLastProjection?.();
            const stillSameFrame = !stage.bridge?.hasIncompleteObjectList?.() && (!latest || hasCompleteStageObjectList(latest)) && (
              latest === observed || (latest?.appliedRevision !== undefined && currentFrame?.appliedRevision !== undefined &&
                latest.appliedRevision < currentFrame.appliedRevision) || isFrameCurrent(latest)
            );
            return isCurrent() && stillSameFrame
              ? { ok: true }
              : { ok: false, reason: "舞台画面或项目已变化，请重试。" };
          },
        };
      },
    });

    if (!outcome.handled) {
      if (rejectDiagnostic === "runtime_undeclared" || !hasAnnotatedProjectionEntities(liveFrame) && origin.documentView.specs.length === 0) {
        localEditDiagnostics.runtimeUndeclared += 1;
      } else {
        localEditDiagnostics.sentenceUnmatched += 1;
      }
      return outcome;
    }
    if (outcome.rejected || !outcome.outcome?.ok) {
      localEditDiagnostics.frameOrProjectInvalidated += 1;
    } else if (outcome.outcome.stageAckConfirmed && outcome.outcome.stageAck?.applyPolicy === "live") {
      localEditDiagnostics.confirmedLive += 1;
    } else if (!outcome.outcome.stageAckConfirmed) {
      localEditDiagnostics.ackMismatch += 1;
    }
    return outcome;
  }

  async function resolvePointEditPrompt(
    snap: StudioProjectSnapshot,
    attachmentId: string,
    entry: StoredPointEditSample,
    binding: VerifiedPointEditEntityBinding,
    text: string,
  ): Promise<ClientNaturalLanguageOutcome> {
    const reject = (rejectReason: string): ClientNaturalLanguageOutcome => {
      localEditDiagnostics.frameOrProjectInvalidated += 1;
      return { handled: true, kind: "not_declared", rejected: true, rejectReason };
    };
    const creatorSession = context.creatorSession!;
    const initial = checkPointEditStaticSessionState(snap, entry, binding);
    if (!initial.ok) return reject(initial.reason);
    const observedProjection = stage.bridge.getLastProjection?.();
    if (observedProjection && observedProjection.appliedRevision === binding.appliedRevision && observedProjection.tick >= binding.tick &&
        !matchesStablePointEditProjection(observedProjection, binding.projection, { broadcast: true })) {
      return reject("圈选时的对象位置或画面已变化，请重新点选目标。");
    }
    // Merge the captured binding's declaration and verify its coordinate again
    // against a fresh projection before dispatch.
    const verified = { sessionSnap: initial.sessionSnap, frame: binding.projection, observedProjection };

    const originEpoch = verified.sessionSnap.projectSessionEpoch;
    const originDocRev = verified.sessionSnap.documentRevision;

    // On-demand single coalesced sync of verified frame declarations before first submit.
    await ensureProjectionSyncedOnDemand(verified.frame, {
      expectedEpoch: originEpoch,
      expectedMountGeneration: binding.mountGeneration,
      expectedDocumentRevision: originDocRev,
    });

    const expectSession = { expectedEpoch: originEpoch, expectedDocumentRevision: originDocRev };
    const recheckFrame = (witness: { frame: StageProjectionSnapshot; observedProjection: StageProjectionSnapshot | null | undefined }) => {
      const current = checkPointEditStaticSessionState(snap, entry, binding, expectSession);
      if (!current.ok) return current;
      if (localState.composerMode !== "execute" || localState.composerAttachments.length !== 1 ||
          localState.composerAttachments[0]?.id !== attachmentId || pointEditSamples.get(attachmentId) !== entry) {
        return { ok: false as const, reason: "圈选附件或发送模式已变更，请确认后重新发送。" };
      }
      if (!isPointEditPickCurrent(witness.frame, witness.observedProjection)) {
        return { ok: false as const, reason: "舞台画面已变化，请重新点选目标。" };
      }
      return current;
    };
    const checked = recheckFrame(verified);
    if (!checked.ok) return reject(checked.reason);

    const view = checked.sessionSnap.documentView;
    const docEntity = view.entities.find((entity) => entity.entityId === binding.entityId);
    const stageEntity = verified.frame.objects.find((object) => object.objectId === binding.entityId);
    const cameraEntities = view.entities.filter((entity) => entity.kind === "camera");
    const cameraEntity =
      cameraEntities.length === 1
        ? cameraEntities[0]
        : cameraEntities.length === 0 && view.cameraEntityId
          ? view.entities.find((entity) => entity.entityId === view.cameraEntityId)
          : undefined;
    const fallbackStubEntity: EditableEntityBinding = {
      entityId: binding.entityId,
      sceneId: binding.sceneId,
      label: binding.stableObjectRef.label,
      kind: binding.stableObjectRef.kind,
      tuningKeys: [],
      assetSlotId: null,
      editableProps: [],
      props: {},
    };
    const normalized = normalizePointEditPrompt({
      text,
      pointedEntity: docEntity && stageEntity ? {
        ...docEntity,
        label: stageEntity.label,
        aliases: docEntity.aliases?.filter((alias) => stageEntity.aliases?.includes(alias)) ?? [],
      } : docEntity ?? fallbackStubEntity,
      entities: view.entities,
      cameraEntity: cameraEntity ?? null,
    });
    if (!normalized.eligible || (normalized.intent === "entity" && !docEntity)) {
      if (normalized.eligible && normalized.intent === "entity" && !docEntity) {
        if (hasDeclaredLivePointEditProps(stageEntity)) {
          localEditDiagnostics.declarationUnsynced += 1;
          return { handled: true, kind: "not_declared", rejected: true, rejectReason: "目标属性仍在同步，已保留输入与附件，请重试。" };
        } else {
          localEditDiagnostics.runtimeUndeclared += 1;
        }
      } else if (!hasDeclaredLivePointEditProps(stageEntity) && !cameraEntity) {
        localEditDiagnostics.runtimeUndeclared += 1;
      } else {
        localEditDiagnostics.sentenceUnmatched += 1;
      }
      const freshAfterMiss = await verifyPointEditLiveFrame(snap, entry, binding, expectSession);
      if (!freshAfterMiss.ok) return reject(freshAfterMiss.reason);
      const currentAfterMiss = recheckFrame(freshAfterMiss);
      return currentAfterMiss.ok ? { handled: false, kind: "not_declared" } : reject(currentAfterMiss.reason);
    }

    let lastScopeFailureReason: string | null = null;
    const scopeIsValid = (
      resolution: NaturalLanguageEditResolution,
      sessionSnap: CreatorSessionSnapshot,
      frame: StageProjectionSnapshot,
    ) => {
      const res = validatePointEditResolutionScope({
        resolution,
        intent: normalized.intent,
        expectedEntityId: normalized.targetEntityId,
        documentView: sessionSnap.documentView,
        stageProjection: frame,
      });
      if (!res.ok) lastScopeFailureReason = res.reason;
      return res.ok;
    };
    let verifiedResolution: NaturalLanguageEditResolution | undefined;
    const outcome = await creatorSession.resolveAndDispatchNaturalLanguage(
      normalized.normalizedText,
      normalized.intent === "entity" ? normalized.targetEntityId : null,
      {
        expectedProjectSessionEpoch: originEpoch,
        expectedDocumentRevision: originDocRev,
        validateResolution: (resolution, sessionSnap) => {
          if (!scopeIsValid(resolution, sessionSnap, verified.frame)) {
            return { ok: false, fallbackToAgent: true };
          }
          verifiedResolution = resolution;
          return { ok: true };
        },
        beforeDispatch: async () => {
          const fresh = await verifyPointEditLiveFrame(snap, entry, binding, expectSession);
          if (!fresh.ok) return fresh;
          return {
            ok: true,
            recheck: () => {
              const current = recheckFrame(fresh);
              if (!current.ok) return current;
              if (!verifiedResolution || !scopeIsValid(verifiedResolution, current.sessionSnap, fresh.frame)) {
                return { ok: false, reason: "目标属性已变更或不可实时编辑，请重新点选。" };
              }
              return { ok: true };
            },
          };
        },
      },
    );
    if (outcome.handled) {
      if (outcome.rejected || !outcome.outcome?.ok) {
        localEditDiagnostics.frameOrProjectInvalidated += 1;
      } else if (outcome.outcome.stageAckConfirmed && outcome.outcome.stageAck?.applyPolicy === "live") {
        localEditDiagnostics.confirmedLive += 1;
      } else if (!outcome.outcome.stageAckConfirmed) {
        localEditDiagnostics.ackMismatch += 1;
      }
      return outcome;
    }

    if (
      lastScopeFailureReason === "entity_missing_or_ambiguous_in_doc_or_stage" ||
      lastScopeFailureReason === "field_not_live_in_doc_and_stage" ||
      lastScopeFailureReason === "scale_not_live_in_doc_and_stage" ||
      lastScopeFailureReason === "camera_field_not_live_in_doc_and_stage"
    ) {
      localEditDiagnostics.runtimeUndeclared += 1;
    } else {
      localEditDiagnostics.sentenceUnmatched += 1;
    }

    // A rejected grammar/scope can use the normal Agent turn only while its
    // screenshot still identifies the same target. Resolution IPC can outlast a restart.
    const fresh = await verifyPointEditLiveFrame(snap, entry, binding, expectSession);
    if (!fresh.ok) return reject(fresh.reason);
    const current = recheckFrame(fresh);
    return current.ok ? outcome : reject(current.reason);
  }

  function hasPointEditAttachments(attachments?: readonly UserPromptImageAttachment[]): boolean {
    return Boolean(attachments?.some((attachment) => attachment.id.startsWith(pointEditAttachmentPrefix)));
  }

  function validatePointEditAttachments(
    attachments: readonly UserPromptImageAttachment[] | undefined,
    snap: StudioProjectSnapshot,
    allowPendingPreview = false,
  ): boolean {
    if (!attachments || !hasPointEditAttachments(attachments)) return true;
    const committedDigest = snap.revisions.find((r) => r.revision === snap.pointers.previewRev)?.artifactDigestHex ?? null;
    const mounted = stage.getCurrentPreview();
    for (const attachment of attachments) {
      if (!attachment.id.startsWith(pointEditAttachmentPrefix)) continue;
      const bound = pointEditSamples.get(attachment.id);
      const canQueueFromCandidate = allowPendingPreview && bound?.sample.candidateId &&
        mounted?.projectSessionId === snap.projectSessionId && mounted.candidateId === bound.sample.candidateId &&
        context.liveGrowth?.hasMilestoneCandidate(mounted.candidateId);
      const currentDigestHex = canQueueFromCandidate ? mounted.artifactDigestHex : committedDigest;
      const stale = bound && isPointEditSampleStale(bound.sample, { projectSessionId: snap.projectSessionId, currentDigestHex });
      if (projectState.projectSwitching || !bound || stale?.stale) {
        shell.showToast(stale?.stale ? stale.reason : "圈选的画面已失效，请重新选取。", 4200);
        return false;
      }
      if (bound.invalidatedReason) {
        shell.showToast(bound.invalidatedReason, 4200);
        return false;
      }
      if (attachments.length === 1 && bound.verifiedEntityBinding && context.creatorSession?.isSupported()) {
        const current = checkPointEditStaticSessionState(snap, bound, bound.verifiedEntityBinding, { requireLiveEdit: false });
        if (!current.ok) {
          shell.showToast(current.reason, 4200);
          return false;
        }
      }
    }
    return true;
  }

  function pointEditPrompt(prompt: string, attachments?: readonly UserPromptImageAttachment[]): string {
    if (!attachments || !hasPointEditAttachments(attachments)) return prompt;
    const locations = attachments.flatMap(({ id }) => {
      const location = pointEditSamples.get(id)?.sample;
      return location ? [formatPointEditSummaryLine(location)] : [];
    });
    const promptLines = prompt.split("\n");
    return [...locations, ...promptLines.filter((line) => !locations.includes(line))].join("\n");
  }

  const attachmentsByOwner = new Map<string, UserPromptImageAttachment[]>();
  const attachmentReadGenByOwner = new Map<string, number>();
  const readingCountByOwner = new Map<string, number>();
  let activeAttachmentOwner = "workspace";
  let onHomeAttachmentsChanged: (() => void) | null = null;

  function getAttachmentReadGen(owner: string): number {
    return attachmentReadGenByOwner.get(owner) ?? 0;
  }

  function bumpAttachmentReadGen(owner: string): number {
    const next = getAttachmentReadGen(owner) + 1;
    attachmentReadGenByOwner.set(owner, next);
    return next;
  }

  function syncActiveOwnerStore(): void {
    if (localState.composerAttachments.length === 0) {
      attachmentsByOwner.delete(activeAttachmentOwner);
    } else {
      attachmentsByOwner.set(activeAttachmentOwner, [...localState.composerAttachments]);
    }
  }

  function setAttachmentOwner(owner: string): void {
    syncActiveOwnerStore();
    if (activeAttachmentOwner === owner) {
      renderComposerAttachments();
      return;
    }
    activeAttachmentOwner = owner;
    const saved = attachmentsByOwner.get(owner);
    localState.composerAttachments = saved ? [...saved] : [];
    if (owner === "home") {
      // Point-edit bindings are strictly workspace-exclusive.
      localState.composerAttachments = localState.composerAttachments.filter((item) => !pointEditSamples.has(item.id));
    }
    renderComposerAttachments();
  }

  function getDraftAttachments(owner: string): UserPromptImageAttachment[] {
    if (owner === activeAttachmentOwner) {
      return [...localState.composerAttachments];
    }
    return [...(attachmentsByOwner.get(owner) ?? [])];
  }

  function setDraftAttachments(owner: string, items: readonly UserPromptImageAttachment[]): void {
    bumpAttachmentReadGen(owner);
    const copy = [...items].slice(0, MAX_COMPOSER_ATTACHMENTS);
    if (copy.length === 0) attachmentsByOwner.delete(owner);
    else attachmentsByOwner.set(owner, copy);
    if (owner === activeAttachmentOwner) {
      localState.composerAttachments = [...copy];
      renderComposerAttachments();
    }
  }

  function clearDraftAttachments(owner: string): void {
    setDraftAttachments(owner, []);
  }

  function isReadingDraftAttachments(owner?: string): boolean {
    const target = owner ?? activeAttachmentOwner;
    return (readingCountByOwner.get(target) ?? 0) > 0;
  }

  function setOnHomeAttachmentsChanged(listener: (() => void) | null): void {
    onHomeAttachmentsChanged = listener;
  }

  function syncComposerPlaceholder(): void {
    const items = localState.composerAttachments;
    if (hasPointEditAttachments(items)) {
      if (items.length === 1) {
        const entry = pointEditSamples.get(items[0]!.id);
        if (entry?.attachmentHint) {
          dom.composerInput.placeholder = entry.attachmentHint.placeholder;
          return;
        }
      }
      dom.composerInput.placeholder = "这是一张位置参考图，描述想改的内容后会交给 AI 处理";
      return;
    }
    dom.composerInput.placeholder = context.settings.t(
      localState.composerMode === "plan" ? "composer.placeholderPlan" : "composer.placeholderExecute",
    );
  }

  function renderComposerAttachments(): void {
    syncActiveOwnerStore();
    syncComposerPlaceholder();
    dom.composerAttachmentsRow.innerHTML = "";
    const items = localState.composerAttachments;
    dom.composerAttachmentsRow.classList.toggle("hidden", items.length === 0);
    for (const att of items) {
      const chip = document.createElement("div");
      chip.className = "composer-att-chip";
      const pointEntry = pointEditSamples.get(att.id);
      if (pointEntry) {
        const mode = items.length === 1 ? pointEntry.attachmentHint.mode : "pixel_reference";
        chip.setAttribute("data-point-edit-mode", mode);
      }

      const img = document.createElement("img");
      img.className = "composer-att-thumb";
      img.src = att.dataUrl;
      img.alt = att.name ?? "参考图";
      img.title = `${att.name ?? "参考图"}（点击放大）`;
      img.addEventListener("click", () => {
        context.assets.openAssetLightbox(att.name ?? "参考图", att.mediaType, att.dataUrl);
      });

      const name = document.createElement("span");
      name.className = "composer-att-name";
      const displayLabel = pointEntry
        ? (items.length === 1 ? pointEntry.attachmentHint.chipLabel : "这是一张位置参考图")
        : (att.name ?? "参考图");
      name.textContent = displayLabel;
      name.title = pointEntry
        ? (items.length === 1 ? pointEntry.attachmentHint.statusSummary : "这是一张位置参考图")
        : displayLabel;

      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "composer-att-remove";
      rm.title = "移除此参考图";
      rm.setAttribute("aria-label", `移除参考图 ${att.name ?? ""}`.trim());
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        const ownerAtClick = activeAttachmentOwner;
        localState.composerAttachments = localState.composerAttachments.filter((item) => item.id !== att.id);
        pointEditSamples.delete(att.id);
        renderComposerAttachments();
        if (ownerAtClick === "home") onHomeAttachmentsChanged?.();
      });

      chip.append(img, name, rm);
      dom.composerAttachmentsRow.appendChild(chip);
    }
  }

  async function downscaleImageFileToAttachment(file: File): Promise<UserPromptImageAttachment> {
    const rawType = file.type.toLowerCase();
    const mediaType: UserPromptImageAttachment["mediaType"] =
      rawType === "image/png" || rawType === "image/jpeg" || rawType === "image/webp"
        ? rawType
        : "image/png";

    const rawDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(new Error("读取图片文件失败"));
      reader.readAsDataURL(file);
    });

    const maxLongEdge = 1400;
    const finalDataUrl = await new Promise<string>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const longEdge = Math.max(w, h);
        if (w <= 0 || h <= 0 || (longEdge <= maxLongEdge && rawDataUrl.length <= 2 * 1024 * 1024)) {
          resolve(rawDataUrl);
          return;
        }
        const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        try {
          const encoded =
            mediaType === "image/jpeg"
              ? canvas.toDataURL("image/jpeg", 0.88)
              : mediaType === "image/webp"
                ? canvas.toDataURL("image/webp", 0.88)
                : canvas.toDataURL("image/png");
          resolve(encoded.startsWith(`data:${mediaType};base64,`) ? encoded : rawDataUrl);
        } catch {
          resolve(rawDataUrl);
        }
      };
      img.onerror = () => reject(new Error("无法解码图片"));
      img.src = rawDataUrl;
    });

    const outMimeMatch = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(finalDataUrl);
    const finalMediaType = (outMimeMatch?.[1]?.toLowerCase() ?? mediaType) as UserPromptImageAttachment["mediaType"];
    return {
      id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: (file.name || `reference.${finalMediaType.split("/")[1]}`).slice(0, 160),
      mediaType: finalMediaType,
      dataUrl: finalDataUrl,
    };
  }

  async function addComposerImageFiles(files: readonly File[], explicitOwner?: string): Promise<void> {
    const owner = explicitOwner ?? activeAttachmentOwner;
    const initialSessionId = projectState.snapshot?.projectSessionId ?? null;
    const readGen = getAttachmentReadGen(owner);
    const isOwnerStillValid = (): boolean => {
      if (getAttachmentReadGen(owner) !== readGen) return false;
      if (owner !== "home") {
        const currentSessionId = projectState.snapshot?.projectSessionId ?? null;
        if (owner === "workspace") {
          if (currentSessionId !== initialSessionId) return false;
        } else if (currentSessionId !== owner) {
          return false;
        }
      }
      return true;
    };
    if (owner === "home" && files.some((file) =>
      ALLOWED_ATTACHMENT_MIME_TYPES.has(file.type.toLowerCase() as UserPromptImageAttachment["mediaType"])) &&
      getDraftAttachments(owner).length < MAX_COMPOSER_ATTACHMENTS) {
      onHomeAttachmentsChanged?.();
    }
    readingCountByOwner.set(owner, (readingCountByOwner.get(owner) ?? 0) + 1);
    let added = 0;
    try {
      for (const file of files) {
        if (!isOwnerStillValid()) break;
        if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(file.type.toLowerCase() as UserPromptImageAttachment["mediaType"])) {
          shell.showToast(`跳过不支持的格式：${file.name || file.type}（仅支持 PNG / JPEG / WebP）`);
          continue;
        }
        const currentList = getDraftAttachments(owner);
        if (currentList.length >= MAX_COMPOSER_ATTACHMENTS) {
          shell.showToast(`最多附带 ${MAX_COMPOSER_ATTACHMENTS} 张参考图`);
          break;
        }
        try {
          const att = await downscaleImageFileToAttachment(file);
          if (!isOwnerStillValid()) break;
          const latestList = getDraftAttachments(owner);
          if (latestList.some((item) => item.dataUrl === att.dataUrl)) {
            shell.showToast("这张参考图已添加");
            continue;
          }
          const res = appendComposerAttachment(latestList, att);
          if (!res.ok) {
            shell.showToast(res.reason);
            continue;
          }
          attachmentsByOwner.set(owner, res.next);
          if (owner === activeAttachmentOwner) {
            localState.composerAttachments = [...res.next];
          }
          added++;
        } catch (err) {
          if (isOwnerStillValid()) {
            shell.showToast(`添加图片失败：${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    } finally {
      const remaining = Math.max(0, (readingCountByOwner.get(owner) ?? 1) - 1);
      if (remaining === 0) readingCountByOwner.delete(owner);
      else readingCountByOwner.set(owner, remaining);
    }
    if (added > 0 && isOwnerStillValid()) {
      if (owner === activeAttachmentOwner) {
        renderComposerAttachments();
      }
      shell.showToast(`已添加 ${added} 张参考图`);
    }
  }

  async function handleCompactChatSession(): Promise<void> {
    if (typeof desktop.compactChatSession !== "function") {
      shell.showToast("当前宿主暂不支持一键压缩上下文");
      return;
    }
    await mutateChatSession("压缩上下文", async (snap, isCurrent) => {
      const res = await desktop.compactChatSession({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (!isCurrent()) return;
      if (!res.ok || res.afterEntries >= res.beforeEntries) {
        shell.showToast(res.summary);
        return;
      }
      const tokenInfo =
        res.estimatedTokensBefore !== undefined && res.estimatedTokensAfter !== undefined
          ? ` · 约 ${formatCompactTokens(res.estimatedTokensBefore)} → ${formatCompactTokens(res.estimatedTokensAfter)} tokens`
          : "";
      context.stream.addNote("divider", `上下文已压缩（${res.beforeEntries} → ${res.afterEntries} 条${tokenInfo}）`, {
        ...(res.summary ? { subtext: res.summary } : {}),
      });
      resetContextPressure();
      shell.showToast(`对话上下文已压缩（${res.beforeEntries} → ${res.afterEntries} 条）`);
    });
  }

  async function handleResetChatSession(): Promise<void> {
    if (typeof desktop.resetChatSession !== "function") {
      shell.showToast("当前宿主暂不支持开启新对话");
      return;
    }
    await mutateChatSession("新开对话", async (snap, isCurrent) => {
      const res = await desktop.resetChatSession({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (!isCurrent()) return;
      if (!res.ok) throw new Error("宿主未能开启新对话");
      context.stream.clearHistory();
      context.stream.clearNotes();
      context.stream.collapseSavedTimelines();
      context.stream.addNote("divider", "已开启新对话，当前游戏版本已保留");
      resetContextPressure();
      shell.showToast("已开启新对话");
    });
  }

  async function mutateChatSession(
    label: string,
    run: (snap: StudioProjectSnapshot, isCurrent: () => boolean) => Promise<void>,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || shell.isAnyWriteRunning()) return;
    const token = makeTurnToken("chat");
    const isCurrent = () => turnState.activeTurnToken === token && shell.isCurrentWorkspaceRevision(snap);
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = label;
    shell.updateStatusChrome();
    try {
      await run(snap, isCurrent);
    } catch (err) {
      if (isCurrent()) shell.showToast(`${label}失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.stream.renderStream();
        scheduleDrainNextQueuedPrompt();
      }
    }
  }

  function finalizeRunningTimelineSteps(finalStatus: "done" | "error"): void {
    const now = Date.now();
    for (const step of turnState.liveTimeline) {
      if (step.status === "running") {
        step.status = finalStatus;
        if (step.durationMs === undefined) {
          step.durationMs = Math.max(0, now - step.startedAtMs);
        }
      }
    }
  }

  function captureTimelineSnapshot(status: "done" | "error" | "cancelled"): {
    timeline?: TurnTimelineStep[];
    timelineDurationSec?: number;
    timelineStatus?: "done" | "error" | "cancelled";
  } {
    if (turnState.liveTimeline.length === 0) return {};
    finalizeRunningTimelineSteps(status === "error" ? "error" : "done");
    const elapsedSec = turnState.activeTurnStartedAtMs
      ? Math.max(0, Math.floor((Date.now() - turnState.activeTurnStartedAtMs) / 1000))
      : 0;
    return {
      timeline: turnState.liveTimeline.map((s) => ({ ...s })),
      timelineDurationSec: elapsedSec,
      timelineStatus: status,
    };
  }

  function beginTurnTimeline(initialLabel: string): void {
    const now = Date.now();
    turnState.activeAttemptId = null;
    turnState.activeTurnStartedAtMs = now;
    turnState.lastActivityAtMs = now;
    turnState.liveWaitState = null;
    turnState.liveStreamText = "";
    localState.liveThinkingChars = 0;
    turnState.liveStreamSteps = [initialLabel];
    context.stream.expandLiveTimeline();
    turnState.liveTimeline = [
      {
        id: `step-${now}-0`,
        kind: "phase",
        label: initialLabel,
        status: "running",
        startedAtMs: now,
      },
    ];
    if (turnState.liveProgressTimerId !== null) window.clearInterval(turnState.liveProgressTimerId);
    turnState.liveProgressTimerId = window.setInterval(() => {
      if (turnState.isMutatingTurn) context.stream.renderLiveStream("tick");
    }, 1000);
  }

  function getTurnReadyProject(): StudioProjectSnapshot | null {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目。");
    } else if (projectState.projectSwitching || shell.isAnyWriteRunning() || snap.busyByOtherProcess || snap.activeTurn) {
      shell.showToast("项目正在处理其他任务，请稍候再发送。");
    } else if (stage.getAbState()?.active) {
      shell.showToast("退出版本对比后即可继续修改游戏。");
    } else if (shell.isSyncPendingSnapshot(snap)) {
      shell.showToast("工作区正在等待同步，请在同步完成后再发送。");
    } else if (snap.needsRepair) {
      shell.showToast("项目需要修复，请在恢复后再发送。");
    } else if (snap.pointers.previewRev === null && snap.project.skeletonId !== "blank") {
      shell.showToast("请等待初始版本 v1 准备完成后再发送。");
    } else {
      return snap;
    }
    return null;
  }

  let pendingComposerTurn: {
    turnToken: string;
    onStarted: () => void;
    onAttemptStarted?: (attemptId: string) => void;
  } | null = null;

  function settleComposerTurnStart(turnToken: string, started: boolean, attemptId?: string): void {
    if (pendingComposerTurn?.turnToken !== turnToken) return;
    const { onStarted, onAttemptStarted } = pendingComposerTurn;
    pendingComposerTurn = null;
    if (started) {
      if (attemptId) onAttemptStarted?.(attemptId);
      onStarted();
    }
  }

  async function runAiPlanTurn(
    prompt: string,
    opts?: {
      selectedObject?: StableObjectRef;
      userAttachments?: UserPromptImageAttachment[];
      questionnaireAnswers?: Record<string, string | string[]>;
      questionnaireQuestions?: Record<string, string>;
      onStarted?: () => void;
      retryAttempt?: number;
    },
  ): Promise<boolean> {
    if (opts?.retryAttempt === undefined) retryAfter.cancel("manual_dispatch");
    const snap = getTurnReadyProject();
    if (!snap || !validatePointEditAttachments(opts?.userAttachments, snap)) return false;
    if (!context.settings.isAiReady()) {
      showPlanConnectionPrompt();
      return false;
    }
    if (typeof desktop.submitPlanTurn !== "function") {
      shell.showToast("当前宿主暂不支持 AI 规划。");
      return false;
    }

    const turnToken = makeTurnToken("plan");
    const origSessionId = snap.projectSessionId;
    let turnCancelled = false;
    let pendingRetry: ScheduledRetry | null = null;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnCancelledLocally = false;
    turnState.activeTurnPhase = "只读规划中";
    beginTurnTimeline("阅读项目结构并制定方案（只读模式）");
    shell.updateStatusChrome();
    context.stream.renderStream();

    try {
      const screenshot =
        !hasPointEditAttachments(opts?.userAttachments) && context.preview.hasUsableStageBox() && Boolean(stage.getCurrentPreview())
          ? await context.preview.captureStageFreezeUrl().catch(() => null)
          : null;
      if (getPendingAiSettingsWrite(state.settings)) await waitForAiSettingsWrites(state.settings);
      if (
        turnState.activeTurnCancelledLocally ||
        turnState.activeTurnToken !== turnToken ||
        projectState.snapshot?.projectSessionId !== origSessionId
      ) {
        context.stream.addNote("agent", "已取消本轮规划。", captureTimelineSnapshot("cancelled"));
        return false;
      }
      if (!shell.isCurrentWorkspaceRevision(snap) || shell.isSyncPendingSnapshot(projectState.snapshot) || !context.settings.isAiReady()) {
        shell.showToast("项目或 AI 连接状态已变更，请重试。");
        return false;
      }
      const latestSnapshot = projectState.snapshot;
      if (!latestSnapshot || latestSnapshot.projectSessionId !== origSessionId || projectState.projectSwitching ||
          !validatePointEditAttachments(opts?.userAttachments, latestSnapshot)) return false;
      if (opts?.onStarted) pendingComposerTurn = { turnToken, onStarted: opts.onStarted };
      const res = await desktop.submitPlanTurn({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        prompt: pointEditPrompt(prompt, opts?.userAttachments),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
        ...(screenshot ? { stageScreenshotDataUrl: screenshot } : {}),
        ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
        ...(opts?.questionnaireAnswers ? { questionnaireAnswers: opts.questionnaireAnswers } : {}),
        ...(opts?.questionnaireQuestions ? { questionnaireQuestions: opts.questionnaireQuestions } : {}),
        effortMode: localState.composerEffortMode,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== origSessionId) return false;
      if (res.ok) settleComposerTurnStart(turnToken, true);

      if (res.cancelled) {
        turnCancelled = true;
        context.stream.addNote("agent", "已取消本轮规划。", captureTimelineSnapshot("cancelled"));
        return false;
      }
      if (!res.ok) {
        const errText = res.errorMessage ?? "未知错误";
        const diag = classifyAiRequestError(errText, context.stream.getCurrentAiErrorContext());
        const retryDelayMs = resolveRateLimitRetryDelayMs(errText, diag.category);
        const nextAttempt = (opts?.retryAttempt ?? 0) + 1;
        const retry = prepareTurnRetry(origSessionId, errText, retryDelayMs, nextAttempt,
          (retryAttempt) => void runAiPlanTurn(prompt, { ...opts, retryAttempt }));
        pendingRetry = retry.scheduled;
        context.stream.addNote("agent", diag.titleZh, {
          ...captureTimelineSnapshot("error"),
          aiErrorDiagnosis: diag,
          retryAction: retry.retryAction,
        });
        return false;
      }
      const settledTimeline = captureTimelineSnapshot("done");
      const usageNote = res.usage
        ? `规划消耗 ${formatCompactTokens(res.usage.inputTokens + res.usage.outputTokens)} tokens${res.usage.cachedInputTokens ? `（缓存命中 ${formatCompactTokens(res.usage.cachedInputTokens)}）` : ""}`
        : undefined;
      if (res.questionnaire) {
        context.stream.addNote("agent", res.finalText || "开始动手前，先确认下面几个细节：", {
          ...settledTimeline,
          ...(usageNote ? { subtext: usageNote } : {}),
          questionnaire: res.questionnaire,
          planPrompt: prompt,
          ...(opts?.selectedObject ? { planSelectedObject: opts.selectedObject } : {}),
          ...(opts?.userAttachments?.length ? { planUserAttachments: opts.userAttachments } : {}),
        });
      } else if (res.plan) {
        context.stream.addNote("agent", res.finalText || `已生成执行方案「${res.plan.title}」，确认无误后点击下方按钮开始修改：`, {
          ...settledTimeline,
          ...(usageNote ? { subtext: usageNote } : {}),
          plan: res.plan,
          planPrompt: prompt,
          ...(opts?.selectedObject ? { planSelectedObject: opts.selectedObject } : {}),
          ...(opts?.userAttachments?.length ? { planUserAttachments: opts.userAttachments } : {}),
        });
      } else {
        context.stream.addNote("agent", res.finalText || "规划完成（未提出修改步骤）。", {
          ...settledTimeline,
          ...(usageNote ? { subtext: usageNote } : {}),
          actionLabel: "切回执行模式并直接改游",
          onAction: () => {
            setComposerMode("execute");
            void runAiAgentTurn(prompt, {
              ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
              ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
            });
          },
        });
      }
      updateContextPressure(res.usage?.contextInputTokens);
      return true;
    } catch (err) {
      if (projectState.snapshot?.projectSessionId !== origSessionId) return false;
      const msg = err instanceof Error ? err.message : String(err);
      if (turnState.activeTurnCancelledLocally || (err instanceof Error && err.name === "AbortError")) {
        turnCancelled = true;
        context.stream.addNote("agent", "已取消本轮规划。", captureTimelineSnapshot("cancelled"));
      } else if (msg.includes("PLAN_STALE")) {
        await showStalePlan(prompt, origSessionId, opts);
      } else {
        const diag = classifyAiRequestError(msg, context.stream.getCurrentAiErrorContext());
        const retryDelayMs = resolveRateLimitRetryDelayMs(err, diag.category);
        const nextAttempt = (opts?.retryAttempt ?? 0) + 1;
        const retry = prepareTurnRetry(origSessionId, msg, retryDelayMs, nextAttempt,
          (retryAttempt) => void runAiPlanTurn(prompt, { ...opts, retryAttempt }));
        pendingRetry = retry.scheduled;
        context.stream.addNote("agent", diag.titleZh, {
          ...captureTimelineSnapshot("error"),
          aiErrorDiagnosis: diag,
          retryAction: retry.retryAction,
        });
      }
      return false;
    } finally {
      settleComposerTurnStart(turnToken, false);
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeAttemptId = null;
        turnState.activeTurnStartedAtMs = null;
        turnState.lastActivityAtMs = null;
        turnState.liveWaitState = null;
        if (turnState.liveProgressTimerId !== null) {
          window.clearInterval(turnState.liveProgressTimerId);
          turnState.liveProgressTimerId = null;
        }
        turnState.activeTurnCancelledLocally = false;
        turnState.activeTurnPhase = null;
        turnState.liveStreamText = "";
        localState.liveThinkingChars = 0;
        turnState.liveStreamSteps = [];
        turnState.liveTimeline = [];
      }
      shell.updateStatusChrome();
      context.stream.renderStream();
      scheduleTurnRetry(origSessionId, pendingRetry, turnCancelled);
    }
  }

  async function runAiAgentTurn(
    prompt: string,
    opts?: {
      selectedObject?: StableObjectRef;
      userAttachments?: UserPromptImageAttachment[];
      resumeFromCandidateSourceRev?: string;
      resumeCandidateBaseline?: FailedCandidateBaseline;
      originalIntent?: string;
      initialPhaseLabel?: string;
      turnToken?: string;
      disableAutoRetry?: boolean;
      onTurnTokenAssigned?: (turnToken: string) => void;
      onCancelledOrFailedBeforeCommit?: (outcome: "cancelled" | "failed") => void;
      resumeFailureContext?: {
        stage?: "validation" | "build" | "playtest";
        summary: string;
        details: string[];
        screenshotDataUrls?: string[];
      };
      authorizedRuleChangeIds?: string[];
      approvedPlanId?: string;
      onStarted?: () => void;
      onAttemptStarted?: (attemptId: string) => void;
      beforeSubmit?: () => boolean;
      retryAttempt?: number;
    },
  ): Promise<void> {
    if (opts?.retryAttempt === undefined) retryAfter.cancel("manual_dispatch");
    const snap = getTurnReadyProject();
    if (!snap || !validatePointEditAttachments(opts?.userAttachments, snap)) return;
    const approvingLockedRules = Boolean(opts?.resumeFromCandidateSourceRev && opts?.authorizedRuleChangeIds?.length);
    if (!approvingLockedRules && !context.settings.isAiReady()) {
      shell.showToast("请先连接 AI 引擎。");
      void context.settings.openAiSettingsModal();
      return;
    }
    if (typeof desktop.submitAgentTurn !== "function") {
      shell.showToast("当前宿主暂不支持 AI 修改。");
      return;
    }

    const suppliedToken = opts?.turnToken?.trim();
    const isExplicitRetry = Boolean(suppliedToken && fencedTurnTokens.has(suppliedToken));
    const turnToken = suppliedToken && !isExplicitRetry ? suppliedToken : makeTurnToken("ai");
    const origSessionId = snap.projectSessionId;
    const isBlankPreV1Turn = snap.project.skeletonId === "blank" && (snap.pointers.previewRev ?? 0) === 0;
    const cancelledNoPlayableCopy = isBlankPreV1Turn && !stage.getCurrentPreview()
      ? "已取消本轮 AI 创作，已保留你的项目与输入草稿。"
      : "已取消本轮 AI 修改，当前可玩版本与参数草稿均已保留。";
    let turnCancelled = false;
    let turnOutcome: "committed" | "cancelled" | "failed" = "failed";
    let pendingRetry: ScheduledRetry | null = null;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    agentTurnBeforeSubmitToken = turnToken;
    turnState.activeTurnCancelledLocally = false;
    turnState.activeTurnPhase = opts?.initialPhaseLabel ?? (
      approvingLockedRules ? "继续验收已有候选" :
        opts?.resumeFromCandidateSourceRev ? "定向续修候选版本" : "思考与修改代码"
    );
    beginTurnTimeline(
      opts?.initialPhaseLabel
        ? opts.initialPhaseLabel
        : opts?.resumeFromCandidateSourceRev
          ? "载入失败候选快照并准备定向修复"
          : "准备隔离候选环境",
    );
    context.liveGrowth?.beginTurn(turnToken, origSessionId);
    shell.updateStatusChrome();
    context.tuning.renderTuningPanel();
    context.assets.renderAssetsPanel();
    context.stream.renderStream();

    try {
      // Capture current stage screenshot so multimodal models & Codex can visually inspect the game!
      const screenshot =
        !hasPointEditAttachments(opts?.userAttachments) && !approvingLockedRules && context.preview.hasUsableStageBox() && Boolean(stage.getCurrentPreview())
          ? await context.preview.captureStageFreezeUrl().catch(() => null)
          : null;
      if (getPendingAiSettingsWrite(state.settings)) await waitForAiSettingsWrites(state.settings);
      // If the user clicked Cancel or switched projects while capturing screenshot, abort BEFORE submitting!
      if (
        turnState.activeTurnCancelledLocally ||
        turnState.activeTurnToken !== turnToken ||
        projectState.snapshot?.projectSessionId !== origSessionId
      ) {
        turnCancelled = true;
        turnOutcome = "cancelled";
        context.stream.addNote("agent", cancelledNoPlayableCopy, captureTimelineSnapshot("cancelled"));
        return;
      }
      if (!shell.isCurrentWorkspaceRevision(snap) || shell.isSyncPendingSnapshot(projectState.snapshot) ||
          (!approvingLockedRules && !context.settings.isAiReady())) {
        shell.showToast("项目或 AI 连接状态已变更，请重试。");
        return;
      }
      const creatorPolicies = getCreatorPolicies();
      if (
        !approvingLockedRules && !opts?.initialPhaseLabel && creatorPolicies?.silentAutoCompact &&
        localState.latestContextTokens >= CONTEXT_PRESSURE_WARN_TOKENS &&
        typeof desktop.compactChatSession === "function"
      ) {
        try {
          const compactRes = await desktop.compactChatSession({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
          });
          if (compactRes?.ok) {
            resetContextPressure();
          } else {
            console.warn("[workbench] silent auto-compaction returned non-ok response", {
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
            });
          }
        } catch (err) {
          // Best-effort silent background compaction in Creator Mode; log and surface notice without blocking the turn.
          const message = err instanceof Error ? err.message : String(err);
          console.warn("[workbench] silent auto-compaction failed; continuing turn without compaction", {
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            error: message,
          });
          if (turnState.activeTurnToken === turnToken && shell.isCurrentWorkspaceRevision(snap) && !turnState.activeTurnCancelledLocally) {
            shell.showToast("上下文自动整理失败，本轮将继续执行", 3000);
          }
        }
        if (getPendingAiSettingsWrite(state.settings)) await waitForAiSettingsWrites(state.settings);
        if (
          turnState.activeTurnCancelledLocally ||
          turnState.activeTurnToken !== turnToken ||
          projectState.snapshot?.projectSessionId !== origSessionId
        ) {
          turnOutcome = "cancelled";
          context.stream.addNote("agent", "已取消本轮 AI 修改，当前可玩版本与参数草稿均已保留。", captureTimelineSnapshot("cancelled"));
          return;
        }
      }
      const latestSnapshot = projectState.snapshot;
      if (!latestSnapshot || latestSnapshot.projectSessionId !== origSessionId || projectState.projectSwitching ||
          !validatePointEditAttachments(opts?.userAttachments, latestSnapshot)) return;
      const soleAttachment = opts?.userAttachments?.length === 1 ? opts.userAttachments[0] : undefined;
      const pointSample = soleAttachment && pointEditSamples.get(soleAttachment.id);
      if (pointSample?.verifiedEntityBinding && context.creatorSession?.isSupported()) {
        const fresh = await verifyPointEditLiveFrame(snap, pointSample, pointSample.verifiedEntityBinding, { requireLiveEdit: false });
        if (turnState.activeTurnCancelledLocally || turnState.activeTurnToken !== turnToken ||
            projectState.snapshot?.projectSessionId !== origSessionId) {
          turnOutcome = "cancelled";
          return;
        }
        if (!fresh.ok) {
          shell.showToast(fresh.reason, 4200);
          return;
        }
        if (!isPointEditPickCurrent(fresh.frame, fresh.observedProjection)) {
          shell.showToast("舞台画面已变化，请重新点选目标。", 4200);
          return;
        }
        if (!validatePointEditAttachments(opts?.userAttachments, latestSnapshot) ||
            (!approvingLockedRules && !context.settings.isAiReady())) return;
      }
      if (opts?.retryAttempt === undefined && !isExplicitRetry && opts?.beforeSubmit && !opts.beforeSubmit()) return;
      if (opts?.onStarted || opts?.onAttemptStarted) {
        pendingComposerTurn = {
          turnToken,
          onStarted: opts.onStarted ?? (() => {}),
          ...(opts.onAttemptStarted ? { onAttemptStarted: opts.onAttemptStarted } : {}),
        };
      }
      const effectiveEffortMode: TurnEffortMode = creatorPolicies?.autoEffortMode ? "auto" : localState.composerEffortMode;
      opts?.onTurnTokenAssigned?.(turnToken);
      agentTurnBeforeSubmitToken = null;
      const res = await desktop.submitAgentTurn({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        prompt: pointEditPrompt(prompt, opts?.userAttachments),
        ...(opts?.originalIntent ? { originalPrompt: opts.originalIntent } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
        ...(screenshot ? { stageScreenshotDataUrl: screenshot } : {}),
        ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
        ...(opts?.resumeFromCandidateSourceRev
          ? { resumeFromCandidateSourceRev: opts.resumeFromCandidateSourceRev }
          : {}),
        ...(opts?.resumeCandidateBaseline ? { resumeCandidateBaseline: opts.resumeCandidateBaseline } : {}),
        ...(opts?.resumeFailureContext ? { resumeFailureContext: opts.resumeFailureContext } : {}),
        ...(opts?.authorizedRuleChangeIds ? { authorizedRuleChangeIds: opts.authorizedRuleChangeIds } : {}),
        ...(opts?.approvedPlanId ? { approvedPlanId: opts.approvedPlanId } : {}),
        effortMode: effectiveEffortMode,
        verificationTrack: "auto",
        maxAiRepairRounds: 2,
        turnToken,
      });

      if (projectState.snapshot?.projectSessionId !== origSessionId) {
        return;
      }
      if (res.committed) settleComposerTurnStart(turnToken, true);
      if (res.errorCode === "PLAN_STALE") {
        await showStalePlan(prompt, origSessionId, opts);
        return;
      }
      if (res.errorCode === "STALE_FAILURE_CANDIDATE") {
        await showStaleFailureCandidate(origSessionId, opts?.resumeCandidateBaseline);
        return;
      }
      if (res.workspaceConflict) {
        turnState.pendingConflictRetry = {
          projectSessionId: origSessionId,
          label: "继续刚才的 AI 修改",
          retry: () => {
            void runAiAgentTurn(prompt, opts);
          },
        };
        return;
      }
      const latest = await context.projects.refreshSnapshot(origSessionId);
      if (projectState.snapshot?.projectSessionId !== origSessionId || projectState.projectSwitching) return;
      context.tuning.renderTuningPanel();
      context.assets.renderAssetsPanel();
      context.revisions.renderVersionPopover();

      if (res.committed && res.revision) {
        turnOutcome = "committed";
        const revision = res.revision.revision;
        if (!latest || latest.pointers.previewRev !== revision) return;
        const settledTimeline = captureTimelineSnapshot("done");
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)) {
          context.stream.addNote("agent", `v${revision} 已保存，工作区等待同步。恢复同步后可确认草稿状态。`, {
            ...settledTimeline,
            actionLabel: "重新打开并恢复同步",
            onAction: () => { if (shell.isCurrentWorkspaceRevision(latest)) void context.projects.openProjectByPath(latest.workspaceDir); },
          });
          return;
        }

        const draftNotices: string[] = [];
        if (context.creatorSession?.isSupported()) {
          const syncedSession = await context.creatorSession.syncFromProject(latest);
          if (!shell.isCurrentWorkspaceRevision(latest)) return;
          const projected = projectPostCommitDraftHandoff({
            revision,
            sessionSnapshot: syncedSession,
            syncErrorMessage: context.creatorSession.getLastSyncError()?.message ?? null,
            dirtyParamPatch: syncedSession ? context.creatorSession.getDirtyParamPatch() : {},
            previousSpecs: snap.config?.specs ?? [],
          });
          context.tuning.syncDraftFromSnapshot(projected.draftToSync);
          context.tuning.renderTuningPanel();
          stageState.aiRevisionDraft = { revision, unapplied: projected.unapplied };
          draftNotices.push(...projected.notices);
        } else if (hasCreatorSessionBridgeIpc(desktop)) {
          const draft = context.tuning.getDirtyPatch();
          context.tuning.syncDraftFromSnapshot();
          context.tuning.renderTuningPanel();
          stageState.aiRevisionDraft = { revision, unapplied: draft };
          if (Object.keys(draft).length) {
            draftNotices.push("当前编辑器无法验证草稿迁移。旧滑条值未应用到新版。");
          }
        } else {
          // Legacy fallback only when CreatorSession IPC is completely absent on the host bridge.
          const draft = context.tuning.getDirtyPatch();
          const unapplied = context.tuning.syncDraftFromSnapshot(draft);
          context.tuning.renderTuningPanel();
          stageState.aiRevisionDraft = { revision, unapplied };
          if (tuningState.dirtyKeys.size) draftNotices.push("已保留滑条草稿。试玩新版时会继续使用这些值。");
          const incompatible = Object.entries(unapplied);
          if (incompatible.length) {
            const values = incompatible.map(([key, value]) => {
              const spec = snap.config?.specs.find((item) => item.key === key);
              return `${spec?.label ?? key} ${formatSpecValue(value, spec?.type === "number" ? spec.unit : undefined)}`;
            });
            draftNotices.push(`新版无法应用这部分草稿。撤回本次修改可恢复：${values.join("、")}。`);
          }
        }
        context.revisions.resetDiffComparison();
        const playing = shellState.activeTab !== "game" || document.activeElement === dom.stageFrame ||
          Boolean(document.pointerLockElement || stage.getAbState()?.active || stage.getLastProjection()?.phase === "playing") ||
          context.preview.isAnnotatorOpen() || context.preview.isStageRecording() || context.preview.isPickModeActive();
        stageState.aiPreviewPending = true;
        const repairNote =
          res.repairAttempts && res.repairAttempts > 0
            ? `（自动修复 ${res.repairAttempts} 次后通过试玩检查）`
            : "";
        const cacheNote = res.usage?.cachedInputTokens
          ? `（缓存命中 ${formatCompactTokens(res.usage.cachedInputTokens)}）`
          : "";
        const reuseNote = res.reusedCandidatePlaytest ? " · 复用已验证试玩" : "";
        const usageNote = res.usage
          ? `消耗 ${formatCompactTokens(res.usage.inputTokens + res.usage.outputTokens)} tokens${cacheNote}${res.usage.costUsd > 0 ? ` · $${res.usage.costUsd.toFixed(4)}` : ""}${reuseNote}`
          : res.reusedCandidatePlaytest
            ? "复用已验证试玩"
            : undefined;
        const details = [playing ? `v${revision} 已可试玩，当前这局正在继续。` : "", ...draftNotices, usageNote]
          .filter(Boolean).join(" ");
        context.stream.addNote(
          "agent",
          `${res.assistantMessage || res.revision.summary}${repairNote}`,
          {
            ...settledTimeline,
            aiRevision: revision,
            ...(details ? { subtext: details } : {}),
            ...(res.generatedImages?.length ? { images: res.generatedImages } : {}),
          },
        );
        updateContextPressure(res.usage?.contextInputTokens);
        void desktop.notifyTurnFinished?.({
          title: `${latest.project.name} · v${revision} 已可试玩`,
          body: (res.assistantMessage || res.revision.summary).replace(/\s+/g, " ").slice(0, 140),
          ok: true,
        }).catch(() => {});
        if (!playing) {
          const preview = await context.preview.mountPreviewRevision({ projectSessionId: origSessionId, revision, captureFreeze: true }).catch((err: unknown) => {
            if (shell.isCurrentWorkspaceRevision(latest)) {
              shell.showToast(`v${revision} 已保存。预览启动失败：${err instanceof Error ? err.message : String(err)}`);
            }
            return null;
          });
          if (preview) shell.showToast(`已更新至 v${revision}`);
        }
      } else if (res.errorCode === "LOCKED_RULE_VIOLATION" && res.violatedRuleIds?.length && res.lockedRuleCandidate) {
        const { candidateSourceRev, ...baseline } = res.lockedRuleCandidate;
        const ruleIds = res.violatedRuleIds;
        const settledTimeline = captureTimelineSnapshot("error");
        const ruleNames = ruleIds
          .map((id) => projectState.snapshot?.constraints?.lockedRules.find((r) => r.id === id)?.statement ?? id)
          .join("；");
        context.stream.addNote("agent", `候选版本请求变更这些创作护栏：${ruleNames}`, {
          ...settledTimeline,
          subtext: "确认后会继续验收已完成的候选版本，保留本轮进度。",
          actionLabel: "确认变更并继续",
          onAction: () => {
            if (projectState.snapshot?.projectSessionId !== origSessionId) return;
            void runAiAgentTurn(prompt, {
              ...opts,
              authorizedRuleChangeIds: [...new Set([...(opts?.authorizedRuleChangeIds ?? []), ...ruleIds])],
              resumeFromCandidateSourceRev: candidateSourceRev,
              resumeCandidateBaseline: baseline,
            });
          },
        });
      } else if (res.errorCode === "CANCELLED" || res.errorCode === "TURN_CANCELLED") {
        turnCancelled = true;
        turnOutcome = "cancelled";
        const settledTimeline = captureTimelineSnapshot("cancelled");
        if (res.resumableCandidate) {
          const { candidateSourceRev, ...baseline } = res.resumableCandidate;
          context.stream.addNote("agent", "已停止本轮 AI 修改，已自动保存已落盘的候选进度。", {
            ...settledTimeline,
            subtext: isBlankPreV1Turn
              ? "已保留项目和输入草稿，可从候选进度继续，或重新发送。"
              : "当前可玩版本与参数草稿均已保留，可直接从已写出的候选进度继续，或重新发送。",
            actionLabel: "继续上次进度",
            onAction: () => {
              if (projectState.snapshot?.projectSessionId !== origSessionId) return;
              void runAiAgentTurn(prompt, {
                ...opts,
                resumeFromCandidateSourceRev: candidateSourceRev,
                resumeCandidateBaseline: baseline,
              });
            },
            secondaryActionLabel: "重新发送",
            onSecondaryAction: () => {
              if (projectState.snapshot?.projectSessionId !== origSessionId) return;
              const {
                resumeFromCandidateSourceRev: _rev,
                resumeCandidateBaseline: _base,
                resumeFailureContext: _ctx,
                ...freshOpts
              } = opts ?? {};
              void runAiAgentTurn(prompt, freshOpts);
            },
          });
        } else {
          context.stream.addNote("agent", cancelledNoPlayableCopy, {
            ...settledTimeline,
            secondaryActionLabel: "重新发送",
            onSecondaryAction: () => {
              if (projectState.snapshot?.projectSessionId !== origSessionId) return;
              const {
                resumeFromCandidateSourceRev: _rev,
                resumeCandidateBaseline: _base,
                resumeFailureContext: _ctx,
                ...freshOpts
              } = opts ?? {};
              void runAiAgentTurn(prompt, freshOpts);
            },
          });
        }
      } else {
        const settledTimeline = captureTimelineSnapshot("error");
        const errText = res.errorMessage ?? "未知错误";
        const inferredStage: "validation" | "build" | "playtest" | null = res.failedDiagnosis
          ? res.failedDiagnosis.stage
          : res.errorCode === "PLAYTEST_FAILED" || /playtest|assertion/i.test(errText)
            ? "playtest"
            : res.errorCode === "BUILD_FAILED" || /build|compile|tsc|esbuild/i.test(errText)
              ? "build"
              : res.errorCode === "VALIDATION_FAILED" || /validation|manifest|schema/i.test(errText)
                ? "validation"
                : null;

        const diagnosis: FailedPlaytestDiagnosis | undefined =
          res.failedDiagnosis ??
          (inferredStage
            ? {
                stage: inferredStage,
                headlineZh:
                  inferredStage === "build"
                    ? "候选代码构建编译失败"
                    : inferredStage === "validation"
                      ? "候选代码静态校验未通过"
                      : "自动试玩验收未通过",
              summaryZh: isBlankPreV1Turn ? errText : `${errText}。当前可玩版本已安全保留。`,
                itemsZh: [errText],
                rawReasons: [errText],
                failedAssertions: [],
                consoleErrors: [],
                pageErrors: [],
                frames: [],
              }
            : undefined);

        if (diagnosis) {
          context.stream.addNote("agent", isBlankPreV1Turn ? "本轮候选未通过验收。" : "本轮候选未通过验收，当前可玩版本已安全保留。", {
            ...settledTimeline,
            failedDiagnosis: diagnosis,
            failedIntent: opts?.originalIntent ?? prompt,
            ...(opts?.selectedObject ? { planSelectedObject: opts.selectedObject } : {}),
            ...(opts?.userAttachments?.length ? { planUserAttachments: opts.userAttachments } : {}),
          });
        } else {
          const aiDiag = classifyAiRequestError(errText, context.stream.getCurrentAiErrorContext());
          const retryDelayMs = resolveRateLimitRetryDelayMs(errText, aiDiag.category);
          const nextAttempt = (opts?.retryAttempt ?? 0) + 1;
          const resumable = res.resumableCandidate;
          const resumeAction = resumable
            ? () => {
                if (projectState.snapshot?.projectSessionId !== origSessionId) return;
                const { candidateSourceRev, ...baseline } = resumable;
                void runAiAgentTurn(prompt, {
                  ...opts,
                  resumeFromCandidateSourceRev: candidateSourceRev,
                  resumeCandidateBaseline: baseline,
                });
              }
            : undefined;
          const retry = prepareTurnRetry(origSessionId, errText, retryDelayMs, nextAttempt, (retryAttempt) => {
            if (resumable) {
              const { candidateSourceRev, ...baseline } = resumable;
              void runAiAgentTurn(prompt, {
                ...opts,
                retryAttempt,
                resumeFromCandidateSourceRev: candidateSourceRev,
                resumeCandidateBaseline: baseline,
              });
            } else {
              void runAiAgentTurn(prompt, { ...opts, retryAttempt });
            }
          });
          pendingRetry = retry.scheduled;
          context.stream.addNote("agent", aiDiag.titleZh, {
            ...settledTimeline,
            aiErrorDiagnosis: aiDiag,
            retryAction: retry.retryAction,
            ...(resumeAction ? { resumeAction } : {}),
          });
        }
        void desktop.notifyTurnFinished?.({
          title: `${snap.project.name} · 本轮修改未通过`,
          body: errText.replace(/\s+/g, " ").slice(0, 140),
          ok: false,
        }).catch(() => {});
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("PLAN_STALE")) {
        await showStalePlan(prompt, origSessionId, opts);
      } else if (msg.includes("STALE_FAILURE_CANDIDATE")) {
        await showStaleFailureCandidate(origSessionId, opts?.resumeCandidateBaseline);
      } else if (turnState.activeTurnCancelledLocally || (err instanceof Error && err.name === "AbortError")) {
        turnCancelled = true;
        turnOutcome = "cancelled";
        context.stream.addNote("agent", cancelledNoPlayableCopy, captureTimelineSnapshot("cancelled"));
      } else {
        const aiDiag = classifyAiRequestError(msg, context.stream.getCurrentAiErrorContext());
        const retryDelayMs = resolveRateLimitRetryDelayMs(err, aiDiag.category);
        const nextAttempt = (opts?.retryAttempt ?? 0) + 1;
        const retry = prepareTurnRetry(origSessionId, msg, retryDelayMs, nextAttempt,
          (retryAttempt) => {
            void runAiAgentTurn(prompt, { ...opts, retryAttempt });
          });
        pendingRetry = opts?.disableAutoRetry ? null : retry.scheduled;
        context.stream.addNote("agent", aiDiag.titleZh, {
          ...captureTimelineSnapshot("error"),
          aiErrorDiagnosis: aiDiag,
          retryAction: retry.retryAction,
        });
      }
    } finally {
      if (agentTurnBeforeSubmitToken === turnToken) agentTurnBeforeSubmitToken = null;
      fenceTurnToken(turnToken);
      pendingCancelTokens.delete(turnToken);
      settleComposerTurnStart(turnToken, false);
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeAttemptId = null;
        turnState.activeTurnStartedAtMs = null;
        turnState.lastActivityAtMs = null;
        turnState.liveWaitState = null;
        if (turnState.liveProgressTimerId !== null) {
          window.clearInterval(turnState.liveProgressTimerId);
          turnState.liveProgressTimerId = null;
        }
        turnState.activeTurnCancelledLocally = false;
        turnState.activeTurnPhase = null;
        turnState.liveStreamText = "";
        localState.liveThinkingChars = 0;
        turnState.liveStreamSteps = [];
        turnState.liveTimeline = [];
        context.liveGrowth?.finishTurn(turnOutcome, projectState.snapshot, stage.getCurrentPreview());
      }
      if (
        turnOutcome !== "committed" &&
        opts?.onCancelledOrFailedBeforeCommit &&
        projectState.snapshot?.projectSessionId === origSessionId &&
        projectState.snapshot.pointers.previewRev === null
      ) {
        opts.onCancelledOrFailedBeforeCommit(turnOutcome);
      }
      shell.updateStatusChrome();
      context.tuning.renderTuningPanel();
      context.assets.renderAssetsPanel();
      context.stream.renderStream();
      scheduleTurnRetry(origSessionId, opts?.disableAutoRetry ? null : pendingRetry, turnCancelled);
    }
  }

  let localTuningPending = false;
  let localEditPending = false;
  let waitingToSubmit = false;
  let pendingHandoffCancel: (() => boolean) | null = null;
  let pendingInstantFirstDraft: {
    projectSessionId: string;
    rawPrompt: string;
    creationId: string;
    attachmentsLoading?: boolean;
    confirmMissingAttachments?: boolean;
  } | null = null;
  const fencedTurnTokens = new Set<string>();
  const pendingCancelTokens = new Set<string>();
  let agentTurnBeforeSubmitToken: string | null = null;

  function fenceTurnToken(token: string | null | undefined): void {
    const clean = token?.trim();
    if (!clean) return;
    if (!fencedTurnTokens.has(clean)) {
      fencedTurnTokens.add(clean);
      if (fencedTurnTokens.size > 32) {
        const oldest = fencedTurnTokens.values().next().value;
        if (oldest) fencedTurnTokens.delete(oldest);
      }
    }
    context.liveGrowth?.fenceTurn?.(clean);
  }

  function registerPendingHandoffCancel(fn: (() => boolean) | null): void {
    pendingHandoffCancel = fn;
  }

  function setPendingInstantFirstDraft(
    draft: typeof pendingInstantFirstDraft,
  ): void {
    pendingInstantFirstDraft = draft;
  }

  async function handleComposerSubmit(): Promise<void> {
    if (pendingHandoffCancel || waitingToSubmit || localEditPending || (localState.enhancingPrompt && localState.activeEnhanceSilent)) return;
    const draft = dom.composerInput.value;
    const rawInput = draft.trim();
    const attachments = [...localState.composerAttachments];
    if (!rawInput && attachments.length === 0) return;
    if (pendingInstantFirstDraft?.projectSessionId === projectState.snapshot?.projectSessionId) {
      if (pendingInstantFirstDraft?.attachmentsLoading) {
        shell.showToast("正在恢复参考图，请稍候再试。");
        return;
      }
      if (pendingInstantFirstDraft?.confirmMissingAttachments && attachments.length === 0) {
        shell.showToast("请重新添加参考图，或先点击「仅用文字继续」。");
        return;
      }
    }
    if (getPendingAiSettingsWrite(state.settings)) {
      const sessionId = projectState.snapshot?.projectSessionId;
      waitingToSubmit = true;
      try {
        await waitForAiSettingsWrites(state.settings);
      } finally {
        waitingToSubmit = false;
      }
      if (sessionId !== projectState.snapshot?.projectSessionId || projectState.projectSwitching ||
          dom.composerInput.value !== draft ||
          attachments.length !== localState.composerAttachments.length ||
          attachments.some((item, index) => localState.composerAttachments[index] !== item)) return;
    }
    const hasPointEdit = hasPointEditAttachments(attachments);
    if (hasPointEdit && !rawInput) {
      shell.showToast("请先描述想改的内容。");
      dom.composerInput.focus();
      return;
    }
    const basePrompt = rawInput || "请参考我附上的参考图片来调整当前游戏。";
    const decorate = () => shell.decorateComposerPrompt?.(basePrompt) ?? basePrompt;
    const raw = decorate();
    const clearStyleIfConsumed = () => {
      if (decorate() === raw) shell.clearComposerPromptStyle?.();
    };
    retryAfter.cancel("user_submit");

    // If a write/turn is currently running for the active project, enqueue into PromptQueueController
    // instead of dropping or blocking the creator's follow-up instruction.
    const activeSnap = projectState.snapshot;
    if (hasPointEdit && (!activeSnap || !validatePointEditAttachments(attachments, activeSnap, shell.isAnyWriteRunning()))) return;
    const pointEditAttachments = attachments.filter(({ id }) => pointEditSamples.has(id));
    const pointEditSelectedRef = pointEditAttachments.length === 1
      ? pointEditSamples.get(pointEditAttachments[0]!.id)?.stableObjectRef : undefined;
    const singlePointEditEntry = attachments.length === 1 ? pointEditSamples.get(attachments[0]!.id) : undefined;
    const singlePointEditBinding = singlePointEditEntry?.verifiedEntityBinding;

    if (
      activeSnap &&
      !projectState.projectSwitching &&
      shell.isAnyWriteRunning() &&
      !stage.getAbState()?.active &&
      !shell.isSyncPendingSnapshot(activeSnap) &&
      !activeSnap.needsRepair
    ) {
      const mode = localState.composerMode;
      if (singlePointEditBinding && singlePointEditEntry && context.creatorSession?.isSupported()) {
        localEditPending = true;
        try {
          const fresh = await verifyPointEditLiveFrame(activeSnap, singlePointEditEntry, singlePointEditBinding, { requireLiveEdit: false });
          if (!fresh.ok) {
            shell.showToast(fresh.reason, 4200);
            return;
          }
          if (!isPointEditPickCurrent(fresh.frame, fresh.observedProjection)) {
            shell.showToast("舞台画面已变化，请重新点选目标。", 4200);
            return;
          }
          if (localState.composerMode !== mode || localState.composerAttachments.length !== 1 ||
              localState.composerAttachments[0] !== attachments[0] || !validatePointEditAttachments(attachments, activeSnap)) return;
        } catch {
          shell.showToast("未能校验圈选目标，已保留输入与附件，请重试。", 4200);
          return;
        } finally {
          localEditPending = false;
        }
      }
      const selectedObj = stageState.selectedObject;
      const selectedRef = hasPointEdit ? pointEditSelectedRef : toStableSelectedObject(selectedObj);
      try {
        promptQueue.enqueue({
          projectSessionId: activeSnap.projectSessionId,
          prompt: raw,
          mode,
          attachments,
          ...(selectedRef ? { selectedObject: selectedRef } : {}),
        });
      } catch (err) {
        shell.showToast(err instanceof Error ? err.message : String(err), 3600);
        return;
      }
      if (dom.composerInput.value === draft) {
        dom.composerInput.value = "";
        autoResizeComposerInput();
        clearComposerEnhanceUndo();
        context.skills.closeSkillMentionPopover();
        clearStyleIfConsumed();
      }
      localState.composerAttachments = localState.composerAttachments.filter((item) => !attachments.includes(item));
      renderComposerAttachments();
      if (stageState.selectedObject === selectedObj && selectedObj) context.preview.clearSelectionUi();
      shell.showToast(context.settings.t("composer.queueAdded", { count: promptQueue.size(activeSnap.projectSessionId) }));
      if (!shell.isAnyWriteRunning()) scheduleDrainNextQueuedPrompt();
      return;
    }

    const snap = getTurnReadyProject();
    if (!snap) return;
    if (localTuningPending) {
      shell.showToast("正在等待舞台确认调参");
      return;
    }
    const selectedObj = stageState.selectedObject;

    const creatorPolicies = getCreatorPolicies();
    if (creatorPolicies?.forceExecuteMode && localState.composerMode === "plan") {
      setComposerMode("execute");
    }
    const silentEnhance = Boolean(creatorPolicies?.silentAutoEnhance);
    // First-Turn Short-Prompt Auto-Enhance: always runs silently in Creator Mode, or when enabled in Developer Mode.
    const preparedPrompt = !hasPointEdit && snap.project.preparedOriginal && (snap.pointers.previewRev ?? 0) === 0 &&
      snap.constraints?.creatorRequest === raw ? snap.constraints.firstPlayablePrompt : undefined;
    let promptToSend = preparedPrompt ?? raw;
    const isBlankFirstTurn =
      isBlankUninitializedProject(snap) ||
      (snap.project.skeletonId === "blank" && (snap.pointers.previewRev ?? 0) === 0);
    const matchedInstantFirstDraft =
      !hasPointEdit &&
      isBlankFirstTurn &&
      pendingInstantFirstDraft?.projectSessionId === snap.projectSessionId &&
      rawInput === pendingInstantFirstDraft.rawPrompt.trim()
        ? pendingInstantFirstDraft
        : null;
    if (matchedInstantFirstDraft) {
      if (!context.settings.isAiReady()) {
        shell.showToast("请先连接 AI 引擎。");
        void context.settings.openAiSettingsModal();
        return;
      }
      const instantCreationId = matchedInstantFirstDraft.creationId;
      const submissionKey = `instant-composer-${instantCreationId}-${Date.now().toString(36)}`;
      await runAiAgentTurn(raw, {
        originalIntent: rawInput,
        initialPhaseLabel: context.settings.t("stream.understandingIdea"),
        disableAutoRetry: true,
        ...(attachments.length ? { userAttachments: attachments } : {}),
        onTurnTokenAssigned: (turnToken) => {
          context.projects.recordInstantComposerDispatch(instantCreationId, turnToken, attachments);
        },
        onAttemptStarted: (attemptId) => {
          context.projects.recordWelcomeOriginalAttemptId(snap.project.projectId, attemptId, instantCreationId);
        },
        onStarted: () => {
          if (projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
          pendingInstantFirstDraft = null;
          if (dom.composerInput.value === draft) {
            dom.composerInput.value = "";
            autoResizeComposerInput();
            clearComposerEnhanceUndo();
            context.skills.closeSkillMentionPopover();
            clearStyleIfConsumed();
          }
          localState.composerAttachments = localState.composerAttachments.filter((item) => !attachments.includes(item));
          renderComposerAttachments();
          context.stream.addNote("user", rawInput, {
            submissionKey,
            ...(attachments.length ? { userAttachments: attachments } : {}),
          });
        },
        onCancelledOrFailedBeforeCommit: () => {
          if (projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
          if (!dom.composerInput.value.trim()) {
            setComposerPromptText(rawInput, false);
          }
          if (attachments.length && getDraftAttachments(snap.projectSessionId).length === 0) {
            setDraftAttachments(snap.projectSessionId, attachments);
          }
          pendingInstantFirstDraft = {
            projectSessionId: snap.projectSessionId,
            rawPrompt: rawInput,
            creationId: instantCreationId,
          };
        },
      });
      return;
    }
    const shouldAutoEnhance =
      !hasPointEdit && (localState.autoEnhanceFirstTurn || silentEnhance) &&
      isBlankFirstTurn &&
      !preparedPrompt &&
      context.settings.isAiReady() &&
      typeof desktop.enhancePrompt === "function" &&
      !localState.enhancingPrompt &&
      localState.enhanceUndoOriginal === null &&
      rawInput.length > 0 &&
      shouldAutoEnhancePrompt(rawInput);
    if (shouldAutoEnhance) {
      const reqSeq = ++localState.enhanceRequestSeq;
      const requestId = makeTurnToken("auto-enh");
      localState.enhancingPrompt = true;
      localState.activeEnhanceRequestId = requestId;
      localState.activeEnhanceOriginalDraft = draft;
      localState.activeEnhanceStreamText = "";
      localState.activeEnhanceChars = 0;
      localState.activeEnhanceSilent = silentEnhance;
      syncComposerEnhanceUi();
      if (silentEnhance) {
        shell.showToast("正在理解你的创意…", 3200);
      } else {
        shell.showToast(context.settings.t("composer.autoEnhanceRunning"), 3200);
      }
      let cancelledByUser = false;
      try {
        const res = await desktop.enhancePrompt!({
          prompt: raw,
          scope: "first-playable",
          requestId,
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
          engineId: snap.project.engineId,
          projectName: snap.project.name,
        });
        if (reqSeq !== localState.enhanceRequestSeq || projectState.snapshot?.projectSessionId !== snap.projectSessionId) {
          cancelledByUser = true;
        } else {
          promptToSend = res.enhancedPrompt?.trim() ? res.enhancedPrompt : raw;
          if (!silentEnhance) {
            dom.composerInput.value = promptToSend;
            autoResizeComposerInput();
          }
        }
      } catch (err) {
        const isAbort =
          reqSeq !== localState.enhanceRequestSeq ||
          (err instanceof Error && (err.name === "AbortError" || /已取消/.test(err.message)));
        if (isAbort) {
          cancelledByUser = true;
        } else {
          if (!silentEnhance) {
            dom.composerInput.value = draft;
            autoResizeComposerInput();
          }
          shell.showToast(context.settings.t("composer.autoEnhanceFallback"), 3200);
        }
      } finally {
        if (reqSeq === localState.enhanceRequestSeq) {
          localState.enhancingPrompt = false;
          localState.activeEnhanceRequestId = null;
          localState.activeEnhanceOriginalDraft = null;
          localState.activeEnhanceStreamText = "";
          localState.activeEnhanceChars = 0;
          localState.activeEnhanceSilent = false;
          syncComposerEnhanceUi();
        }
      }
      if (cancelledByUser || projectState.snapshot?.projectSessionId !== snap.projectSessionId) {
        return;
      }
    }

    let accepted = false;
    const onStarted = (consumePointEditSamples = false) => {
      if (accepted || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
      accepted = true;
      if (dom.composerInput.value === draft || (!silentEnhance && dom.composerInput.value === promptToSend)) {
        dom.composerInput.value = "";
        autoResizeComposerInput();
        clearComposerEnhanceUndo();
        context.skills.closeSkillMentionPopover();
        clearStyleIfConsumed();
      }
      localState.composerAttachments = localState.composerAttachments.filter((item) => !attachments.includes(item));
      if (consumePointEditSamples) {
        for (const item of attachments) {
          pointEditSamples.delete(item.id);
        }
      }
      renderComposerAttachments();
      if (stageState.selectedObject === selectedObj && selectedObj) context.preview.clearSelectionUi();
      const ctxPrefix = !hasPointEdit && selectedObj ? `[${selectedObj.label}] ` : "";
      context.stream.addNote("user", `${ctxPrefix}${raw}`, {
        ...(attachments.length ? { userAttachments: attachments } : {}),
      });
    };

    const emitLocalEditOutcomeNote = (
      nlOutcome: Awaited<ReturnType<NonNullable<typeof context.creatorSession>["resolveAndDispatchNaturalLanguage"]>>,
    ): void => {
      const outcome = nlOutcome.outcome;
      if (!outcome?.ok) return;
      onStarted(true);
      shell.updateStatusChrome();
      context.tuning.renderTuningPanel();
      const rev = outcome.result?.documentRevision ?? outcome.snapshot?.documentRevision ?? 0;
      const liveStageConfirmed = Boolean(
        outcome.result?.status === "accepted" &&
          outcome.stageAckConfirmed &&
          outcome.stageAck?.ok &&
          outcome.stageAck.applyPolicy === "live",
      );
      if (liveStageConfirmed) {
        const ackedRev = outcome.stageAck?.appliedRevision ?? rev;
        context.stream.addNote("agent", `舞台已更新：${nlOutcome.summary ?? raw}。`, {
          subtext: `零编码回合 · 舞台已实时确认 r${ackedRev}（⌘Z 可即时撤销）。`,
        });
      } else if (outcome.stageAckConfirmed && outcome.stageAck?.applyPolicy === "next_restart") {
        context.stream.addNote("agent", `草稿已保存（下次重开生效）：${nlOutcome.summary ?? raw}。`, {
          subtext: `零编码回合 · 已持久化草稿 r${rev}（⌘Z 可即时撤销）。`,
        });
      } else {
        context.stream.addNote("agent", `草稿已保存，舞台待确认：${nlOutcome.summary ?? raw}。`, {
          subtext: `零编码回合 · 已持久化草稿 r${rev}，尚未收到匹配的舞台确认（⌘Z 可撤销，可重新挂载舞台恢复）。`,
          ...(typeof context.preview.reloadActivePreview === "function"
            ? {
                actionLabel: "重新挂载舞台确认",
                onAction: () => {
                  if (projectState.snapshot?.projectSessionId === snap.projectSessionId) {
                    void context.preview.reloadActivePreview(snap.projectSessionId).catch(() => {});
                  }
                },
              }
            : {}),
        });
      }
    };

    if (
      localState.composerMode === "execute" &&
      context.creatorSession?.isSupported() &&
      ((attachments.length === 0 && !stage.getAbState()?.active && !stageState.aiPreviewPending) ||
        Boolean(singlePointEditBinding))
    ) {
      localEditPending = true;
      let nlOutcome: ClientNaturalLanguageOutcome;
      try {
        nlOutcome = singlePointEditBinding && singlePointEditEntry
          ? await resolvePointEditPrompt(snap, attachments[0]!.id, singlePointEditEntry, singlePointEditBinding, raw)
          : await resolvePlainTextLocalEdit(snap, raw, selectedObj);
      } catch {
        if (projectState.snapshot?.projectSessionId === snap.projectSessionId) {
          shell.showToast("未能完成实时编辑，已保留输入与附件，请重试。", 4200);
        }
        return;
      } finally {
        localEditPending = false;
      }
      if (projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
      if (nlOutcome.handled) {
        if (nlOutcome.rejected || !nlOutcome.outcome?.ok) {
          shell.showToast(nlOutcome.rejectReason ?? nlOutcome.outcome?.reason ?? "实时编辑未应用，请重试。", 4200);
          shell.updateStatusChrome();
        } else {
          emitLocalEditOutcomeNote(nlOutcome);
        }
        return;
      }
    } else if (
      localState.composerMode === "execute" &&
      context.creatorSession?.isSupported() &&
      singlePointEditEntry &&
      !singlePointEditBinding
    ) {
      if (singlePointEditEntry.sample.interactionKind === "point") {
        localEditDiagnostics.runtimeUndeclared += 1;
      }
    }

    const directTuning = !context.creatorSession?.isSupported() && localState.composerMode === "execute" && snap.config && !selectedObj && attachments.length === 0
      ? parseDirectTuning(raw, snap.config.specs, tuningState.draftValues)
      : undefined;
    if (context.settings.isAiReady() && !directTuning) {
      const selectedRef = hasPointEdit ? pointEditSelectedRef : toStableSelectedObject(selectedObj);
      const turnOpts = {
        ...(selectedRef ? { selectedObject: selectedRef } : {}),
        ...(attachments.length > 0 ? { userAttachments: attachments } : {}),
        ...(promptToSend !== raw ? { originalIntent: raw } : {}),
        onStarted,
      };
      if (localState.composerMode === "plan" && !creatorPolicies?.forceExecuteMode) {
        await runAiPlanTurn(promptToSend, turnOpts);
      } else {
        await runAiAgentTurn(promptToSend, turnOpts);
      }
      return;
    }

    if (localState.composerMode === "plan") {
      showPlanConnectionPrompt();
      return;
    }

    if (!context.creatorSession?.isSupported() && snap.config && attachments.length === 0 && !selectedObj) {
      const specs = snap.config.specs;
      const patch = directTuning ?? parseZeroKeyTuning(raw, specs, tuningState.draftValues);
      const keys = Object.keys(patch);
      if (keys.length) {
        const preview = stage.getCurrentPreview();
        if (!preview || preview.isDraft || preview.revision !== snap.pointers.previewRev ||
            stage.getBridgeMode() !== "connected" || stageState.aiPreviewPending ||
            !shell.isCurrentWorkspaceRevision(snap) || stage.getAbState()?.active) {
          shell.showToast("打开可调参的试玩舞台后再试，已保留输入。");
          return;
        }
        const before = { ...tuningState.draftValues };
        localTuningPending = true;
        try {
          const ack = await stage.bridge.tune(patch);
          if (!shell.isCurrentWorkspaceRevision(snap) || stage.getCurrentPreview() !== preview ||
              stage.getAbState()?.active || projectState.projectSwitching || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap)) return;
          const applied = specs.filter(({ key }) => ack?.appliedKeys.includes(key) && before[key] === tuningState.draftValues[key]);
          if (!applied.length) {
            shell.showToast("舞台未确认这次调参，已保留输入。");
            return;
          }
          if (applied.length === keys.length) onStarted();
          const explanation = applied.map((spec) => {
            const value = ack!.tuning![spec.key]!;
            context.tuning.setDraftParam(spec.key, value);
            return `${spec.label} → ${formatSpecValue(value, spec.type === "number" ? spec.unit : undefined)}`;
          });
          shell.updateStatusChrome();
          context.tuning.renderTuningPanel();
          context.stream.addNote("agent", `已即时热调：${explanation.join("，")}。`, {
            subtext: applied.length === keys.length
              ? "可以继续试玩，满意后保存为新版本。"
              : "其余参数尚未确认，已保留输入。",
          });
        } finally {
          localTuningPending = false;
        }
        return;
      }
    }

    context.stream.addNote(
      "agent",
      isBlankUninitializedProject(snap)
        ? "当前空白项目尚未连接 AI 引擎：请先连接 API Key、本机 Codex 或 Claude Code CLI，再让我从零生成游戏；也可以切到「代码」标签直接编写。"
        : "尚未连接 AI 引擎：你可以直接拖动下方滑条微调手感，或一键连接本机 Codex / Claude Code CLI / 自有 API Key。",
      {
        actionLabel: "连接 AI 引擎",
        onAction: () => void context.settings.openAiSettingsModal(),
      },
    );
  }

  function bindEvents(): void {
    // One-Click Context Compact & New Chat Session
    dom.btnChatCompact.addEventListener("click", () => void handleCompactChatSession());
    dom.btnChatNew.addEventListener("click", () => void handleResetChatSession());
    // Composer Reference Image Paste / Drag-and-Drop / Attach
    dom.btnComposerAttach.addEventListener("click", () => {
      dom.inpComposerFile.value = "";
      dom.inpComposerFile.click();
    });
    dom.inpComposerFile.addEventListener("change", () => {
      const files = dom.inpComposerFile.files ? Array.from(dom.inpComposerFile.files) : [];
      if (files.length > 0) {
        void addComposerImageFiles(files);
      }
      dom.inpComposerFile.value = "";
    });
    dom.composerBox.addEventListener("paste", (ev) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length > 0) {
        ev.preventDefault();
        void addComposerImageFiles(imageFiles);
      }
    });
    dom.composerBox.addEventListener("dragover", (ev) => {
      if (ev.dataTransfer?.types && Array.from(ev.dataTransfer.types).includes("Files")) {
        ev.preventDefault();
        dom.composerBox.classList.add("drag-over");
      }
    });
    dom.composerBox.addEventListener("dragleave", (ev) => {
      if (!dom.composerBox.contains(ev.relatedTarget as Node | null)) {
        dom.composerBox.classList.remove("drag-over");
      }
    });
    dom.composerBox.addEventListener("drop", (ev) => {
      dom.composerBox.classList.remove("drag-over");
      const files = ev.dataTransfer?.files ? Array.from(ev.dataTransfer.files) : [];
      const images = files.filter((f) => f.type.startsWith("image/"));
      if (images.length > 0) {
        ev.preventDefault();
        void addComposerImageFiles(images);
      }
    });
    // Home Hero Composer Reference Image Paste / Drag-and-Drop (shared pipeline, pinned to "home" owner)
    dom.welcomeHeroForm?.addEventListener("paste", (ev) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length > 0) {
        ev.preventDefault();
        void addComposerImageFiles(imageFiles, "home");
      }
    });
    dom.welcomeHeroForm?.addEventListener("dragover", (ev) => {
      if (ev.dataTransfer?.types && Array.from(ev.dataTransfer.types).includes("Files")) {
        ev.preventDefault();
        dom.welcomeHeroForm.classList.add("is-drag-over");
      }
    });
    dom.welcomeHeroForm?.addEventListener("dragleave", (ev) => {
      if (!dom.welcomeHeroForm.contains(ev.relatedTarget as Node | null)) {
        dom.welcomeHeroForm.classList.remove("is-drag-over");
      }
    });
    dom.welcomeHeroForm?.addEventListener("drop", (ev) => {
      dom.welcomeHeroForm.classList.remove("is-drag-over");
      const files = ev.dataTransfer?.files ? Array.from(ev.dataTransfer.files) : [];
      const images = files.filter((f) => f.type.startsWith("image/"));
      if (images.length > 0) {
        ev.preventDefault();
        void addComposerImageFiles(images, "home");
      }
    });
    dom.btnCancelTurn.addEventListener("click", () => {
      if (pendingHandoffCancel && pendingHandoffCancel()) {
        return;
      }
      if (localState.enhancingPrompt && localState.activeEnhanceSilent && !turnState.isMutatingTurn) {
        cancelComposerEnhance(true);
        return;
      }
      turnState.activeTurnCancelledLocally = true;
      const snap = projectState.snapshot;
      if (!snap) return;
      const token = turnState.activeTurnToken;
      if (token) {
        context.liveGrowth?.fenceTurn?.(token);
        if (agentTurnBeforeSubmitToken === token) return;
        pendingCancelTokens.add(token);
      }
      void desktop
        .cancelActiveTurn({
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
          ...(token ? { turnToken: token } : {}),
        })
        .then((res) => {
          if (res.outcome === "cancelled") {
            if (token) {
              fenceTurnToken(token);
              pendingCancelTokens.delete(token);
            }
            shell.showToast("已取消当前更新任务");
          } else if (res.outcome === "already_committed_syncing") {
            if (token) pendingCancelTokens.delete(token);
            shell.showToast("新版本已完成保存，正在完成最后同步");
          } else if (res.outcome === "no_active_turn") {
            // Keep pendingCancelTokens[token] alive while submitAgentTurn is still in-flight
            // so `turn_started` reconciles and immediately cancels the turn on the Host.
            if (!turnState.isMutatingTurn || turnState.activeTurnToken !== token) {
              if (token) pendingCancelTokens.delete(token);
            }
          }
        })
        .catch((err) => {
          shell.showToast(`取消请求失败：${err instanceof Error ? err.message : String(err)}`);
        });
    });
    dom.composerInput.addEventListener("input", autoResizeComposerInput);
    dom.btnComposerEnhance.addEventListener("click", () => void handleComposerEnhance());
    dom.btnComposerAutoEnhance?.addEventListener("click", () =>
      setAutoEnhanceFirstTurn(!localState.autoEnhanceFirstTurn, true),
    );
    dom.btnComposerEffort?.addEventListener("click", () => cycleComposerEffortMode());
    dom.btnComposerEnhanceUndo.addEventListener("click", () => handleComposerEnhanceUndo());
    syncComposerEnhanceUi();
    syncComposerEffortUi();
    syncContextPressureUi();
    dom.btnModeExecute.addEventListener("click", () => setComposerMode("execute"));
    dom.btnModePlan.addEventListener("click", () => setComposerMode("plan"));
    dom.btnComposerSend.addEventListener("click", () => void handleComposerSubmit());
    dom.btnStageRestart?.addEventListener("click", () => {
      invalidateActivePointEditBindings("游戏已重新开始，圈选画面已失效，请重新点选目标。");
    });
    dom.btnClearPromptQueue.addEventListener("click", () => {
      const sessionId = projectState.snapshot?.projectSessionId;
      const items = sessionId ? promptQueue.list(sessionId) : [];
      const removed = items.filter((item) => item.id !== dispatchingQueuedPrompt?.id && promptQueue.remove(item.id)).length;
      if (removed > 0) {
        shell.showToast(context.settings.t("composer.queueCleared", { count: removed }));
      }
    });
    dom.btnCancelAutoRetry.addEventListener("click", () => cancelVisibleRetry());
    const localizeToolCall = (toolName: string, rawTarget?: string): { label: string; displayTarget?: string } => {
      const parts = rawTarget ? rawTarget.split(" · ") : [];
      const actionHead = parts[0]?.trim();
      const actionDetail = parts.length > 1 ? parts.slice(1).join(" · ").trim() || undefined : undefined;
      if (toolName === "pressmake_asset") {
        const assetActionLabels: Record<string, string> = {
          generate_3d_model: "AI 生成 3D 模型",
          generate_image: "AI 生成图片",
          resume_media: "获取后台素材",
          process_image: "处理精灵贴图",
          check_pixel_art: "检查像素画规范",
          inspect_glb: "检查 3D 模型",
          process_3d_actor: "处理 3D 角色模型",
          generate_3d_prop: "生成程序化 3D 道具",
          generate_kitbash: "拼装 3D 场景组件",
          materialize_art_kit: "初始化内置美术包",
          blend_to_glb: "转换 Blender 模型",
          library_search: "检索素材库",
          library_use: "导入素材库资源",
          library_import: "归档素材到库",
        };
        const mapped = actionHead ? assetActionLabels[actionHead] : undefined;
        if (mapped) {
          return { label: mapped, ...(actionDetail ? { displayTarget: actionDetail } : {}) };
        }
        return { label: "素材工坊操作", ...(rawTarget ? { displayTarget: rawTarget } : {}) };
      }
      if (toolName === "pressmake_audio") {
        const audioActionLabels: Record<string, string> = {
          sfx: "AI 生成音效",
          music: "AI 生成背景音乐",
          tts: "AI 生成语音配音",
          procedural: "合成程序化音效",
        };
        const mapped = actionHead ? audioActionLabels[actionHead] : undefined;
        if (mapped) {
          return { label: mapped, ...(actionDetail ? { displayTarget: actionDetail } : {}) };
        }
        return { label: "音频素材操作", ...(rawTarget ? { displayTarget: rawTarget } : {}) };
      }
      if (toolName === "pressmake_context") {
        const ctxLabels: Record<string, string> = {
          stage_context: "读取舞台与配置上下文",
          blender_status: "检查 Blender 环境",
          art_kit_list: "查看可用美术包",
        };
        const mapped = actionHead ? ctxLabels[actionHead] : undefined;
        if (mapped) {
          return { label: mapped, ...(actionDetail ? { displayTarget: actionDetail } : {}) };
        }
        return { label: "读取项目上下文", ...(rawTarget ? { displayTarget: rawTarget } : {}) };
      }
      if (toolName === "pressmake_verify") {
        const verifyLabels: Record<string, string> = {
          playtest_candidate: "候选试玩自检",
          play_session: "交互式试玩验收",
          simulate: "多随机种子玩法模拟",
        };
        const mapped = actionHead ? verifyLabels[actionHead] : undefined;
        if (mapped) {
          return { label: mapped, ...(actionDetail ? { displayTarget: actionDetail } : {}) };
        }
        return { label: "运行游戏自检", ...(rawTarget ? { displayTarget: rawTarget } : {}) };
      }
      if (toolName === "pressmake_plan") {
        const planLabels: Record<string, string> = {
          submit_plan: "整理执行方案",
          ask_questionnaire: "生成澄清问卷",
        };
        const mapped = actionHead ? planLabels[actionHead] : undefined;
        if (mapped) {
          return { label: mapped, ...(actionDetail ? { displayTarget: actionDetail } : {}) };
        }
        return { label: "规划任务", ...(rawTarget ? { displayTarget: rawTarget } : {}) };
      }
      if (toolName === "pressmake_tuning") {
        const tuningTarget = actionDetail ?? rawTarget;
        return { label: "微调手感参数", ...(tuningTarget ? { displayTarget: tuningTarget } : {}) };
      }
      if (toolName === "pressmake_godot") {
        const godotLabels: Record<string, string> = {
          status: "检查 Godot 环境",
          run_headless: "Godot 无头启动自检",
          export_web: "导出 Godot Web 构建",
        };
        const mapped = actionHead ? godotLabels[actionHead] : undefined;
        if (mapped) {
          return { label: mapped, ...(actionDetail ? { displayTarget: actionDetail } : {}) };
        }
        return { label: "执行 Godot 工具", ...(rawTarget ? { displayTarget: rawTarget } : {}) };
      }
      const legacyLabel = (() => {
        switch (toolName) {
          case "pressmake_generate_image":
          case "generate_image":
            return "AI 生成图片";
          case "pressmake_generate_tts":
            return "AI 生成配音";
          case "pressmake_generate_sfx":
            return "AI 生成音效";
          case "pressmake_generate_music":
            return "AI 生成背景音乐";
          case "pressmake_generate_3d_model":
            return "AI 生成 3D 模型";
          case "pressmake_resume_media_operation":
            return "获取后台素材";
          case "pressmake_inspect_glb":
            return "检查 3D 模型";
          case "pressmake_playtest_candidate":
            return "候选试玩自检";
          case "pressmake_get_stage_context":
            return "读取舞台与配置上下文";
          case "pressmake_image_process":
            return "处理精灵贴图";
          case "pressmake_check_pixel_art":
            return "检查像素画规范";
          case "pressmake_library_search":
            return "检索素材库";
          case "pressmake_library_use":
            return "导入素材库资源";
          case "pressmake_generate_audio":
            return "合成程序化音效";
          case "pressmake_submit_plan":
            return "整理执行方案";
          case "pressmake_ask_questionnaire":
            return "生成澄清问卷";
          case "pressmake_update_config":
          case "pressmake_patch_config":
            return "更新调参配置";
          case "godot_status":
            return "检查 Godot 环境";
          case "godot_run_headless":
            return "Godot 无头启动自检";
          case "godot_export_web":
            return "导出 Godot Web 构建";
          case "godot_inspect_scene":
            return "检查 Godot 场景结构";
          case "update_steps":
            return "更新执行清单";
          case "commandExecution":
          case "exec_command":
          case "bash":
            return "执行终端命令";
          case "webSearch":
          case "web_search":
            return "联网搜索";
          case "fileChange":
          case "edit":
            return "修改文件";
          case "mcpToolCall":
            return "调用外部工具";
          case "write_file":
            return "写入文件";
          case "edit_file":
            return "修改代码";
          case "read_file":
          case "read":
            return "读取文件";
          case "list_files":
            return "扫描目录";
          default:
            return toolName.includes("tuning") ? "微调手感参数" : `执行 ${toolName}`;
        }
      })();
      return { label: legacyLabel, ...(rawTarget ? { displayTarget: rawTarget } : {}) };
    };
    let emittedAudioNoticeSessionId: string | null = null;
    const emittedAudioNoticeKeys = new Set<string>();
    const emitDeduplicatedAudioTurnNotice = (
      projectSessionId: string,
      projected: WorkbenchTurnAudioNotice,
    ) => {
      if (emittedAudioNoticeSessionId !== projectSessionId) {
        emittedAudioNoticeSessionId = projectSessionId;
        emittedAudioNoticeKeys.clear();
      }
      if (emittedAudioNoticeKeys.has(projected.dedupeKey)) return;
      emittedAudioNoticeKeys.add(projected.dedupeKey);
      if (emittedAudioNoticeKeys.size > 64) {
        const first = emittedAudioNoticeKeys.values().next().value;
        if (first) emittedAudioNoticeKeys.delete(first);
      }
      const isCurrent = () => !projectState.projectSwitching &&
        projectState.snapshot?.projectSessionId === projectSessionId;
      const openTasks = () => {
        if (!isCurrent()) return;
        shell.setActiveTab("assets");
        dom.assetsCatPills?.querySelector<HTMLButtonElement>('[data-assets-cat="audio"]')?.click();
        document.querySelector<HTMLButtonElement>('[data-audio-mode="ai-audio"]')?.click();
        context.assets.renderAssetsPanel();
      };
      context.stream.addNote("agent", projected.message, {
        ...(projected.subtext ? { subtext: projected.subtext } : {}),
        ...(projected.showProviderAction
          ? {
              actionLabel: "检查服务商连接",
              onAction: () => {
                if (isCurrent()) void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
              },
              secondaryActionLabel: "前往音频工坊",
              onSecondaryAction: openTasks,
            }
          : projected.showWorkshopAction
            ? {
                actionLabel: "查看音频任务",
                onAction: openTasks,
              }
            : {}),
      });
    };

    const audioNoticeVersions = new Map<string, number>();
    desktop.onMediaJobReady?.((notice) => {
      const snap = projectState.snapshot;
      if (!snap || projectState.projectSwitching || notice.projectId !== snap.project.projectId ||
          notice.projectSessionId !== snap.projectSessionId) return;
      if (notice.kind === "sfx" || notice.kind === "music") {
        if (!acceptAudioJobReadyNotice(audioNoticeVersions, notice)) return;
        const projected = projectWorkbenchTurnAudioNotice({
          projectSessionId: snap.projectSessionId,
          kind: notice.kind,
          operationId: notice.operationId,
          outcome: notice.outcome,
          provider: notice.provider,
          model: notice.model,
          ...(notice.errorMessage ? { errorMessage: notice.errorMessage } : {}),
        });
        if (notice.outcome !== "completed") {
          emitDeduplicatedAudioTurnNotice(snap.projectSessionId, projected);
        }
        shell.showToast(projected.message);
        return;
      }
      const kindLabel =
        notice.kind === "model3d" ? "3D 模型"
        : notice.kind === "image" ? "贴图"
        : "语音";
      if (notice.outcome === "completed") {
        if (notice.kind === "image" || notice.kind === "speech") {
          shell.showToast(`新${kindLabel}已生成好，可在对话中取用`);
        }
      } else if (notice.outcome === "failed") {
        shell.showToast(`${kindLabel}生成未完成${notice.errorMessage ? `：${sanitizeWorkshopAudioText(notice.errorMessage)}` : ""}`);
      } else {
        shell.showToast(`${kindLabel}状态待确认，稍后可在素材页查看`);
      }
    });
    desktop.onStudioEvent((seqEv) => {
      const ev = seqEv.event;
      const type = String(ev.type ?? "");
      if (
        type === "enhance_prompt_delta" &&
        typeof ev.requestId === "string" &&
        typeof ev.delta === "string"
      ) {
        const totalChars = typeof ev.totalChars === "number" ? ev.totalChars : ev.delta.length;
        handleComposerEnhanceDelta(ev.requestId, ev.delta, totalChars);
        context.projects.handleNewProjectEnhanceDelta?.(ev.requestId, ev.delta, totalChars);
        context.projects.handleWelcomeOriginalEnhanceDelta?.(ev.requestId, ev.delta, totalChars);
        return;
      }
      const snap = projectState.snapshot;
      if (!snap || projectState.projectSwitching || seqEv.projectSessionId !== snap.projectSessionId) return;
      if (seqEv.turnToken && fencedTurnTokens.has(seqEv.turnToken)) return;
      if (
        seqEv.turnToken && pendingCancelTokens.has(seqEv.turnToken) &&
        type !== "turn_started" && type !== "turn_cancelled" && type !== "turn_failed" &&
        type !== "turn_committed" && type !== "turn_settled" && type !== "turn_sync_pending"
      ) return;
      const evAttemptIdTop = typeof ev.attemptId === "string" ? ev.attemptId : undefined;
      if (
        seqEv.turnToken &&
        turnState.activeTurnToken &&
        seqEv.turnToken !== turnState.activeTurnToken
      ) {
        return;
      }
      if (
        type !== "turn_started" &&
        evAttemptIdTop &&
        turnState.activeAttemptId &&
        evAttemptIdTop !== turnState.activeAttemptId
      ) {
        return;
      }
      if (
        type === "live_preview_building" ||
        type === "live_preview_updated" ||
        type === "live_growth_bubble"
      ) {
        if (seqEv.turnToken && (!turnState.isMutatingTurn || seqEv.turnToken !== turnState.activeTurnToken)) return;
        context.liveGrowth?.handleStudioEvent(seqEv);
        return;
      }
      if (type === "candidate_preview_evicted" && seqEv.turnToken && typeof ev.candidateId === "string") {
        context.liveGrowth?.handleCandidateEvicted(ev.candidateId, seqEv.turnToken);
        return;
      }
      if (type === "candidate_preview_ready" && seqEv.turnToken === turnState.activeTurnToken &&
          turnState.isMutatingTurn && !turnState.activeTurnCancelledLocally &&
          typeof ev.candidateId === "string") {
        const candidateId = ev.candidateId;
        const artifactDigestHex = typeof ev.artifactDigestHex === "string" ? ev.artifactDigestHex : undefined;
        if (context.liveGrowth) {
          context.liveGrowth.handleCandidatePreviewReady(candidateId, artifactDigestHex, seqEv.turnToken, ev.verified === true);
          return;
        }
        if (!stage.getCurrentPreview() && shellState.activeTab === "game") {
          void context.preview.startDraftPreview([], candidateId);
          return;
        }
        context.stream.addNote("agent", "游戏已有可试玩版本", {
          actionLabel: "试玩候选",
          onAction: () => {
            if (projectState.snapshot?.projectSessionId === snap.projectSessionId) {
              void context.preview.startDraftPreview([], candidateId);
            }
          },
        });
        return;
      }
      if (type === "agent_wait_state") {
        if (!turnState.isMutatingTurn) return;
        if (seqEv.turnToken && turnState.activeTurnToken && seqEv.turnToken !== turnState.activeTurnToken) return;
        const evAttemptId = typeof ev.attemptId === "string" ? ev.attemptId : undefined;
        if (turnState.activeAttemptId && evAttemptId && evAttemptId !== turnState.activeAttemptId) return;
        const waitState = ev.state;
        const waitPhase = ev.phase;
        if (waitState === "clear") {
          turnState.liveWaitState = null;
          context.stream.renderLiveStream("wait");
        } else if (
          (waitState === "quiet" || waitState === "extended") &&
          (waitPhase === "provider" || waitPhase === "tool" || waitPhase === "approval")
        ) {
          turnState.liveWaitState = {
            state: waitState,
            phase: waitPhase,
            silentForMs: typeof ev.silentForMs === "number" ? ev.silentForMs : 0,
          };
          context.stream.renderLiveStream("wait");
        }
        return;
      }

      const now = Date.now();
      if (turnState.isMutatingTurn) {
        turnState.lastActivityAtMs = now;
        if (turnState.liveWaitState) {
          turnState.liveWaitState = null;
          context.stream.renderLiveStream("wait");
        }
      }

      if (type === "turn_failed" && ev.code === "MANUAL_EDIT_CONFLICT") {
        const conflict = WorkspaceEditConflictSchema.safeParse(ev.workspaceConflict);
        if (conflict.success) context.stream.showWorkspaceEditConflict(snap, conflict.data);
        return;
      }
      if (
        seqEv.turnToken &&
        (type === "turn_cancelled" || type === "turn_failed" || type === "turn_committed" || type === "turn_settled" || type === "turn_sync_pending")
      ) {
        fenceTurnToken(seqEv.turnToken);
        pendingCancelTokens.delete(seqEv.turnToken);
      }

      if (type === "turn_started") {
        if (!seqEv.turnToken?.startsWith("ext-")) {
          turnState.pendingConflictRetry = null;
        }
        const startedAttemptId = typeof ev.attemptId === "string" ? ev.attemptId : undefined;
        if (
          startedAttemptId &&
          (!seqEv.turnToken || !turnState.activeTurnToken || seqEv.turnToken === turnState.activeTurnToken)
        ) {
          turnState.activeAttemptId = startedAttemptId;
        }
        if (seqEv.turnToken && seqEv.turnToken === turnState.activeTurnToken) {
          settleComposerTurnStart(seqEv.turnToken, true, startedAttemptId);
        }
        if (seqEv.turnToken && pendingCancelTokens.has(seqEv.turnToken)) {
          // Reconcile cancel intent from the narrow pre-registration `no_active_turn` window!
          turnState.activeTurnCancelledLocally = true;
          const cancelToken = seqEv.turnToken;
          void desktop
            .cancelActiveTurn({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              turnToken: cancelToken,
            })
            .then((res) => {
              if (res.outcome === "cancelled") {
                fenceTurnToken(cancelToken);
                pendingCancelTokens.delete(cancelToken);
              } else if (res.outcome === "already_committed_syncing") {
                pendingCancelTokens.delete(cancelToken);
              }
            })
            .catch(() => {});
          return;
        }
        turnState.activeTurnPhase = "准备更新";
        if (turnState.isMutatingTurn) {
          turnState.liveStreamSteps.push("准备更新");
        }
        shell.updateStatusChrome();
        if (turnState.isMutatingTurn) context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "build_started") {
        turnState.activeTurnPhase = "打包游戏";
        if (turnState.isMutatingTurn) {
          finalizeRunningTimelineSteps("done");
          turnState.liveStreamSteps.push("打包游戏");
          turnState.liveTimeline.push({
            id: `build-${now}-${turnState.liveTimeline.length}`,
            kind: "build",
            label: "构建与打包游戏",
            status: "running",
            startedAtMs: now,
          });
        }
        shell.updateStatusChrome();
        if (turnState.isMutatingTurn) context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "build_finished" && turnState.isMutatingTurn) {
        const ok = Boolean(ev.ok);
        const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
        const digest = typeof ev.artifactDigestLabel === "string" ? ev.artifactDigestLabel : undefined;
        const runningBuild = [...turnState.liveTimeline]
          .reverse()
          .find((s) => s.kind === "build" && s.status === "running");
        if (runningBuild) {
          runningBuild.status = ok ? "done" : "error";
          if (durationMs !== undefined) runningBuild.durationMs = durationMs;
          runningBuild.summary = ok ? (digest ? `构建通过 · ${digest}` : "构建通过") : "构建编译失败";
        } else {
          turnState.liveTimeline.push({
            id: `build-fin-${now}`,
            kind: "build",
            label: "构建与打包游戏",
            status: ok ? "done" : "error",
            ...(durationMs !== undefined ? { durationMs } : {}),
            summary: ok ? "构建通过" : "构建编译失败",
            startedAtMs: now,
          });
        }
        context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "playtest_started") {
        turnState.activeTurnPhase = "自动试玩检查";
        if (turnState.isMutatingTurn) {
          finalizeRunningTimelineSteps("done");
          turnState.liveStreamSteps.push("自动试玩检查");
          turnState.liveTimeline.push({
            id: `playtest-${now}-${turnState.liveTimeline.length}`,
            kind: "playtest",
            label: "双视口自动试玩验收",
            status: "running",
            startedAtMs: now,
          });
        }
        shell.updateStatusChrome();
        if (turnState.isMutatingTurn) context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "playtest_finished" && turnState.isMutatingTurn) {
        const promotable = Boolean(ev.promotable);
        const passedCount = Number(ev.passedCount ?? 0);
        const totalCount = Number(ev.totalCount ?? 0);
        const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
        const runningPt = [...turnState.liveTimeline]
          .reverse()
          .find((s) => s.kind === "playtest" && s.status === "running");
        const summary = `断言 ${passedCount}/${totalCount}${promotable ? " 全部通过" : " 未通过"}`;
        if (runningPt) {
          runningPt.status = promotable ? "done" : "error";
          if (durationMs !== undefined) runningPt.durationMs = durationMs;
          runningPt.summary = summary;
        } else {
          turnState.liveTimeline.push({
            id: `playtest-fin-${now}`,
            kind: "playtest",
            label: "双视口自动试玩验收",
            status: promotable ? "done" : "error",
            ...(durationMs !== undefined ? { durationMs } : {}),
            summary,
            startedAtMs: now,
          });
        }
        context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "turn_committed" || type === "turn_sync_pending") {
        const label = type === "turn_committed" ? "保存版本" : "同步工作区";
        turnState.activeTurnPhase = label;
        if (turnState.isMutatingTurn) {
          finalizeRunningTimelineSteps("done");
          turnState.liveStreamSteps.push(label);
          turnState.liveTimeline.push({
            id: `phase-${now}-${turnState.liveTimeline.length}`,
            kind: "phase",
            label,
            status: "done",
            startedAtMs: now,
          });
        }
        shell.updateStatusChrome();
        if (turnState.isMutatingTurn) context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "assistant_delta" && typeof ev.text === "string" && turnState.isMutatingTurn) {
        turnState.liveStreamText += ev.text;
        context.stream.renderLiveStream("text");
        return;
      }

      if (type === "thinking_pulse" && typeof ev.thinkingChars === "number" && turnState.isMutatingTurn) {
        localState.liveThinkingChars = ev.thinkingChars;
        const snippet = typeof ev.thinkingSnippet === "string" ? ev.thinkingSnippet.trim() : "";
        const activeThinking = [...turnState.liveTimeline]
          .reverse()
          .find((s) => s.kind === "thinking" && s.status === "running");
        const thinkLabel = `深度思考（已推演 ${formatCompactTokens(ev.thinkingChars)} 字）`;
        if (activeThinking) {
          activeThinking.label = thinkLabel;
          if (snippet) activeThinking.snippet = snippet;
        } else {
          turnState.liveTimeline.push({
            id: `think-${now}-${turnState.liveTimeline.length}`,
            kind: "thinking",
            label: thinkLabel,
            ...(snippet ? { snippet } : {}),
            status: "running",
            startedAtMs: now,
          });
        }
        context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "tool_started" && typeof ev.toolName === "string" && turnState.isMutatingTurn) {
        // Complete any running thinking/initial-phase step when a tool begins
        for (const s of turnState.liveTimeline) {
          if ((s.kind === "thinking" || s.kind === "phase") && s.status === "running") {
            s.status = "done";
            s.durationMs = Math.max(0, now - s.startedAtMs);
          }
        }
        const target = typeof ev.target === "string" && ev.target.trim() ? ev.target.trim() : undefined;
        const callId = typeof ev.callId === "string" && ev.callId.trim() ? ev.callId.trim() : undefined;
        const { label, displayTarget } = localizeToolCall(ev.toolName, target);
        const stepText = displayTarget ? `${label} ${displayTarget}` : label;
        if (turnState.liveStreamSteps[turnState.liveStreamSteps.length - 1] !== stepText) {
          turnState.liveStreamSteps.push(stepText);
        }
        turnState.liveTimeline.push({
          id: callId ? `tool-${callId}` : `tool-${now}-${turnState.liveTimeline.length}`,
          kind: "tool",
          label,
          ...(displayTarget ? { target: displayTarget } : {}),
          ...(callId ? { callId } : {}),
          status: "running",
          startedAtMs: now,
        });
        context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "tool_finished" && typeof ev.callId === "string" && ev.callId.startsWith("audio-notice:")) {
        const parts = /^audio-notice:(sfx|music):(verified|fallback_preview|pending|unknown_outcome|failed):([A-Za-z0-9_-]{1,128})$/.exec(ev.callId);
        if (!parts || typeof ev.summary !== "string") return;
        const kind = parts[1] === "music" ? "music" : "sfx";
        const state = parts[2];
        const operationId = parts[3]!;
        const message = sanitizeWorkshopAudioText(ev.summary).slice(0, 240);
        const outcome = state === "verified" || state === "fallback_preview" ? "completed" : state;
        const notice = {
          dedupeKey: audioTurnNoticeKey(snap.projectSessionId, kind, operationId, outcome ?? "failed"),
          message,
          showProviderAction: /暂不可用|任务状态暂无法确认/.test(message),
          showWorkshopAction: true,
        };
        const tasks = readMediaTaskQueue(window.localStorage, snap.project.projectId);
        const existingTask = tasks.find((task) => task.operationId === operationId && task.kind === kind);
        if (existingTask?.status !== "ready" && existingTask?.status !== "completed") {
          writeMediaTaskQueue(window.localStorage, snap.project.projectId, upsertMediaTask(tasks, {
            operationId,
            kind,
            label: existingTask?.label ?? (kind === "music" ? "AI 背景音乐" : "AI 音效"),
            status: outcome === "completed" ? "ready" : outcome === "pending" ? "pending" : "failed",
            providerLabel: /^内置|正在生成内置/.test(message) ? "内置音频" : "外部音频服务商",
            detail: message,
          }));
        }
        if (seqEv.turnToken && turnState.activeTurnToken && seqEv.turnToken !== turnState.activeTurnToken) return;
        if (turnState.activeAttemptId && ev.attemptId && ev.attemptId !== turnState.activeAttemptId) return;

        const id = `audio-notice:${kind}:${operationId}`;
        const step = turnState.liveTimeline.find((entry) => entry.id === id);
        if (outcome === "failed" || outcome === "unknown_outcome") {
          if (step) {
            step.status = "error";
            delete step.summary;
            context.stream.renderLiveStream("timeline");
          }
          emitDeduplicatedAudioTurnNotice(snap.projectSessionId, notice);
        } else if (turnState.isMutatingTurn) {
          if (!step) {
            turnState.liveTimeline.push({
              id,
              kind: "tool",
              label: kind === "music" ? "生成背景音乐" : "生成音效",
              status: "done",
              summary: message,
              startedAtMs: now,
            });
          } else if (outcome === "completed") {
            step.summary = message;
          }
          context.stream.renderLiveStream("timeline");
        }
        return;
      }

      if (type === "tool_finished" && typeof ev.toolName === "string" && turnState.isMutatingTurn) {
        const ok = Boolean(ev.ok);
        const callId = typeof ev.callId === "string" && ev.callId.trim() ? ev.callId.trim() : undefined;
        const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
        const rawSummary =
          typeof ev.summary === "string" && ev.summary.trim()
            ? ev.summary.trim()
            : typeof ev.errorMessage === "string" && ev.errorMessage.trim()
              ? ev.errorMessage.trim()
              : undefined;
        const isAudioTool = ev.toolName === "pressmake_audio" || ev.toolName === "pressmake_generate_sfx" ||
          ev.toolName === "pressmake_generate_music";
        const summary = rawSummary && isAudioTool ? sanitizeWorkshopAudioText(rawSummary) : rawSummary;
        const matched =
          (callId ? [...turnState.liveTimeline].reverse().find((s) => s.callId === callId && s.status === "running") : undefined) ??
          (callId ? [...turnState.liveTimeline].reverse().find((s) => s.callId === callId) : undefined) ??
          [...turnState.liveTimeline]
            .reverse()
            .find((s) => s.kind === "tool" && s.status === "running");
        if (matched) {
          matched.status = ok ? "done" : "error";
          if (durationMs !== undefined) matched.durationMs = durationMs;
          else matched.durationMs = Math.max(0, now - matched.startedAtMs);
          if (summary) matched.summary = summary;
        } else {
          turnState.liveTimeline.push({
            id: callId ? `tool-${callId}` : `tool-fin-${now}-${turnState.liveTimeline.length}`,
            kind: "tool",
            label: localizeToolCall(ev.toolName).label,
            ...(callId ? { callId } : {}),
            status: ok ? "done" : "error",
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(summary ? { summary } : {}),
            startedAtMs: now,
          });
        }
        context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "asset_generated" && turnState.isMutatingTurn) {
        const mediaType = typeof ev.mediaType === "string" ? ev.mediaType : "";
        const filename = typeof ev.filename === "string" ? ev.filename : undefined;
        const source = typeof ev.source === "string" ? ev.source : undefined;
        const isAudio = mediaType.startsWith("audio/");
        turnState.liveTimeline.push({
          id: `asset-${now}-${turnState.liveTimeline.length}`,
          kind: "asset",
          label: isAudio ? "已生成音频素材" : "已生成图像素材",
          ...(filename ? { target: filename } : {}),
          ...(source ? { summary: `来源：${source}` } : {}),
          status: "done",
          startedAtMs: now,
        });
        context.stream.renderLiveStream("timeline");
        return;
      }

      if ((type === "plan_proposed" || type === "questionnaire_requested") && turnState.isMutatingTurn) {
        const label = type === "plan_proposed" ? "已生成执行方案" : "已生成澄清问题";
        finalizeRunningTimelineSteps("done");
        turnState.liveStreamSteps.push(label);
        turnState.liveTimeline.push({
          id: `plan-${now}-${turnState.liveTimeline.length}`,
          kind: "phase",
          label,
          status: "done",
          startedAtMs: now,
        });
        context.stream.renderLiveStream("timeline");
        return;
      }

      if (type === "ai_repair_started" && turnState.isMutatingTurn) {
        const round = Number(ev.repairAttempt ?? 1);
        const reason = typeof ev.reason === "string" ? ev.reason : undefined;
        turnState.activeTurnPhase = `自动修复（第 ${round} 次）`;
        finalizeRunningTimelineSteps("done");
        turnState.liveStreamSteps.push(`检测到问题，自动修复第 ${round} 次`);
        turnState.liveTimeline.push({
          id: `repair-${now}-${round}`,
          kind: "repair",
          label: `自动定向修复（第 ${round} 轮）`,
          ...(reason ? { summary: reason } : {}),
          status: "running",
          startedAtMs: now,
        });
        shell.updateStatusChrome();
        context.stream.renderLiveStream("timeline");
      }
    });
  }

  function addComposerDataUrlAttachmentInternal(
    dataUrl: string,
    name = "stage-annotation.png",
    id = makeTurnToken("att"),
  ): { ok: true; attachmentId: string } | { ok: false; reason: string } {
    const trimmedDataUrl = dataUrl.trim();
    const mediaMatch = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(trimmedDataUrl);
    const mediaType = (mediaMatch?.[1]?.toLowerCase() ?? "image/png") as UserPromptImageAttachment["mediaType"];
    const att: UserPromptImageAttachment = {
      id,
      name,
      mediaType,
      dataUrl: trimmedDataUrl,
    };
    const res = appendComposerAttachment(localState.composerAttachments, att);
    if (!res.ok) {
      return { ok: false, reason: res.reason };
    }
    localState.composerAttachments = res.next;
    return { ok: true, attachmentId: att.id };
  }

  function addComposerDataUrlAttachment(
    dataUrl: string,
    name = "stage-annotation.png",
  ): { ok: true } | { ok: false; reason: string } {
    const res = addComposerDataUrlAttachmentInternal(dataUrl, name);
    if (!res.ok) return res;
    renderComposerAttachments();
    return { ok: true };
  }

  function attachPointEditSample(
    result: StagePointEditAttachmentResult,
  ): { ok: true } | { ok: false; reason: string } {
    const attachStartedAtMs = performance.now();
    const { sample } = result;
    const preview = stage.getCurrentPreview();
    if (projectState.projectSwitching || sample.projectSessionId !== projectState.snapshot?.projectSessionId ||
        preview?.projectSessionId !== sample.projectSessionId || (sample.revision ?? null) !== preview.revision ||
        preview?.artifactDigestHex !== sample.artifactDigestHex || stage.getMountGeneration() !== sample.mountGeneration ||
        (sample.candidateId && !context.liveGrowth?.hasMilestoneCandidate(sample.candidateId))) {
      return { ok: false, reason: "圈选的预览已变化，请重新选取。" };
    }
    const candidateBinding = validateVerifiedPointEditBindingForAttach(result, preview, stage.getMountGeneration());
    const cs = context.creatorSession;
    const sessionSnap = cs?.isSupported() ? cs.getSnapshot() : null;
    const epochProven = Boolean(
      sessionSnap &&
        sessionSnap.projectSessionId === sample.projectSessionId &&
        sessionSnap.projectId === projectState.snapshot?.project.projectId &&
      Number.isSafeInteger(sessionSnap.projectSessionEpoch) &&
      result.captureStartedAtMs !== undefined && cs?.wasSessionEpochObservedAt?.(result.captureStartedAtMs),
    );
    // Never fabricate a live entity binding when the session epoch could not be proven at capture time.
    // Retain the old attachment strictly as a pixel reference and fetch the epoch for subsequent picks.
    const verifiedBinding = candidateBinding && epochProven && preview?.revision !== null &&
      !preview?.isPrebuiltSample && !preview?.isDraft && !preview?.candidateId && !stage.getAbState()?.active &&
      sessionSnap?.documentRevision === candidateBinding.appliedRevision ? candidateBinding : undefined;
    if (candidateBinding && !epochProven && cs?.isSupported() && projectState.snapshot) {
      void cs.syncFromProject(projectState.snapshot);
    }
    const docEntity = verifiedBinding
      ? sessionSnap?.documentView.entities.find((entity) => entity.entityId === verifiedBinding.entityId) ?? null
      : null;
    const hadDeclaredDocEntity = Boolean(verifiedBinding && docEntity);
    const attachedSessionEpoch = verifiedBinding && sessionSnap ? sessionSnap.projectSessionEpoch : undefined;
    const attachmentHint = describePointEditAttachmentHint({
      verifiedEntityBinding: verifiedBinding ?? null,
      hasProvenEpoch: epochProven,
      docEntity,
      multipleAttachments: localState.composerAttachments.length > 0,
      synchronizing: Boolean(verifiedBinding && typeof cs?.syncStageProjection === "function"),
    });
    const attached = addComposerDataUrlAttachmentInternal(
      result.croppedPngDataUrl,
      attachmentHint.chipLabel,
      makeTurnToken("point-edit-att"),
    );
    if (!attached.ok) {
      return attached;
    }
    const { selectedObject, ...pixelSample } = result.sample;
    const keepReference = verifiedBinding || !candidateBinding;
    const entry: StoredPointEditSample = {
      sample: keepReference && selectedObject ? result.sample : pixelSample,
      ...(keepReference && result.stableObjectRef ? { stableObjectRef: result.stableObjectRef } : {}),
      attachmentHint,
      ...(verifiedBinding
        ? {
            verifiedEntityBinding: verifiedBinding,
            hadDeclaredDocEntity,
            ...(attachedSessionEpoch !== undefined ? { attachedSessionEpoch } : {}),
            maxSeenTick: verifiedBinding.tick,
            invalidatedReason: null,
          }
        : {}),
    };
    pointEditSamples.set(attached.attachmentId, entry);
    renderComposerAttachments();
    const recordLabelTiming = () => {
      if (result.selectionEndedAtMs !== undefined) {
        const labelAtMs = performance.now();
        localEditDiagnostics.lastPointToLabelMs = Math.round((labelAtMs - result.selectionEndedAtMs) * 100) / 100;
        localEditDiagnostics.lastPointPhases = {
          cropMs: result.cropMs === undefined ? null : Math.round(result.cropMs * 100) / 100,
          frameAndCropMs: Math.round((attachStartedAtMs - result.selectionEndedAtMs) * 100) / 100,
          attachAndSyncMs: Math.round((labelAtMs - attachStartedAtMs) * 100) / 100,
        };
      }
    };
    if (
      verifiedBinding &&
      attachedSessionEpoch !== undefined &&
      attachmentHint.mode === "synchronizing"
    ) {
      const snap = projectState.snapshot!;
      void ensureProjectionSyncedOnDemand(verifiedBinding.projection, {
        expectedEpoch: attachedSessionEpoch,
        expectedMountGeneration: verifiedBinding.mountGeneration,
        expectedDocumentRevision: sessionSnap!.documentRevision,
      }).then(() => {
        if (pointEditSamples.get(attached.attachmentId) !== entry) return;
        const current = checkPointEditStaticSessionState(snap, entry, verifiedBinding);
        entry.attachmentHint = describePointEditAttachmentHint({
          verifiedEntityBinding: current.ok ? verifiedBinding : null,
          hasProvenEpoch: current.ok,
          docEntity: current.ok ? current.sessionSnap.documentView.entities.find((entity) =>
            entity.entityId === verifiedBinding.entityId) ?? null : null,
        });
        renderComposerAttachments();
        recordLabelTiming();
      });
    } else {
      recordLabelTiming();
    }
    setComposerPromptText(dom.composerInput.value, true);
    return { ok: true };
  }

  function setComposerPromptText(text: string, focus = true): void {
    dom.composerInput.value = text;
    autoResizeComposerInput();
    if (focus) {
      dom.composerInput.focus();
      dom.composerInput.setSelectionRange(text.length, text.length);
    }
  }

  async function submitWelcomeOriginalFirstTurn(
    snap: StudioProjectSnapshot,
    isCurrent: () => boolean,
    opts?: {
      mode?: "legacy" | "instant";
      rawPrompt?: string;
      decoratedPrompt?: string;
      creationId?: string;
      submissionKey?: string;
      turnToken?: string;
      userAttachments?: UserPromptImageAttachment[];
      onTurnTokenAssigned?: (turnToken: string) => void;
      onAttemptStarted?: (attemptId: string) => void;
      onCancelledOrFailedBeforeCommit?: (outcome: "cancelled" | "failed") => void;
    },
  ): Promise<void> {
    if (opts?.mode === "instant") {
      const rawPrompt = opts.rawPrompt?.trim();
      const decoratedPrompt = opts.decoratedPrompt?.trim();
      if (!rawPrompt || !decoratedPrompt || snap.project.skeletonId !== "blank" || snap.pointers.previewRev !== null || !isCurrent()) {
        return;
      }
      const submittedAttachments = opts.userAttachments?.length ? [...opts.userAttachments] : undefined;
      const submissionKey = opts.submissionKey || `instant-${opts.creationId ?? snap.project.projectId}`;
      await runAiAgentTurn(decoratedPrompt, {
        originalIntent: rawPrompt,
        initialPhaseLabel: context.settings.t("stream.understandingIdea"),
        disableAutoRetry: true,
        ...(opts.turnToken ? { turnToken: opts.turnToken } : {}),
        ...(submittedAttachments ? { userAttachments: submittedAttachments } : {}),
        ...(opts.onTurnTokenAssigned ? { onTurnTokenAssigned: opts.onTurnTokenAssigned } : {}),
        ...(opts.onAttemptStarted ? { onAttemptStarted: opts.onAttemptStarted } : {}),
        ...(opts.onCancelledOrFailedBeforeCommit
          ? { onCancelledOrFailedBeforeCommit: opts.onCancelledOrFailedBeforeCommit }
          : {}),
        beforeSubmit: isCurrent,
        onStarted: () => {
          if (projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
          if (dom.composerInput.value === rawPrompt) setComposerPromptText("", false);
          if (submittedAttachments) {
            const submittedIds = new Set(submittedAttachments.map((item) => item.id));
            const remaining = getDraftAttachments(snap.projectSessionId).filter((item) => !submittedIds.has(item.id));
            setDraftAttachments(snap.projectSessionId, remaining);
          }
          context.stream.addNote("user", rawPrompt, {
            submissionKey,
            ...(submittedAttachments ? { userAttachments: submittedAttachments } : {}),
          });
        },
      });
      return;
    }

    const request = snap.constraints?.creatorRequest;
    const prompt = snap.constraints?.firstPlayablePrompt;
    if (!request || !prompt || !snap.project.preparedOriginal || snap.pointers.previewRev !== null || !isCurrent()) return;
    const submittedAttachments = opts?.userAttachments?.length ? [...opts.userAttachments] : undefined;
    await runAiAgentTurn(prompt, {
      originalIntent: request,
      ...(submittedAttachments ? { userAttachments: submittedAttachments } : {}),
      ...(opts?.onAttemptStarted ? { onAttemptStarted: opts.onAttemptStarted } : {}),
      beforeSubmit: isCurrent,
      onStarted: () => {
        if (projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
        if (dom.composerInput.value === request) setComposerPromptText("", false);
        if (submittedAttachments) {
          const submittedIds = new Set(submittedAttachments.map((item) => item.id));
          const remaining = getDraftAttachments(snap.projectSessionId).filter((item) => !submittedIds.has(item.id));
          setDraftAttachments(snap.projectSessionId, remaining);
        }
        context.stream.addNote("user", request, {
          ...(submittedAttachments ? { userAttachments: submittedAttachments } : {}),
        });
      },
    });
  }

  function resetComposerAttachments(): void {
    const projectOwner = projectState.snapshot?.projectSessionId;
    if (projectOwner) {
      bumpAttachmentReadGen(projectOwner);
      attachmentsByOwner.delete(projectOwner);
    }
    pointEditSamples.clear();
    if (activeAttachmentOwner !== "home") {
      bumpAttachmentReadGen(activeAttachmentOwner);
      attachmentsByOwner.delete(activeAttachmentOwner);
      localState.composerAttachments = [];
      renderComposerAttachments();
    }
  }

  function clearPromptQueueAndRetry(reason = "workspace_reset"): void {
    dispatchingQueuedPrompt = null;
    pendingComposerTurn = null;
    pendingHandoffCancel = null;
    pendingInstantFirstDraft = null;
    cancelComposerEnhance(false);
    localState.enhanceRequestSeq += 1;
    localState.enhancingPrompt = false;
    localState.activeEnhanceSilent = false;
    localState.enhanceUndoOriginal = null;
    syncComposerEnhanceUi();
    resetContextPressure();
    retryAfter.cancel(reason);
    promptQueue.clear();
    renderRetryAfterBanner(retryAfter.getState());
    renderPromptQueueBar();
  }

  function disposePromptQueueAndRetry(): void {
    unsubscribePointEditProjection?.();
    retryAfter.dispose();
    promptQueue.clear();
    dom.composerRetryBanner.classList.add("hidden");
    dom.composerQueueBar.classList.add("hidden");
    dom.composerQueueList.replaceChildren();
  }

  function cancelVisibleRetry(): boolean {
    if (dom.composerRetryBanner.classList.contains("hidden") || !retryAfter.cancel("user_cancelled")) return false;
    shell.showToast(context.settings.t("composer.retryCancelled"));
    scheduleDrainNextQueuedPrompt();
    return true;
  }

  function renderPromptLocale(): void {
    renderPromptQueueBar();
    renderRetryAfterBanner(retryAfter.getState());
    setComposerMode(localState.composerMode);
    syncComposerEnhanceUi();
    syncComposerEffortUi();
    syncContextPressureUi();
  }

  function drainPromptQueueIfIdle(): void {
    scheduleDrainNextQueuedPrompt();
  }

  return {
    addComposerDataUrlAttachment,
    attachPointEditSample,
    getLocalEditDiagnostics,
    resetLocalEditDiagnostics,
    cancelVisibleRetry,
    renderPromptLocale,
    clearPromptQueueAndRetry,
    disposePromptQueueAndRetry,
    drainPromptQueueIfIdle,
    resetComposerAttachments,
    setAttachmentOwner,
    getDraftAttachments,
    setDraftAttachments,
    clearDraftAttachments,
    isReadingDraftAttachments,
    setOnHomeAttachmentsChanged,
    setComposerPromptText,
    submitWelcomeOriginalFirstTurn,
    registerPendingHandoffCancel,
    setPendingInstantFirstDraft,
    beginTurnTimeline,
    bindEvents,
    getTurnReadyProject,
    handleCompactChatSession,
    handleComposerEnhance,
    handleComposerEnhanceUndo,
    handleComposerSubmit,
    getAutoEnhanceFirstTurn: () => localState.autoEnhanceFirstTurn,
    setAutoEnhanceFirstTurn,
    getComposerEffortMode: () => localState.composerEffortMode,
    setComposerEffortMode,
    runAiAgentTurn,
    runAiPlanTurn,
    setComposerMode,
  };
}
