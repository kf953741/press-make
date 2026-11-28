import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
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

/**
 * Main-process supervisor for Godot 4 integration:
 * - Persists optional custom `godotPath` in `userData/engine-settings.json`
 * - Runs cross-platform `probeGodotEnvironment`
 * - Executes background HTTP Range ~17 MB Web export template download with progress & cancellation
 * - Tracks opened native Godot editor child processes and stops them cleanly on project close / quit
 */
export class DesktopGodotService {
  private godotPath: string | undefined;
  private loaded = false;
  private installController: AbortController | null = null;
  private activeInstallPromise: Promise<void> | null = null;
  private installStatus: GodotTemplateInstallStatus = {
    state: "idle",
    receivedBytes: 0,
    totalBytes: 0,
  };
  private readonly openEditors = new Map<string, GodotEditorHandle>();

  constructor(private readonly settingsFilePath: string) {}

  async getSavedGodotPath(): Promise<string> {
    if (!this.loaded) {
      this.loaded = true;
      try {
        const raw = await readFile(this.settingsFilePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<EngineSettingsFile>;
        this.godotPath = typeof parsed.godotPath === "string" && parsed.godotPath.trim()
          ? parsed.godotPath.trim()
          : undefined;
      } catch {
        this.godotPath = undefined;
      }
    }
    return this.godotPath ?? "";
  }

  async saveGodotPath(rawPath: string): Promise<string> {
    const trimmed = rawPath.trim();
    this.godotPath = trimmed || undefined;
    this.loaded = true;
    await mkdir(path.dirname(this.settingsFilePath), { recursive: true });
    const payload: EngineSettingsFile = {
      schemaVersion: 1,
      ...(trimmed ? { godotPath: trimmed } : {}),
    };
    const tmp = `${this.settingsFilePath}.tmp-${randomUUID()}`;
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmp, this.settingsFilePath);
    return trimmed;
  }

  async probeStatus(overridePath?: string): Promise<GodotEnvironmentStatus & { configuredPath: string }> {
    const configuredPath = await this.getSavedGodotPath();
    const effective = overridePath !== undefined ? overridePath : configuredPath;
    const status = await probeGodotEnvironment(effective || undefined);
    return { ...status, configuredPath };
  }

  getInstallStatus(): GodotTemplateInstallStatus {
    return { ...this.installStatus };
  }

  async cancelInstall(): Promise<GodotTemplateInstallStatus> {
    if (this.installController && this.installStatus.state === "running") {
      const ac = this.installController;
      const pending = this.activeInstallPromise;
      this.installController = null;
      ac.abort();
      this.installStatus = {
        ...this.installStatus,
        state: "cancelled",
      };
      if (pending) {
        await pending.catch(() => {});
      }
    }
    return this.getInstallStatus();
  }

  async startWebTemplatesInstall(overridePath?: string): Promise<GodotTemplateInstallStatus> {
    if (this.installStatus.state === "running") {
      return this.getInstallStatus();
    }
    if (this.activeInstallPromise) {
      await this.activeInstallPromise.catch(() => {});
    }
    const status = await this.probeStatus(overridePath);
    if (!status.found || !status.version) {
      throw new Error(status.details ?? "未检测到本机 Godot 4，无法下载 Web 导出模板。");
    }
    if (status.problem !== null) {
      throw new Error(status.details ?? `当前 Godot 构建不支持自动下载 Web 模板（${status.problem}）。`);
    }
    if (status.webTemplatesInstalled) {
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

    const ac = new AbortController();
    this.installController = ac;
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
  }

  private editorKey(projectDir: string): string {
    const abs = path.resolve(projectDir);
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  }

  async openProjectInEditor(projectDir: string): Promise<{ started: true; executablePath: string; pid?: number }> {
    const status = await this.probeStatus();
    if (!status.found || !status.executablePath) {
      throw new Error("未检测到本机 Godot 4，请先安装或指定 Godot 可执行文件路径。");
    }
    const key = this.editorKey(projectDir);
    const prev = this.openEditors.get(key);
    if (prev) {
      this.openEditors.delete(key);
      await prev.stop();
    }
    const handle = await launchGodotEditor(status.executablePath, projectDir);
    this.openEditors.set(key, handle);
    return {
      started: true,
      executablePath: status.executablePath,
      ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
    };
  }

  async stopEditorsForProject(projectDir?: string): Promise<void> {
    if (projectDir) {
      const key = this.editorKey(projectDir);
      const h = this.openEditors.get(key);
      if (h) {
        this.openEditors.delete(key);
        await h.stop();
      }
      return;
    }
    const handles = [...this.openEditors.values()];
    this.openEditors.clear();
    await Promise.allSettled(handles.map((h) => h.stop()));
  }

  dispose(): void {
    void this.cancelInstall();
    void this.stopEditorsForProject();
  }
}
