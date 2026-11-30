import type { StableObjectRef, UserPromptImageAttachment } from "@pressmake/protocol";

export type PromptQueueMode = "execute" | "plan";

export interface QueuedPromptItem {
  id: string;
  projectSessionId: string;
  prompt: string;
  mode: PromptQueueMode;
  attachments: readonly UserPromptImageAttachment[];
  selectedObject?: StableObjectRef;
  enqueuedAt: number;
}

export interface EnqueuePromptInput {
  projectSessionId: string;
  prompt: string;
  mode?: PromptQueueMode;
  attachments?: readonly UserPromptImageAttachment[];
  selectedObject?: StableObjectRef;
}

export interface PromptQueueControllerOptions {
  maxItemsPerSession?: number;
  now?: () => number;
  idFactory?: () => string;
  onChange?: (items: readonly QueuedPromptItem[]) => void;
}

const DEFAULT_MAX_ITEMS_PER_SESSION = 20;
const DEFAULT_MAX_RETRY_AFTER_MS = 15 * 60 * 1000;

function cloneAttachment(att: UserPromptImageAttachment): UserPromptImageAttachment {
  return {
    id: att.id,
    mediaType: att.mediaType,
    dataUrl: att.dataUrl,
    ...(att.name !== undefined ? { name: att.name } : {}),
  };
}

function cloneSelectedObject(ref: StableObjectRef): StableObjectRef {
  return {
    sceneId: ref.sceneId,
    objectId: ref.objectId,
    kind: ref.kind,
    label: ref.label,
    ...(ref.screenBounds !== undefined ? { screenBounds: { ...ref.screenBounds } } : {}),
  };
}

function cloneQueuedItem(item: QueuedPromptItem): QueuedPromptItem {
  return {
    id: item.id,
    projectSessionId: item.projectSessionId,
    prompt: item.prompt,
    mode: item.mode,
    attachments: item.attachments.map(cloneAttachment),
    ...(item.selectedObject !== undefined
      ? { selectedObject: cloneSelectedObject(item.selectedObject) }
      : {}),
    enqueuedAt: item.enqueuedAt,
  };
}

/**
 * Session-fenced prompt queue allowing creators to queue follow-up prompts while a turn runs.
 * Items only drain for the matching active `projectSessionId` when the workbench turn loop is idle.
 */
export class PromptQueueController {
  private readonly maxItemsPerSession: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly listeners = new Set<(items: readonly QueuedPromptItem[]) => void>();
  private items: QueuedPromptItem[] = [];
  private seq = 0;

  constructor(options?: PromptQueueControllerOptions) {
    this.maxItemsPerSession = options?.maxItemsPerSession ?? DEFAULT_MAX_ITEMS_PER_SESSION;
    this.now = options?.now ?? (() => Date.now());
    this.idFactory = options?.idFactory ?? (() => `pq_${++this.seq}_${this.now().toString(36)}`);
    if (options?.onChange) {
      this.listeners.add(options.onChange);
    }
  }

  enqueue(input: EnqueuePromptInput): QueuedPromptItem {
    const projectSessionId = input.projectSessionId.trim();
    if (!projectSessionId) {
      throw new Error("Cannot enqueue prompt without an active projectSessionId");
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("Cannot enqueue an empty prompt");
    }
    const sessionCount = this.items.filter((i) => i.projectSessionId === projectSessionId).length;
    if (sessionCount >= this.maxItemsPerSession) {
      throw new Error(`Prompt queue limit (${this.maxItemsPerSession}) reached for this project`);
    }

    const item: QueuedPromptItem = {
      id: this.idFactory(),
      projectSessionId,
      prompt,
      mode: input.mode ?? "execute",
      attachments: (input.attachments ?? []).map(cloneAttachment),
      ...(input.selectedObject !== undefined
        ? { selectedObject: cloneSelectedObject(input.selectedObject) }
        : {}),
      enqueuedAt: this.now(),
    };
    this.items.push(item);
    this.notify();
    return cloneQueuedItem(item);
  }

  list(projectSessionId?: string): QueuedPromptItem[] {
    const filtered =
      projectSessionId !== undefined
        ? this.items.filter((item) => item.projectSessionId === projectSessionId)
        : this.items;
    return filtered.map(cloneQueuedItem);
  }

  size(projectSessionId?: string): number {
    if (projectSessionId === undefined) return this.items.length;
    let count = 0;
    for (const item of this.items) {
      if (item.projectSessionId === projectSessionId) count++;
    }
    return count;
  }

  remove(itemId: string): boolean {
    const idx = this.items.findIndex((item) => item.id === itemId);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    this.notify();
    return true;
  }

  reorder(itemId: string, toIndex: number, projectSessionId?: string): boolean {
    if (!Number.isInteger(toIndex)) return false;
    if (projectSessionId !== undefined) {
      const sessionIndices: number[] = [];
      for (let i = 0; i < this.items.length; i++) {
        if (this.items[i]!.projectSessionId === projectSessionId) {
          sessionIndices.push(i);
        }
      }
      const fromPos = sessionIndices.findIndex((idx) => this.items[idx]!.id === itemId);
      if (fromPos === -1) return false;
      const clampedTo = Math.max(0, Math.min(sessionIndices.length - 1, toIndex));
      if (fromPos === clampedTo) return false;

      const sessionItems = sessionIndices.map((idx) => this.items[idx]!);
      const [moved] = sessionItems.splice(fromPos, 1);
      sessionItems.splice(clampedTo, 0, moved!);
      for (let i = 0; i < sessionIndices.length; i++) {
        this.items[sessionIndices[i]!] = sessionItems[i]!;
      }
      this.notify();
      return true;
    }

    const fromIdx = this.items.findIndex((item) => item.id === itemId);
    if (fromIdx === -1) return false;
    const clampedTo = Math.max(0, Math.min(this.items.length - 1, toIndex));
    if (fromIdx === clampedTo) return false;
    const [moved] = this.items.splice(fromIdx, 1);
    this.items.splice(clampedTo, 0, moved!);
    this.notify();
    return true;
  }

  moveUp(itemId: string): boolean {
    const target = this.items.find((i) => i.id === itemId);
    if (!target) return false;
    const sessionList = this.items.filter((i) => i.projectSessionId === target.projectSessionId);
    const pos = sessionList.findIndex((i) => i.id === itemId);
    if (pos <= 0) return false;
    return this.reorder(itemId, pos - 1, target.projectSessionId);
  }

  moveDown(itemId: string): boolean {
    const target = this.items.find((i) => i.id === itemId);
    if (!target) return false;
    const sessionList = this.items.filter((i) => i.projectSessionId === target.projectSessionId);
    const pos = sessionList.findIndex((i) => i.id === itemId);
    if (pos === -1 || pos >= sessionList.length - 1) return false;
    return this.reorder(itemId, pos + 1, target.projectSessionId);
  }

  clear(projectSessionId?: string): number {
    const before = this.items.length;
    if (projectSessionId === undefined) {
      this.items = [];
    } else {
      this.items = this.items.filter((item) => item.projectSessionId !== projectSessionId);
    }
    const removed = before - this.items.length;
    if (removed > 0) this.notify();
    return removed;
  }

  dropOtherSessions(activeSessionId: string): number {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.projectSessionId === activeSessionId);
    const removed = before - this.items.length;
    if (removed > 0) this.notify();
    return removed;
  }

  /** Keep the prompt in the queue until the turn confirms it started. */
  peek(activeSessionId: string | null | undefined): QueuedPromptItem | null {
    const sessionId = activeSessionId?.trim();
    const next = sessionId && this.items.find((item) => item.projectSessionId === sessionId);
    return next ? cloneQueuedItem(next) : null;
  }

  subscribe(listener: (items: readonly QueuedPromptItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const snapshot = this.list();
    for (const listener of [...this.listeners]) {
      listener(snapshot);
    }
  }
}

export type RetryAfterInput =
  | string
  | number
  | Headers
  | {
      headers?: Readonly<Record<string, string | undefined>> | Headers;
      retryAfter?: string | number;
      message?: string;
    }
  | null
  | undefined;

function extractRetryAfterHeader(
  headers: Readonly<Record<string, string | undefined>> | Headers,
): string | null {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get("retry-after");
  }
  const record = headers as Readonly<Record<string, string | undefined>>;
  for (const [key, val] of Object.entries(record)) {
    if (key.toLowerCase() === "retry-after" && typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function convertRetryUnitToMs(value: number, rawUnit: string | undefined): number {
  const unit = (rawUnit ?? "s").toLowerCase();
  if (unit === "ms" || unit.startsWith("milli")) {
    return value;
  }
  if (unit.startsWith("m")) {
    return value * 60_000;
  }
  return value * 1000;
}

function parseSingleRetryAfterValue(
  raw: string,
  nowMs: number,
  maxMs: number,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. Pure numeric delta-seconds (RFC 9110 §10.2.3) or bare duration with unit
  const directDuration =
    /^(\d+(?:\.\d+)?)(?:\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?))?$/i.exec(
      trimmed,
    );
  if (directDuration && directDuration[1]) {
    const value = Number(directDuration[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.min(maxMs, Math.round(convertRetryUnitToMs(value, directDuration[2])));
  }

  // 2. Explicit Retry-After header inside an error message (date or numeric)
  const headerInMessage = /retry[-\s]?after\s*[:=]\s*([^;\n]+)/i.exec(trimmed);
  if (headerInMessage && headerInMessage[1]) {
    const candidate = headerInMessage[1].trim();
    const numOnly =
      /^(\d+(?:\.\d+)?)(?:\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?))?(?=$|[\s.,;)])/i.exec(
        candidate,
      );
    if (numOnly && numOnly[1]) {
      const value = Number(numOnly[1]);
      if (Number.isFinite(value) && value >= 0) {
        return Math.min(maxMs, Math.round(convertRetryUnitToMs(value, numOnly[2])));
      }
    }
    const parsedHeaderDate = Date.parse(candidate);
    if (Number.isFinite(parsedHeaderDate)) {
      return Math.min(maxMs, Math.max(0, Math.round(parsedHeaderDate - nowMs)));
    }
  }

  // 3. Pure HTTP-date (e.g., "Wed, 21 Oct 2026 07:28:00 GMT")
  if (/(?:GMT|UTC|\d{4})/i.test(trimmed) && !/\b(?:retry|try\s+again)\b/i.test(trimmed)) {
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.min(maxMs, Math.max(0, Math.round(parsedDate - nowMs)));
    }
  }

  // 4. Natural-language rate limit messages ("retry in 30s", "try again in 1500ms", "please retry after 2m")
  const natural =
    /(?:retry(?:\s+again)?|try\s+again|wait)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/i.exec(
      trimmed,
    );
  if (natural && natural[1] && natural[2]) {
    const value = Number(natural[1]);
    const unit = natural[2].toLowerCase();
    if (Number.isFinite(value) && value >= 0) {
      const ms =
        unit === "ms" || unit.startsWith("milli")
          ? value
          : unit.startsWith("m")
            ? value * 60_000
            : value * 1000;
      return Math.min(maxMs, Math.round(ms));
    }
  }

  return null;
}

/**
 * Parses a Retry-After header, HTTP-date, numeric seconds, or rate-limit error message into milliseconds.
 * Returns null if no valid delay can be extracted.
 */
export function parseRetryAfterMs(
  input: RetryAfterInput,
  nowMs = Date.now(),
  maxMs = DEFAULT_MAX_RETRY_AFTER_MS,
): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) return null;
    return Math.min(maxMs, Math.round(input * 1000));
  }
  if (typeof input === "string") {
    return parseSingleRetryAfterValue(input, nowMs, maxMs);
  }
  if (typeof Headers !== "undefined" && input instanceof Headers) {
    const raw = input.get("retry-after");
    return raw ? parseSingleRetryAfterValue(raw, nowMs, maxMs) : null;
  }
  if (typeof input === "object") {
    const obj = input as {
      headers?: Headers | Readonly<Record<string, string | undefined>>;
      retryAfter?: string | number;
      message?: string;
    };
    if (obj.retryAfter !== undefined) {
      const fromDirect = parseRetryAfterMs(obj.retryAfter, nowMs, maxMs);
      if (fromDirect !== null) return fromDirect;
    }
    if (obj.headers) {
      const hdr = extractRetryAfterHeader(obj.headers);
      if (hdr) {
        const fromHdr = parseSingleRetryAfterValue(hdr, nowMs, maxMs);
        if (fromHdr !== null) return fromHdr;
      }
    }
    if (typeof obj.message === "string") {
      return parseSingleRetryAfterValue(obj.message, nowMs, maxMs);
    }
  }
  return null;
}

export type RetryAfterStatus = "idle" | "waiting" | "firing" | "cancelled";

export interface RetryAfterState {
  status: RetryAfterStatus;
  projectSessionId: string | null;
  remainingMs: number;
  totalDelayMs: number;
  attempt: number;
  maxAttempts: number;
  reason: string | null;
  /** Architectural invariant: waiting for Retry-After NEVER holds a turn lease. */
  holdsTurnLease: false;
}

export interface RetryAfterScheduleOptions {
  projectSessionId: string;
  delayMs: number;
  attempt?: number;
  reason?: string;
  /** Called synchronously BEFORE arming the retry timer so any turn lease is released first. */
  releaseLease?: () => void;
  /** Optional safety assertion verifying no turn lease is held while waiting or before firing. */
  isTurnLeaseHeld?: () => boolean;
  onReady: () => void | Promise<void>;
}

export interface RetryAfterControllerOptions {
  tickIntervalMs?: number;
  maxAttempts?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
  onTick?: (state: RetryAfterState) => void;
}

/**
 * Cancelable countdown controller for HTTP 429 / Retry-After automatic retries.
 * Guarantees that no turn lease is held during the cooldown window.
 */
export class RetryAfterController {
  private readonly tickIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: RetryAfterState) => void>();

  private state: RetryAfterState;
  private fireTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private targetAtMs = 0;
  private generation = 0;

  constructor(options?: RetryAfterControllerOptions) {
    this.tickIntervalMs = options?.tickIntervalMs ?? 250;
    this.maxAttempts = options?.maxAttempts ?? 3;
    this.minDelayMs = options?.minDelayMs ?? 250;
    this.maxDelayMs = options?.maxDelayMs ?? 300_000;
    this.now = options?.now ?? (() => Date.now());
    if (options?.onTick) {
      this.listeners.add(options.onTick);
    }
    this.state = this.makeIdleState();
  }

  getState(): RetryAfterState {
    return { ...this.state };
  }

  isWaiting(): boolean {
    return this.state.status === "waiting";
  }

  subscribe(listener: (state: RetryAfterState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  schedule(opts: RetryAfterScheduleOptions): boolean {
    const sessionId = opts.projectSessionId.trim();
    if (!sessionId) return false;

    const attempt = opts.attempt ?? 1;
    if (attempt < 1 || attempt > this.maxAttempts) {
      this.cancel("max_attempts_exceeded");
      return false;
    }

    // Release any active turn lease BEFORE arming timers.
    opts.releaseLease?.();
    if (opts.isTurnLeaseHeld?.()) {
      throw new Error("RetryAfterController refused to wait while a turn lease is still held");
    }

    this.clearTimers();
    const myGen = ++this.generation;
    const delayMs = Math.max(this.minDelayMs, Math.min(this.maxDelayMs, Math.round(opts.delayMs)));
    this.targetAtMs = this.now() + delayMs;

    this.state = {
      status: "waiting",
      projectSessionId: sessionId,
      remainingMs: delayMs,
      totalDelayMs: delayMs,
      attempt,
      maxAttempts: this.maxAttempts,
      reason: opts.reason ?? null,
      holdsTurnLease: false,
    };
    this.notify();

    this.tickTimer = setInterval(() => {
      if (this.generation !== myGen || this.state.status !== "waiting") return;
      const remaining = Math.max(0, this.targetAtMs - this.now());
      this.state = {
        ...this.state,
        remainingMs: remaining,
      };
      this.notify();
    }, this.tickIntervalMs);

    this.fireTimer = setTimeout(() => {
      if (this.generation !== myGen || this.state.status !== "waiting") return;
      this.clearTimers();
      if (opts.isTurnLeaseHeld?.()) {
        // Another turn took the lease in the meantime; do not collide.
        this.state = {
          ...this.makeIdleState(),
          status: "cancelled",
          reason: "turn_busy",
        };
        this.notify();
        return;
      }
      this.state = {
        ...this.state,
        status: "firing",
        remainingMs: 0,
      };
      this.notify();
      void Promise.resolve().then(() => {
        if (this.generation === myGen && this.state.status === "firing") return opts.onReady();
      }).catch(() => {
        // Turn dispatch presents its own errors.
      }).finally(() => {
        if (this.generation === myGen && this.state.status === "firing") {
          this.state = this.makeIdleState();
          this.notify();
        }
      });
    }, delayMs);

    return true;
  }

  cancel(reason?: string): boolean {
    if (this.state.status !== "waiting" && this.state.status !== "firing") {
      return false;
    }
    this.generation++;
    this.clearTimers();
    this.state = {
      ...this.makeIdleState(),
      status: "cancelled",
      reason: reason ?? "cancelled",
    };
    this.notify();
    return true;
  }

  cancelIfSessionMismatch(activeSessionId: string | null | undefined): boolean {
    if (this.state.status !== "waiting" && this.state.status !== "firing") return false;
    if (this.state.projectSessionId && this.state.projectSessionId !== activeSessionId) {
      return this.cancel("session_switched");
    }
    return false;
  }

  dispose(): void {
    this.generation++;
    this.clearTimers();
    this.state = this.makeIdleState();
    this.listeners.clear();
  }

  private clearTimers(): void {
    if (this.fireTimer !== null) {
      clearTimeout(this.fireTimer);
      this.fireTimer = null;
    }
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private makeIdleState(): RetryAfterState {
    return {
      status: "idle",
      projectSessionId: null,
      remainingMs: 0,
      totalDelayMs: 0,
      attempt: 0,
      maxAttempts: this.maxAttempts,
      reason: null,
      holdsTurnLease: false,
    };
  }

  private notify(): void {
    const snap = this.getState();
    for (const listener of [...this.listeners]) {
      listener(snap);
    }
  }
}
