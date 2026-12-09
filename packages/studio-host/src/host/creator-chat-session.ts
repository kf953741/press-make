import type {
  CodingRunRequest,
  CodingRunResult,
  CodingSession,
  ExecutionPlanProposal,
  RuntimeEvent,
  SessionSnapshot,
  TurnQuestionnaire,
} from "@pressmake/protocol";
import {
  SafePrefixStreamBuffer,
  sanitizeCreatorChatText,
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
}

function inferReplyLanguage(userPrompt: string | undefined, rawText: string | undefined): "zh" | "en" {
  const combined = `${userPrompt ?? ""} ${rawText ?? ""}`;
  return /[\u4e00-\u9fff]/.test(combined) ? "zh" : "en";
}

function sanitizeDisplayMode(mode: CreatorChatSessionMode): ChatSanitizeMode {
  return mode === "creator-execute" ? "creator" : "storage";
}

/**
 * Sanitizes ONLY human-visible display fields of an `ExecutionPlanProposal` (`title`, `summary`,
 * `steps[*].title`, `steps[*].detail`) while strictly preserving machine-consumed approval/execution
 * fields (`planId`, `baseSourceRev`, `baseRevision`, `prompt`, `createdAt`, `steps[*].id`,
 * `steps[*].files`, `directorSpec`).
 */
export function sanitizePlanDisplayFields(plan: ExecutionPlanProposal): ExecutionPlanProposal {
  const title = sanitizeLocalPathsForStorage(plan.title);
  const summary = sanitizeLocalPathsForStorage(plan.summary);
  let stepsChanged = false;
  const steps = plan.steps.map((step) => {
    const nextTitle = sanitizeLocalPathsForStorage(step.title);
    const nextDetail = sanitizeLocalPathsForStorage(step.detail);
    if (nextTitle === step.title && nextDetail === step.detail) {
      return step;
    }
    stepsChanged = true;
    return {
      ...step,
      title: nextTitle,
      detail: nextDetail,
    };
  });
  if (title === plan.title && summary === plan.summary && !stepsChanged) {
    return plan;
  }
  return {
    ...plan,
    title,
    summary,
    steps,
  };
}

/**
 * Sanitizes ONLY human-visible display text of a `TurnQuestionnaire` while preserving all machine IDs,
 * option values, multi-select flags, and `baseSourceRev`.
 */
export function sanitizeQuestionnaireDisplayFields(
  questionnaire: TurnQuestionnaire,
): TurnQuestionnaire {
  const nextTitle =
    questionnaire.title !== undefined
      ? sanitizeLocalPathsForStorage(questionnaire.title)
      : undefined;
  let questionsChanged = false;
  const questions = questionnaire.questions.map((q) => {
    const nextQuestion = sanitizeLocalPathsForStorage(q.question);
    let optionsChanged = false;
    const options = q.options.map((opt) => {
      const nextOpt = sanitizeLocalPathsForStorage(opt);
      if (nextOpt !== opt) {
        optionsChanged = true;
      }
      return nextOpt;
    });
    if (nextQuestion === q.question && !optionsChanged) {
      return q;
    }
    questionsChanged = true;
    return {
      ...q,
      question: nextQuestion,
      options,
    };
  });
  if (nextTitle === questionnaire.title && !questionsChanged) {
    return questionnaire;
  }
  return {
    ...questionnaire,
    ...(nextTitle !== undefined ? { title: nextTitle } : {}),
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
          : sanitizeLocalPathsForStorage(event.thinkingSnippet);
      const bounded = cleaned.trim().slice(0, 400);
      if (bounded === event.thinkingSnippet) return event;
      if (!bounded) {
        const { thinkingSnippet: _drop, ...rest } = event;
        return rest;
      }
      return { ...event, thinkingSnippet: bounded };
    }
    case "tool_started": {
      if (!event.target) return event;
      const cleaned = sanitizeLocalPathsForStorage(event.target).trim().slice(0, 180);
      if (cleaned === event.target) return event;
      if (!cleaned) {
        const { target: _drop, ...rest } = event;
        return rest;
      }
      return { ...event, target: cleaned };
    }
    case "tool_finished": {
      const isAudioNotice = event.callId.startsWith("audio-notice:");
      const nextSummary =
        event.summary !== undefined
          ? sanitizeLocalPathsForStorage(event.summary).trim().slice(0, 240)
          : undefined;
      const nextError =
        event.errorMessage !== undefined
          ? sanitizeVisibleErrorMessage(event.errorMessage, isAudioNotice ? "storage" : mode)
          : undefined;
      if (nextSummary === event.summary && nextError === event.errorMessage) {
        return event;
      }
      const next: RuntimeEvent = { ...event };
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
      const nextFilename = sanitizeLocalPathsForStorage(event.filename).trim() || event.filename;
      const nextPrompt =
        event.prompt !== undefined ? sanitizeLocalPathsForStorage(event.prompt) : undefined;
      if (nextFilename === event.filename && nextPrompt === event.prompt) return event;
      return {
        ...event,
        filename: nextFilename,
        ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
      };
    }
    case "turn_settled": {
      const cleaned = sanitizeVisibleSummaryLine(event.summary, 140, mode);
      const safeSummary =
        cleaned ||
        (mode === "creator" ? "已完成本轮游戏更新。" : event.summary);
      return safeSummary === event.summary ? event : { ...event, summary: safeSummary };
    }
    case "turn_failed": {
      const cleaned = sanitizeVisibleErrorMessage(event.message, mode);
      return cleaned === event.message ? event : { ...event, message: cleaned };
    }
    case "ai_repair_started": {
      const cleaned = sanitizeVisibleErrorMessage(event.reason, mode);
      return cleaned === event.reason ? event : { ...event, reason: cleaned };
    }
    case "plan_proposed": {
      const cleaned = sanitizeLocalPathsForStorage(event.title).trim() || event.title;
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
        planStreamBuffer: options.mode === "plan" ? new SafePrefixStreamBuffer("storage") : null,
        fence() {
          if (this.fenced) return;
          this.fenced = true;
          this.planStreamBuffer?.discard();
        },
      };
      const unregister = registerStream(request.attemptId, streamState);
      const onAbort = () => streamState.fence();
      request.signal?.addEventListener("abort", onAbort, { once: true });

      const forwardEvent = onEvent
        ? (rawEvent: RuntimeEvent) => {
            if (streamState.fenced) return;
            if (rawEvent.type === "assistant_delta") {
              if (options.mode === "creator-execute") {
                // Deterministic P0 guarantee: hold raw Creator Execute prose so no split local path
                // or engineering token can EVER render mid-stream; terminal `finalText` delivers the
                // single sanitized natural-language reply while structured tool/build/playtest events
                // continue flowing live.
                streamState.suppressedProseChunks += 1;
                return;
              }
              const safeDelta = streamState.planStreamBuffer?.push(rawEvent.text) ?? "";
              if (safeDelta) {
                onEvent({ ...rawEvent, text: safeDelta });
              }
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

        if (rawResult.cancelled || request.signal?.aborted) {
          streamState.fence();
          return {
            ...rawResult,
            finalText: "",
            snapshot: sanitizedSnapshot,
          };
        }

        if (!rawResult.settled || rawResult.errorMessage) {
          streamState.fence();
          const sanitizedError = rawResult.errorMessage
            ? sanitizeVisibleErrorMessage(rawResult.errorMessage, displayMode)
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
              : sanitizeLocalPathsForStorage(rawResult.finalText)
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
          const sanitizedFinalText = sanitizeLocalPathsForStorage(rawResult.finalText);
          const sanitizedPlan = rawResult.plan ? sanitizePlanDisplayFields(rawResult.plan) : undefined;
          const sanitizedQuestionnaire = rawResult.questionnaire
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

        // Creator Execute settled success: sanitize prose & fallback cleanly if raw non-empty text
        // was pure engineering/path output; never claim playtest verified before orchestrator runs gate.
        const rawTrimmed = rawResult.finalText.trim();
        const sanitizedFinalText = rawTrimmed
          ? sanitizeCreatorChatText(rawTrimmed, {
              fallbackFacts: {
                outcome: "settled",
                ...(options.projectName ? { projectName: options.projectName } : {}),
                ...(options.engineId ? { engineId: options.engineId } : {}),
                gameplayVerified: false,
                language: lang,
              },
            })
          : "";

        return {
          ...rawResult,
          finalText: sanitizedFinalText,
          snapshot: sanitizedSnapshot,
        };
      } catch (err) {
        streamState.fence();
        throw err;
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
