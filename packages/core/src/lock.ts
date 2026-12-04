import { DatabaseSync } from "node:sqlite";
import { mkdir, realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { sha256Hex } from "@pressmake/protocol/node";

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but owned by another user; ESRCH means dead!
    return code === "EPERM";
  }
}

/** In-process FIFO mutex queues keyed by canonical lock DB path. */
const inProcessLockQueues = new Map<string, Promise<void>>();

async function withInProcessQueue<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const prev = inProcessLockQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  inProcessLockQueues.set(key, chained);

  let cancel: (() => void) | undefined;
  try {
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        void prev.then(resolve);
      });
      signal.throwIfAborted();
    } else {
      await prev;
    }
    return await fn();
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    release();
    void chained.then(() => {
      if (inProcessLockQueues.get(key) === chained) inProcessLockQueues.delete(key);
    });
  }
}

function isBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const msg = String((err as { message?: unknown }).message ?? "");
  const code = String((err as { code?: unknown }).code ?? "");
  const errstr = String((err as { errstr?: unknown }).errstr ?? "");
  return (
    /database is locked|SQLITE_BUSY/i.test(msg) ||
    /ERR_SQLITE_ERROR/i.test(code) && /locked|busy/i.test(`${msg} ${errstr}`)
  );
}

/**
 * OS-kernel-enforced cross-process exclusive workspace lock backed by SQLite `BEGIN EXCLUSIVE`
 * (POSIX `fcntl(F_SETLK)` byte-range lock) + in-process async FIFO mutex.
 *
 * Guarantees:
 * - At most ONE worker (across all threads AND all OS processes) can ever enter the critical section!
 * - Zero stale-lock `unlink` races and zero PID-reuse races: if a lock holder crashes via `SIGKILL`,
 *   the OS kernel releases its `fcntl` lock instantaneously and atomically, granting exclusive access
 *   to strictly ONE waiting process!
 */
export async function withExclusiveWorkspaceLock<T>(
  locksDir: string,
  workspaceDir: string,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal },
): Promise<T> {
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const pollMs = opts?.pollMs ?? 15;
  const signal = opts?.signal;
  signal?.throwIfAborted();
  await mkdir(locksDir, { recursive: true });
  let canonicalWorkspace: string;
  try {
    canonicalWorkspace = await realpath(workspaceDir);
  } catch {
    canonicalWorkspace = path.resolve(workspaceDir);
  }
  const lockDbPath = path.join(locksDir, `${sha256Hex(canonicalWorkspace).slice(0, 24)}.lock.sqlite`);

  return withInProcessQueue(lockDbPath, async () => {
    const db = new DatabaseSync(lockDbPath);
    let acquired = false;
    try {
      db.exec("PRAGMA busy_timeout = 0;");
      const deadline = Date.now() + timeoutMs;

      while (true) {
        signal?.throwIfAborted();
        try {
          db.exec("BEGIN EXCLUSIVE;");
          // Touch schema/meta inside exclusive transaction so POSIX exclusive lock is held across awaits
          db.exec(
            `CREATE TABLE IF NOT EXISTS lock_meta (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, acquired_at TEXT NOT NULL);`,
          );
          db.prepare(
            `INSERT INTO lock_meta (id, pid, acquired_at) VALUES (1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, acquired_at = excluded.acquired_at`,
          ).run(process.pid, new Date().toISOString());
          acquired = true;
          break;
        } catch (err) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // ignore if transaction never started
          }
          if (!isBusyError(err)) {
            throw err;
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for exclusive workspace sync lock on ${workspaceDir}`);
          }
          await delay(pollMs, undefined, signal ? { signal } : undefined);
        }
      }

      return await fn();
    } finally {
      if (acquired) {
        try {
          db.exec("COMMIT;");
        } catch {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // ignore
          }
        }
      }
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }, signal);
}
