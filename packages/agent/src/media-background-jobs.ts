import type { MediaOperationKind } from "@pressmake/protocol";
import { redactMediaProviderText } from "./media-network.js";

export interface BackgroundMediaJobProgress {
  providerJobId?: string;
  progressPct?: number;
  provider?: string;
  model?: string;
}

export interface BackgroundMediaJobSnapshot {
  jobId: string;
  operationId: string;
  provider: string;
  model: string;
  providerJobId?: string;
  progressPct?: number;
  elapsedMs: number;
}

export interface BackgroundMediaJobStartContext {
  signal: AbortSignal;
  update: (patch: BackgroundMediaJobProgress) => void;
}

export interface MediaJobSettledClassification {
  outcome: "completed" | "failed" | "unknown_outcome";
  mediaType?: string;
  errorMessage?: string;
}

export interface MediaJobReadyNotice {
  readonly jobId: string;
  readonly projectId: string;
  readonly kind: MediaOperationKind;
  readonly operationId: string;
  readonly outputPath?: string;
  readonly mediaType?: string;
  readonly outcome: "completed" | "failed" | "unknown_outcome";
  readonly provider: string;
  readonly model: string;
  readonly providerJobId?: string;
  readonly errorMessage?: string;
  readonly settledAt: string;
  readonly noticeScope?: string;
  readonly version: number;
}

export interface RunOrAttachBackgroundMediaJobParams<TOutcome> {
  /** Durable journal jobId (resolved AFTER journal claim & fingerprint validation). */
  key: string;
  projectId: string;
  kind: MediaOperationKind;
  operationId: string;
  provider: string;
  model: string;
  providerAccountId?: string;
  providerJobId?: string;
  outputPath?: string;
  noticeScope?: string;
  waitBudgetMs?: number;
  waitSignal?: AbortSignal;
  start: (ctx: BackgroundMediaJobStartContext) => Promise<TOutcome>;
  makePending: (snapshot: BackgroundMediaJobSnapshot) => TOutcome;
  classifyOutcome?: (outcome: TOutcome) => MediaJobSettledClassification | null;
}

export interface AttachBackgroundMediaJobOptions<TOutcome> {
  waitBudgetMs?: number;
  waitSignal?: AbortSignal;
  makePending: (snapshot: BackgroundMediaJobSnapshot) => TOutcome;
}

export interface BackgroundMediaJobManagerOptions {
  maxGlobalConcurrent?: number;
  maxPerAccountConcurrent?: number;
  maxNoticesPerProject?: number;
}

interface ActiveEntry<TOutcome> {
  readonly key: string;
  readonly jobId: string;
  readonly projectId: string;
  readonly kind: MediaOperationKind;
  readonly operationId: string;
  readonly outputPath?: string;
  readonly noticeScope?: string;
  provider: string;
  model: string;
  providerJobId?: string;
  progressPct?: number;
  readonly startedAt: number;
  readonly controller: AbortController;
  readonly promise: Promise<TOutcome>;
  waiting: number;
}

interface QueuedExecution {
  readonly accountKey: string;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
  readonly start: () => void;
}

const DEFAULT_MAX_GLOBAL_CONCURRENT = 6;
const DEFAULT_MAX_PER_ACCOUNT_CONCURRENT = 2;
const DEFAULT_MAX_NOTICES_PER_PROJECT = 32;

export function assertMediaWaitBudget(waitBudgetMs: number | undefined): void {
  if (waitBudgetMs !== undefined && (!Number.isFinite(waitBudgetMs) || waitBudgetMs < 0 || waitBudgetMs > 2_147_483_647)) {
    throw new RangeError("Media wait budget must be a finite non-negative timer duration");
  }
}

export function mediaJobKey(projectId: string, kind: MediaOperationKind, operationId: string): string {
  return `${projectId}\0${kind}\0${operationId}`;
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason.trim() ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

function extractOutcomeMediaType(outcome: unknown): string | undefined {
  if (!outcome || typeof outcome !== "object") return undefined;
  const raw = (outcome as { mediaType?: unknown }).mediaType;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function classifyDefaultMediaOutcome(outcome: unknown): MediaJobSettledClassification | null {
  if (!outcome || typeof outcome !== "object") return null;
  const obj = outcome as { outcome?: unknown; errorMessage?: unknown };
  if (obj.outcome === "completed" || obj.outcome === "failed" || obj.outcome === "unknown_outcome") {
    const mediaType = obj.outcome === "completed" ? extractOutcomeMediaType(outcome) : undefined;
    return {
      outcome: obj.outcome,
      ...(mediaType ? { mediaType } : {}),
      ...(typeof obj.errorMessage === "string" && obj.errorMessage.trim()
        ? { errorMessage: obj.errorMessage.trim() }
        : {}),
    };
  }
  return null;
}

function snapshotEntry<TOutcome>(entry: ActiveEntry<TOutcome>): BackgroundMediaJobSnapshot {
  return {
    jobId: entry.jobId,
    operationId: entry.operationId,
    provider: entry.provider,
    model: entry.model,
    ...(entry.providerJobId ? { providerJobId: entry.providerJobId } : {}),
    ...(entry.progressPct !== undefined ? { progressPct: entry.progressPct } : {}),
    elapsedMs: Math.max(0, Date.now() - entry.startedAt),
  };
}

/**
 * Provider-agnostic host background executor for all media operations
 * (3D models, images, speech, SFX, music, and future video/local inference).
 *
 * Key invariants:
 * - Never starts work for an already-aborted waiter.
 * - Keyed by durable journal `jobId` AFTER fingerprint validation so collisions never attach.
 * - Keeps `operationId`, `jobId`, and optional `providerJobId` strictly distinct.
 * - True zero-wait acceptance (`waitBudgetMs === 0`) returns `pending` immediately without timer races.
 * - Enforces bounded global & per-account concurrency in host memory.
 * - Publishes project-scoped readiness notices (for UI) and turn-scoped drainable notices (for Agents).
 */
export class BackgroundMediaJobManager {
  private readonly active = new Map<string, ActiveEntry<unknown>>();
  private readonly noticesByProject = new Map<string, MediaJobReadyNotice[]>();
  private readonly listeners = new Set<(notice: MediaJobReadyNotice) => void>();
  private readonly maxGlobalConcurrent: number;
  private readonly maxPerAccountConcurrent: number;
  private readonly maxNoticesPerProject: number;
  private runningGlobal = 0;
  private readonly runningByAccount = new Map<string, number>();
  private readonly waitQueue: QueuedExecution[] = [];
  private disposed = false;
  private disposal?: Promise<void>;
  private noticeVersion = 0;

  constructor(opts?: BackgroundMediaJobManagerOptions) {
    this.maxGlobalConcurrent = Math.max(1, Math.floor(opts?.maxGlobalConcurrent ?? DEFAULT_MAX_GLOBAL_CONCURRENT));
    this.maxPerAccountConcurrent = Math.max(
      1,
      Math.floor(opts?.maxPerAccountConcurrent ?? DEFAULT_MAX_PER_ACCOUNT_CONCURRENT),
    );
    this.maxNoticesPerProject = Math.max(
      1,
      Math.floor(opts?.maxNoticesPerProject ?? DEFAULT_MAX_NOTICES_PER_PROJECT),
    );
  }

  get size(): number {
    return this.active.size;
  }

  has(key: string): boolean {
    return this.active.has(key);
  }

  subscribe(listener: (notice: MediaJobReadyNotice) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Remove any pending notice once a caller explicitly collects/observes that operation. */
  acknowledgeNotice(projectId: string, jobId: string): void {
    const list = this.noticesByProject.get(projectId);
    if (!list?.length) return;
    const filtered = list.filter((item) => item.jobId !== jobId);
    if (filtered.length === 0) this.noticesByProject.delete(projectId);
    else this.noticesByProject.set(projectId, filtered);
  }

  /** Drain bounded completion notices for the active project (and optional turn scope). */
  drainNotices(filter: {
    projectId: string;
    noticeScope?: string;
    maxNotices?: number;
  }): MediaJobReadyNotice[] {
    const list = this.noticesByProject.get(filter.projectId);
    if (!list?.length) return [];
    const max = Math.max(1, Math.floor(filter.maxNotices ?? 8));
    const drained: MediaJobReadyNotice[] = [];
    const remaining: MediaJobReadyNotice[] = [];
    for (const item of list) {
      const scopeMatches =
        !filter.noticeScope || !item.noticeScope || item.noticeScope === filter.noticeScope;
      if (scopeMatches && drained.length < max) {
        drained.push(item);
      } else {
        remaining.push(item);
      }
    }
    if (remaining.length === 0) this.noticesByProject.delete(filter.projectId);
    else this.noticesByProject.set(filter.projectId, remaining);
    return drained;
  }

  async runOrAttach<TOutcome>(params: RunOrAttachBackgroundMediaJobParams<TOutcome>): Promise<TOutcome> {
    assertMediaWaitBudget(params.waitBudgetMs);
    if (this.disposed) {
      throw makeAbortError("Media job manager has been disposed");
    }
    // Never start or attach work for a caller whose signal is already aborted.
    if (params.waitSignal?.aborted) {
      throw makeAbortError(params.waitSignal.reason);
    }

    const existing = this.active.get(params.key) as ActiveEntry<TOutcome> | undefined;
    if (existing) {
      return this.awaitEntry(existing, {
        ...(params.waitBudgetMs !== undefined ? { waitBudgetMs: params.waitBudgetMs } : {}),
        ...(params.waitSignal ? { waitSignal: params.waitSignal } : {}),
        makePending: params.makePending,
      });
    }

    const controller = new AbortController();
    const accountKey = params.providerAccountId?.trim() || params.provider.trim() || "default";
    this.acknowledgeNotice(params.projectId, params.key);
    let entry!: ActiveEntry<TOutcome>;
    const update = (patch: BackgroundMediaJobProgress) => {
      if (patch.provider?.trim()) entry.provider = redactMediaProviderText(patch.provider.trim());
      if (patch.model?.trim()) entry.model = redactMediaProviderText(patch.model.trim());
      const providerJobId = safeProviderJobId(patch.providerJobId);
      if (providerJobId) entry.providerJobId = providerJobId;
      if (typeof patch.progressPct === "number" && Number.isFinite(patch.progressPct)) {
        entry.progressPct = Math.max(0, Math.min(100, Math.round(patch.progressPct)));
      }
    };

    const rawPromise = new Promise<TOutcome>((resolve, reject) => {
      const kick = () => {
        if (controller.signal.aborted) {
          reject(makeAbortError(controller.signal.reason));
          return;
        }
        this.runWithConcurrencySlot(accountKey, controller.signal, () =>
          params.start({ signal: controller.signal, update }),
        ).then(resolve, reject);
      };
      // When waitBudgetMs === 0, defer onto a macrotask so synchronous prep inside start()
      // cannot delay local zero-wait acceptance.
      if (params.waitBudgetMs === 0) {
        const onAbort = () => {
          clearTimeout(timer);
          reject(makeAbortError(controller.signal.reason));
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", onAbort);
          kick();
        }, 0);
        controller.signal.addEventListener("abort", onAbort, { once: true });
        timer.unref?.();
      } else {
        queueMicrotask(kick);
      }
    });

    const trackedPromise = rawPromise.then(
      (outcome) => {
        if (this.active.get(params.key) === (entry as ActiveEntry<unknown>)) {
          this.active.delete(params.key);
        }
        if (entry.waiting === 0 && !this.disposed) {
          const classified = params.classifyOutcome
            ? params.classifyOutcome(outcome)
            : classifyDefaultMediaOutcome(outcome);
          if (classified) {
            const mediaType =
              classified.mediaType ??
              (classified.outcome === "completed" ? extractOutcomeMediaType(outcome) : undefined);
            this.publishNotice(entry, mediaType ? { ...classified, mediaType } : classified);
          }
        }
        return outcome;
      },
      (err) => {
        if (this.active.get(params.key) === (entry as ActiveEntry<unknown>)) {
          this.active.delete(params.key);
        }
        if (entry.waiting === 0 && !this.disposed && !controller.signal.aborted) {
          const message = redactMediaProviderText(err instanceof Error ? err.message : String(err));
          this.publishNotice(entry, { outcome: "failed", errorMessage: message });
        }
        throw err;
      },
    );
    // Prevent unhandled rejection crashes if a detached job fails after a bounded wait returned "pending".
    trackedPromise.catch(() => {});

    const providerJobId = safeProviderJobId(params.providerJobId);
    entry = {
      key: params.key,
      jobId: params.key,
      projectId: params.projectId,
      kind: params.kind,
      operationId: params.operationId,
      ...(params.outputPath ? { outputPath: redactMediaProviderText(params.outputPath) } : {}),
      ...(params.noticeScope ? { noticeScope: params.noticeScope } : {}),
      provider: redactMediaProviderText(params.provider),
      model: redactMediaProviderText(params.model),
      ...(providerJobId ? { providerJobId } : {}),
      startedAt: Date.now(),
      controller,
      promise: trackedPromise,
      waiting: 0,
    };
    this.active.set(params.key, entry as ActiveEntry<unknown>);

    return this.awaitEntry(entry, params);
  }

  async attachIfActive<TOutcome>(
    key: string,
    opts: AttachBackgroundMediaJobOptions<TOutcome>,
  ): Promise<{ found: false } | { found: true; result: TOutcome }> {
    assertMediaWaitBudget(opts.waitBudgetMs);
    if (opts.waitSignal?.aborted) {
      throw makeAbortError(opts.waitSignal.reason);
    }
    const existing = this.active.get(key) as ActiveEntry<TOutcome> | undefined;
    if (!existing) {
      return { found: false };
    }
    return { found: true, result: await this.awaitEntry(existing, opts) };
  }

  disposeAll(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    const entries = [...this.active.values()];
    this.active.clear();
    this.noticesByProject.clear();
    this.disposal = Promise.allSettled(entries.map((entry) => entry.promise)).then(() => {});
    for (const entry of entries) {
      entry.controller.abort(makeAbortError("Media job manager disposed"));
    }
    return this.disposal;
  }

  private publishNotice(entry: ActiveEntry<unknown>, classified: MediaJobSettledClassification): void {
    const notice: MediaJobReadyNotice = {
      jobId: entry.jobId,
      projectId: entry.projectId,
      kind: entry.kind,
      operationId: entry.operationId,
      ...(entry.outputPath ? { outputPath: entry.outputPath } : {}),
      ...(classified.mediaType ? { mediaType: redactMediaProviderText(classified.mediaType) } : {}),
      outcome: classified.outcome,
      provider: redactMediaProviderText(entry.provider),
      model: redactMediaProviderText(entry.model),
      ...(entry.providerJobId ? { providerJobId: entry.providerJobId } : {}),
      ...(classified.errorMessage
        ? { errorMessage: redactMediaProviderText(classified.errorMessage).slice(0, 240) }
        : {}),
      settledAt: new Date().toISOString(),
      ...(entry.noticeScope ? { noticeScope: entry.noticeScope } : {}),
      version: ++this.noticeVersion,
    };
    const existing = this.noticesByProject.get(entry.projectId) ?? [];
    const deduped = existing.filter((item) => item.jobId !== entry.jobId);
    deduped.push(notice);
    if (deduped.length > this.maxNoticesPerProject) {
      deduped.splice(0, deduped.length - this.maxNoticesPerProject);
    }
    this.noticesByProject.set(entry.projectId, deduped);

    for (const listener of this.listeners) {
      try {
        listener(notice);
      } catch {
        // Isolate subscriber failures from background job settlement.
      }
    }
  }

  private canStartNow(accountKey: string): boolean {
    if (this.runningGlobal >= this.maxGlobalConcurrent) return false;
    const perAccount = this.runningByAccount.get(accountKey) ?? 0;
    return perAccount < this.maxPerAccountConcurrent;
  }

  private acquireSlot(accountKey: string): void {
    this.runningGlobal += 1;
    this.runningByAccount.set(accountKey, (this.runningByAccount.get(accountKey) ?? 0) + 1);
  }

  private releaseSlot(accountKey: string): void {
    this.runningGlobal = Math.max(0, this.runningGlobal - 1);
    const nextCount = Math.max(0, (this.runningByAccount.get(accountKey) ?? 1) - 1);
    if (nextCount === 0) this.runningByAccount.delete(accountKey);
    else this.runningByAccount.set(accountKey, nextCount);
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.waitQueue.length; ) {
      const next = this.waitQueue[i]!;
      if (next.signal.aborted) {
        this.waitQueue.splice(i, 1);
        next.signal.removeEventListener("abort", next.onAbort);
        next.onAbort();
        continue;
      }
      if (!this.canStartNow(next.accountKey)) {
        i += 1;
        continue;
      }
      this.waitQueue.splice(i, 1);
      next.signal.removeEventListener("abort", next.onAbort);
      // Reserve slot synchronously BEFORE waking the waiter so subsequent loop iterations
      // cannot over-admit past maxGlobalConcurrent / maxPerAccountConcurrent.
      this.acquireSlot(next.accountKey);
      next.start();
    }
  }

  private async runWithConcurrencySlot<TOutcome>(
    accountKey: string,
    signal: AbortSignal,
    fn: () => Promise<TOutcome>,
  ): Promise<TOutcome> {
    if (signal.aborted || this.disposed) {
      throw makeAbortError(signal.reason);
    }
    if (this.canStartNow(accountKey)) {
      this.acquireSlot(accountKey);
    } else {
      await new Promise<void>((resolve, reject) => {
        const queued: QueuedExecution = {
          accountKey,
          signal,
          onAbort: () => {
            const idx = this.waitQueue.indexOf(queued);
            if (idx !== -1) this.waitQueue.splice(idx, 1);
            reject(makeAbortError(signal.reason));
          },
          start: () => resolve(),
        };
        signal.addEventListener("abort", queued.onAbort, { once: true });
        this.waitQueue.push(queued);
      });
    }
    try {
      if (signal.aborted || this.disposed) {
        throw makeAbortError(signal.reason);
      }
      return await fn();
    } finally {
      this.releaseSlot(accountKey);
    }
  }

  private async awaitEntry<TOutcome>(
    entry: ActiveEntry<TOutcome>,
    opts: AttachBackgroundMediaJobOptions<TOutcome>,
  ): Promise<TOutcome> {
    const { waitBudgetMs, waitSignal, makePending } = opts;
    if (waitSignal?.aborted) {
      throw makeAbortError(waitSignal.reason);
    }

    if (waitBudgetMs === 0) {
      return makePending(snapshotEntry(entry));
    }

    const bounded =
      typeof waitBudgetMs === "number" && Number.isFinite(waitBudgetMs) && waitBudgetMs > 0;

    entry.waiting += 1;
    return new Promise<TOutcome>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        entry.waiting -= 1;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (waitSignal) {
          waitSignal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeAbortError(waitSignal?.reason));
      };

      if (waitSignal) {
        waitSignal.addEventListener("abort", onAbort, { once: true });
      }

      if (bounded) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            resolve(makePending(snapshotEntry(entry)));
          } catch (err) {
            reject(err);
          }
        }, waitBudgetMs);
        timer.unref?.();
      }

      entry.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }
}

function safeProviderJobId(value: string | undefined): string | undefined {
  const id = value?.trim();
  return id && /^(?:(?:preview|refine|image):)?[A-Za-z0-9_-]{1,200}$/.test(id) &&
    redactMediaProviderText(id) === id ? id : undefined;
}
