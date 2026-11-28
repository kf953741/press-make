import { CodexAppServer, type CodexAppServerHandlers, type CodexSpawnSpec } from "./app-server.js";

const DEFAULT_IDLE_TTL_MS = 10 * 60_000;

interface PooledServerEntry {
  key: string;
  projectKey: string;
  server: CodexAppServer;
  inUse: boolean;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface CodexPoolLease {
  server: CodexAppServer;
  reused: boolean;
  release: (healthy: boolean) => Promise<void>;
}

/**
 * Project-scoped warm `CodexAppServer` pool:
 * - Eliminates per-turn cold process spawn & handshake (~600-1500ms saved per turn)
 * - Isolates entries by `(projectKey, binary/config/skills fingerprint)` so settings or project
 *   changes NEVER cross-contaminate processes
 * - Detaches per-turn handlers on release and disposes immediately on crash, cancel hang, or TTL expiry!
 */
export class CodexServerPool {
  private readonly entries = new Map<string, PooledServerEntry>();
  private hits = 0;
  private misses = 0;

  constructor(private readonly idleTtlMs = DEFAULT_IDLE_TTL_MS) {}

  getStats(): { hits: number; misses: number; warmCount: number; activeCount: number } {
    let warmCount = 0;
    let activeCount = 0;
    for (const e of this.entries.values()) {
      if (e.inUse) activeCount++;
      else warmCount++;
    }
    return { hits: this.hits, misses: this.misses, warmCount, activeCount };
  }

  async acquire(params: {
    key: string;
    projectKey: string;
    executable: string;
    cwd: string;
    env: Record<string, string>;
    handlers: CodexAppServerHandlers;
    spawnSpec?: CodexSpawnSpec;
    initTimeoutMs?: number;
  }): Promise<CodexPoolLease> {
    const existing = this.entries.get(params.key);
    if (existing && !existing.inUse && !existing.server.isClosed()) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      existing.inUse = true;
      existing.lastUsedAt = Date.now();
      existing.server.setHandlers(params.handlers);
      this.hits++;
      return this.makeLease(existing, true);
    }

    // Evict any stale closed entry under same key
    if (existing && existing.server.isClosed()) {
      this.entries.delete(params.key);
    }

    this.misses++;
    const server = new CodexAppServer(
      params.executable,
      params.cwd,
      params.env,
      params.handlers,
      params.spawnSpec,
    );
    try {
      await server.initialize(params.initTimeoutMs ?? 20_000);
    } catch (err) {
      await server.stop().catch(() => {});
      throw err;
    }

    const entry: PooledServerEntry = {
      key: params.key,
      projectKey: params.projectKey,
      server,
      inUse: true,
      lastUsedAt: Date.now(),
      idleTimer: null,
    };
    // Only pool if no concurrent entry occupies the exact same key
    const canPool = !this.entries.has(params.key);
    if (canPool) {
      this.entries.set(params.key, entry);
    }
    return this.makeLease(entry, false, canPool);
  }

  private makeLease(entry: PooledServerEntry, reused: boolean, pooled = true): CodexPoolLease {
    let released = false;
    return {
      server: entry.server,
      reused,
      release: async (healthy: boolean) => {
        if (released) return;
        released = true;
        entry.server.setHandlers({});
        if (!pooled || !healthy || entry.server.isClosed()) {
          if (this.entries.get(entry.key) === entry) {
            this.entries.delete(entry.key);
          }
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
          }
          await entry.server.stop().catch(() => {});
          return;
        }
        entry.inUse = false;
        entry.lastUsedAt = Date.now();
        entry.idleTimer = setTimeout(() => {
          if (this.entries.get(entry.key) === entry && !entry.inUse) {
            this.entries.delete(entry.key);
            void entry.server.stop().catch(() => {});
          }
        }, this.idleTtlMs);
        entry.idleTimer.unref?.();
      },
    };
  }

  async invalidateProject(projectKey: string): Promise<void> {
    const victims: PooledServerEntry[] = [];
    for (const [k, e] of this.entries) {
      if (e.projectKey === projectKey) {
        this.entries.delete(k);
        victims.push(e);
      }
    }
    await Promise.all(
      victims.map(async (e) => {
        if (e.idleTimer) clearTimeout(e.idleTimer);
        e.server.setHandlers({});
        await e.server.stop().catch(() => {});
      }),
    );
  }

  async disposeAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      all.map(async (e) => {
        if (e.idleTimer) clearTimeout(e.idleTimer);
        e.server.setHandlers({});
        await e.server.stop().catch(() => {});
      }),
    );
  }
}

export const defaultCodexServerPool = new CodexServerPool();
