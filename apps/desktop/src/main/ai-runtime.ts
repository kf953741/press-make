import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  BYOK_PRESETS,
  CodexCodingSession,
  CodexServerPool,
  codexProjectPoolKey,
  PiCodingSession,
  StreamingSecretRedactor,
  discoverByokModels,
  generateImageWithCodex,
  probeCodexStatus,
  redactSecrets,
  redactSessionSnapshot,
  resolveByokEndpointConfig,
  testByokConnection,
  type ByokConnectionTestResult,
  type ByokModelDiscoveryResult,
  type ByokPresetDefinition,
  type CandidatePlaytestToolOutput,
  type GodotControlledToolsCallbacks,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import {
  AiSettingsSchema,
  CodexProjectPermissionsSchema,
  DEFAULT_MEDIA_GENERATION_SETTINGS,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ClaudeCodeDiscoveryStatus,
  type CodingRunRequest,
  type CodingRunResult,
  type CodexDiscoveryStatus,
  type MediaCapabilitiesStatus,
  type ProjectMeta,
  type RuntimeEvent,
  type SessionSnapshot,
  type TtsSpeakerSpec,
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

export interface MainTtsGenRequest {
  text: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speakers?: TtsSpeakerSpec[];
  idempotencyKey?: string;
}

export interface MainTtsGenResult {
  bytesBase64: string;
  mediaType: "audio/wav";
  sampleRate: number;
  durationSec: number;
  provider: string;
  model: string;
  voice: string;
  costUsd: number;
}

function redactStructuredStrings<T>(value: T, secrets: readonly string[]): T {
  return JSON.parse(JSON.stringify(value), (_key, field: unknown) =>
    typeof field === "string" ? redactSecrets(field, secrets) : field,
  ) as T;
}

function redactRuntimeEvent(
  event: RuntimeEvent,
  secrets: readonly string[],
): RuntimeEvent {
  if (event.type === "assistant_delta") {
    return { ...event, text: redactSecrets(event.text, secrets) };
  }
  if (event.type === "tool_started" && event.target) {
    return { ...event, target: redactSecrets(event.target, secrets) };
  }
  if (event.type === "tool_finished" && event.errorMessage) {
    return { ...event, errorMessage: redactSecrets(event.errorMessage, secrets) };
  }
  if (event.type === "plan_proposed" || event.type === "questionnaire_requested") {
    return redactStructuredStrings(event, secrets);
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
  turnToken?: string;
  seed?: number;
  sceneId?: string;
  viewports?: Array<"desktop" | "mobile">;
  signal?: AbortSignal;
}) => Promise<CandidatePlaytestToolOutput>;

export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private cachedCodexStatus: CodexDiscoveryStatus | null = null;
  private readonly byokModelsCache = new Map<
    string,
    { expiresAt: number; result: ByokModelDiscoveryResult }
  >();
  private settingsWrites: Promise<void> = Promise.resolve();
  private readonly pinnedTurnSettings = new Map<string, { projectKey: string; settings: AiSettings }>();
  private readonly codexAttempts = new Map<string, { session: CodexCodingSession; turnToken?: string }>();
  private readonly codexPool = new CodexServerPool();

  private readonly libraryRoots: readonly string[];
  private readonly godotToolsProvider?: DesktopGodotToolsProvider | undefined;
  private candidatePlaytestProvider?: DesktopCandidatePlaytestProvider | undefined;

  constructor(
    private readonly secretStore: SecretStore,
    opts?: {
      settingsFilePath?: string;
      libraryRoots?: readonly string[];
      godotToolsProvider?: DesktopGodotToolsProvider;
      candidatePlaytestProvider?: DesktopCandidatePlaytestProvider;
    },
  ) {
    this.settingsPath =
      opts?.settingsFilePath ?? path.join(app.getPath("userData"), "ai-settings.json");
    this.libraryRoots = opts?.libraryRoots ?? [];
    this.godotToolsProvider = opts?.godotToolsProvider;
    this.candidatePlaytestProvider = opts?.candidatePlaytestProvider;
  }

  setCandidatePlaytestProvider(provider: DesktopCandidatePlaytestProvider): void {
    this.candidatePlaytestProvider = provider;
  }

  async invalidateCodexProject(projectId: string, workspaceDir: string): Promise<void> {
    const canonical = await realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
    await this.codexPool.invalidateProject(codexProjectPoolKey(projectId, canonical));
  }

  async disposeAll(): Promise<void> {
    await this.codexPool.disposeAll();
    this.pinnedTurnSettings.clear();
    this.codexAttempts.clear();
  }

  getByokPresets(): readonly ByokPresetDefinition[] {
    return BYOK_PRESETS;
  }

  invalidateByokModelCache(providerId?: string): void {
    if (!providerId) {
      this.byokModelsCache.clear();
      return;
    }
    for (const key of this.byokModelsCache.keys()) {
      if (key.startsWith(`${providerId}:`)) {
        this.byokModelsCache.delete(key);
      }
    }
  }

  async listByokModels(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  }): Promise<ByokModelDiscoveryResult> {
    const settings = await this.getSettings();
    const requestedPresetId = overrides?.presetId ?? settings.byok.presetId;
    const samePresetAsSaved = requestedPresetId === settings.byok.presetId;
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
    const effective = resolveByokEndpointConfig({
      presetId: requestedPresetId,
      ...(overrides?.providerId ? { providerId: overrides.providerId } : {}),
      ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
      ...(effectiveProtocol !== undefined ? { apiProtocol: effectiveProtocol } : {}),
    });

    const apiKey = (await this.secretStore.getSecret(effective.providerId)) ?? "";
    const cacheKey = `${effective.providerId}:${effective.presetId}:${effective.baseUrl ?? ""}:${effective.apiProtocol}:${apiKey ? "key" : "nokey"}`;
    const cached = this.byokModelsCache.get(cacheKey);
    if (!overrides?.forceRefresh && cached && Date.now() < cached.expiresAt) {
      return cached.result;
    }

    const secrets = await this.collectAllStoredSecrets(apiKey);
    const raw = await discoverByokModels({
      presetId: effective.presetId,
      providerId: effective.providerId,
      ...(effective.baseUrl ? { baseUrl: effective.baseUrl } : {}),
      apiProtocol: effective.apiProtocol,
      ...(apiKey ? { apiKey } : {}),
    });
    const result: ByokModelDiscoveryResult = {
      ...raw,
      ...(raw.warning ? { warning: redactSecrets(raw.warning, secrets) } : {}),
      ...(raw.errorMessage ? { errorMessage: redactSecrets(raw.errorMessage, secrets) } : {}),
    };
    if (!result.errorMessage) {
      this.byokModelsCache.set(cacheKey, {
        expiresAt: Date.now() + 5 * 60_000,
        result,
      });
    }
    return result;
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
        ...(parsed.byok.thinkingLevel ? { thinkingLevel: parsed.byok.thinkingLevel } : {}),
      },
    };
  }

  private findCachedByokModelMetadata(
    presetId: ByokPresetId,
    providerId: string,
    modelId: string,
  ): { contextWindow?: number; maxTokens?: number; reasoning?: boolean; supportsImages?: boolean } | undefined {
    for (const entry of this.byokModelsCache.values()) {
      if (entry.result.presetId !== presetId && entry.result.providerId !== providerId) continue;
      const found = entry.result.models.find((m) => m.id === modelId);
      if (found) {
        return {
          ...(found.contextWindow !== undefined ? { contextWindow: found.contextWindow } : {}),
          ...(found.maxTokens !== undefined ? { maxTokens: found.maxTokens } : {}),
          ...(found.reasoning !== undefined ? { reasoning: found.reasoning } : {}),
          ...(found.supportsImages !== undefined ? { supportsImages: found.supportsImages } : {}),
        };
      }
    }
    return undefined;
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

  async saveSettings(raw: unknown, activeProjectId?: string): Promise<AiSettings> {
    const parsed = this.normalizeSettings(AiSettingsSchema.parse(raw ?? {}));
    const write = this.settingsWrites.then(async () => {
      const saved = await this.getSettings();
      const projectPermissions = { ...saved.codex.projectPermissions };
      if (activeProjectId && Object.hasOwn(parsed.codex.projectPermissions, activeProjectId)) {
        Object.defineProperty(projectPermissions, activeProjectId, {
          value: parsed.codex.projectPermissions[activeProjectId], enumerable: true, configurable: true, writable: true,
        });
      }
      const next = { ...parsed, codex: { ...parsed.codex, projectPermissions } };
      await mkdir(path.dirname(this.settingsPath), { recursive: true });
      const tmpPath = `${this.settingsPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        await rename(tmpPath, this.settingsPath);
      } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
      this.cachedSettings = next;
      this.cachedCodexStatus = null;
      await this.codexPool.retireAll();
      return next;
    });
    this.settingsWrites = write.then(() => undefined, () => undefined);
    return write;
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
    if (!turnToken) return;
    this.pinnedTurnSettings.delete(turnToken);
    for (const [key, attempt] of this.codexAttempts) {
      if (attempt.turnToken === turnToken) this.codexAttempts.delete(key);
    }
  }

  async runAgentTurn(
    params: MainAgentTurnRequest,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<CodingRunResult> {
    const projectKey = codexProjectPoolKey(params.project.projectId, params.workspaceDir ?? params.request.workspaceDir);
    const token = params.turnToken;
    const pinned = token ? this.pinnedTurnSettings.get(token) : undefined;
    const settings = pinned?.projectKey === projectKey ? pinned.settings : await this.getSettings();
    if (token && pinned?.projectKey !== projectKey) {
      this.pinnedTurnSettings.set(token, { projectKey, settings });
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
        libraryRoots: this.libraryRoots,
        ...(params.project.engineId === "godot-4" && this.godotToolsProvider
          ? { godot: this.godotToolsProvider(params.request.workspaceDir, signal) }
          : {}),
        ...(this.candidatePlaytestProvider
          ? {
              playtestCandidate: (opts) =>
                this.candidatePlaytestProvider!({
                  candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? params.request.workspaceDir,
                  ...(token ? { turnToken: token } : {}),
                  ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
                  ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
                  ...(opts?.viewports ? { viewports: opts.viewports } : {}),
                  signal: opts?.signal ?? signal,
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
        const allPermissions = settings.codex.projectPermissions;
        const permissions = CodexProjectPermissionsSchema.parse(
          params.request.mode !== "plan" && Object.hasOwn(allPermissions, params.project.projectId)
            ? allPermissions[params.project.projectId]
            : {},
        );
        const attemptKey = JSON.stringify([projectKey, params.request.attemptId]);
        const previousAttempt = this.codexAttempts.get(attemptKey);
        const session = params.request.repairFeedback && previousAttempt?.turnToken === token
          ? previousAttempt?.session
          : undefined;
        const activeSession = session ?? new CodexCodingSession({
          ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
          ...(settings.codex.modelId ? { modelId: settings.codex.modelId } : {}),
          ...(settings.codex.reasoningEffort ? { reasoningEffort: settings.codex.reasoningEffort } : {}),
          imageGenerationEnabled: settings.codex.imageGenerationEnabled,
          webSearchMode: settings.codex.webSearchMode,
          shellNetworkMode: permissions.shellNetworkMode,
          allowedMcpServers: permissions.allowedMcpServers,
          serverPool: this.codexPool,
          projectKey: params.project.projectId,
          engineId: params.project.engineId,
          sandboxBaseDir,
          ...(params.workspaceDir ? { projectDir: params.workspaceDir } : {}),
          skillPaths: params.skillPaths,
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        if (params.request.mode !== "plan") {
          this.codexAttempts.delete(attemptKey);
          this.codexAttempts.set(attemptKey, { session: activeSession, ...(token ? { turnToken: token } : {}) });
          if (this.codexAttempts.size > 32) {
            const oldest = this.codexAttempts.keys().next().value;
            if (oldest) this.codexAttempts.delete(oldest);
          }
        }
        result = await activeSession.run({ ...params.request, signal }, safeOnEvent, hostToolCallbacks);
      } else {
        const cachedMeta = this.findCachedByokModelMetadata(
          byokEffective!.presetId,
          byokEffective!.providerId,
          byokEffective!.modelId,
        );
        const session = new PiCodingSession({
          cwd: params.request.workspaceDir,
          presetId: byokEffective!.presetId,
          provider: byokEffective!.providerId,
          modelId: byokEffective!.modelId,
          ...(byokEffective!.baseUrl ? { baseUrl: byokEffective!.baseUrl } : {}),
          apiProtocol: byokEffective!.apiProtocol,
          ...(settings.byok.thinkingLevel ? { thinkingLevel: settings.byok.thinkingLevel } : {}),
          ...(cachedMeta ? { modelMetadata: cachedMeta } : {}),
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
        ...(result.plan ? { plan: redactStructuredStrings(result.plan, allSecrets) } : {}),
        ...(result.questionnaire ? { questionnaire: redactStructuredStrings(result.questionnaire, allSecrets) } : {}),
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

  async probeClaudeCode(opts?: {
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<ClaudeCodeDiscoveryStatus> {
    void opts;
    return {
      found: false,
      binaryPath: null,
      realPath: null,
      source: "none",
      version: null,
      compatible: false,
      signedIn: false,
      accountEmail: null,
      subscriptionType: null,
      models: [],
      diagnostic: "Claude Code CLI 探测初始化中。",
      checkedAt: new Date().toISOString(),
    };
  }

  async getMediaCapabilities(): Promise<MediaCapabilitiesStatus> {
    const settings = await this.getSettings();
    const media = settings.media ?? DEFAULT_MEDIA_GENERATION_SETTINGS;
    const googleKey = await this.secretStore.getSecret("google");
    const geminiImageReady = Boolean(googleKey?.trim());
    const codexImageReady = Boolean(settings.codex.enabled && settings.codex.imageGenerationEnabled);
    const activeImageProvider: MediaCapabilitiesStatus["activeImageProvider"] =
      media.imageProvider === "gemini"
        ? geminiImageReady
          ? "gemini"
          : "none"
        : media.imageProvider === "codex"
          ? codexImageReady
            ? "codex"
            : "none"
          : geminiImageReady
            ? "gemini"
            : codexImageReady
              ? "codex"
              : "none";
    return {
      imageAvailable: activeImageProvider !== "none",
      activeImageProvider,
      geminiImageReady,
      codexImageReady,
      geminiTtsReady: geminiImageReady,
      geminiImageModel: media.geminiImageModel,
      geminiTtsModel: media.geminiTtsModel,
      geminiTtsVoice: media.geminiTtsVoice,
    };
  }

  async generateImage(
    params: {
      prompt: string;
      aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
      transparentBackground?: boolean;
      referenceImages?: Array<{ dataBase64: string; mediaType?: "image/png" | "image/jpeg" | "image/webp" }>;
      idempotencyKey?: string;
    },
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const settings = await this.getSettings();
    if (!settings.codex.enabled || !settings.codex.imageGenerationEnabled) {
      throw new Error(
        "请先在「AI 设置 → 本机 Codex」中启用本机 Codex 与自动生图，或保存 Google Gemini API Key。",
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

  async generateTts(
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    void params;
    void signal;
    throw new Error("Gemini TTS 运行时初始化中：请保存 Google Gemini API Key。");
  }
}
