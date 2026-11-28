import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  BYOK_PRESETS,
  CodexCodingSession,
  CodexServerPool,
  PiCodingSession,
  StreamingSecretRedactor,
  generateImageWithCodex,
  probeCodexStatus,
  redactSecrets,
  redactSessionSnapshot,
  resolveByokEndpointConfig,
  testByokConnection,
  type ByokConnectionTestResult,
  type ByokPresetDefinition,
  type CandidatePlaytestToolOutput,
  type GodotControlledToolsCallbacks,
  type UnifiedHostToolCallbacks,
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
  workspaceDir?: string;
  skillPaths: string[];
  initialSnapshot?: SessionSnapshot;
  request: Omit<CodingRunRequest, "signal">;
  turnToken?: string;
}

export interface MainImageGenResult {
  bytesBase64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  provider: string;
  model: string;
  costUsd: number;
}

function redactRuntimeEvent(
  event: RuntimeEvent,
  secrets: readonly (string | null | undefined)[],
): RuntimeEvent {
  if (event.type === "assistant_delta") {
    return { ...event, text: redactSecrets(event.text, secrets) };
  }
  if (event.type === "tool_finished" && event.errorMessage) {
    return { ...event, errorMessage: redactSecrets(event.errorMessage, secrets) };
  }
  return event;
}

/**
 * Main-process-only AI runtime supervisor:
 * - Persists non-secret AI settings in `userData/ai-settings.json`
 * - Reads BYOK API keys exclusively from OS `safeStorage` (`SecretStore`) in Main memory;
 *   raw keys NEVER cross into UtilityProcess (`studio-worker`), Renderer, workspace, logs, SQLite, or Codex env!
 * - Strictly binds BYOK presets to their canonical endpoints (custom Base URL ONLY on `custom-openai`)
 * - Pins engine & settings per `turnToken` across all self-repair rounds of a single turn
 * - Redacts every outgoing event, result, snapshot, and thrown error before crossing IPC / MessagePort
 */
export type DesktopGodotToolsProvider = (
  workspaceDir: string,
  signal?: AbortSignal,
) => GodotControlledToolsCallbacks & {
  exportWeb?: (opts?: { timeoutMs?: number }) => Promise<unknown>;
};

export type DesktopCandidatePlaytestProvider = (params: {
  candidateWorkspaceDir: string;
  seed?: number;
  sceneId?: string;
  viewports?: Array<"desktop" | "mobile">;
  signal?: AbortSignal;
}) => Promise<CandidatePlaytestToolOutput>;

export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private cachedCodexStatus: CodexDiscoveryStatus | null = null;
  private readonly pinnedTurnSettings = new Map<string, AiSettings>();
  private readonly codexPool = new CodexServerPool();

  private readonly godotToolsProvider?: DesktopGodotToolsProvider | undefined;
  private candidatePlaytestProvider?: DesktopCandidatePlaytestProvider | undefined;

  constructor(
    private readonly secretStore: SecretStore,
    opts?: {
      settingsFilePath?: string;
      godotToolsProvider?: DesktopGodotToolsProvider;
      candidatePlaytestProvider?: DesktopCandidatePlaytestProvider;
    },
  ) {
    this.settingsPath =
      opts?.settingsFilePath ?? path.join(app.getPath("userData"), "ai-settings.json");
    this.godotToolsProvider = opts?.godotToolsProvider;
    this.candidatePlaytestProvider = opts?.candidatePlaytestProvider;
  }

  setCandidatePlaytestProvider(provider: DesktopCandidatePlaytestProvider): void {
    this.candidatePlaytestProvider = provider;
  }

  async invalidateCodexProject(projectKey: string): Promise<void> {
    await this.codexPool.invalidateProject(projectKey);
  }

  async disposeAll(): Promise<void> {
    await this.codexPool.disposeAll();
  }

  getByokPresets(): readonly ByokPresetDefinition[] {
    return BYOK_PRESETS;
  }

  private normalizeSettings(parsed: AiSettings): AiSettings {
    const resolved = resolveByokEndpointConfig({
      presetId: parsed.byok.presetId,
      providerId: parsed.byok.providerId,
      modelId: parsed.byok.modelId,
      ...(parsed.byok.baseUrl ? { baseUrl: parsed.byok.baseUrl } : {}),
      ...(parsed.byok.apiProtocol ? { apiProtocol: parsed.byok.apiProtocol } : {}),
    });
    return {
      ...parsed,
      byok: {
        presetId: resolved.presetId,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        apiProtocol: resolved.apiProtocol,
      },
    };
  }

  async getSettings(): Promise<AiSettings> {
    if (this.cachedSettings) return this.cachedSettings;
    try {
      const raw = await readFile(this.settingsPath, "utf8");
      this.cachedSettings = this.normalizeSettings(AiSettingsSchema.parse(JSON.parse(raw)));
    } catch {
      this.cachedSettings = this.normalizeSettings(AiSettingsSchema.parse({}));
    }
    return this.cachedSettings;
  }

  async saveSettings(raw: unknown): Promise<AiSettings> {
    const parsed = this.normalizeSettings(AiSettingsSchema.parse(raw ?? {}));
    await mkdir(path.dirname(this.settingsPath), { recursive: true });
    const tmpPath = `${this.settingsPath}.${Date.now()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.settingsPath);
    this.cachedSettings = parsed;
    await this.codexPool.disposeAll().catch(() => {});
    return parsed;
  }

  private async collectAllStoredSecrets(extra?: string | null): Promise<string[]> {
    const out: string[] = [];
    if (extra) out.push(extra);
    try {
      const providers = await this.secretStore.listConfiguredProviders();
      for (const p of providers) {
        const s = await this.secretStore.getSecret(p).catch(() => null);
        if (s) out.push(s);
      }
    } catch {
      // ignore listing errors
    }
    return out;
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
    const requestedPresetId = overrides?.presetId ?? settings.byok.presetId;
    const samePresetAsSaved = requestedPresetId === settings.byok.presetId;
    const effectiveModelId =
      overrides?.modelId ?? (samePresetAsSaved ? settings.byok.modelId : undefined);
    const effectiveBaseUrl =
      overrides?.baseUrl !== undefined
        ? overrides.baseUrl
        : samePresetAsSaved
          ? settings.byok.baseUrl
          : undefined;
    const effectiveProtocol =
      overrides?.apiProtocol !== undefined
        ? overrides.apiProtocol
        : samePresetAsSaved
          ? settings.byok.apiProtocol
          : undefined;
    // NEVER inherit saved custom baseUrl/apiProtocol when switching presets!
    const effective = resolveByokEndpointConfig({
      presetId: requestedPresetId,
      ...(overrides?.providerId ? { providerId: overrides.providerId } : {}),
      ...(effectiveModelId !== undefined ? { modelId: effectiveModelId } : {}),
      ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
      ...(effectiveProtocol !== undefined ? { apiProtocol: effectiveProtocol } : {}),
    });

    const apiKey = await this.secretStore.getSecret(effective.providerId);
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        providerId: effective.providerId,
        modelId: effective.modelId,
        errorMessage: `尚未保存 "${effective.providerId}" 的 API Key，请先填写并保存。`,
      };
    }

    const secrets = await this.collectAllStoredSecrets(apiKey);
    const res = await testByokConnection({
      presetId: effective.presetId,
      providerId: effective.providerId,
      modelId: effective.modelId,
      apiKey,
      ...(effective.baseUrl ? { baseUrl: effective.baseUrl } : {}),
      apiProtocol: effective.apiProtocol,
    });
    return {
      ...res,
      ...(res.errorMessage ? { errorMessage: redactSecrets(res.errorMessage, secrets) } : {}),
      ...(res.replyPreview ? { replyPreview: redactSecrets(res.replyPreview, secrets) } : {}),
    };
  }

  releaseTurnPin(turnToken?: string): void {
    if (turnToken) this.pinnedTurnSettings.delete(turnToken);
  }

  async runAgentTurn(
    params: MainAgentTurnRequest,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<CodingRunResult> {
    // Pin settings per turnToken so mid-turn Settings modal edits cannot switch engines mid-self-repair!
    let settings: AiSettings;
    if (params.turnToken && this.pinnedTurnSettings.has(params.turnToken)) {
      settings = this.pinnedTurnSettings.get(params.turnToken)!;
    } else {
      settings = await this.getSettings();
      if (params.turnToken) {
        this.pinnedTurnSettings.set(params.turnToken, settings);
        if (this.pinnedTurnSettings.size > 32) {
          const oldest = this.pinnedTurnSettings.keys().next().value;
          if (oldest) this.pinnedTurnSettings.delete(oldest);
        }
      }
    }

    const allSecrets = await this.collectAllStoredSecrets();
    let byokEffective: ReturnType<typeof resolveByokEndpointConfig> | null = null;
    let byokApiKey: string | null = null;
    if (settings.activeEngine !== "codex-cli") {
      byokEffective = resolveByokEndpointConfig({
        presetId: settings.byok.presetId,
        providerId: settings.byok.providerId,
        modelId: settings.byok.modelId,
        ...(settings.byok.baseUrl ? { baseUrl: settings.byok.baseUrl } : {}),
        ...(settings.byok.apiProtocol ? { apiProtocol: settings.byok.apiProtocol } : {}),
      });
      byokApiKey = await this.secretStore.getSecret(byokEffective.providerId);
      if (!byokApiKey) {
        throw new Error(
          `尚未配置 "${byokEffective.providerId}" 的 API Key：请点击左下角「AI 设置」填入 Key，或切换到免 Key 的「本机 Codex」。`,
        );
      }
      if (!allSecrets.includes(byokApiKey)) allSecrets.push(byokApiKey);
    }

    const streamRedactor = new StreamingSecretRedactor(allSecrets);
    let lastDeltaAttemptId = params.request.attemptId;
    const flushStreamRedactor = () => {
      const tail = streamRedactor.flush();
      if (tail) {
        onEvent({
          type: "assistant_delta",
          attemptId: lastDeltaAttemptId,
          timestamp: new Date().toISOString(),
          text: tail,
        });
      }
    };
    const safeOnEvent = (ev: RuntimeEvent) => {
      if (ev.type === "assistant_delta") {
        lastDeltaAttemptId = ev.attemptId;
        const safeText = streamRedactor.push(ev.text);
        if (safeText) {
          onEvent({ ...ev, text: safeText });
        }
        return;
      }
      // Tool events can occur between two fragments of the same assistant credential.
      onEvent(redactRuntimeEvent(ev, allSecrets));
    };

    try {
      const hostToolCallbacks: UnifiedHostToolCallbacks = {
        ...(params.project.engineId === "godot-4" && this.godotToolsProvider
          ? { godot: this.godotToolsProvider(params.request.workspaceDir, signal) }
          : {}),
        ...(this.candidatePlaytestProvider
          ? {
              playtestCandidate: (opts) =>
                this.candidatePlaytestProvider!({
                  candidateWorkspaceDir: params.request.workspaceDir,
                  ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
                  ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
                  ...(opts?.viewports ? { viewports: opts.viewports } : {}),
                  signal,
                }),
            }
          : {}),
      };

      let result: CodingRunResult;
      if (settings.activeEngine === "codex-cli") {
        if (!settings.codex.enabled) {
          throw new Error("本机 Codex CLI 尚未启用，请在「AI 设置 → 本机 Codex」中先开启连接。");
        }
        const sandboxBaseDir = path.join(app.getPath("userData"), "codex-work");
        const session = new CodexCodingSession({
          ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
          ...(settings.codex.modelId ? { modelId: settings.codex.modelId } : {}),
          ...(settings.codex.reasoningEffort ? { reasoningEffort: settings.codex.reasoningEffort } : {}),
          imageGenerationEnabled: settings.codex.imageGenerationEnabled,
          webSearchMode: settings.codex.webSearchMode,
          shellNetworkMode: settings.codex.shellNetworkMode,
          allowedMcpServers: settings.codex.allowedMcpServers,
          serverPool: this.codexPool,
          projectKey: params.project.projectId,
          engineId: params.project.engineId,
          sandboxBaseDir,
          ...(params.workspaceDir ? { projectDir: params.workspaceDir } : {}),
          skillPaths: params.skillPaths,
          hostToolCallbacks,
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run({ ...params.request, signal }, safeOnEvent);
      } else {
        const session = new PiCodingSession({
          cwd: params.request.workspaceDir,
          presetId: byokEffective!.presetId,
          provider: byokEffective!.providerId,
          modelId: byokEffective!.modelId,
          ...(byokEffective!.baseUrl ? { baseUrl: byokEffective!.baseUrl } : {}),
          apiProtocol: byokEffective!.apiProtocol,
          apiKey: byokApiKey!,
          engineId: params.project.engineId,
          skillPaths: params.skillPaths,
          hostToolCallbacks,
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run({ ...params.request, signal }, safeOnEvent);
      }

      flushStreamRedactor();
      return {
        ...result,
        finalText: redactSecrets(result.finalText, allSecrets),
        snapshot: redactSessionSnapshot(result.snapshot, allSecrets),
        ...(result.errorMessage
          ? { errorMessage: redactSecrets(result.errorMessage, allSecrets) }
          : {}),
      };
    } catch (err) {
      flushStreamRedactor();
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
      const sanitized = new Error(msg);
      if (err instanceof Error && err.name) sanitized.name = err.name;
      throw sanitized;
    }
  }

  async generateImage(
    params: { prompt: string; referenceImages?: Array<{ dataBase64: string }>; idempotencyKey?: string },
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
