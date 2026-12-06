/**
 * Cross-platform zero-external-dependency Cloudflare Workers test harness for Vitest (macOS/Windows/Linux).
 * - D1Database shim backed by Node 22 built-in `node:sqlite` (`DatabaseSync` in `:memory:`)
 * - In-memory R2Bucket with SHA-256 verification, conditional `onlyIf`, and prefix pagination
 * - In-memory Cloudflare Edge Cache (`CfCache`) with hit/miss/delete tracking
 * - Controllable clock + Mock Turnstile / Resend / GitHub OAuth adapters
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type {
  CfCache,
  D1Database,
  D1ExecResult,
  D1PreparedStatement,
  D1Result,
  ExecutionContext,
  R2Bucket,
  R2HTTPMetadata,
  R2ListOptions,
  R2Object,
  R2ObjectBody,
  R2Objects,
  R2PutOptions,
  ScheduledEvent,
} from "../cf-types.js";
import { sha256Hex } from "../auth/pkce.js";
import type {
  CloudEmailSendInput,
  CloudGitHubProfile,
  CloudRuntimeDeps,
  CloudTurnstileVerifyInput,
  CloudWorkerEnv,
} from "../env.js";
import { createCloudWorker } from "../index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(THIS_DIR, "../../migrations");

export const CLOUD_REGISTERED_MIGRATIONS = [
  "0001_init.sql",
  "0002_security_boundaries.sql",
  "0003_community_engagement.sql",
  "0004_stable_projects_and_remix.sql",
] as const;

function toSqlValue(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    ArrayBuffer.isView(value)
  ) {
    return value as SQLInputValue;
  }
  return String(value);
}

function cloneRow<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

class SqliteD1Statement implements D1PreparedStatement {
  public readonly sql: string;
  public readonly boundValues: SQLInputValue[];
  private readonly db: DatabaseSync;

  public constructor(db: DatabaseSync, sql: string, boundValues: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.boundValues = boundValues;
  }

  public bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1Statement(this.db, this.sql, values.map(toSqlValue));
  }

  public async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.boundValues) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T | undefined) ?? null;
    }
    return cloneRow<T>(row);
  }

  public async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.write<T>();
  }

  public write<T>(): D1Result<T> {
    const stmt = this.db.prepare(this.sql);
    const totals = this.db.prepare("SELECT total_changes() AS count");
    const before = Number(totals.get()?.count);
    const info = stmt.run(...this.boundValues);
    const changes = Number(totals.get()?.count) - before;
    return {
      results: [],
      success: true,
      meta: {
        changed_db: changes > 0,
        changes,
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }

  public async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.readAll<T>();
  }

  public readAll<T>(): D1Result<T> {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.boundValues) as Record<string, unknown>[];
    return {
      results: rows.map((r) => cloneRow<T>(r)),
      success: true,
      meta: {
        rows_read: rows.length,
      },
    };
  }
}

export class SqliteD1Database implements D1Database {
  public readonly sqlite: DatabaseSync;
  public readonly appliedMigrations: readonly string[];

  public constructor(throughMigration?: string) {
    this.sqlite = new DatabaseSync(":memory:");
    const migrationFiles = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    for (const required of CLOUD_REGISTERED_MIGRATIONS) {
      if (!migrationFiles.includes(required)) {
        throw new Error(`Missing required D1 migration file: ${required}`);
      }
    }
    this.appliedMigrations = migrationFiles.filter((name) => throughMigration === undefined || name <= throughMigration);
    for (const name of this.appliedMigrations) {
      this.sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, name), "utf8"));
    }
  }

  public prepare(query: string): D1PreparedStatement {
    return new SqliteD1Statement(this.sqlite, query);
  }

  public async batch<T = Record<string, unknown>>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const stmt of statements) {
        const s = stmt as SqliteD1Statement;
        const trimmed = s.sql.trimStart().toUpperCase();
        results.push(trimmed.startsWith("SELECT") ? s.readAll<T>() : s.write<T>());
      }
      this.sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
  }

  public async exec(query: string): Promise<D1ExecResult> {
    const start = Date.now();
    this.sqlite.exec(query);
    return { count: 1, duration: Date.now() - start };
  }

  public close(): void {
    this.sqlite.close();
  }
}

interface StoredR2Entry {
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly version: string;
  readonly uploaded: Date;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
}

async function normalizePutValue(
  value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
): Promise<Uint8Array> {
  if (value === null) return new Uint8Array(0);
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export class InMemoryR2Bucket implements R2Bucket {
  public readonly objects = new Map<string, StoredR2Entry>();
  public getCalls = 0;
  public putCalls = 0;
  public deleteCalls = 0;

  private toR2Object(entry: StoredR2Entry): R2Object {
    return {
      key: entry.key,
      version: entry.version,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: entry.uploaded,
      ...(entry.httpMetadata ? { httpMetadata: { ...entry.httpMetadata } } : {}),
      ...(entry.customMetadata ? { customMetadata: { ...entry.customMetadata } } : {}),
    };
  }

  public async head(key: string): Promise<R2Object | null> {
    const entry = this.objects.get(key);
    return entry ? this.toR2Object(entry) : null;
  }

  public async get(key: string): Promise<R2ObjectBody | null> {
    this.getCalls += 1;
    const entry = this.objects.get(key);
    if (!entry) return null;
    const copy = new Uint8Array(entry.bytes);
    let used = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(copy);
        controller.close();
      },
    });
    return {
      ...this.toR2Object(entry),
      body: stream,
      get bodyUsed() {
        return used;
      },
      async arrayBuffer() {
        used = true;
        return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
      },
      async text() {
        used = true;
        return new TextDecoder().decode(copy);
      },
      async json<T = unknown>() {
        used = true;
        return JSON.parse(new TextDecoder().decode(copy)) as T;
      },
    };
  }

  public async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
    this.putCalls += 1;
    const condition = options?.onlyIf;
    const existing = this.objects.get(key);
    const createOnly = condition instanceof Headers
      ? condition.get("if-none-match") === "*"
      : condition?.etagDoesNotMatch === "*";
    if (createOnly && existing) {
      return null;
    }
    if (condition && !(condition instanceof Headers) && condition.etagMatches && existing?.etag !== condition.etagMatches) {
      return null;
    }

    const bytes = await normalizePutValue(value);
    const digestHex = await sha256Hex(bytes);
    if (createOnly && this.objects.has(key)) return null;
    if (typeof options?.sha256 === "string" && options.sha256.toLowerCase() !== digestHex) {
      throw new Error(`R2 SHA-256 mismatch for key ${key}`);
    }

    const entry: StoredR2Entry = {
      key,
      bytes,
      etag: digestHex.slice(0, 32),
      version: `v_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      uploaded: new Date(),
      ...(options?.httpMetadata ? { httpMetadata: { ...options.httpMetadata } } : {}),
      ...(options?.customMetadata ? { customMetadata: { ...options.customMetadata } } : {}),
    };
    this.objects.set(key, entry);
    return this.toR2Object(entry);
  }

  public async delete(keys: string | string[]): Promise<void> {
    this.deleteCalls += 1;
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      this.objects.delete(key);
    }
  }

  public async list(options?: R2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 1000;
    const allKeys = Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .sort();
    const startIdx = options?.cursor ? Number(options.cursor) : 0;
    const slice = allKeys.slice(startIdx, startIdx + limit);
    const truncated = startIdx + limit < allKeys.length;
    return {
      objects: slice.map((k) => this.toR2Object(this.objects.get(k)!)),
      truncated,
      ...(truncated ? { cursor: String(startIdx + limit) } : {}),
      delimitedPrefixes: [],
    };
  }
}

interface CachedEntry {
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: Uint8Array;
}

export class InMemoryCfCache implements CfCache {
  public readonly store = new Map<string, CachedEntry>();
  public hits = 0;
  public misses = 0;
  public deletes = 0;

  private normalizeKey(request: Request | string): string {
    return typeof request === "string" ? request : request.url;
  }

  public async match(request: Request | string): Promise<Response | undefined> {
    const key = this.normalizeKey(request);
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return new Response(new Uint8Array(entry.body), {
      status: entry.status,
      headers: entry.headers,
    });
  }

  public async put(request: Request | string, response: Response): Promise<void> {
    const key = this.normalizeKey(request);
    const body = new Uint8Array(await response.clone().arrayBuffer());
    const headers: [string, string][] = [];
    response.headers.forEach((v, k) => headers.push([k, v]));
    this.store.set(key, {
      status: response.status,
      headers,
      body,
    });
  }

  public async delete(request: Request | string): Promise<boolean> {
    this.deletes += 1;
    return this.store.delete(this.normalizeKey(request));
  }
}

export interface SentTestEmail extends CloudEmailSendInput {
  readonly extractedOtp?: string;
}

export interface TestCloudHarnessOptions {
  readonly throughMigration?: string;
  readonly envOverrides?: Partial<CloudWorkerEnv>;
  readonly initialTimeIso?: string;
  readonly validTurnstileTokens?: readonly string[];
  readonly githubProfilesByCode?: Readonly<Record<string, CloudGitHubProfile>>;
  readonly failEmailDelivery?: boolean;
}

export interface TestCloudHarness {
  readonly db: SqliteD1Database;
  readonly bucket: InMemoryR2Bucket;
  readonly cache: InMemoryCfCache;
  readonly env: CloudWorkerEnv;
  readonly sentEmails: SentTestEmail[];
  readonly githubProfiles: Map<string, CloudGitHubProfile>;
  readonly validTurnstileTokens: Set<string>;
  readonly clock: {
    now(): Date;
    advanceSeconds(seconds: number): void;
    set(date: Date): void;
  };
  fetch(url: string, init?: RequestInit): Promise<Response>;
  runScheduled(): Promise<void>;
  close(): void;
}

export function createTestCloudHarness(options: TestCloudHarnessOptions = {}): TestCloudHarness {
  const db = new SqliteD1Database(options.throughMigration);
  const bucket = new InMemoryR2Bucket();
  const cache = new InMemoryCfCache();
  const sentEmails: SentTestEmail[] = [];
  const validTurnstileTokens = new Set<string>(
    options.validTurnstileTokens ?? ["valid-turnstile-token"],
  );
  const githubProfiles = new Map<string, CloudGitHubProfile>(
    Object.entries(
      options.githubProfilesByCode ?? {
        "gh-code-alice": {
          id: "10001",
          login: "alice-dev",
          name: "Alice Creator",
          avatarUrl: "https://avatars.githubusercontent.com/u/10001",
          email: "alice@example.com",
        },
        "gh-code-bob": {
          id: "10002",
          login: "bob-maker",
          name: "Bob Maker",
          email: "bob@example.com",
        },
      },
    ),
  );

  let currentMs = Date.parse(options.initialTimeIso ?? "2026-06-01T12:00:00.000Z");

  const env: CloudWorkerEnv = {
    DB: db,
    GAMES_BUCKET: bucket,
    PORTAL_ORIGIN: "https://play.bigsmart.cc",
    SANDBOX_HOST_PATTERN: "g-{releaseId}.bigsmart.cc",
    ALLOW_LOCALHOST_HTTP: "false",
    GITHUB_CLIENT_ID: "test-gh-client-id",
    GITHUB_CLIENT_SECRET: "test-gh-client-secret",
    RESEND_API_KEY: "test-resend-key",
    EMAIL_FROM: "PressMake Cloud <noreply@bigsmart.cc>",
    TURNSTILE_SITE_KEY: "test-turnstile-site-key",
    TURNSTILE_SECRET_KEY: "test-turnstile-secret-key",
    ADMIN_TOKEN: "test-admin-super-secret-token-2026",
    SECRET_HASH_PEPPER: "test-pepper-material-2026",
    ...options.envOverrides,
  };

  const deps: Partial<CloudRuntimeDeps> = {
    cache,
    now: () => new Date(currentMs),
    verifyTurnstile: async (input: CloudTurnstileVerifyInput) => ({
      success: validTurnstileTokens.has(input.token),
    }),
    sendEmail: async (input: CloudEmailSendInput) => {
      if (options.failEmailDelivery) {
        throw new Error("Simulated email provider outage");
      }
      const otpMatch = /\b(\d{6})\b/.exec(input.text);
      sentEmails.push({
        ...input,
        ...(otpMatch?.[1] ? { extractedOtp: otpMatch[1] } : {}),
      });
    },
    exchangeGitHubCode: async ({ code }) => {
      const found = githubProfiles.get(code);
      if (!found) {
        throw new Error(`Unknown mock GitHub OAuth code: ${code}`);
      }
      return found;
    },
  };

  const worker = createCloudWorker(deps);

  const createExecCtx = (): { ctx: ExecutionContext; pending: Promise<unknown>[] } => {
    const pending: Promise<unknown>[] = [];
    return {
      pending,
      ctx: {
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
        passThroughOnException() {
          // noop
        },
      },
    };
  };

  return {
    db,
    bucket,
    cache,
    env,
    sentEmails,
    githubProfiles,
    validTurnstileTokens,
    clock: {
      now: () => new Date(currentMs),
      advanceSeconds(seconds: number) {
        currentMs += seconds * 1000;
      },
      set(date: Date) {
        currentMs = date.getTime();
      },
    },
    async fetch(url: string, init?: RequestInit): Promise<Response> {
      const { ctx, pending } = createExecCtx();
      const request = new Request(url, init);
      const response = await worker.fetch(request, env, ctx);
      if (pending.length > 0) {
        await Promise.all(pending);
      }
      return response;
    },
    async runScheduled(): Promise<void> {
      if (!worker.scheduled) return;
      const { ctx, pending } = createExecCtx();
      const event: ScheduledEvent = {
        cron: "*/15 * * * *",
        scheduledTime: currentMs,
      };
      await worker.scheduled(event, env, ctx);
      if (pending.length > 0) {
        await Promise.all(pending);
      }
    },
    close(): void {
      db.close();
    },
  };
}
