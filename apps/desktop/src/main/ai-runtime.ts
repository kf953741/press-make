import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  BYOK_PRESETS,
  CodexCodingSession,
  PiCodingSession,
  generateImageWithCodex,
  probeCodexStatus,
  testByokConnection,
  type ByokConnectionTestResult,
  type ByokPresetDefinition,
} from "@pressmake/agent";
import {
  AiSettingsSchema,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type CodingRunRequest,
  type CodingRunResult,
  type CodexDiscoveryStatus,
  type ProjectMeta,
  type RuntimeEvent,
  type SessionSnapshot,
} from "@pressmake/protocol";
import type { SecretStore } from "@pressmake/studio-host/main";

export interface MainAgentTurnRequest {
  project: ProjectMeta;
  skillPaths: string[];
  initialSnapshot?: SessionSnapshot;
  request: Omit<CodingRunRequest, "signal">;
}

export interface MainImageGenResult {
  bytesBase64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  provider: string;
  model: string;
  costUsd: number;
}

/**
 * Main-process-only AI runtime supervisor:
 * - Persists non-secret AI settings in `userData/ai-settings.json`
 * - Reads BYOK API keys exclusively from OS `safeStorage` (`SecretStore`) in Main memory;
 *   raw keys NEVER cross into UtilityProcess (`studio-worker`), Renderer, workspace, logs, or Codex env!
 * - Executes either `PiCodingSession` (universal BYOK) or `CodexCodingSession` (`codex app-server`)
 *   against the Worker's isolated candidate workspace (`attemptWork.stagingWorkspace`).
 * - Executes standalone locked-down `CodexImageProvider` (`generateImageWithCodex`) on demand.
 */
export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private cachedCodexStatus: CodexDiscoveryStatus | null = null;

  constructor(
    private readonly secretStore: SecretStore,
    opts?: { settingsFilePath?: string },
  ) {
    this.settingsPath =
      opts?.settingsFilePath ?? path.join(app.getPath("userData"), "ai-settings.json");
  }

  getByokPresets(): readonly ByokPresetDefinition[] {
    return BYOK_PRESETS;
  }

  async getSettings(): Promise<AiSettings> {
    if (this.cachedSettings) return this.cachedSettings;
    try {
      const raw = await readFile(this.settingsPath, "utf8");
      this.cachedSettings = AiSettingsSchema.parse(JSON.parse(raw));
    } catch {
      this.cachedSettings = AiSettingsSchema.parse({});
    }
    return this.cachedSettings;
  }

  async saveSettings(raw: unknown): Promise<AiSettings> {
    const parsed = AiSettingsSchema.parse(raw ?? {});
    await mkdir(path.dirname(this.settingsPath), { recursive: true });
    const tmpPath = `${this.settingsPath}.${Date.now()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.settingsPath);
    this.cachedSettings = parsed;
    return parsed;
  }

  async probeCodex(opts?: { binaryPath?: string; forceRefresh?: boolean }): Promise<CodexDiscoveryStatus> {
    if (!opts?.forceRefresh && !opts?.binaryPath && this.cachedCodexStatus) {
      return this.cachedCodexStatus;
    }
    const settings = await this.getSettings();
    const binaryPath = opts?.binaryPath ?? settings.codex.binaryPath;
    const status = await probeCodexStatus(binaryPath ? { binaryPath } : undefined);
    this.cachedCodexStatus = status;
    return status;
  }

  async testByok(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  }): Promise<ByokConnectionTestResult> {
    const settings = await this.getSettings();
    const providerId = overrides?.providerId ?? settings.byok.providerId;
    const presetId = overrides?.presetId ?? settings.byok.presetId;
    const modelId = overrides?.modelId ?? settings.byok.modelId;
    const baseUrl = overrides?.baseUrl ?? settings.byok.baseUrl;
    const apiProtocol = overrides?.apiProtocol ?? settings.byok.apiProtocol;

    const apiKey = await this.secretStore.getSecret(providerId);
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        providerId,
        modelId,
        errorMessage: `尚未保存 "${providerId}" 的 API Key，请先填写并保存。`,
      };
    }

    return testByokConnection({
      presetId,
      providerId,
      modelId,
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiProtocol ? { apiProtocol } : {}),
    });
  }

  async runAgentTurn(
    params: MainAgentTurnRequest,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<CodingRunResult> {
    const settings = await this.getSettings();

    if (settings.activeEngine === "codex-cli") {
      if (!settings.codex.enabled) {
        throw new Error("本机 Codex CLI 尚未启用，请在「AI 设置 → 本机 Codex」中先开启连接。");
      }
      const session = new CodexCodingSession({
        ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
        ...(settings.codex.modelId ? { modelId: settings.codex.modelId } : {}),
        ...(settings.codex.reasoningEffort ? { reasoningEffort: settings.codex.reasoningEffort } : {}),
        imageGenerationEnabled: settings.codex.imageGenerationEnabled,
        skillPaths: params.skillPaths,
        ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
      });
      return session.run({ ...params.request, signal }, onEvent);
    }

    const providerId = settings.byok.providerId;
    const apiKey = await this.secretStore.getSecret(providerId);
    if (!apiKey) {
      throw new Error(
        `尚未配置 "${providerId}" 的 API Key：请点击左下角「AI 设置」填入 Key，或切换到免 Key 的「本机 Codex」。`,
      );
    }

    const session = new PiCodingSession({
      cwd: params.request.workspaceDir,
      presetId: settings.byok.presetId,
      provider: providerId,
      modelId: settings.byok.modelId,
      ...(settings.byok.baseUrl ? { baseUrl: settings.byok.baseUrl } : {}),
      ...(settings.byok.apiProtocol ? { apiProtocol: settings.byok.apiProtocol } : {}),
      apiKey,
      skillPaths: params.skillPaths,
      ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
    });
    return session.run({ ...params.request, signal }, onEvent);
  }

  async generateImage(
    params: { prompt: string; referenceImages?: Array<{ dataBase64: string }> },
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const settings = await this.getSettings();
    if (!settings.codex.enabled || !settings.codex.imageGenerationEnabled) {
      throw new Error(
        "请先在「AI 设置 → 本机 Codex」中启用本机 Codex 与自动生图，即可无需额外 API Key 一键生成游戏贴图。",
      );
    }
    const decoded = await generateImageWithCodex({
      prompt: params.prompt,
      ...(params.referenceImages ? { referenceImages: params.referenceImages } : {}),
      ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
      signal,
    });
    return {
      bytesBase64: decoded.bytes.toString("base64"),
      mediaType: decoded.mediaType,
      provider: "codex-cli",
      model: "codex-image",
      costUsd: 0,
    };
  }
}
