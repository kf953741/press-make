import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { renameWithWindowsRetry } from "@pressmake/core";
import {
  GODOT_WEB_TEMPLATE_FILES,
  installGodotWebTemplates,
  launchGodotEditor,
  probeGodotEnvironment,
  type GodotEditorHandle,
  type GodotEnvironmentStatus,
} from "@pressmake/engine-godot-4";

export interface GodotTemplateInstallStatus {
  state: "idle" | "running" | "done" | "failed" | "cancelled";
  version?: string;
  receivedBytes: number;
  totalBytes: number;
  currentFile?: string;
  error?: string;
}

interface EngineSettingsFile {
  schemaVersion: 1;
  godotPath?: string;
}

const DEFAULT_GODOT_PROBE_CACHE_TTL_MS = 60_000;
const MAX_GODOT_PROBE_CACHE_ENTRIES = 16;

interface TemplateStamp {
  signature: string;
  filesPresent: boolean;
}

interface CachedGodotProbe {
  status: GodotEnvironmentStatus;
  expiresAt: number;
  templates?: TemplateStamp;
}

async function readTemplateStamp(folder: string): Promise<TemplateStamp> {
  const paths = [folder, ...GODOT_WEB_TEMPLATE_FILES.map((file) => path.join(folder, file))];
  const stats = await Promise.all(paths.map((target) => stat(target, { bigint: true }).catch(() => null)));
  return {
    signature: stats.map((entry) => entry ? `${entry.dev}:${entry.ino}:${entry.mtimeNs}:${entry.ctimeNs}:${entry.size}` : "missing").join("\0"),
    filesPresent: stats.slice(1).every((entry) => entry?.isFile()),
  };
}

export interface DesktopGodotServiceOptions {
  probeCacheTtlMs?: number;
  now?: () => number;
  probeImpl?: typeof probeGodotEnvironment;
}

/**
 * Main-process supervisor for Godot 4 integration:
 * - Persists optional custom `godotPath` in `userData/engine-settings.json`
 * - Runs cross-platform `probeGodotEnvironment` with short TTL cache & in-flight coalescing
 * - Executes background HTTP Range ~17 MB Web export template download with progress & cancellation
 * - Tracks opened native Godot editor child processes and stops them cleanly on project close / quit
 */
export class DesktopGodotService {
  private godotPath: string | undefined;
  private loaded = false;
  private saveSettingsQueue: Promise<unknown> = Promise.resolve();
  private readonly probeCacheTtlMs: number;
  private readonly now: () => number;
  private readonly probeImpl: typeof probeGodotEnvironment;
  private readonly probeCache = new Map<string, CachedGodotProbe>();
  private readonly probeInFlight = new Map<string, Promise<CachedGodotProbe>>();
  private readonly probeAbort = new AbortController();
  private installController: AbortController | null = null;
  private activeInstallPromise: Promise<void> | null = null;
  private startingInstallPromise: Promise<GodotTemplateInstallStatus> | null = null;
  private installStatus: GodotTemplateInstallStatus = {
    state: "idle",
    receivedBytes: 0,
    totalBytes: 0,
  };
  private readonly openEditors = new Map<string, GodotEditorHandle>();
  private readonly editorOperations = new Map<string, Promise<unknown>>();
  private disposed = false;
  private disposal: Promise<void> | null = null;

  constructor(
    private readonly settingsFilePath: string,
    opts?: DesktopGodotServiceOptions,
  ) {
    this.probeCacheTtlMs = opts?.probeCacheTtlMs ?? DEFAULT_GODOT_PROBE_CACHE_TTL_MS;
    this.now = opts?.now ?? (() => Date.now());
    this.probeImpl = opts?.probeImpl ?? probeGodotEnvironment;
  }

  private invalidateProbeCache(): void {
    this.probeCache.clear();
    this.probeInFlight.clear();
  }

  async getSavedGodotPath(): Promise<string> {
    if (!this.loaded) {
      let savedPath: string | undefined;
      try {
        const raw = await readFile(this.settingsFilePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<EngineSettingsFile>;
        savedPath = typeof parsed.godotPath === "string" && parsed.godotPath.trim()
          ? parsed.godotPath.trim()
          : undefined;
      } catch {
        savedPath = undefined;
      }
      if (!this.loaded) {
        this.godotPath = savedPath;
        this.loaded = true;
      }
    }
    return this.godotPath ?? "";
  }

  async saveGodotPath(rawPath: string): Promise<string> {
    const trimmed = rawPath.trim();
    const payload: EngineSettingsFile = {
      schemaVersion: 1,
      ...(trimmed ? { godotPath: trimmed } : {}),
    };
    const save = this.saveSettingsQueue.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.settingsFilePath), { recursive: true });
      const tmp = `${this.settingsFilePath}.tmp-${randomUUID()}`;
      try {
        await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
        await renameWithWindowsRetry(tmp, this.settingsFilePath);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
      this.godotPath = trimmed || undefined;
      this.loaded = true;
      this.invalidateProbeCache();
    });
    this.saveSettingsQueue = save;
    await save;
    return trimmed;
  }

  async probeStatus(
    overridePath?: string,
    opts?: { force?: boolean },
  ): Promise<GodotEnvironmentStatus & { configuredPath: string }> {
    await this.saveSettingsQueue.catch(() => {});
    const configuredPath = await this.getSavedGodotPath();
    const effective = (overridePath !== undefined ? overridePath : configuredPath).trim();
    const force = opts?.force === true;
    const signal = this.probeAbort.signal;
    signal.throwIfAborted();

    const inFlight = this.probeInFlight.get(effective);
    if (!force && inFlight) {
      const { status } = await inFlight;
      signal.throwIfAborted();
      return { ...status, configuredPath };
    }

    const cached = force ? undefined : this.probeCache.get(effective);
    this.probeCache.delete(effective);
    const promise = (async (): Promise<CachedGodotProbe> => {
      if (cached && this.now() < cached.expiresAt) {
        const folder = cached.status.templatesFolder;
        if (!folder || (await readTemplateStamp(folder)).signature === cached.templates?.signature) {
          return cached;
        }
      }
      signal.throwIfAborted();
      const status = await this.probeImpl(effective || undefined, signal);
      signal.throwIfAborted();
      const templates = status.templatesFolder ? await readTemplateStamp(status.templatesFolder) : undefined;
      return { status, expiresAt: this.now() + this.probeCacheTtlMs, ...(templates ? { templates } : {}) };
    })();
    this.probeInFlight.set(effective, promise);
    try {
      const result = await promise;
      signal.throwIfAborted();
      // An older probe can finish after a forced refresh or a config change.
      if (this.probeInFlight.get(effective) === promise && this.probeCacheTtlMs > 0 &&
          (!result.templates || result.templates.filesPresent === result.status.webTemplatesInstalled)) {
        this.probeCache.set(effective, result);
        if (this.probeCache.size > MAX_GODOT_PROBE_CACHE_ENTRIES) {
          const oldest = this.probeCache.keys().next();
          if (!oldest.done) this.probeCache.delete(oldest.value);
        }
      }
      return { ...result.status, configuredPath };
    } finally {
      if (this.probeInFlight.get(effective) === promise) {
        this.probeInFlight.delete(effective);
      }
    }
  }

  getInstallStatus(): GodotTemplateInstallStatus {
    return { ...this.installStatus };
  }

  async cancelInstall(): Promise<GodotTemplateInstallStatus> {
    const starting = this.startingInstallPromise;
    const active = this.activeInstallPromise;
    const ac = this.installController;
    if (ac) {
      this.installController = null;
      this.installStatus = {
        ...this.installStatus,
        state: "cancelled",
      };
      ac.abort();
    }
    await Promise.allSettled([starting, active]);
    return this.getInstallStatus();
  }

  async startWebTemplatesInstall(overridePath?: string): Promise<GodotTemplateInstallStatus> {
    if (this.disposed) {
      throw new Error("Godot service is shutting down");
    }
    if (this.installStatus.state === "running") {
      return this.getInstallStatus();
    }
    if (this.startingInstallPromise) {
      return this.startingInstallPromise;
    }
    const ac = new AbortController();
    this.installController = ac;
    const startTask = (async (): Promise<GodotTemplateInstallStatus> => {
      if (this.activeInstallPromise) {
        await this.activeInstallPromise.catch(() => {});
      }
      if (this.disposed) {
        throw new Error("Godot service is shutting down");
      }
      if (ac.signal.aborted) return this.getInstallStatus();
      const status = await this.probeStatus(overridePath, { force: true });
      if (this.disposed) {
        throw new Error("Godot service is shutting down");
      }
      if (ac.signal.aborted) return this.getInstallStatus();
      if (!status.found || !status.version) {
        throw new Error(status.details ?? "未检测到本机 Godot 4，无法下载 Web 导出模板。");
      }
      if (status.problem !== null) {
        throw new Error(status.details ?? `当前 Godot 构建不支持自动下载 Web 模板（${status.problem}）。`);
      }
      if (status.webTemplatesInstalled) {
        this.installController = null;
        this.installStatus = {
          state: "done",
          version: status.version,
          receivedBytes: 0,
          totalBytes: 0,
        };
        return this.getInstallStatus();
      }
      if (!status.templatesFolder) {
        throw new Error("无法确定 Godot Web 导出模板安装目录。");
      }

      this.installStatus = {
        state: "running",
        version: status.version,
        receivedBytes: 0,
        totalBytes: 0,
      };

      const targetVersion = status.version;
      const targetFolder = status.templatesFolder;
      const task = installGodotWebTemplates(targetVersion, {
        folder: targetFolder,
        signal: ac.signal,
        onProgress: (p) => {
          if (this.installController !== ac) return;
          this.installStatus = {
            state: "running",
            version: targetVersion,
            receivedBytes: p.receivedBytes,
            totalBytes: p.totalBytes,
            ...(p.currentFile ? { currentFile: p.currentFile } : {}),
          };
        },
      })
        .then(
          (res) => {
            this.invalidateProbeCache();
            if (this.installController !== ac) return;
            this.installController = null;
            this.installStatus = {
              state: "done",
              version: targetVersion,
              receivedBytes: res.totalBytes,
              totalBytes: res.totalBytes,
            };
          },
          (err) => {
            if (this.installController !== ac) return;
            this.installController = null;
            if (ac.signal.aborted) {
              this.installStatus = {
                ...this.installStatus,
                state: "cancelled",
              };
              return;
            }
            this.installStatus = {
              ...this.installStatus,
              state: "failed",
              error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
            };
          },
        )
        .finally(() => {
          if (this.activeInstallPromise === task) {
            this.activeInstallPromise = null;
          }
        });
      this.activeInstallPromise = task;

      return this.getInstallStatus();
    })();
    this.startingInstallPromise = startTask;
    try {
      return await startTask;
    } finally {
      if (this.startingInstallPromise === startTask) {
        this.startingInstallPromise = null;
      }
      if (this.installController === ac && !this.activeInstallPromise) {
        this.installController = null;
      }
    }
  }

  private editorKey(projectDir: string): string {
    const abs = path.resolve(projectDir);
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  }

  private async serializeEditorOperation<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.editorOperations.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(run);
    this.editorOperations.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.editorOperations.get(key) === operation) this.editorOperations.delete(key);
    }
  }

  private async stopEditor(key: string): Promise<void> {
    const handle = this.openEditors.get(key);
    if (!handle) return;
    await handle.stop();
    this.openEditors.delete(key);
  }

  async openProjectInEditor(projectDir: string): Promise<{ started: true; executablePath: string; pid?: number }> {
    const key = this.editorKey(projectDir);
    return this.serializeEditorOperation(key, async () => {
      if (this.disposed) throw new Error("Godot service is shutting down");
      const status = await this.probeStatus();
      if (!status.found || !status.executablePath) {
        throw new Error("未检测到本机 Godot 4，请先安装或指定 Godot 可执行文件路径。");
      }
      await this.stopEditor(key);
      if (this.disposed) throw new Error("Godot service is shutting down");
      const handle = await launchGodotEditor(status.executablePath, projectDir);
      if (this.disposed) {
        await handle.stop().catch(() => {});
        throw new Error("Godot service is shutting down");
      }
      this.openEditors.set(key, handle);
      return {
        started: true,
        executablePath: status.executablePath,
        ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
      };
    });
  }

  async stopEditorsForProject(projectDir?: string): Promise<void> {
    if (projectDir) {
      const key = this.editorKey(projectDir);
      await this.serializeEditorOperation(key, () => this.stopEditor(key));
      return;
    }
    const keys = new Set([...this.openEditors.keys(), ...this.editorOperations.keys()]);
    await Promise.allSettled([...keys].map((key) =>
      this.serializeEditorOperation(key, () => this.stopEditor(key)),
    ));
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.probeAbort.abort(new Error("Godot service is shutting down"));
    this.invalidateProbeCache();
    return this.disposal ??= Promise.allSettled([this.cancelInstall(), this.stopEditorsForProject()])
      .then(() => {});
  }
}
