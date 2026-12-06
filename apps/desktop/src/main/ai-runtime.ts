import { realpath } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  BYOK_PRESETS,
  BackgroundMediaJobManager,
  CodexServerPool,
  codexProjectPoolKey,
  resolveMediaCapabilitiesStatus,
  type ByokConnectionTestResult,
  type ByokModelDiscoveryResult,
  type ByokPresetDefinition,
  type HostToolSurface,
  type MediaJobReadyNotice,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import { MediaJobJournal } from "@pressmake/core";
import {
  isDeployCredentialId,
  type AcpDiscoveryStatus,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ClaudeCodeDiscoveryStatus,
  type CodingRunResult,
  type CodexDiscoveryStatus,
  type ImageAssetGenerationOutcome,
  type MediaAssetOperationResult,
  type MediaCapabilitiesStatus,
  type MediaOperationKind,
  type Model3dGenerationOutcome,
  type RuntimeEvent,
  type SpeechAssetGenerationOutcome,
} from "@pressmake/protocol";
import type { SecretStore, WorkspaceMediaOperationRef } from "@pressmake/studio-host/main";
import { DesktopMediaExecutor } from "./ai-runtime/media-execution.js";
import {
  detectManagedCloudGateway,
  listByokModelsWithCache,
  probeAcpAgentWithCache,
  probeClaudeCodeWithCache,
  probeCodexWithCache,
  redactStructuredStrings,
  resolveDesktopToolSurface,
  testByokWithSettings,
} from "./ai-runtime/probe-and-diagnostics.js";
import { runDesktopAgentTurn } from "./ai-runtime/provider-sessions.js";
import {
  mergeAiSettingsForSave,
  prepareAiSettingsSave,
  readAiSettingsFile,
  writeAiSettingsFileAtomic,
} from "./ai-runtime/settings-store.js";
import type {
  ByokModelCacheEntry,
  CliProbeState,
  CodexAttemptEntry,
  DesktopGodotToolsProvider,
  MainAgentTurnRequest,
  MainAudioGenerationOutcome,
  MainImageGenRequest,
  MainImageGenResult,
  MainModel3dGenRequest,
  MainMusicGenRequest,
  MainSfxGenRequest,
  MainTtsGenRequest,
  MainTtsGenResult,
  ManagedCloudGatewayInfo,
  PinnedTurnState,
} from "./ai-runtime/types.js";

export {
  detectManagedCloudGateway,
  redactStructuredStrings,
  resolveDesktopToolSurface,
};
export type {
  DesktopGodotToolsProvider,
  MainAgentTurnRequest,
  MainAudioGenerationOutcome,
  MainImageGenRequest,
  MainImageGenResult,
  MainModel3dGenRequest,
  MainMusicGenRequest,
  MainSfxGenRequest,
  MainTtsGenRequest,
  MainTtsGenResult,
  ManagedCloudGatewayInfo,
};

/**
 * Main-process-only AI runtime supervisor:
 * - Persists non-secret AI settings in `userData/ai-settings.json`
 * - Reads provider API keys exclusively from OS `safeStorage` (`SecretStore`) in Main memory;
 *   raw keys NEVER cross into UtilityProcess (`studio-worker`), Renderer, workspace, logs, SQLite, or Codex env!
 * - Routes LLM, image, and speech capabilities through the unified vendor-agnostic Provider Registry
 * - Pins engine & settings per `turnToken` across all self-repair rounds of a single turn
 * - Redacts every outgoing event, result, snapshot, and thrown error before crossing IPC / MessagePort
 */
export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private codexProbe: CliProbeState<CodexDiscoveryStatus> = {};
  private claudeProbe: CliProbeState<ClaudeCodeDiscoveryStatus> = {};
  private readonly acpProbes = new Map<string, CliProbeState<AcpDiscoveryStatus>>();
  private readonly byokModelsCache = new Map<string, ByokModelCacheEntry>();
  private settingsWrites: Promise<void> = Promise.resolve();
  private readonly pinnedTurnSettings = new Map<string, PinnedTurnState>();
  private readonly codexAttempts = new Map<string, CodexAttemptEntry>();
  private readonly codexPool = new CodexServerPool();
  private readonly backgroundMediaJobs = new BackgroundMediaJobManager();
  private readonly mediaExecutor: DesktopMediaExecutor;

  private readonly libraryRoots: readonly string[];
  private readonly godotToolsProvider?: DesktopGodotToolsProvider | undefined;
  private readonly fetchImpl?: typeof fetch | undefined;
  private mediaJobJournal: MediaJobJournal | null = null;
  private disposal?: Promise<void>;

  constructor(
    private readonly secretStore: SecretStore,
    opts?: {
      settingsFilePath?: string;
      libraryRoots?: readonly string[];
      godotToolsProvider?: DesktopGodotToolsProvider;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.settingsPath =
      opts?.settingsFilePath ?? path.join(app.getPath("userData"), "ai-settings.json");
    this.libraryRoots = opts?.libraryRoots ?? [];
    this.godotToolsProvider = opts?.godotToolsProvider;
    this.fetchImpl = opts?.fetchImpl;
    this.mediaExecutor = new DesktopMediaExecutor({
      getSettings: () => this.getSettings(),
      getAiSecret: (providerId) => this.getAiSecret(providerId),
      listAiCredentialIds: () => this.listAiCredentialIds(),
      collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
      getOrOpenMediaJobJournal: () => this.getOrOpenMediaJobJournal(),
      artifactCacheRoot: () => this.artifactCacheRoot(),
      backgroundMediaJobs: this.backgroundMediaJobs,
      fetchImpl: this.fetchImpl,
    });
  }

  async invalidateCodexProject(projectId: string, workspaceDir: string): Promise<void> {
    const canonical = await realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
    await this.codexPool.invalidateProject(codexProjectPoolKey(projectId, canonical));
  }

  getLibraryRoots(): readonly string[] {
    return this.libraryRoots;
  }

  getToolSurface(env: Record<string, string | undefined> = process.env): HostToolSurface {
    return resolveDesktopToolSurface(env);
  }

  async getManagedCloudInfo(
    settings?: AiSettings,
    env: Record<string, string | undefined> = process.env,
  ): Promise<ManagedCloudGatewayInfo> {
    const effectiveSettings = settings ?? (await this.getSettings());
    return detectManagedCloudGateway(effectiveSettings, env);
  }

  private getOrOpenMediaJobJournal(): MediaJobJournal {
    if (this.disposal) throw new Error("Media runtime is shutting down");
    if (!this.mediaJobJournal) {
      const journalPath = path.join(path.dirname(this.settingsPath), "media-jobs.sqlite");
      this.mediaJobJournal = new MediaJobJournal(journalPath);
    }
    return this.mediaJobJournal;
  }

  private artifactCacheRoot(): string {
    return path.join(path.dirname(this.settingsPath), "media-artifacts");
  }

  subscribeMediaJobReady(listener: (notice: MediaJobReadyNotice) => void): () => void {
    return this.backgroundMediaJobs.subscribe(listener);
  }

  readCompletedMediaOperationHashes(
    projectId: string,
    operations: readonly WorkspaceMediaOperationRef[],
  ): Map<string, WorkspaceMediaOperationRef[]> {
    const byHash = new Map<string, WorkspaceMediaOperationRef[]>();
    const journal = this.getOrOpenMediaJobJournal();
    for (const operation of operations) {
      const job = journal.getJobByOperationId(projectId, operation.kind, operation.operationId);
      if (job?.status !== "completed" || !job.contentHash) continue;
      const key = job.contentHash.toLowerCase();
      const existing = byHash.get(key) ?? [];
      existing.push(operation);
      byHash.set(key, existing);
    }
    return byHash;
  }

  disposeAll(): Promise<void> {
    return this.disposal ??= Promise.allSettled([
      this.backgroundMediaJobs.disposeAll(),
      this.codexPool.disposeAll(),
    ]).then(() => {
      this.pinnedTurnSettings.clear();
      this.codexAttempts.clear();
      this.mediaJobJournal?.close();
      this.mediaJobJournal = null;
    });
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

  private async getAiSecret(providerId: string): Promise<string | null> {
    if (isDeployCredentialId(providerId)) throw new Error("Deployment credentials are reserved");
    return this.secretStore.getSecret(providerId);
  }

  private async listAiCredentialIds(): Promise<string[]> {
    return (await this.secretStore.listConfiguredProviders()).filter((id) => !isDeployCredentialId(id));
  }

  private async collectAllStoredSecrets(extra?: string | null): Promise<string[]> {
    const out: string[] = [];
    if (extra) out.push(extra);
    try {
      const providers = await this.listAiCredentialIds();
      for (const p of providers) {
        const s = await this.getAiSecret(p).catch(() => null);
        if (s) out.push(s);
      }
    } catch {
      // ignore listing errors
    }
    return out;
  }

  async listByokModels(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  }): Promise<ByokModelDiscoveryResult> {
    return listByokModelsWithCache(
      {
        getSettings: () => this.getSettings(),
        getAiSecret: (providerId) => this.getAiSecret(providerId),
        collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
        byokModelsCache: this.byokModelsCache,
        fetchImpl: this.fetchImpl,
      },
      overrides,
    );
  }

  async getSettings(): Promise<AiSettings> {
    if (this.cachedSettings) return this.cachedSettings;
    const loaded = await readAiSettingsFile(this.settingsPath);
    this.cachedSettings ??= loaded;
    return this.cachedSettings;
  }

  async saveSettings(raw: unknown, activeProjectId?: string): Promise<AiSettings> {
    const prepared = prepareAiSettingsSave(raw);
    const write = this.settingsWrites.then(async () => {
      const saved = await this.getSettings();
      const next = mergeAiSettingsForSave(saved, prepared, activeProjectId);
      await writeAiSettingsFileAtomic(this.settingsPath, next);
      this.cachedSettings = next;
      this.codexProbe = {};
      this.claudeProbe = {};
      this.acpProbes.clear();
      if (prepared.hasProviders || prepared.hasCustomProviders) {
        this.byokModelsCache.clear();
      }
      await this.codexPool.retireAll();
      return next;
    });
    this.settingsWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  async probeCodex(opts?: { binaryPath?: string; forceRefresh?: boolean }): Promise<CodexDiscoveryStatus> {
    return probeCodexWithCache(
      {
        getSettings: () => this.getSettings(),
        getCachedSettings: () => this.cachedSettings,
        getProbeState: () => this.codexProbe,
      },
      opts,
    );
  }

  async testByok(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  }): Promise<ByokConnectionTestResult> {
    return testByokWithSettings(
      {
        getSettings: () => this.getSettings(),
        getAiSecret: (providerId) => this.getAiSecret(providerId),
        collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
        fetchImpl: this.fetchImpl,
      },
      overrides,
    );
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
    playSession?: UnifiedHostToolCallbacks["playSession"],
    playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
  ): Promise<CodingRunResult> {
    return runDesktopAgentTurn(
      {
        settingsPath: this.settingsPath,
        libraryRoots: this.libraryRoots,
        godotToolsProvider: this.godotToolsProvider,
        pinnedTurnSettings: this.pinnedTurnSettings,
        codexAttempts: this.codexAttempts,
        codexPool: this.codexPool,
        backgroundMediaJobs: this.backgroundMediaJobs,
        byokModelsCache: this.byokModelsCache,
        getSettings: () => this.getSettings(),
        getAiSecret: (providerId) => this.getAiSecret(providerId),
        listAiCredentialIds: () => this.listAiCredentialIds(),
        collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
        getOrOpenMediaJobJournal: () => this.getOrOpenMediaJobJournal(),
      },
      this.mediaExecutor,
      params,
      onEvent,
      signal,
      playSession,
      playtestCandidate,
    );
  }

  async probeClaudeCode(opts?: {
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<ClaudeCodeDiscoveryStatus> {
    return probeClaudeCodeWithCache(
      {
        getSettings: () => this.getSettings(),
        getCachedSettings: () => this.cachedSettings,
        getProbeState: () => this.claudeProbe,
      },
      opts,
    );
  }

  async probeAcpAgent(opts?: {
    agentId?: string;
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<AcpDiscoveryStatus> {
    return probeAcpAgentWithCache(
      {
        getSettings: () => this.getSettings(),
        getCachedSettings: () => this.cachedSettings,
        acpProbes: this.acpProbes,
      },
      opts,
    );
  }

  async getMediaCapabilities(): Promise<MediaCapabilitiesStatus> {
    const settings = await this.getSettings();
    const configuredProviders = await this.listAiCredentialIds();
    return resolveMediaCapabilitiesStatus({ settings, configuredProviders });
  }

  async generateImage(
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateImageWithSettings(settings, params, signal);
  }

  async generateImageOperation(
    params: MainImageGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<ImageAssetGenerationOutcome> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateImageOperationWithSettings(settings, params, signal, opts);
  }

  async recoverWorkerImage(projectId: string, operationId: string, signal: AbortSignal): Promise<ImageAssetGenerationOutcome> {
    return this.mediaExecutor.recoverWorkerImage(projectId, operationId, signal);
  }

  async generateTts(
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateTtsWithSettings(settings, params, signal);
  }

  async generateTtsOperation(
    params: MainTtsGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<SpeechAssetGenerationOutcome> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateTtsOperationWithSettings(settings, params, signal, opts);
  }

  async generateSfx(
    params: MainSfxGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    return this.mediaExecutor.generateSfx(params, signal, opts);
  }

  async generateMusic(
    params: MainMusicGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    return this.mediaExecutor.generateMusic(params, signal, opts);
  }

  async generateModel3d(
    params: MainModel3dGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<Model3dGenerationOutcome> {
    return this.mediaExecutor.generateModel3dWithSettings(await this.getSettings(), params, signal, opts);
  }

  async resumeMediaOperation(
    projectId: string,
    kind: MediaOperationKind,
    operationId: string,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MediaAssetOperationResult> {
    return this.mediaExecutor.resumeMediaOperation(projectId, kind, operationId, signal, opts);
  }
}
