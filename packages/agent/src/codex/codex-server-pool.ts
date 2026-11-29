import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkPath } from "@pressmake/core";
import { CodexAppServer, type CodexAppServerHandlers, type CodexSpawnSpec } from "./app-server.js";

const DEFAULT_IDLE_TTL_MS = 10 * 60_000;

interface PooledServerEntry {
  key: string;
  projectKey: string;
  server: CodexAppServer;
  root: string;
  privateTmpDir: string;
  inUse: boolean;
  idleTimer?: NodeJS.Timeout;
  disposal?: Promise<void>;
}

export interface CodexPoolLease {
  server: CodexAppServer;
  privateTmpDir: string;
  reused: boolean;
  release: (healthy: boolean) => Promise<void>;
}

/** Call with the canonical project workspace directory, never the per-attempt candidate. */
export function codexProjectPoolKey(projectId: string, workspaceDir: string): string {
  const absolute = path.resolve(workspaceDir);
  const normalized = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  return JSON.stringify([projectId, normalized]);
}

/** A lease owns its handlers until release. Its process and private temp outlive candidate workspaces. */
export class CodexServerPool {
  private readonly entries = new Map<string, PooledServerEntry>();
  private readonly liveEntries = new Set<PooledServerEntry>();
  private readonly projectGenerations = new Map<string, number>();
  private settingsGeneration = 0;
  private shutdownGeneration = 0;
  private hits = 0;
  private misses = 0;

  constructor(private readonly idleTtlMs = DEFAULT_IDLE_TTL_MS) {}

  getStats(): { hits: number; misses: number; warmCount: number; activeCount: number } {
    let warmCount = 0;
    let activeCount = 0;
    for (const entry of this.liveEntries) {
      if (entry.inUse) activeCount++;
      else warmCount++;
    }
    return { hits: this.hits, misses: this.misses, warmCount, activeCount };
  }

  async acquire(params: {
    key: string;
    projectKey: string;
    executable: string;
    serverBaseDir: string;
    env: Record<string, string>;
    handlers: CodexAppServerHandlers;
    spawnSpec?: CodexSpawnSpec;
    initTimeoutMs?: number;
  }): Promise<CodexPoolLease> {
    const projectGeneration = this.projectGenerations.get(params.projectKey) ?? 0;
    const settingsGeneration = this.settingsGeneration;
    const shutdownGeneration = this.shutdownGeneration;
    const existing = this.entries.get(params.key);
    if (existing && !existing.inUse && !existing.server.isClosed()) {
      clearTimeout(existing.idleTimer);
      delete existing.idleTimer;
      existing.inUse = true;
      existing.server.setHandlers(params.handlers);
      this.hits++;
      return this.makeLease(existing, true);
    }

    if (existing?.server.isClosed() && !existing.inUse) await this.dispose(existing);
    this.misses++;
    const projectDir = path.join(
      params.serverBaseDir,
      createHash("sha256").update(params.projectKey).digest("hex"),
    );
    await assertNoSymlinkPath(projectDir, { leaf: "directory", allowMissing: true });
    await mkdir(projectDir, { recursive: true, mode: 0o700 });
    const root = await mkdtemp(path.join(await realpath(projectDir), "server-"));
    let entry: PooledServerEntry | undefined;
    try {
      const privateTmpDir = path.join(root, "tmp");
      await mkdir(privateTmpDir, { mode: 0o700 });
      const server = new CodexAppServer(
        params.executable, root,
        {
          ...params.env,
          TMPDIR: privateTmpDir,
          TEMP: privateTmpDir,
          TMP: privateTmpDir,
          TMPPREFIX: path.join(privateTmpDir, "zsh"),
        },
        params.handlers, params.spawnSpec,
      );
      entry = { key: params.key, projectKey: params.projectKey, server, root, privateTmpDir, inUse: true };
      this.liveEntries.add(entry);
      await server.initialize(params.initTimeoutMs ?? 20_000);
      if (this.shutdownGeneration !== shutdownGeneration ||
          (this.projectGenerations.get(params.projectKey) ?? 0) !== projectGeneration) {
        throw new Error("Codex server was invalidated during initialization");
      }
      if (this.settingsGeneration === settingsGeneration && !this.entries.has(params.key)) {
        this.entries.set(params.key, entry);
      }
      return this.makeLease(entry, false);
    } catch (err) {
      if (entry) await this.dispose(entry);
      else await rm(root, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private makeLease(entry: PooledServerEntry, reused: boolean): CodexPoolLease {
    let released = false;
    return {
      server: entry.server,
      privateTmpDir: entry.privateTmpDir,
      reused,
      release: async (healthy) => {
        if (released) return;
        released = true;
        if (!healthy || entry.server.isClosed() || this.entries.get(entry.key) !== entry) {
          await this.dispose(entry);
          return;
        }
        entry.server.setHandlers({});
        entry.inUse = false;
        entry.idleTimer = setTimeout(() => void this.dispose(entry), this.idleTtlMs);
        entry.idleTimer.unref?.();
      },
    };
  }

  private dispose(entry: PooledServerEntry): Promise<void> {
    if (entry.disposal) return entry.disposal;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    clearTimeout(entry.idleTimer);
    entry.disposal = (async () => {
      await entry.server.stop().catch(() => {});
      await rm(entry.root, { recursive: true, force: true }).catch(() => {});
      this.liveEntries.delete(entry);
    })();
    return entry.disposal;
  }

  private async retireEntries(entries: readonly PooledServerEntry[]): Promise<void> {
    const idle = [];
    for (const entry of entries) {
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      if (!entry.inUse) idle.push(this.dispose(entry));
    }
    await Promise.all(idle);
  }

  async invalidateProject(projectKey: string): Promise<void> {
    this.projectGenerations.set(projectKey, (this.projectGenerations.get(projectKey) ?? 0) + 1);
    await this.retireEntries([...this.liveEntries].filter((entry) => entry.projectKey === projectKey));
  }

  /** Settings changes retire active leases when they return and destroy idle processes now. */
  async retireAll(): Promise<void> {
    this.settingsGeneration++;
    await this.retireEntries([...this.liveEntries]);
  }

  async disposeAll(): Promise<void> {
    this.shutdownGeneration++;
    await Promise.all([...this.liveEntries].map((entry) => this.dispose(entry)));
  }
}

export const defaultCodexServerPool = new CodexServerPool();
