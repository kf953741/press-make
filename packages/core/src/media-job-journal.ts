import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  MediaJobKindSchema,
  MediaJobRecordSchema,
  MediaJobStatusSchema,
  isValidSha256Hex,
  Model3dResumeSettingsSchema,
  scrubMediaProviderText,
  type MediaJobKind,
  type MediaJobRecord,
  type MediaJobStatus,
  type Model3dResumeSettings,
} from "@pressmake/protocol";
import { isProcessAlive } from "./lock.js";
import { assertLocalNonNetworkRoot, assertNoSymlinkPathSync } from "./sandbox.js";

const FORBIDDEN_JSON_KEY_RE =
  /^(?:api[_-]?key|secret|access[_-]?token|token|authorization|bearer|download[_-]?url|signed[_-]?url|presigned[_-]?url|model[_-]?urls?|pbr[_-]?model|base[_-]?model|file[_-]?url)$/i;
export class MediaJobFingerprintMismatchError extends Error {
  readonly code = "MEDIA_JOB_FINGERPRINT_MISMATCH" as const;
  constructor(readonly idempotencyKey: string, message?: string) {
    super(
      message ??
        `Media job idempotency key "${idempotencyKey}" was reused with a different request fingerprint`,
    );
    this.name = "MediaJobFingerprintMismatchError";
  }
}

export class MediaJobConflictError extends Error {
  readonly code = "MEDIA_JOB_CONFLICT" as const;
  constructor(message: string) {
    super(message);
    this.name = "MediaJobConflictError";
  }
}

export type MediaJobClaimAction =
  | "submit"
  | "reuse_completed"
  | "poll_remote"
  | "in_progress"
  | "failed_terminal";

export interface MediaJobClaimInput {
  projectId: string;
  kind: MediaJobKind;
  providerId: string;
  providerAccountId?: string;
  model: string;
  idempotencyKey: string;
  requestFingerprint: string;
  ownerPid?: number;
  operationScoped?: boolean;
  model3dResume?: Model3dResumeSettings;
  legacyRequestFingerprint?: string;
}

export interface MediaJobClaimResult {
  action: MediaJobClaimAction;
  job: MediaJobRecord;
}

export interface MediaJobKeyLookup {
  projectId: string;
  kind: MediaJobKind;
  providerAccountId?: string;
  idempotencyKey: string;
}

export interface MediaJobListFilter {
  projectId?: string;
  kind?: MediaJobKind;
  providerId?: string;
  status?: MediaJobStatus;
  limit?: number;
}

export interface MediaJobJournalOptions {
  /** Override OS process liveness probe (defaults to process.kill(pid, 0)). */
  isPidAlive?: (pid: number) => boolean;
}

export interface RecordRemoteSubmittedInput {
  providerJobId: string;
  expectedVersion?: number;
}

export interface RecordCompletedInput {
  localPath?: string;
  contentHash: string;
  mediaType: string;
  costUsd?: number;
  providerJobId?: string;
  resultJson?: string;
  expectedVersion?: number;
}

export interface RecordUnknownOutcomeInput {
  errorMessage: string;
  providerJobId?: string;
  expectedVersion?: number;
}

export interface RecordFailedInput {
  errorMessage: string;
  confirmedNotExecuted: boolean;
  providerJobId?: string;
  expectedVersion?: number;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    return scrubMediaProviderText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_JSON_KEY_RE.test(key)) continue;
      out[scrubMediaProviderText(key)] = sanitizeJsonValue(child);
    }
    return out;
  }
  return value;
}

function sanitizeResultJson(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(sanitizeJsonValue(parsed));
  } catch {
    return scrubMediaProviderText(raw);
  }
}

function requireNonEmpty(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`MediaJobJournal: ${fieldName} must be a non-empty string`);
  }
  return trimmed;
}

function assertSafeProviderJobId(providerJobId: string): string {
  const trimmed = requireNonEmpty(providerJobId, "providerJobId");
  if (!/^(?:(?:preview|refine|image):)?[A-Za-z0-9_-]{1,200}$/.test(trimmed) || scrubMediaProviderText(trimmed) !== trimmed) {
    throw new Error("MediaJobJournal: providerJobId must not contain URLs or credentials");
  }
  return trimmed;
}

function assertSafeLocalPath(localPath: string): string {
  const trimmed = requireNonEmpty(localPath, "localPath");
  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error("MediaJobJournal: localPath must be a local path, never a download URL");
  }
  return trimmed;
}

function normalizeOwnerPid(ownerPid: number | undefined): number {
  const pid = ownerPid ?? process.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`MediaJobJournal: ownerPid must be a positive integer (got ${String(pid)})`);
  }
  return pid;
}

function mapJobRow(row: Record<string, unknown>): MediaJobRecord {
  return MediaJobRecordSchema.parse({
    jobId: String(row.job_id),
    projectId: String(row.project_id),
    kind: String(row.kind),
    providerId: String(row.provider_id),
    providerAccountId: String(row.provider_account_id),
    model: String(row.model),
    idempotencyKey: String(row.idempotency_key),
    requestFingerprint: String(row.request_fingerprint),
    status: String(row.status),
    providerJobId: row.provider_job_id === null || row.provider_job_id === undefined ? null : String(row.provider_job_id),
    previewProviderJobId: row.preview_provider_job_id ?? null,
    refineProviderJobId: row.refine_provider_job_id ?? null,
    model3dResume: typeof row.model3d_resume === "string" ? JSON.parse(row.model3d_resume) : null,
    localPath: row.local_path === null || row.local_path === undefined ? null : String(row.local_path),
    contentHash: row.content_hash === null || row.content_hash === undefined ? null : String(row.content_hash),
    mediaType: row.media_type === null || row.media_type === undefined ? null : String(row.media_type),
    costUsd: Number(row.cost_usd ?? 0),
    confirmedNotExecuted: Number(row.confirmed_not_executed ?? 0) !== 0,
    errorMessage: row.error_message === null || row.error_message === undefined ? null : scrubMediaProviderText(String(row.error_message)),
    resultJson: row.result_json === null || row.result_json === undefined ? null : String(row.result_json),
    ownerPid: row.owner_pid === null || row.owner_pid === undefined ? null : Number(row.owner_pid),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

/**
 * Durable SQLite WAL journal for paid/asynchronous media generation jobs
 * (3D models, audio, SFX, music, images). Guarantees crash-safe idempotency
 * and prevents accidental double-charging across restarts.
 */
export class MediaJobJournal {
  private readonly db: DatabaseSync;
  private readonly isPidAlive: (pid: number) => boolean;
  private closed = false;
  readonly dbPath: string;

  constructor(dbPath: string, opts?: MediaJobJournalOptions) {
    if (dbPath !== ":memory:") {
      assertLocalNonNetworkRoot(dbPath);
      dbPath = path.resolve(dbPath);
      const dbDir = path.dirname(dbPath);
      assertNoSymlinkPathSync(dbDir, { leaf: "directory", allowMissing: true });
      mkdirSync(dbDir, { recursive: true });
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        assertNoSymlinkPathSync(dbPath + suffix, { leaf: "file", allowMissing: true });
      }
    }
    this.dbPath = dbPath;
    this.isPidAlive = opts?.isPidAlive ?? isProcessAlive;
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      const modeRow = this.db.prepare("PRAGMA journal_mode = WAL").get() as
        | { journal_mode?: unknown }
        | undefined;
      const mode = modeRow?.journal_mode;
      if (dbPath !== ":memory:" && mode !== "wal") {
        throw new Error(`SQLite media job journal requires WAL journal mode (got ${String(mode)}): ${dbPath}`);
      }
      this.db.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
      `);
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS media_jobs (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_account_id TEXT NOT NULL,
        model TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_job_id TEXT,
        local_path TEXT,
        content_hash TEXT,
        media_type TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        confirmed_not_executed INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        result_json TEXT,
        owner_pid INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, kind, provider_account_id, idempotency_key)
      );

      CREATE INDEX IF NOT EXISTS idx_media_jobs_project_status
        ON media_jobs(project_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_media_jobs_provider_job
        ON media_jobs(provider_id, provider_job_id);
      CREATE INDEX IF NOT EXISTS idx_media_jobs_operation
        ON media_jobs(project_id, kind, idempotency_key);
    `);
    this.runTransaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(media_jobs)").all();
      if (columns.some((column) => column.name === "model3d_resume")) return;
      this.db.exec(`
        ALTER TABLE media_jobs ADD COLUMN model3d_resume TEXT;
        ALTER TABLE media_jobs ADD COLUMN preview_provider_job_id TEXT;
        ALTER TABLE media_jobs ADD COLUMN refine_provider_job_id TEXT;
        UPDATE media_jobs SET refine_provider_job_id = provider_job_id
          WHERE provider_job_id LIKE 'refine:%';
        UPDATE media_jobs SET preview_provider_job_id = provider_job_id
          WHERE provider_job_id LIKE 'preview:%';
        UPDATE media_jobs SET status = 'unknown_outcome', provider_job_id = NULL,
          owner_pid = NULL, confirmed_not_executed = 0, version = version + 1,
          error_message = 'Legacy Meshy preview requires reconciliation before refine'
          WHERE preview_provider_job_id IS NOT NULL AND status IN ('submitted', 'unknown_outcome');
        UPDATE media_jobs SET status = 'unknown_outcome', confirmed_not_executed = 0, version = version + 1
          WHERE kind = 'model3d' AND status = 'failed' AND confirmed_not_executed = 1
            AND error_message LIKE 'Tripo%HTTP %'
            AND error_message NOT GLOB '*HTTP 40[013][),]*'
            AND error_message NOT GLOB '*HTTP 422[),]*';
      `);
    });
  }

  private runTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  getJob(jobId: string): MediaJobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM media_jobs WHERE job_id = ?`)
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  getJobByKey(key: MediaJobKeyLookup): MediaJobRecord | null {
    const projectId = requireNonEmpty(key.projectId, "projectId");
    const kind = MediaJobKindSchema.parse(key.kind);
    const providerAccountId = (key.providerAccountId ?? "default").trim() || "default";
    const idempotencyKey = requireNonEmpty(key.idempotencyKey, "idempotencyKey");
    const row = this.db
      .prepare(
        `SELECT * FROM media_jobs
         WHERE project_id = ? AND kind = ? AND provider_account_id = ? AND idempotency_key = ?`,
      )
      .get(projectId, kind, providerAccountId, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  getJobByOperationId(projectId: string, kind: MediaJobKind, operationId: string): MediaJobRecord | null {
    const rows = this.db.prepare(`
      SELECT * FROM media_jobs WHERE project_id = ? AND kind = ? AND idempotency_key = ? LIMIT 2
    `).all(projectId, kind, operationId);
    if (rows.length > 1) {
      throw new MediaJobConflictError("Media operation ID matches more than one legacy provider account");
    }
    return rows[0] ? mapJobRow(rows[0]) : null;
  }

  listJobs(filter?: MediaJobListFilter): MediaJobRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter?.projectId !== undefined) {
      clauses.push("project_id = ?");
      args.push(filter.projectId);
    }
    if (filter?.kind !== undefined) {
      clauses.push("kind = ?");
      args.push(MediaJobKindSchema.parse(filter.kind));
    }
    if (filter?.providerId !== undefined) {
      clauses.push("provider_id = ?");
      args.push(filter.providerId);
    }
    if (filter?.status !== undefined) {
      clauses.push("status = ?");
      args.push(MediaJobStatusSchema.parse(filter.status));
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let limitClause = "";
    if (filter?.limit !== undefined) {
      const limit = Math.max(0, Math.floor(filter.limit));
      limitClause = " LIMIT ?";
      args.push(limit);
    }

    const rows = this.db
      .prepare(`SELECT * FROM media_jobs ${where} ORDER BY updated_at DESC, rowid DESC${limitClause}`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapJobRow);
  }

  claimSubmission(input: MediaJobClaimInput): MediaJobClaimResult {
    const projectId = requireNonEmpty(input.projectId, "projectId");
    const kind = MediaJobKindSchema.parse(input.kind);
    const providerId = scrubMediaProviderText(requireNonEmpty(input.providerId, "providerId"));
    const providerAccountId = (input.providerAccountId ?? "default").trim() || "default";
    const model = scrubMediaProviderText(requireNonEmpty(input.model, "model"));
    const idempotencyKey = requireNonEmpty(input.idempotencyKey, "idempotencyKey");
    const requestFingerprint = input.requestFingerprint.trim();
    if (!isValidSha256Hex(requestFingerprint)) {
      throw new Error("MediaJobJournal: requestFingerprint must be a 64-char lowercase SHA-256 hex digest");
    }
    const ownerPid = normalizeOwnerPid(input.ownerPid);
    const model3dResume = input.model3dResume ? Model3dResumeSettingsSchema.parse(input.model3dResume) : null;

    return this.runTransaction(() => {
      const existing = input.operationScoped
        ? this.getJobByOperationId(projectId, kind, idempotencyKey)
        : this.getJobByKey({ projectId, kind, providerAccountId, idempotencyKey });
      const now = new Date().toISOString();

      if (!existing) {
        const created = MediaJobRecordSchema.parse({
          jobId: randomUUID(),
          projectId,
          kind,
          providerId,
          providerAccountId,
          model,
          idempotencyKey,
          requestFingerprint,
          status: "claimed",
          providerJobId: null,
          previewProviderJobId: null,
          refineProviderJobId: null,
          model3dResume,
          localPath: null,
          contentHash: null,
          mediaType: null,
          costUsd: 0,
          confirmedNotExecuted: false,
          errorMessage: null,
          resultJson: null,
          ownerPid,
          version: 1,
          createdAt: now,
          updatedAt: now,
        });
        this.db
          .prepare(
            `INSERT INTO media_jobs (
              job_id, project_id, kind, provider_id, provider_account_id, model,
              idempotency_key, request_fingerprint, status, provider_job_id,
              local_path, content_hash, media_type, cost_usd, confirmed_not_executed,
              error_message, result_json, owner_pid, version, created_at, updated_at, model3d_resume
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, ?, ?, ?, ?, ?)`,
          )
          .run(
            created.jobId,
            created.projectId,
            created.kind,
            created.providerId,
            created.providerAccountId,
            created.model,
            created.idempotencyKey,
            created.requestFingerprint,
            created.status,
            created.ownerPid,
            created.version,
            created.createdAt,
            created.updatedAt,
            model3dResume ? JSON.stringify(model3dResume) : null,
          );
        return { action: "submit", job: created };
      }

      const compatibleLegacyRow = !existing.model3dResume && existing.requestFingerprint === input.legacyRequestFingerprint;
      if ((!compatibleLegacyRow && existing.requestFingerprint !== requestFingerprint) || existing.providerAccountId !== providerAccountId) {
        throw new MediaJobFingerprintMismatchError(idempotencyKey);
      }

      return this.resolveExistingClaim(existing, now, ownerPid, model3dResume, requestFingerprint);
    });
  }

  /** Observe/recover an operation without ever reclaiming a failed submission. */
  resumeJob(jobId: string): MediaJobClaimResult {
    return this.runTransaction(() => this.resolveExistingClaim(
      this.requireExistingJob(jobId),
      new Date().toISOString(),
    ));
  }

  private resolveExistingClaim(
    existing: MediaJobRecord, now: string, ownerPid?: number,
    model3dResume?: Model3dResumeSettings | null, requestFingerprint = existing.requestFingerprint,
  ): MediaJobClaimResult {
    if (existing.status === "completed") {
      return { action: "reuse_completed", job: existing };
    }

    if (existing.status === "submitted") {
      return { action: "poll_remote", job: existing };
    }

    if (existing.status === "unknown_outcome") {
      if (existing.providerJobId) {
        return { action: "poll_remote", job: existing };
      }
      return { action: "failed_terminal", job: existing };
    }

    if (existing.status === "claimed") {
      if (existing.ownerPid !== null && this.isPidAlive(existing.ownerPid)) {
        return { action: "in_progress", job: existing };
      }
      const nextVersion = existing.version + 1;
      const errorMessage = existing.model3dResume?.rigAttemptStarted
        ? "Previous owner exited during cloud rigging; the base GLB can be recovered"
        : "Previous owner process exited before recording provider job ID";
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'unknown_outcome',
               error_message = ?,
               owner_pid = NULL,
               confirmed_not_executed = 0,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'claimed'`,
        )
        .run(errorMessage, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        const latest = this.getJob(existing.jobId) ?? existing;
        return { action: "in_progress", job: latest };
      }
      const updated = MediaJobRecordSchema.parse({
        ...existing,
        status: "unknown_outcome",
        errorMessage,
        ownerPid: null,
        confirmedNotExecuted: false,
        version: nextVersion,
        updatedAt: now,
      });
      return { action: updated.providerJobId && updated.model3dResume?.rigAttemptStarted ? "poll_remote" : "failed_terminal", job: updated };
    }

    // status === "failed"
    if (ownerPid !== undefined && existing.confirmedNotExecuted === true) {
      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'claimed',
               owner_pid = ?,
               confirmed_not_executed = 0,
               error_message = NULL,
               provider_job_id = NULL,
               model3d_resume = ?,
               request_fingerprint = ?,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'failed' AND confirmed_not_executed = 1`,
        )
        .run(ownerPid, model3dResume ? JSON.stringify(model3dResume) : null, requestFingerprint, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        const latest = this.getJob(existing.jobId) ?? existing;
        return { action: "in_progress", job: latest };
      }
      const reclaimed = MediaJobRecordSchema.parse({
        ...existing,
        status: "claimed",
        ownerPid,
        providerJobId: null,
        model3dResume: model3dResume ?? null,
        requestFingerprint,
        confirmedNotExecuted: false,
        errorMessage: null,
        version: nextVersion,
        updatedAt: now,
      });
      return { action: "submit", job: reclaimed };
    }

    return { action: "failed_terminal", job: existing };
  }

  /** Claim the paid transition before making the refine POST. A crash leaves only the preview ID. */
  claimMeshyRefine(
    jobId: string,
    params: { previewProviderJobId: string; expectedVersion: number; ownerPid?: number },
  ): { claimed: boolean; job: MediaJobRecord } {
    const previewId = assertSafeProviderJobId(params.previewProviderJobId);
    const ownerPid = normalizeOwnerPid(params.ownerPid);
    return this.runTransaction(() => {
      const job = this.requireExistingJob(jobId);
      if (job.version !== params.expectedVersion || !previewId.startsWith("preview:") ||
        job.providerJobId !== previewId || job.refineProviderJobId ||
        (job.status !== "submitted" && job.status !== "unknown_outcome")) {
        return { claimed: false, job };
      }
      this.db.prepare(`
        UPDATE media_jobs SET status = 'claimed', provider_job_id = NULL,
          preview_provider_job_id = ?, owner_pid = ?, confirmed_not_executed = 0,
          error_message = NULL, version = version + 1, updated_at = ?
        WHERE job_id = ? AND version = ?
      `).run(previewId, ownerPid, new Date().toISOString(), jobId, job.version);
      return { claimed: true, job: this.requireExistingJob(jobId) };
    });
  }

  /** Claim the paid rigging workflow once while retaining the completed generation task for recovery. */
  claimModel3dRig(jobId: string, expectedVersion: number, ownerPid?: number): { claimed: boolean; job: MediaJobRecord } {
    return this.runTransaction(() => {
      const job = this.requireExistingJob(jobId);
      const settings = job.model3dResume;
      if (job.version !== expectedVersion || !settings?.rig || settings.rigAttemptStarted ||
        !job.providerJobId || (job.status !== "submitted" && job.status !== "unknown_outcome")) {
        return { claimed: false, job };
      }
      this.db.prepare(`
        UPDATE media_jobs SET status = 'claimed', owner_pid = ?, model3d_resume = ?,
          error_message = NULL, version = version + 1, updated_at = ?
        WHERE job_id = ? AND version = ?
      `).run(normalizeOwnerPid(ownerPid), JSON.stringify({ ...settings, rigAttemptStarted: true }),
        new Date().toISOString(), jobId, job.version);
      return { claimed: true, job: this.requireExistingJob(jobId) };
    });
  }

  recordRemoteSubmitted(jobId: string, params: RecordRemoteSubmittedInput): MediaJobRecord {
    const providerJobId = assertSafeProviderJobId(params.providerJobId);
    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (existing.status === "completed") {
        throw new MediaJobConflictError(
          `Cannot transition completed media job "${jobId}" back to submitted`,
        );
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const previewProviderJobId = providerJobId.startsWith("preview:") ? providerJobId : existing.previewProviderJobId ?? null;
      const refineProviderJobId = providerJobId.startsWith("refine:") ? providerJobId : existing.refineProviderJobId ?? null;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'submitted',
               provider_job_id = ?,
               preview_provider_job_id = ?,
               refine_provider_job_id = ?,
               error_message = NULL,
               confirmed_not_executed = 0,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(providerJobId, previewProviderJobId, refineProviderJobId, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "submitted",
        providerJobId,
        previewProviderJobId,
        refineProviderJobId,
        errorMessage: null,
        confirmedNotExecuted: false,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  recordCompleted(jobId: string, params: RecordCompletedInput): MediaJobRecord {
    const contentHash = params.contentHash.trim();
    if (!isValidSha256Hex(contentHash)) {
      throw new Error("MediaJobJournal: contentHash must be a 64-char lowercase SHA-256 hex digest");
    }
    const mediaType = requireNonEmpty(params.mediaType, "mediaType");
    const localPath =
      params.localPath !== undefined ? assertSafeLocalPath(params.localPath) : undefined;
    const providerJobId =
      params.providerJobId !== undefined
        ? assertSafeProviderJobId(params.providerJobId)
        : undefined;
    const resultJson =
      params.resultJson !== undefined ? sanitizeResultJson(params.resultJson) : undefined;
    if (
      params.costUsd !== undefined &&
      (!Number.isFinite(params.costUsd) || params.costUsd < 0)
    ) {
      throw new Error("MediaJobJournal: costUsd must be a finite non-negative number");
    }

    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const nextLocalPath = localPath ?? existing.localPath;
      const nextProviderJobId = providerJobId ?? existing.providerJobId;
      const nextCostUsd = params.costUsd ?? existing.costUsd;
      const nextResultJson = resultJson ?? existing.resultJson;

      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'completed',
               local_path = ?,
               content_hash = ?,
               media_type = ?,
               cost_usd = ?,
               provider_job_id = ?,
               result_json = ?,
               confirmed_not_executed = 0,
               error_message = NULL,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(
          nextLocalPath,
          contentHash,
          mediaType,
          nextCostUsd,
          nextProviderJobId,
          nextResultJson,
          nextVersion,
          now,
          existing.jobId,
          existing.version,
        );
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "completed",
        localPath: nextLocalPath,
        contentHash,
        mediaType,
        costUsd: nextCostUsd,
        providerJobId: nextProviderJobId,
        resultJson: nextResultJson,
        confirmedNotExecuted: false,
        errorMessage: null,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  recordUnknownOutcome(jobId: string, params: RecordUnknownOutcomeInput): MediaJobRecord {
    const safeError = scrubMediaProviderText(requireNonEmpty(params.errorMessage, "errorMessage"));
    const providerJobId =
      params.providerJobId !== undefined
        ? assertSafeProviderJobId(params.providerJobId)
        : undefined;

    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (existing.status === "completed") {
        throw new MediaJobConflictError(
          `Cannot transition completed media job "${jobId}" to unknown_outcome`,
        );
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const nextProviderJobId = providerJobId ?? existing.providerJobId;

      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'unknown_outcome',
               error_message = ?,
               provider_job_id = ?,
               confirmed_not_executed = 0,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(safeError, nextProviderJobId, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "unknown_outcome",
        errorMessage: safeError,
        providerJobId: nextProviderJobId,
        confirmedNotExecuted: false,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  recordFailed(jobId: string, params: RecordFailedInput): MediaJobRecord {
    const safeError = scrubMediaProviderText(requireNonEmpty(params.errorMessage, "errorMessage"));
    const confirmedNotExecuted = Boolean(params.confirmedNotExecuted);
    const providerJobId =
      params.providerJobId !== undefined
        ? assertSafeProviderJobId(params.providerJobId)
        : undefined;

    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (existing.status === "completed") {
        throw new MediaJobConflictError(
          `Cannot transition completed media job "${jobId}" to failed`,
        );
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const nextProviderJobId = providerJobId ?? existing.providerJobId;

      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'failed',
               error_message = ?,
               confirmed_not_executed = ?,
               provider_job_id = ?,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(
          safeError,
          confirmedNotExecuted ? 1 : 0,
          nextProviderJobId,
          nextVersion,
          now,
          existing.jobId,
          existing.version,
        );
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "failed",
        errorMessage: safeError,
        confirmedNotExecuted,
        providerJobId: nextProviderJobId,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  private requireExistingJob(jobId: string, expectedVersion?: number): MediaJobRecord {
    const existing = this.getJob(jobId);
    if (!existing) {
      throw new MediaJobConflictError(`Media job not found: ${jobId}`);
    }
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      throw new MediaJobConflictError(
        `Media job "${jobId}" version conflict: expected ${expectedVersion}, actual ${existing.version}`,
      );
    }
    return existing;
  }
}
