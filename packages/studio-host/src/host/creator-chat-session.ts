import type {
  CodingRunRequest,
  CodingRunResult,
  CodingSession,
  DirectorSpec,
  ExecutionPlanProposal,
  RuntimeEvent,
  SessionSnapshot,
  TurnQuestionnaire,
} from "@pressmake/protocol";
import {
  SafePrefixStreamBuffer,
  sanitizeCreatorChatText,
  sanitizeCreatorDisplayText,
  sanitizeLocalPathsForStorage,
  sanitizeSessionSnapshotVisibleText,
  sanitizeVisibleErrorMessage,
  sanitizeVisibleSummaryLine,
  type ChatSanitizeMode,
} from "@pressmake/core";

export type CreatorChatSessionMode = "creator-execute" | "plan";

export interface CreatorChatSessionOptions {
  mode: CreatorChatSessionMode;
  projectName?: string;
  engineId?: string;
  /** Optional diagnostic callback invoked whenever a run result or snapshot is projected. */
  onProjection?: (info: {
    attemptId: string;
    round: number;
    mode: CreatorChatSessionMode;
    suppressedProseChunks: number;
  }) => void;
  /** Lets the host retain the exact plan and choices for approval or follow-up. */
  preservePlanData?: boolean;
}

function inferReplyLanguage(userPrompt: string | undefined, rawText: string | undefined): "zh" | "en" {
  const combined = `${userPrompt ?? ""} ${rawText ?? ""}`;
  return /[\u4e00-\u9fff]/.test(combined) ? "zh" : "en";
}

function sanitizeDisplayMode(mode: CreatorChatSessionMode): ChatSanitizeMode {
  return mode === "creator-execute" ? "creator" : "storage";
}

export function sanitizePlanText(text: string): string {
  return sanitizeCreatorDisplayText(text, true);
}

export function throwVisibleTurnError(error: unknown): never {
  const message = sanitizeVisibleErrorMessage(error instanceof Error ? error.message : String(error), "creator");
  if (error instanceof Error) {
    if (message === error.message) throw error;
    if (error instanceof DOMException) throw new DOMException(message, error.name);
    Object.defineProperty(error, "message", { value: message, configurable: true, writable: true });
    throw error;
  }
  throw new Error(message);
}

export function sanitizeDirectorSpecDisplay(spec: DirectorSpec): DirectorSpec {
  const projected = { ...spec };
  for (const key of ["openingShot", "paletteAndLighting", "moduleContract", "feelAndSecondaryMotion"] as const) {
    const cleaned = spec[key] ? sanitizePlanText(spec[key]) : "";
    if (cleaned) projected[key] = cleaned;
    else delete projected[key];
  }
  for (const key of ["landmarksAndLife", "distinctSilhouettes", "verificationChecklist"] as const) {
    projected[key] = spec[key].map(sanitizePlanText).filter(Boolean);
  }
  return projected;
}

/**
 * Sanitizes ONLY human-visible display fields of an `ExecutionPlanProposal` (`title`, `summary`,
 * `steps[*].title`, `steps[*].detail`) while strictly preserving machine-consumed approval/execution
 * fields (`planId`, `baseSourceRev`, `baseRevision`, `prompt`, `createdAt`, `steps[*].id`,
 * `steps[*].files`, `directorSpec`).
 */
export function sanitizePlanDisplayFields(plan: ExecutionPlanProposal): ExecutionPlanProposal {
  return {
    ...plan,
    title: sanitizePlanText(plan.title) || "实施计划",
    summary: sanitizePlanText(plan.summary) || "请查看下方计划步骤。",
    ...(plan.directorSpec ? { directorSpec: sanitizeDirectorSpecDisplay(plan.directorSpec) } : {}),
    steps: plan.steps.map((step, index) => ({
      ...step,
      title: sanitizePlanText(step.title) || `步骤 ${index + 1}`,
      detail: sanitizePlanText(step.detail) || "按已批准的范围实施。",
    })),
  };
}

/**
 * Projects the questionnaire for display. The host resolves the displayed choice back to its
 * original value on the next Plan request.
 */
export function sanitizeQuestionnaireDisplayFields(
  questionnaire: TurnQuestionnaire,
): TurnQuestionnaire {
  const title = questionnaire.title === undefined
    ? undefined
    : sanitizePlanText(questionnaire.title) || "请确认偏好";
  const questions = questionnaire.questions.map((q) => {
    const labels = q.options.map(sanitizePlanText);
    return {
      ...q,
      question: sanitizePlanText(q.question) || "请选择一个选项。",
      options: labels.map((label, index) =>
        label && labels.indexOf(label) === labels.lastIndexOf(label) && !/^选项 \d+$/.test(label)
          ? label
          : `选项 ${index + 1}`),
    };
  });
  return {
    ...questionnaire,
    ...(title !== undefined ? { title } : {}),
    questions,
  };
}

/**
 * Sanitizes visible prose/summary/target/error fields on a non-prose `RuntimeEvent` before
 * forwarding it to UI subscribers, without mutating internal non-display identifiers.
 */
export function sanitizeRuntimeEventForDisplay(
  event: RuntimeEvent,
  mode: ChatSanitizeMode = "creator",
): RuntimeEvent {
  switch (event.type) {
    case "thinking_pulse": {
      if (!event.thinkingSnippet) return event;
      const cleaned =
        mode === "creator"
          ? sanitizeCreatorChatText(event.thinkingSnippet, { allowFallback: false })
          : sanitizePlanText(event.thinkingSnippet);
      const bounded = cleaned.trim().slice(0, 400);
      if (bounded === event.thinkingSnippet) return event;
      if (!bounded) {
        const { thinkingSnippet: _drop, ...rest } = event;
        return rest;
      }
      return { ...event, thinkingSnippet: bounded };
    }
    case "tool_started": {
      const toolName = sanitizeLocalPathsForStorage(event.toolName).trim() || "tool";
      const target = event.target ? sanitizePlanText(event.target).slice(0, 180) : undefined;
      if (toolName === event.toolName && target === event.target) return event;
      const { target: _drop, ...rest } = event;
      return { ...rest, toolName, ...(target ? { target } : {}) };
    }
    case "tool_finished": {
      const toolName = sanitizeLocalPathsForStorage(event.toolName).trim() || "tool";
      const isAudioNotice = event.callId.startsWith("audio-notice:");
      const nextSummary =
        event.summary !== undefined
          ? sanitizePlanText(event.summary).slice(0, 240)
          : undefined;
      const nextError =
        event.errorMessage !== undefined
          ? isAudioNotice
            ? sanitizeVisibleErrorMessage(event.errorMessage, "storage")
            : sanitizeVisibleErrorMessage(event.errorMessage, "creator")
          : undefined;
      if (toolName === event.toolName && nextSummary === event.summary && nextError === event.errorMessage) {
        return event;
      }
      const next: RuntimeEvent = { ...event, toolName };
      if (nextSummary !== undefined) {
        if (nextSummary) next.summary = nextSummary;
        else delete next.summary;
      }
      if (nextError !== undefined) {
        if (nextError) next.errorMessage = nextError;
        else delete next.errorMessage;
      }
      return next;
    }
    case "asset_generated": {
      const nextFilename = sanitizePlanText(event.filename) || "生成的素材";
      const nextPrompt =
        event.prompt !== undefined ? sanitizePlanText(event.prompt) : undefined;
      if (nextFilename === event.filename && nextPrompt === event.prompt) return event;
      return {
        ...event,
        filename: nextFilename,
        ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
      };
    }
    case "turn_settled": {
      const cleaned = mode === "creator"
        ? sanitizeVisibleSummaryLine(event.summary, 140, mode)
        : sanitizeVisibleSummaryLine(sanitizePlanText(event.summary));
      const safeSummary = cleaned || "已完成本轮游戏更新。";
      return safeSummary === event.summary ? event : { ...event, summary: safeSummary };
    }
    case "turn_failed": {
      const cleaned = sanitizeVisibleErrorMessage(event.message, "creator");
      return cleaned === event.message ? event : { ...event, message: cleaned };
    }
    case "ai_repair_started": {
      const cleaned = sanitizeVisibleErrorMessage(event.reason, "creator");
      return cleaned === event.reason ? event : { ...event, reason: cleaned };
    }
    case "plan_proposed": {
      const cleaned = sanitizePlanText(event.title) || "实施计划";
      return cleaned === event.title ? event : { ...event, title: cleaned };
    }
    default:
      return event;
  }
}

interface ActiveStreamState {
  readonly round: number;
  fenced: boolean;
  suppressedProseChunks: number;
  planStreamBuffer: SafePrefixStreamBuffer | null;
  fence(): void;
}

/**
 * Wraps any `CodingSession` at the StudioHost injection boundary so all Creator-facing prose,
 * streaming deltas, visible tool summaries/errors, and exported snapshots are sanitized BEFORE
 * entering Frozen-5 `TurnOrchestrator` (`orchestrator.ts`) or reaching UI subscribers.
 *
 * Preserves `adapterKind`, machine plan/questionnaire structures, token usage, cancel/settle,
 * and native `restore` semantics identically.
 */
export function createCreatorChatSession(
  inner: CodingSession,
  options: CreatorChatSessionOptions,
): CodingSession {
  const displayMode = sanitizeDisplayMode(options.mode);
  let roundSeq = 0;
  const streamsByAttempt = new Map<string, Set<ActiveStreamState>>();

  const registerStream = (attemptId: string, state: ActiveStreamState) => {
    let bucket = streamsByAttempt.get(attemptId);
    if (!bucket) {
      bucket = new Set();
      streamsByAttempt.set(attemptId, bucket);
    }
    bucket.add(state);
    return () => {
      bucket?.delete(state);
      if (bucket && bucket.size === 0) {
        streamsByAttempt.delete(attemptId);
      }
    };
  };

  const fenceAttempt = (attemptId: string) => {
    const bucket = streamsByAttempt.get(attemptId);
    if (!bucket) return;
    for (const state of bucket) {
      state.fence();
    }
  };

  return {
    adapterKind: inner.adapterKind,

    async run(request: CodingRunRequest, onEvent?: (event: RuntimeEvent) => void): Promise<CodingRunResult> {
      const round = ++roundSeq;
      const streamState: ActiveStreamState = {
        round,
        fenced: false,
        suppressedProseChunks: 0,
        planStreamBuffer: options.mode === "plan" ? new SafePrefixStreamBuffer("creator") : null,
        fence() {
          if (this.fenced) return;
          this.fenced = true;
          this.planStreamBuffer?.discard();
        },
      };
      const unregister = registerStream(request.attemptId, streamState);
      const onAbort = () => streamState.fence();
      request.signal?.addEventListener("abort", onAbort, { once: true });
      if (request.signal?.aborted) onAbort();

      const forwardEvent = onEvent
        ? (rawEvent: RuntimeEvent) => {
            if (streamState.fenced || rawEvent.attemptId !== request.attemptId) return;
            if (rawEvent.type === "assistant_delta") {
              if (options.mode === "creator-execute") {
                // Deterministic P0 guarantee: hold raw Creator Execute prose so no split local path
                // or engineering token can EVER render mid-stream; terminal `finalText` delivers the
                // single sanitized natural-language reply while structured tool/build/playtest events
                // continue flowing live.
                streamState.suppressedProseChunks += 1;
                return;
              }
              streamState.planStreamBuffer?.push(rawEvent.text);
              return;
            }

            if (rawEvent.type === "turn_cancelled") {
              streamState.fence();
              onEvent(rawEvent);
              return;
            }

            onEvent(sanitizeRuntimeEventForDisplay(rawEvent, displayMode));
          }
        : undefined;

      try {
        const rawResult = await inner.run(request, forwardEvent);
        const sanitizedSnapshot = sanitizeSessionSnapshotVisibleText(rawResult.snapshot, displayMode);
        const lang = inferReplyLanguage(
          request.command?.kind === "create" || request.command?.kind === "edit"
            ? request.command.prompt
            : request.userPrompt,
          rawResult.finalText,
        );

        options.onProjection?.({
          attemptId: request.attemptId,
          round,
          mode: options.mode,
          suppressedProseChunks: streamState.suppressedProseChunks,
        });

        if (rawResult.cancelled || request.signal?.aborted || streamState.fenced) {
          streamState.fence();
          return {
            ...rawResult,
            finalText: "",
            ...(rawResult.errorMessage
              ? { errorMessage: sanitizeVisibleErrorMessage(rawResult.errorMessage, "creator") }
              : {}),
            snapshot: sanitizedSnapshot,
          };
        }

        if (!rawResult.settled || rawResult.errorMessage) {
          streamState.fence();
          const sanitizedError = rawResult.errorMessage
            ? sanitizeVisibleErrorMessage(rawResult.errorMessage, "creator")
            : undefined;
          const sanitizedFinalText = rawResult.finalText.trim()
            ? options.mode === "creator-execute"
              ? sanitizeCreatorChatText(rawResult.finalText, {
                  fallbackFacts: {
                    outcome: "failed",
                    ...(options.projectName ? { projectName: options.projectName } : {}),
                    ...(options.engineId ? { engineId: options.engineId } : {}),
                    ...(sanitizedError ? { knownIssue: sanitizedError } : {}),
                    language: lang,
                  },
                })
              : sanitizePlanText(rawResult.finalText)
            : "";
          return {
            ...rawResult,
            finalText: sanitizedFinalText,
            ...(sanitizedError !== undefined ? { errorMessage: sanitizedError } : {}),
            snapshot: sanitizedSnapshot,
          };
        }

        // Settled success
        if (options.mode === "plan") {
          if (!streamState.fenced && onEvent) {
            const tail = streamState.planStreamBuffer?.flush() ?? "";
            if (tail) {
              onEvent({
                type: "assistant_delta",
                attemptId: request.attemptId,
                text: tail,
                timestamp: new Date().toISOString(),
              });
            }
          }
          const sanitizedFinalText = sanitizePlanText(rawResult.finalText);
          const sanitizedPlan = rawResult.plan && !options.preservePlanData ? sanitizePlanDisplayFields(rawResult.plan) : undefined;
          const sanitizedQuestionnaire = rawResult.questionnaire && !options.preservePlanData
            ? sanitizeQuestionnaireDisplayFields(rawResult.questionnaire)
            : undefined;
          return {
            ...rawResult,
            finalText: sanitizedFinalText,
            ...(sanitizedPlan ? { plan: sanitizedPlan } : {}),
            ...(sanitizedQuestionnaire ? { questionnaire: sanitizedQuestionnaire } : {}),
            snapshot: sanitizedSnapshot,
          };
        }

        // The orchestrator writes this reply only after promotion succeeds.
        const sanitizedFinalText = sanitizeCreatorChatText(rawResult.finalText, {
          fallbackFacts: {
            outcome: "settled",
            ...(options.projectName ? { projectName: options.projectName } : {}),
            ...(options.engineId ? { engineId: options.engineId } : {}),
            gameplayVerified: false,
            language: lang,
          },
        });

        return {
          ...rawResult,
          finalText: sanitizedFinalText,
          snapshot: sanitizedSnapshot,
        };
      } finally {
        request.signal?.removeEventListener("abort", onAbort);
        streamState.fence();
        unregister();
      }
    },

    async cancel(attemptId: string): Promise<void> {
      fenceAttempt(attemptId);
      await inner.cancel(attemptId);
    },

    async awaitSettled(attemptId: string): Promise<void> {
      try {
        await inner.awaitSettled(attemptId);
      } finally {
        fenceAttempt(attemptId);
      }
    },

    async exportSnapshot(): Promise<SessionSnapshot> {
      const snap = await inner.exportSnapshot();
      return sanitizeSessionSnapshotVisibleText(snap, displayMode);
    },

    restore(snapshot: SessionSnapshot): Promise<void> {
      return inner.restore(snapshot);
    },
  };
}
