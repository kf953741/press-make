import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isProcessAlive,
  type ProjectPrepareOriginalTelemetryLink,
} from "@pressmake/core";

export type PrepareOriginalStatus =
  | "started"
  | "succeeded"
  | "cancelled"
  | "failed"
  | "incomplete";

export type PrepareOriginalErrorCategory =
  | "user_cancelled"
  | "provider_error"
  | "parse_error"
  | "system_cleanup_error"
  | "system_error"
  | "process_crash_incomplete";

export interface PrepareOriginalStageTimingsMs {
  serviceEntryMs?: number;
  providerFirstChunkMs?: number;
  providerSettleMs?: number;
  enhanceParseMs?: number;
  cleanupMs?: number;
  briefInterpretMs?: number;
  preparationRegisterMs?: number;
  totalMs: number;
}

export interface PrepareOriginalTelemetryRecord {
  operationId: string;
  requestId: string;
  preparationId: string | null;
  enhanceAttemptId: string | null;
  turnToken: string | null;
  providerKind: string | null;
  provider: string | null;
  modelId: string | null;
  resolvedEngineId: string | null;
  status: PrepareOriginalStatus;
  errorCategory: PrepareOriginalErrorCategory | null;
  safeErrorSummary: string | null;
  timingsMs: PrepareOriginalStageTimingsMs;
  startedAtUtc: string;
  finishedAtUtc: string | null;
  ownerPid: number;
  hostInstanceId: string;
  linkedProjectId: string | null;
  linkedAtUtc: string | null;
  firstTurnAttemptId: string | null;
  cacheHit: boolean;
}

export interface PrepareOriginalStageObserver {
  onServiceEntry(info: {
    durationMs: number;
    enhanceAttemptId: string;
    providerKind: string;
    turnToken?: string;
  }): void;
  onProviderFirstChunk(durationMs: number): void;
  onProviderSettled(info: {
    durationMs: number;
    provider?: string;
    modelId?: string;
  }): void;
  onEnhanceParsed(durationMs: number): void;
  onCleanup(durationMs: number, failed: boolean): void;
  onStageError(phase: "provider" | "parse" | "system"): void;
}

export interface PrepareOriginalTelemetryStoreOptions {
  /** Explicit SQLite database file path or directory (if directory, writes `prepare-original-telemetry.sqlite` inside it). */
  storagePath?: string;
  /** Owning StudioHost instance ID used to distinguish live in-process hosts from crashed prior instances. */
  hostInstanceId?: string;
  /** Override PID (for deterministic crash-recovery tests). */
  ownerPid?: number;
  /** Injectable liveness check (defaults to `isProcessAlive`). */
  isPidAlive?: (pid: number) => boolean;
  /** Base backoff in ms after a storage write/open failure (defaults to 250ms, capped at 30s). */
  baseBackoffMs?: number;
  /** Injectable monotonic clock (defaults to `performance.now`). */
  nowMs?: () => number;
}

function roundMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 100) / 100;
}

function sanitizeStageTimings(raw: PrepareOriginalStageTimingsMs): PrepareOriginalStageTimingsMs {
  const out: PrepareOriginalStageTimingsMs = {
    totalMs: roundMs(raw.totalMs) ?? 0,
  };
  const optionalKeys = [
    "serviceEntryMs",
    "providerFirstChunkMs",
    "providerSettleMs",
    "enhanceParseMs",
    "cleanupMs",
    "briefInterpretMs",
    "preparationRegisterMs",
  ] as const;
  for (const key of optionalKeys) {
    const val = roundMs(raw[key]);
    if (val !== undefined) out[key] = val;
  }
  return out;
}

const PROVIDER_IDS = new Set([
  "antigravity", "claude-code", "codex", "codex-cli", "opencode", "openai", "anthropic",
  "google", "deepseek", "openrouter", "custom-openai", "gemini", "local-fast-director",
]);
const ADAPTER_KINDS = new Set(["acp-cli", "pi-sdk", "codex-cli", "claude-code", "opencode"]);
const SUMMARY_BY_CATEGORY: Record<PrepareOriginalErrorCategory, string> = {
  user_cancelled: "Preparation cancelled.",
  provider_error: "The model provider did not complete preparation.",
  parse_error: "The preparation response could not be interpreted.",
  system_cleanup_error: "Temporary preparation files could not be removed.",
  system_error: "Preparation could not be completed.",
  process_crash_incomplete: "The preparation process exited before completion.",
};

export function telemetryCorrelationId(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function telemetryProvider(value: string | null | undefined): string | null {
  return value && PROVIDER_IDS.has(value) ? value : null;
}

function telemetryAdapter(value: string | null | undefined): string | null {
  return value && ADAPTER_KINDS.has(value) ? value : null;
}

export function classifyPrepareOriginalFailure(
  error: unknown,
  phase: "service" | "provider" | "parse" | "cleanup" | "system",
  signalAborted = false,
): { status: "cancelled" | "failed"; errorCategory: PrepareOriginalErrorCategory } {
  const name = error instanceof Error ? error.name : "";
  const code =
    error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  if (
    signalAborted ||
    name === "AbortError" ||
    code === "ABORT_ERR" ||
    code === "TURN_CANCELLED" ||
    code === "CANCELLED"
  ) {
    return { status: "cancelled", errorCategory: "user_cancelled" };
  }
  if (phase === "parse") {
    return { status: "failed", errorCategory: "parse_error" };
  }
  if (phase === "cleanup") {
    return { status: "failed", errorCategory: "system_cleanup_error" };
  }
  if (phase === "provider") {
    return { status: "failed", errorCategory: "provider_error" };
  }
  if (error instanceof SyntaxError || name === "ZodError") {
    return { status: "failed", errorCategory: "parse_error" };
  }
  return { status: "failed", errorCategory: "system_error" };
}

/**
 * Resolves the platform app-data directory for pre-project `prepare-original` telemetry.
 * Never depends on the active/last-opened project directory.
 */
export function resolvePrepareOriginalTelemetryDbPath(opts?: {
  explicitPath?: string;
  mediaJobsDbPath?: string;
  hostInstanceId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): string {
  const env = opts?.env ?? process.env;
  const explicit = opts?.explicitPath?.trim() || env.PRESSMAKE_PREPARE_TELEMETRY_DIR?.trim();
  if (explicit) {
    return explicit.endsWith(".sqlite")
      ? path.resolve(explicit)
      : path.join(path.resolve(explicit), "prepare-original-telemetry.sqlite");
  }
  if (opts?.mediaJobsDbPath?.trim()) {
    return path.join(
      path.dirname(path.resolve(opts.mediaJobsDbPath.trim())),
      "telemetry",
      "prepare-original-telemetry.sqlite",
    );
  }
  // Keep Vitest runs isolated from the developer's real AppData directory when no path is explicitly injected.
  if (env.VITEST || env.NODE_ENV === "test") {
    const suffix = opts?.hostInstanceId?.trim() || `pid-${process.pid}`;
    return path.join(os.tmpdir(), "pressmake-test-telemetry", suffix, "prepare-original-telemetry.sqlite");
  }

  const platform = opts?.platform ?? process.platform;
  const home = opts?.homeDir ?? os.homedir();
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Press Make", "telemetry", "prepare-original-telemetry.sqlite");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Press Make", "telemetry", "prepare-original-telemetry.sqlite");
  }
  const xdg = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  return path.join(xdg, "press-make", "telemetry", "prepare-original-telemetry.sqlite");
}

function rowToRecord(row: Record<string, unknown>): PrepareOriginalTelemetryRecord {
  let timings: PrepareOriginalStageTimingsMs = { totalMs: Number(row.total_duration_ms ?? 0) };
  if (typeof row.stage_timings_json === "string") {
    try {
      const parsed = JSON.parse(row.stage_timings_json) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        timings = sanitizeStageTimings({
          ...(parsed as unknown as PrepareOriginalStageTimingsMs),
          totalMs: Number(row.total_duration_ms ?? (parsed.totalMs as number | undefined) ?? 0),
        });
      }
    } catch {
      // Fallback to totalMs only
    }
  }
  return {
    operationId: String(row.operation_id),
    requestId: String(row.request_id),
    preparationId: row.preparation_id === null ? null : String(row.preparation_id),
    enhanceAttemptId: row.enhance_attempt_id === null ? null : String(row.enhance_attempt_id),
    turnToken: row.turn_token === null ? null : String(row.turn_token),
    providerKind: row.provider_kind === null ? null : String(row.provider_kind),
    provider: row.provider === null ? null : String(row.provider),
    modelId: row.model_id === null ? null : String(row.model_id),
    resolvedEngineId: row.resolved_engine_id === null ? null : String(row.resolved_engine_id),
    status: String(row.status) as PrepareOriginalStatus,
    errorCategory: row.error_category === null ? null : (String(row.error_category) as PrepareOriginalErrorCategory),
    safeErrorSummary: row.safe_error_summary === null ? null : String(row.safe_error_summary),
    timingsMs: timings,
    startedAtUtc: String(row.started_at_utc),
    finishedAtUtc: row.finished_at_utc === null ? null : String(row.finished_at_utc),
    ownerPid: Number(row.owner_pid),
    hostInstanceId: String(row.host_instance_id),
    linkedProjectId: row.linked_project_id === null ? null : String(row.linked_project_id),
    linkedAtUtc: row.linked_at_utc === null ? null : String(row.linked_at_utc),
    firstTurnAttemptId: row.first_turn_attempt_id === null ? null : String(row.first_turn_attempt_id),
    cacheHit: Number(row.cache_hit ?? 0) !== 0,
  };
}

/**
 * Fault-isolated, app-data-scoped SQLite WAL store for pre-project `prepare-original` timing
 * and failure classification. Storage faults enter exponential backoff and NEVER throw or block
 * game preparation or project creation.
 */
export class PrepareOriginalTelemetryStore {
  readonly dbPath: string;
  private readonly hostInstanceId: string;
  private readonly ownerPid: number;
  private readonly checkPidAlive: (pid: number) => boolean;
  private readonly baseBackoffMs: number;
  private readonly nowMs: () => number;

  private db: DatabaseSync | null = null;
  private closed = false;
  private consecutiveFailures = 0;
  private nextRetryAllowedAtMs = 0;
  private reconciledOnOpen = false;

  constructor(options: PrepareOriginalTelemetryStoreOptions = {}) {
    this.hostInstanceId = options.hostInstanceId ?? randomUUID();
    this.ownerPid = options.ownerPid ?? process.pid;
    this.checkPidAlive = options.isPidAlive ?? isProcessAlive;
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 250);
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.dbPath = options.storagePath
      ? options.storagePath.endsWith(".sqlite")
        ? path.resolve(options.storagePath)
        : path.join(path.resolve(options.storagePath), "prepare-original-telemetry.sqlite")
      : resolvePrepareOriginalTelemetryDbPath({ hostInstanceId: this.hostInstanceId });
  }

  private isBackedOff(): boolean {
    return this.consecutiveFailures > 0 && this.nowMs() < this.nextRetryAllowedAtMs;
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    const delay = Math.min(30_000, this.baseBackoffMs * 2 ** Math.min(8, this.consecutiveFailures - 1));
    this.nextRetryAllowedAtMs = this.nowMs() + delay;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close failure
      }
      this.db = null;
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.nextRetryAllowedAtMs = 0;
  }

  private ensureDb(): DatabaseSync | null {
    if (this.closed || this.isBackedOff()) return null;
    if (this.db) return this.db;
    try {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const db = new DatabaseSync(this.dbPath);
      try {
        db.exec(`
          PRAGMA busy_timeout = 0;
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = NORMAL;
          CREATE TABLE IF NOT EXISTS prepare_original_runs (
            operation_id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            preparation_id TEXT UNIQUE,
            enhance_attempt_id TEXT,
            turn_token TEXT,
            provider_kind TEXT,
            provider TEXT,
            model_id TEXT,
            resolved_engine_id TEXT,
            status TEXT NOT NULL,
            error_category TEXT,
            safe_error_summary TEXT,
            total_duration_ms REAL NOT NULL DEFAULT 0,
            stage_timings_json TEXT NOT NULL DEFAULT '{}',
            started_at_utc TEXT NOT NULL,
            finished_at_utc TEXT,
            owner_pid INTEGER NOT NULL,
            host_instance_id TEXT NOT NULL,
            linked_project_id TEXT,
            linked_at_utc TEXT,
            first_turn_attempt_id TEXT,
            cache_hit INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX IF NOT EXISTS idx_prep_runs_started ON prepare_original_runs(started_at_utc DESC);
          CREATE INDEX IF NOT EXISTS idx_prep_runs_status ON prepare_original_runs(status);
          CREATE INDEX IF NOT EXISTS idx_prep_runs_project ON prepare_original_runs(linked_project_id);
        `);
      } catch (err) {
        db.close();
        throw err;
      }
      this.db = db;
      if (!this.reconciledOnOpen) {
        this.reconcileInterruptedPreparationsInternal(db);
        this.reconciledOnOpen = true;
      }
      return db;
    } catch {
      this.recordFailure();
      return null;
    }
  }

  private reconcileInterruptedPreparationsInternal(
    db: DatabaseSync,
    opts?: { includeOtherHostInstancesOnSamePid?: boolean },
  ): number {
    const rows = db
      .prepare(`SELECT operation_id, owner_pid, host_instance_id FROM prepare_original_runs WHERE status = 'started'`)
      .all() as Array<{ operation_id: string; owner_pid: number; host_instance_id: string }>;
    if (rows.length === 0) return 0;
    const nowUtc = new Date().toISOString();
    const markIncomplete = db.prepare(`
      UPDATE prepare_original_runs
      SET status = 'incomplete',
          error_category = 'process_crash_incomplete',
          finished_at_utc = COALESCE(finished_at_utc, ?)
      WHERE operation_id = ? AND status = 'started'
    `);
    let updated = 0;
    for (const row of rows) {
      const pidDead = !this.checkPidAlive(Number(row.owner_pid));
      const staleSamePidHost =
        Boolean(opts?.includeOtherHostInstancesOnSamePid) &&
        Number(row.owner_pid) === this.ownerPid &&
        String(row.host_instance_id) !== this.hostInstanceId;
      if (pidDead || staleSamePidHost) {
        const res = markIncomplete.run(nowUtc, row.operation_id);
        if (res.changes === 1) updated += 1;
      }
    }
    return updated;
  }

  reconcileInterruptedPreparations(opts?: { includeOtherHostInstancesOnSamePid?: boolean }): number {
    const db = this.ensureDb();
    if (!db) return 0;
    try {
      const count = this.reconcileInterruptedPreparationsInternal(db, opts);
      this.recordSuccess();
      return count;
    } catch {
      this.recordFailure();
      return 0;
    }
  }

  recordStarted(params: {
    operationId: string;
    requestId: string;
    turnToken?: string;
    startedAtUtc: string;
  }): boolean {
    const db = this.ensureDb();
    if (!db) return false;
    try {
      const res = db
        .prepare(`
          INSERT OR IGNORE INTO prepare_original_runs (
            operation_id, request_id, turn_token, status, total_duration_ms,
            stage_timings_json, started_at_utc, owner_pid, host_instance_id
          ) VALUES (?, ?, ?, 'started', 0, '{}', ?, ?, ?)
        `)
        .run(
          params.operationId,
          telemetryCorrelationId(params.requestId),
          params.turnToken ? telemetryCorrelationId(params.turnToken) : null,
          params.startedAtUtc,
          this.ownerPid,
          this.hostInstanceId,
        );
      this.recordSuccess();
      return res.changes === 1;
    } catch {
      this.recordFailure();
      return false;
    }
  }

  recordFinished(params: {
    operationId: string;
    requestId: string;
    preparationId?: string | null;
    enhanceAttemptId?: string | null;
    turnToken?: string | null;
    providerKind?: string | null;
    provider?: string | null;
    modelId?: string | null;
    resolvedEngineId?: string | null;
    status: Exclude<PrepareOriginalStatus, "started">;
    errorCategory?: PrepareOriginalErrorCategory | null;
    timingsMs: PrepareOriginalStageTimingsMs;
    startedAtUtc: string;
    finishedAtUtc: string;
    cacheHit?: boolean;
  }): boolean {
    const db = this.ensureDb();
    if (!db) return false;
    try {
      const timings = sanitizeStageTimings(params.timingsMs);
      const safeErr = params.errorCategory ? SUMMARY_BY_CATEGORY[params.errorCategory] : null;
      const res = db
        .prepare(`
          INSERT INTO prepare_original_runs (
            operation_id, request_id, preparation_id, enhance_attempt_id, turn_token,
            provider_kind, provider, model_id, resolved_engine_id,
            status, error_category, safe_error_summary,
            total_duration_ms, stage_timings_json,
            started_at_utc, finished_at_utc, owner_pid, host_instance_id, cache_hit
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(operation_id) DO UPDATE SET
            preparation_id = COALESCE(prepare_original_runs.preparation_id, excluded.preparation_id),
            enhance_attempt_id = COALESCE(excluded.enhance_attempt_id, prepare_original_runs.enhance_attempt_id),
            provider_kind = COALESCE(excluded.provider_kind, prepare_original_runs.provider_kind),
            provider = COALESCE(excluded.provider, prepare_original_runs.provider),
            model_id = COALESCE(excluded.model_id, prepare_original_runs.model_id),
            resolved_engine_id = COALESCE(excluded.resolved_engine_id, prepare_original_runs.resolved_engine_id),
            status = excluded.status,
            error_category = excluded.error_category,
            safe_error_summary = excluded.safe_error_summary,
            total_duration_ms = excluded.total_duration_ms,
            stage_timings_json = excluded.stage_timings_json,
            finished_at_utc = excluded.finished_at_utc,
            cache_hit = excluded.cache_hit
          WHERE prepare_original_runs.status = 'started'
        `)
        .run(
          params.operationId,
          telemetryCorrelationId(params.requestId),
          params.preparationId ?? null,
          params.enhanceAttemptId ?? null,
          params.turnToken ? telemetryCorrelationId(params.turnToken) : null,
          telemetryAdapter(params.providerKind),
          telemetryProvider(params.provider),
          params.modelId ? telemetryCorrelationId(params.modelId) : null,
          params.resolvedEngineId ?? null,
          params.status,
          params.errorCategory ?? null,
          safeErr,
          timings.totalMs,
          JSON.stringify(timings),
          params.startedAtUtc,
          params.finishedAtUtc,
          this.ownerPid,
          this.hostInstanceId,
          params.cacheHit ? 1 : 0,
        );
      this.recordSuccess();
      return res.changes === 1;
    } catch {
      this.recordFailure();
      return false;
    }
  }

  /**
   * Idempotently links a succeeded `prepare-original` run to the newly created project.
   * Refuses to overwrite an existing linkage or misattribute to another project.
   */
  markLinkedToProject(
    operationId: string,
    preparationId: string,
    projectId: string,
    linkedAtUtc = new Date().toISOString(),
    cacheHit = false,
  ): boolean {
    const db = this.ensureDb();
    if (!db) return false;
    try {
      const res = db
        .prepare(`
          UPDATE prepare_original_runs
          SET linked_project_id = ?, linked_at_utc = COALESCE(linked_at_utc, ?),
              cache_hit = MAX(cache_hit, ?)
          WHERE operation_id = ?
            AND preparation_id = ?
            AND status = 'succeeded'
            AND (linked_project_id IS NULL OR (linked_project_id = ? AND cache_hit = 0 AND ? = 1))
        `)
        .run(projectId, linkedAtUtc, cacheHit ? 1 : 0, operationId, preparationId, projectId, cacheHit ? 1 : 0);
      this.recordSuccess();
      return res.changes === 1;
    } catch {
      this.recordFailure();
      return false;
    }
  }

  /**
   * Idempotently correlates the project's first execute turn (`firstTurnAttemptId`, independent
   * of `enhanceAttemptId`) onto its linked preparation record.
   */
  attachFirstTurnAttempt(operationId: string, projectId: string, firstTurnAttemptId: string): boolean {
    if (!projectId.trim() || !firstTurnAttemptId.trim()) return false;
    const db = this.ensureDb();
    if (!db) return false;
    try {
      const res = db
        .prepare(`
          UPDATE prepare_original_runs
          SET first_turn_attempt_id = ?
          WHERE operation_id = ? AND linked_project_id = ? AND first_turn_attempt_id IS NULL
        `)
        .run(firstTurnAttemptId, operationId, projectId);
      this.recordSuccess();
      return res.changes === 1;
    } catch {
      this.recordFailure();
      return false;
    }
  }

  getByOperationId(operationId: string): PrepareOriginalTelemetryRecord | null {
    const db = this.ensureDb();
    if (!db) return null;
    try {
      const row = db
        .prepare(`SELECT * FROM prepare_original_runs WHERE operation_id = ?`)
        .get(operationId) as Record<string, unknown> | undefined;
      this.recordSuccess();
      return row ? rowToRecord(row) : null;
    } catch {
      this.recordFailure();
      return null;
    }
  }

  getByPreparationId(preparationId: string): PrepareOriginalTelemetryRecord | null {
    const db = this.ensureDb();
    if (!db) return null;
    try {
      const row = db
        .prepare(`SELECT * FROM prepare_original_runs WHERE preparation_id = ?`)
        .get(preparationId) as Record<string, unknown> | undefined;
      this.recordSuccess();
      return row ? rowToRecord(row) : null;
    } catch {
      this.recordFailure();
      return null;
    }
  }

  listRecent(limit = 50): PrepareOriginalTelemetryRecord[] {
    const db = this.ensureDb();
    if (!db) return [];
    try {
      const rows = db
        .prepare(`SELECT * FROM prepare_original_runs ORDER BY started_at_utc DESC, rowid DESC LIMIT ?`)
        .all(Math.max(1, Math.min(500, limit))) as Record<string, unknown>[];
      this.recordSuccess();
      return rows.map(rowToRecord);
    } catch {
      this.recordFailure();
      return [];
    }
  }

  getHealth(): { consecutiveFailures: number; backedOff: boolean } {
    return {
      consecutiveFailures: this.consecutiveFailures,
      backedOff: this.isBackedOff(),
    };
  }

  close(): void {
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close failure
      }
      this.db = null;
    }
  }
}

export function buildLedgerPrepareOriginalLink(params: {
  preparationId: string;
  projectId: string;
  requestId: string;
  operationId: string;
  providerKind?: string | null;
  provider?: string | null;
  modelId?: string | null;
  status: PrepareOriginalStatus;
  errorCategory?: PrepareOriginalErrorCategory | null;
  timingsMs: PrepareOriginalStageTimingsMs;
  startedAtUtc: string;
  finishedAtUtc?: string | null;
  linkedAtUtc?: string;
}): ProjectPrepareOriginalTelemetryLink {
  const sanitized = sanitizeStageTimings(params.timingsMs);
  const stageTimings: Record<string, number> = {};
  for (const [key, val] of Object.entries(sanitized)) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      stageTimings[key] = val;
    }
  }
  return {
    preparationId: params.preparationId,
    projectId: params.projectId,
    requestId: telemetryCorrelationId(params.requestId),
    operationId: params.operationId,
    ...(telemetryAdapter(params.providerKind) ? { providerKind: params.providerKind! } : {}),
    ...(telemetryProvider(params.provider) ? { provider: params.provider! } : {}),
    ...(params.modelId ? { modelId: telemetryCorrelationId(params.modelId) } : {}),
    status: params.status,
    ...(params.errorCategory ? { errorCategory: params.errorCategory } : {}),
    totalDurationMs: sanitized.totalMs,
    stageTimings,
    startedAtUtc: params.startedAtUtc,
    ...(params.finishedAtUtc ? { finishedAtUtc: params.finishedAtUtc } : {}),
    linkedAtUtc: params.linkedAtUtc ?? new Date().toISOString(),
  };
}
