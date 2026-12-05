import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  AcpCodingSession,
  BackgroundMediaJobManager,
  BUILTIN_PROVIDER_DEFINITIONS,
  assertMediaWaitBudget,
  BYOK_PRESETS,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  CodexServerPool,
  claimModel3dSubmission,
  codexProjectPoolKey,
  executeClaimedModel3dSubmission,
  getAcpAgentProfile,
  PiCodingSession,
  StreamingSecretRedactor,
  DEFAULT_VOXA_MCP_URL,
  DEFAULT_VOXA_MODEL,
  ElevenLabsPreExecutionError,
  MediaGenerationHttpError,
  testVoxaMcpConnection,
  discoverByokModels,
  estimateAudioBudgetSummary,
  formatUnifiedToolGuidance,
  generateImageViaProtocol,
  generateImageWithCodex,
  generateModel3dWithJournal,
  generateMusicViaProtocol,
  generateSfxViaProtocol,
  generateSpeechViaProtocol,
  isLoopbackBaseUrl,
  matchesModel3dResumeEndpoint,
  probeAcpAgentStatus,
  probeClaudeCodeStatus,
  probeCodexStatus,
  redactSecrets,
  redactMediaProviderText,
  resumeModel3dWithJournal,
  redactSessionSnapshot,
  resolveByokEndpointConfig,
  resolveMediaCapabilitiesStatus,
  resolveToolSurface,
  testByokConnection,
  validateCustomProviders,
  type BackgroundMediaJobSnapshot,
  type ByokConnectionTestResult,
  type ByokModelDiscoveryResult,
  type ByokPresetDefinition,
  type GodotControlledToolsCallbacks,
  type HostToolSurface,
  type MediaJobReadyNotice,
  type MediaJobSettledClassification,
  type Model3dProviderConfig,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import {
  MediaJobConflictError,
  MediaJobFingerprintMismatchError,
  MediaJobJournal,
  assertNoSymlinkPath,
  createRestrictedWorkspaceOps,
  syncDir,
} from "@pressmake/core";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import {
  AiSettingsSchema,
  isDeployCredentialId,
  CodexProjectPermissionsSchema,
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  DEFAULT_MEDIA_GENERATION_SETTINGS,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  MediaOperationIdSchema,
  Model3dGenerationRequestSchema,
  MusicGenerationRequestSchema,
  SfxGenerationRequestSchema,
  SfxGenerationResultSchema,
  TtsGenerationResultSchema,
  type AcpAgentSettings,
  type AcpDiscoveryStatus,
  type AiSettings,
  type AudioAssetGenerationOutcome,
  type BuiltinProviderOverride,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ClaudeCodeDiscoveryStatus,
  type CodingRunRequest,
  type CodingRunResult,
  type CodexDiscoveryStatus,
  type CustomProviderConfig,
  type ImageAssetGenerationOutcome,
  type MediaCapabilitiesStatus,
  type Model3dGenerationOutcome,
  type MediaAssetOperationResult,
  type MediaJobCollectionOptions,
  type MediaJobRecord,
  type MediaOperationKind,
  type ProjectMeta,
  type ProviderCatalogEntry,
  type RuntimeEvent,
  type SessionSnapshot,
  type SpeechAssetGenerationOutcome,
  type MusicGenerationRequest,
  type SfxGenerationRequest,
  type SfxGenerationResult,
  type TtsSpeakerSpec,
} from "@pressmake/protocol";
import type { SecretStore } from "@pressmake/studio-host/main";

const BUILTIN_BYOK_PRESETS = new Set<string>([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
]);

export interface ManagedCloudGatewayInfo {
  configured: boolean;
  gatewayUrl?: string;
  source?: "env" | "custom-preset";
  presetId?: string;
  customPresets: Array<{
    id: string;
    name: string;
    baseUrl: string;
    enabled: boolean;
    managed: boolean;
    capabilities: CustomProviderConfig["capabilities"];
  }>;
}

function normalizeManagedGatewayUrl(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" && parsed.hostname) return parsed.toString();
    if (parsed.protocol === "http:" && isLoopbackBaseUrl(trimmed)) return parsed.toString();
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveDesktopToolSurface(
  env: Record<string, string | undefined> = process.env,
): HostToolSurface {
  return resolveToolSurface(undefined, { env });
}

export function detectManagedCloudGateway(
  settings?: Pick<AiSettings, "customProviders">,
  env: Record<string, string | undefined> = process.env,
): ManagedCloudGatewayInfo {
  const customPresets = (settings?.customProviders ?? []).map((provider) => ({
    id: provider.id,
    name: provider.displayName,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled !== false,
    managed: /^pressmake[-_](managed|cloud)/i.test(provider.id.trim()),
    capabilities: provider.capabilities,
  }));
  const envGatewayUrl =
    normalizeManagedGatewayUrl(env.PRESSMAKE_MANAGED_GATEWAY_URL) ??
    normalizeManagedGatewayUrl(env.PRESSMAKE_CLOUD_API_URL);
  if (envGatewayUrl) {
    return {
      configured: true,
      gatewayUrl: envGatewayUrl,
      source: "env",
      customPresets,
    };
  }
  const matchedPreset = customPresets.find(
    (preset) => preset.enabled && preset.managed && preset.capabilities.includes("llm") &&
      Boolean(normalizeManagedGatewayUrl(preset.baseUrl)),
  );
  if (matchedPreset) {
    const normalized = normalizeManagedGatewayUrl(matchedPreset.baseUrl)!;
    return {
      configured: true,
      gatewayUrl: normalized,
      source: "custom-preset",
      presetId: matchedPreset.id,
      customPresets,
    };
  }
  return {
    configured: false,
    customPresets,
  };
}

export interface MainAgentTurnRequest {
  toolSurface?: HostToolSurface;
  project: ProjectMeta;
  workspaceDir?: string;
  initialSnapshot?: SessionSnapshot;
  request: Omit<CodingRunRequest, "signal">;
  turnToken?: string;
}

export interface MainImageGenRequest {
  projectId?: string;
  prompt: string;
  providerId?: string;
  modelId?: string;
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
  transparentBackground?: boolean;
  referenceImages?: Array<{
    dataBase64: string;
    mediaType?: "image/png" | "image/jpeg" | "image/webp";
    role?: "style-reference" | "concept-mockup" | "character-sheet" | "edit-source";
  }>;
  idempotencyKey?: string;
  collectionOptions?: MediaJobCollectionOptions;
}

export interface MainImageGenResult {
  bytesBase64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  provider: string;
  model: string;
  costUsd: number;
  providerJobId?: string;
}

export interface MainTtsGenRequest {
  projectId?: string;
  text: string;
  providerId?: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speakers?: TtsSpeakerSpec[];
  idempotencyKey?: string;
  collectionOptions?: MediaJobCollectionOptions;
}

export interface MainTtsGenResult {
  bytesBase64: string;
  mediaType: "audio/wav" | "audio/mpeg";
  sampleRate: number;
  durationSec: number;
  provider: string;
  model: string;
  voice: string;
  costUsd: number;
}

interface MainMediaOperation {
  projectId: string;
  idempotencyKey: string;
  collectionOptions?: MediaJobCollectionOptions;
}

export type MainSfxGenRequest = Omit<SfxGenerationRequest, "idempotencyKey"> & MainMediaOperation;
export type MainMusicGenRequest = Omit<MusicGenerationRequest, "idempotencyKey"> & MainMediaOperation;

export interface MainModel3dGenRequest extends MainMediaOperation {
  prompt: string;
  providerId?: string | undefined;
  modelId?: string | undefined;
  mode?: "text-to-3d" | "image-to-3d" | undefined;
  referenceImage?: {
    dataBase64: string;
    mediaType: "image/png" | "image/jpeg" | "image/webp";
  };
  targetPolycount?: number | undefined;
  texture?: boolean | undefined;
  pbr?: boolean | undefined;
  rig?: boolean;
}

export type MainAudioGenerationOutcome = AudioAssetGenerationOutcome & {
  budget?: ReturnType<typeof estimateAudioBudgetSummary>;
};

function audioWithBudget(result: AudioAssetGenerationOutcome): MainAudioGenerationOutcome {
  if (result.outcome !== "completed") return result;
  const bytes = Buffer.from(result.bytesBase64, "base64");
  return { ...result, budget: estimateAudioBudgetSummary(bytes, result.mediaType, result.durationSec) };
}

function artifactFilename(job: MediaJobRecord, contentHash: string, mediaType: string): string {
  const ext =
    mediaType === "model/gltf-binary"
      ? "glb"
      : mediaType === "image/png"
        ? "png"
        : mediaType === "image/jpeg"
          ? "jpg"
          : mediaType === "image/webp"
            ? "webp"
            : mediaType === "audio/wav"
              ? "wav"
              : "mp3";
  return `${job.jobId}-${contentHash}.${ext}`;
}

function classifyMediaOutcome(outcome: { outcome: string; errorMessage?: string }): MediaJobSettledClassification | null {
  if (outcome.outcome === "completed") return { outcome: "completed" };
  if (outcome.outcome === "failed") {
    return { outcome: "failed", ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}) };
  }
  if (outcome.outcome === "unknown_outcome") {
    return { outcome: "unknown_outcome", ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}) };
  }
  return null;
}

function makeModel3dPending(snapshot: BackgroundMediaJobSnapshot): Model3dGenerationOutcome {
  const { operationId: _operationId, ...pending } = snapshot;
  return { outcome: "pending", ...pending };
}

function isConfirmedNotExecutedMediaError(err: unknown): boolean {
  return err instanceof MediaGenerationHttpError && [400, 401, 403, 422].includes(err.httpStatus);
}

interface ResolvedDesktopLlmEndpoint {
  presetId: ByokPresetId;
  providerId: string;
  modelId: string;
  baseUrl?: string;
  apiProtocol: ByokApiProtocol;
  allowBaseUrlOverride: boolean;
  isCustomProvider: boolean;
  suggestedModels?: readonly string[];
}

interface CliProbeState<T> {
  cached?: T;
  pending?: Promise<T>;
}

function probeCli<T>(
  state: CliProbeState<T>,
  forceRefresh: boolean | undefined,
  probe: () => Promise<T>,
): Promise<T> {
  if (state.pending) return state.pending;
  if (!forceRefresh && state.cached) return Promise.resolve(state.cached);
  state.pending = probe()
    .then((status) => {
      state.cached = status;
      return status;
    })
    .finally(() => { delete state.pending; });
  return state.pending;
}

export function redactStructuredStrings<T>(value: T, secrets: readonly string[]): T {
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
  if (event.type === "thinking_pulse" && event.thinkingSnippet) {
    return { ...event, thinkingSnippet: redactSecrets(event.thinkingSnippet, secrets) };
  }
  if (event.type === "tool_started" && event.target) {
    return { ...event, target: redactSecrets(event.target, secrets) };
  }
  if (event.type === "tool_finished") {
    if (!event.errorMessage && !event.summary) return event;
    return {
      ...event,
      ...(event.summary ? { summary: redactSecrets(event.summary, secrets) } : {}),
      ...(event.errorMessage ? { errorMessage: redactSecrets(event.errorMessage, secrets) } : {}),
    };
  }
  if (event.type === "plan_proposed" || event.type === "questionnaire_requested") {
    return redactStructuredStrings(event, secrets);
  }
  return event;
}

function normalizeProviderOverrides(
  raw?: Record<string, BuiltinProviderOverride>,
): Record<string, BuiltinProviderOverride> | undefined {
  if (!raw) return undefined;
  const out: Record<string, BuiltinProviderOverride> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (!cleanKey || !entry) continue;
    const baseUrl = entry.baseUrl?.trim() || undefined;
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      throw new Error(`服务商 "${cleanKey}" 的 Base URL 无效：必须以 http:// 或 https:// 开头。`);
    }
    const imageModels = entry.imageModels?.map((m) => m.trim()).filter(Boolean);
    const speechModels = entry.speechModels?.map((m) => m.trim()).filter(Boolean);
    const defaultSpeechVoice = entry.defaultSpeechVoice?.trim() || undefined;
    out[cleanKey] = {
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(imageModels && imageModels.length > 0 ? { imageModels } : {}),
      ...(speechModels && speechModels.length > 0 ? { speechModels } : {}),
      ...(defaultSpeechVoice ? { defaultSpeechVoice } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Main-process-only AI runtime supervisor:
 * - Persists non-secret AI settings in `userData/ai-settings.json`
 * - Reads provider API keys exclusively from OS `safeStorage` (`SecretStore`) in Main memory;
 *   raw keys NEVER cross into UtilityProcess (`studio-worker`), Renderer, workspace, logs, SQLite, or Codex env!
 * - Routes LLM, image, and speech capabilities through the unified vendor-agnostic Provider Registry
 * - Pins engine & settings per `turnToken` across all self-repair rounds of a single turn
 * - Redacts every outgoing event, result, snapshot, and thrown error before crossing IPC / MessagePort
 */
export type DesktopGodotToolsProvider = (
  workspaceDir: string,
  signal?: AbortSignal,
) => GodotControlledToolsCallbacks & {
  exportWeb?: (opts?: { timeoutMs?: number }) => Promise<unknown>;
};

export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private codexProbe: CliProbeState<CodexDiscoveryStatus> = {};
  private claudeProbe: CliProbeState<ClaudeCodeDiscoveryStatus> = {};
  private readonly acpProbes = new Map<string, CliProbeState<AcpDiscoveryStatus>>();
  private readonly byokModelsCache = new Map<
    string,
    { expiresAt: number; result: ByokModelDiscoveryResult }
  >();
  private settingsWrites: Promise<void> = Promise.resolve();
  private readonly pinnedTurnSettings = new Map<string, { projectKey: string; settings: AiSettings; toolSurface: HostToolSurface }>();
  private readonly codexAttempts = new Map<string, { session: CodexCodingSession; turnToken?: string }>();
  private readonly codexPool = new CodexServerPool();
  private readonly backgroundMediaJobs = new BackgroundMediaJobManager();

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

  private async persistMediaArtifact({
    job, bytes, mediaType, contentHash,
  }: { job: MediaJobRecord; bytes: Uint8Array; mediaType: string; contentHash: string }): Promise<string> {
    const maxBytes = job.kind === "model3d" ? MAX_MODEL3D_FILE_BYTES : MAX_MEDIA_FILE_BYTES;
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes || sha256Hex(bytes) !== contentHash) {
      throw new Error("Media artifact failed size or SHA-256 verification");
    }
    const root = this.artifactCacheRoot();
    await assertNoSymlinkPath(root, { leaf: "directory", allowMissing: true });
    const createdRoot = await mkdir(root, { recursive: true, mode: 0o700 });
    if (createdRoot) await syncDir(path.dirname(root));
    await assertNoSymlinkPath(root, { leaf: "directory" });
    const filename = artifactFilename(job, contentHash, mediaType);
    await createRestrictedWorkspaceOps(root).writeBytes(filename, bytes, { maxFileBytes: maxBytes });
    await syncDir(root);
    return path.join(root, filename);
  }

  private async readPersistedMediaArtifact(job: MediaJobRecord): Promise<Buffer> {
    if (!job.contentHash || !job.mediaType) throw new Error("The media operation has no verified artifact");
    const root = this.artifactCacheRoot();
    const filename = artifactFilename(job, job.contentHash, job.mediaType);
    if (job.localPath !== path.join(root, filename)) throw new Error("The cached media artifact has an invalid path");
    await assertNoSymlinkPath(root, { leaf: "directory" });
    const maxBytes = job.kind === "model3d" ? MAX_MODEL3D_FILE_BYTES : MAX_MEDIA_FILE_BYTES;
    const bytes = await createRestrictedWorkspaceOps(root).readBytes(filename, { maxFileBytes: maxBytes });
    if (!bytes.byteLength || sha256Hex(bytes) !== job.contentHash) {
      throw new Error("The cached media artifact failed SHA-256 verification");
    }
    return bytes;
  }

  private mediaArtifactOptions() {
    return {
      journal: this.getOrOpenMediaJobJournal(),
      persistArtifact: this.persistMediaArtifact.bind(this),
      readPersistedArtifact: this.readPersistedMediaArtifact.bind(this),
    };
  }

  subscribeMediaJobReady(listener: (notice: MediaJobReadyNotice) => void): () => void {
    return this.backgroundMediaJobs.subscribe(listener);
  }

  private formatCrossTurnMediaReceipts(projectId: string, toolSurface: HostToolSurface): string {
    try {
      const journal = this.getOrOpenMediaJobJournal();
      const jobs = journal.listJobs({ projectId, limit: 16 });
      const now = Date.now();
      const recentWindowMs = 30 * 60_000;
      const relevant = jobs.filter((job) => {
        if (job.status === "queued" || job.status === "claimed" || job.status === "submitted") return true;
        if (job.status === "unknown_outcome" && job.providerJobId) return true;
        if (job.collectionOptions?.outputPath) {
          const updatedAtMs = Date.parse(job.updatedAt);
          return Number.isFinite(updatedAtMs) && now - updatedAtMs <= recentWindowMs;
        }
        return false;
      });
      if (relevant.length === 0) return "";
      const lines = [
        "[Background Media Receipts for Current Project]",
        "Existing background/recent media operations recorded in PressMake host journal (reuse operationId via resume_media; do NOT resubmit duplicates):",
      ];
      for (const job of relevant.slice(0, 8)) {
        const out = job.collectionOptions?.outputPath
          ? `, outputPath=${JSON.stringify(job.collectionOptions.outputPath)}`
          : ", outputPath=<new workspace path matching the media format>";
        const resumeHint =
          toolSurface === "legacy"
            ? `pressmake_resume_media_operation(kind="${job.kind}", operationId="${job.idempotencyKey}"${out}, waitSeconds=0)`
            : `pressmake_asset(action="resume_media", kind="${job.kind}", operationId="${job.idempotencyKey}"${out}, waitSeconds=0)`;
        lines.push(`- [${job.status}] ${job.kind}${out} (${job.providerId}/${job.model}) -> ${resumeHint}`);
      }
      return lines.join("\n");
    } catch {
      return "";
    }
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

  private findCustomProvider(
    settings: AiSettings,
    providerId?: string,
  ): CustomProviderConfig | undefined {
    const trimmed = providerId?.trim();
    if (!trimmed) return undefined;
    if (isDeployCredentialId(trimmed)) throw new Error("Deployment credentials are reserved");
    return settings.customProviders?.find((p) => p.id === trimmed);
  }

  private resolveLlmEndpoint(
    settings: AiSettings,
    overrides?: {
      presetId?: ByokPresetId;
      providerId?: string;
      modelId?: string;
      baseUrl?: string;
      apiProtocol?: ByokApiProtocol;
    },
  ): ResolvedDesktopLlmEndpoint {
    const requestedProviderId = overrides?.providerId?.trim() || undefined;
    const savedCustom =
      this.findCustomProvider(settings, requestedProviderId) ??
      (!overrides?.presetId && !requestedProviderId
        ? this.findCustomProvider(settings, settings.byok.providerId)
        : undefined);

    if (savedCustom) {
      const sameAsSaved = settings.byok.providerId === savedCustom.id;
      const savedProfile = settings.byok.providerProfiles?.[savedCustom.id];
      const modelId =
        overrides?.modelId?.trim() ||
        (sameAsSaved ? settings.byok.modelId : undefined) ||
        savedProfile?.modelId ||
        savedCustom.llmModels[0] ||
        "default";
      const baseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl.trim() || undefined
          : savedCustom.baseUrl.trim();
      const apiProtocol = overrides?.apiProtocol ?? savedCustom.llmProtocol;
      return {
        presetId: "custom-openai",
        providerId: savedCustom.id,
        modelId,
        ...(baseUrl ? { baseUrl } : {}),
        apiProtocol,
        allowBaseUrlOverride: true,
        isCustomProvider: true,
        suggestedModels: savedCustom.llmModels,
      };
    }

    // Unsaved custom provider being tested/discovered directly from the "+ Add Provider" dialog
    if (
      requestedProviderId &&
      !BUILTIN_BYOK_PRESETS.has(requestedProviderId) &&
      requestedProviderId !== "custom-openai"
    ) {
      const baseUrl = overrides?.baseUrl?.trim() || undefined;
      return {
        presetId: "custom-openai",
        providerId: requestedProviderId,
        modelId: overrides?.modelId?.trim() || "default",
        ...(baseUrl ? { baseUrl } : {}),
        apiProtocol: overrides?.apiProtocol ?? "openai-completions",
        allowBaseUrlOverride: true,
        isCustomProvider: true,
      };
    }

    const requestedPresetId: ByokPresetId =
      overrides?.presetId ??
      (requestedProviderId && BUILTIN_BYOK_PRESETS.has(requestedProviderId)
        ? (requestedProviderId as ByokPresetId)
        : requestedProviderId === "custom-openai"
          ? "custom-openai"
          : settings.byok.presetId);
    const samePresetAsSaved =
      requestedPresetId === settings.byok.presetId &&
      (requestedPresetId !== "custom-openai" ||
        !requestedProviderId ||
        requestedProviderId === settings.byok.providerId);
    const savedProfile = settings.byok.providerProfiles?.[requestedPresetId];
    const effectiveModelId =
      overrides?.modelId ?? (samePresetAsSaved ? settings.byok.modelId : savedProfile?.modelId);

    const builtinProviderOverrideBaseUrl =
      requestedPresetId !== "custom-openai"
        ? settings.providers?.[requestedPresetId]?.baseUrl?.trim() || undefined
        : undefined;

    let effectiveBaseUrl: string | undefined;
    let allowBaseUrlOverride: boolean;
    if (requestedPresetId === "custom-openai") {
      effectiveBaseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl
          : samePresetAsSaved
            ? settings.byok.baseUrl
            : savedProfile?.baseUrl;
      allowBaseUrlOverride = true;
    } else {
      // Built-in providers ONLY accept their own provider-scoped override (or explicit test override),
      // NEVER inheriting a stale `byok.baseUrl` from `custom-openai`!
      effectiveBaseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl.trim() || undefined
          : builtinProviderOverrideBaseUrl;
      allowBaseUrlOverride = Boolean(effectiveBaseUrl);
    }

    const effectiveProtocol =
      overrides?.apiProtocol !== undefined
        ? overrides.apiProtocol
        : samePresetAsSaved
          ? settings.byok.apiProtocol
          : savedProfile?.apiProtocol;

    const resolved = resolveByokEndpointConfig({
      presetId: requestedPresetId,
      ...(requestedProviderId ? { providerId: requestedProviderId } : {}),
      ...(effectiveModelId !== undefined ? { modelId: effectiveModelId } : {}),
      ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
      ...(effectiveProtocol !== undefined ? { apiProtocol: effectiveProtocol } : {}),
      allowBaseUrlOverride,
    });
    return {
      presetId: resolved.presetId,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      apiProtocol: resolved.apiProtocol,
      allowBaseUrlOverride,
      isCustomProvider: false,
    };
  }

  async listByokModels(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  }): Promise<ByokModelDiscoveryResult> {
    const settings = await this.getSettings();
    const effective = this.resolveLlmEndpoint(settings, overrides);

    const apiKey = (await this.getAiSecret(effective.providerId)) ?? "";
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
      allowBaseUrlOverride: effective.allowBaseUrlOverride,
      ...(effective.suggestedModels?.length ? { suggestedModels: effective.suggestedModels } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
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

  private normalizeSettings(
    parsed: AiSettings,
    existingProfiles?: Record<string, ByokProviderProfile>,
  ): AiSettings {
    const customProviders = parsed.customProviders ?? [];
    const customProviderIds = new Set(customProviders.map((p) => p.id));
    const matchedCustom = customProviders.find((p) => p.id === parsed.byok.providerId);

    const resolved = matchedCustom
      ? {
          presetId: "custom-openai" as ByokPresetId,
          providerId: matchedCustom.id,
          modelId: parsed.byok.modelId?.trim() || matchedCustom.llmModels[0] || "default",
          baseUrl: parsed.byok.baseUrl?.trim() || matchedCustom.baseUrl.trim(),
          apiProtocol: parsed.byok.apiProtocol ?? matchedCustom.llmProtocol,
        }
      : resolveByokEndpointConfig({
          presetId: parsed.byok.presetId,
          providerId: parsed.byok.providerId,
          modelId: parsed.byok.modelId,
          ...(parsed.byok.baseUrl ? { baseUrl: parsed.byok.baseUrl } : {}),
          ...(parsed.byok.apiProtocol ? { apiProtocol: parsed.byok.apiProtocol } : {}),
        });

    const mergedProfiles: Record<string, ByokProviderProfile> = {};
    const mergeProfileEntry = (key: string, profile: ByokProviderProfile | undefined) => {
      if (!profile) return;
      const isCustom = key === "custom-openai" || customProviderIds.has(key);
      const cleanBaseUrl = isCustom && profile.baseUrl?.trim() ? profile.baseUrl.trim() : undefined;
      mergedProfiles[key] = {
        ...(profile.modelId?.trim() ? { modelId: profile.modelId.trim() } : {}),
        ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
        ...(profile.apiProtocol ? { apiProtocol: profile.apiProtocol } : {}),
        ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
      };
    };

    if (existingProfiles) {
      for (const [k, v] of Object.entries(existingProfiles)) {
        mergeProfileEntry(k, v);
      }
    }
    if (parsed.byok.providerProfiles) {
      for (const [k, v] of Object.entries(parsed.byok.providerProfiles)) {
        mergeProfileEntry(k, v);
      }
    }

    const activeProfileKey = matchedCustom ? matchedCustom.id : resolved.presetId;
    mergedProfiles[activeProfileKey] = {
      modelId: resolved.modelId,
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      apiProtocol: resolved.apiProtocol,
      ...(parsed.byok.thinkingLevel ? { thinkingLevel: parsed.byok.thinkingLevel } : {}),
    };

    const normalizedProviders = normalizeProviderOverrides(parsed.providers);

    const { customInstructions: rawCustomInstructions, ...parsedRest } = parsed;
    const trimmedCustomInstructions = rawCustomInstructions?.trim();

    const rawAcp = parsed.acp ?? DEFAULT_ACP_SETTINGS;
    const normalizedAcpAgents: Record<string, AcpAgentSettings> = {};
    for (const [id, cfg] of Object.entries(rawAcp.agents ?? {})) {
      normalizedAcpAgents[id] = {
        ...DEFAULT_ACP_AGENT_SETTINGS,
        ...(cfg ?? {}),
      };
    }
    if (!normalizedAcpAgents.antigravity) {
      normalizedAcpAgents.antigravity = { ...DEFAULT_ACP_AGENT_SETTINGS };
    }

    return {
      ...parsedRest,
      ...(trimmedCustomInstructions ? { customInstructions: trimmedCustomInstructions } : {}),
      byok: {
        presetId: resolved.presetId,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        apiProtocol: resolved.apiProtocol,
        ...(parsed.byok.thinkingLevel ? { thinkingLevel: parsed.byok.thinkingLevel } : {}),
        providerProfiles: mergedProfiles,
      },
      claudeCode: {
        ...DEFAULT_CLAUDE_CODE_SETTINGS,
        ...(parsed.claudeCode ?? {}),
      },
      acp: {
        activeAgentId: rawAcp.activeAgentId || "antigravity",
        agents: normalizedAcpAgents,
      },
      ...(normalizedProviders ? { providers: normalizedProviders } : {}),
      ...(parsed.customProviders !== undefined ? { customProviders: parsed.customProviders } : {}),
      ...(parsed.mediaDefaults !== undefined ? { mediaDefaults: parsed.mediaDefaults } : {}),
      media: {
        ...DEFAULT_MEDIA_GENERATION_SETTINGS,
        ...(parsed.media ?? {}),
      },
    };
  }

  private findCachedByokModelMetadata(
    presetId: ByokPresetId,
    providerId: string,
    modelId: string,
  ): { contextWindow?: number; maxTokens?: number; reasoning?: boolean; supportsImages?: boolean } | undefined {
    for (const entry of this.byokModelsCache.values()) {
      if (entry.result.providerId !== providerId && entry.result.presetId !== presetId) continue;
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
      this.cachedSettings ??= this.normalizeSettings(AiSettingsSchema.parse(JSON.parse(raw)));
    } catch {
      this.cachedSettings ??= this.normalizeSettings(AiSettingsSchema.parse({}));
    }
    return this.cachedSettings;
  }

  async saveSettings(raw: unknown, activeProjectId?: string): Promise<AiSettings> {
    const rawObj =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const hasByok = Object.hasOwn(rawObj, "byok") && rawObj.byok && typeof rawObj.byok === "object";
    const hasCodex = Object.hasOwn(rawObj, "codex") && rawObj.codex && typeof rawObj.codex === "object";
    const hasClaudeCode =
      Object.hasOwn(rawObj, "claudeCode") && rawObj.claudeCode && typeof rawObj.claudeCode === "object";
    const hasAcp = Object.hasOwn(rawObj, "acp") && rawObj.acp && typeof rawObj.acp === "object";
    const hasMedia =
      Object.hasOwn(rawObj, "media") && rawObj.media && typeof rawObj.media === "object";
    const hasProviders = Object.hasOwn(rawObj, "providers");
    const hasActiveEngine = Object.hasOwn(rawObj, "activeEngine");
    const hasCustomProviders = Object.hasOwn(rawObj, "customProviders");
    const hasMediaDefaults = Object.hasOwn(rawObj, "mediaDefaults");
    const hasCustomInstructions = Object.hasOwn(rawObj, "customInstructions");

    const parsedInput = AiSettingsSchema.parse(raw ?? {});
    if (hasCustomProviders) {
      validateCustomProviders(parsedInput.customProviders);
    }
    if (hasProviders) {
      normalizeProviderOverrides(parsedInput.providers);
    }

    const write = this.settingsWrites.then(async () => {
      const saved = await this.getSettings();
      const existingProfiles = saved.byok.providerProfiles ?? {};
      const nextCustomProviders = hasCustomProviders
        ? (parsedInput.customProviders ?? [])
        : saved.customProviders;
      if (nextCustomProviders) {
        validateCustomProviders(nextCustomProviders);
      }

      // Merge BYOK carefully so switching presets or updating another tab NEVER overwrites saved providerProfiles!
      let effectiveByok = parsedInput.byok;
      if (!hasByok) {
        effectiveByok = saved.byok;
      } else {
        const rawByok = rawObj.byok as Record<string, unknown>;
        const rawProviderId =
          typeof rawByok.providerId === "string" && rawByok.providerId.trim().length > 0
            ? rawByok.providerId.trim()
            : undefined;
        const matchedCustom = rawProviderId
          ? nextCustomProviders?.find((p) => p.id === rawProviderId)
          : undefined;

        const targetPreset: ByokPresetId = matchedCustom ? "custom-openai" : parsedInput.byok.presetId;
        const targetProfileKey = matchedCustom ? matchedCustom.id : targetPreset;
        const switchingPreset =
          targetPreset !== saved.byok.presetId ||
          (matchedCustom !== undefined && matchedCustom.id !== saved.byok.providerId);
        const incomingProfiles = parsedInput.byok.providerProfiles ?? {};
        const targetSavedProfile =
          incomingProfiles[targetProfileKey] ?? existingProfiles[targetProfileKey];
        const explicitModel =
          typeof rawByok.modelId === "string" && rawByok.modelId.trim().length > 0;
        const explicitBaseUrl = Object.hasOwn(rawByok, "baseUrl");
        const explicitProtocol = Object.hasOwn(rawByok, "apiProtocol");
        const explicitThinking = Object.hasOwn(rawByok, "thinkingLevel");
        const inheritOptionalFromProfile = switchingPreset || !explicitModel;

        if (matchedCustom) {
          effectiveByok = {
            ...parsedInput.byok,
            presetId: "custom-openai",
            providerId: matchedCustom.id,
            modelId:
              explicitModel
                ? parsedInput.byok.modelId
                : (targetSavedProfile?.modelId ?? matchedCustom.llmModels[0] ?? parsedInput.byok.modelId),
            baseUrl: explicitBaseUrl
              ? parsedInput.byok.baseUrl
              : (targetSavedProfile?.baseUrl ?? matchedCustom.baseUrl),
            apiProtocol: explicitProtocol
              ? parsedInput.byok.apiProtocol
              : (targetSavedProfile?.apiProtocol ?? matchedCustom.llmProtocol),
            ...(!explicitThinking && inheritOptionalFromProfile && targetSavedProfile?.thinkingLevel
              ? { thinkingLevel: targetSavedProfile.thinkingLevel }
              : {}),
          };
        } else {
          effectiveByok = {
            ...parsedInput.byok,
            ...(!explicitModel && targetSavedProfile?.modelId
              ? { modelId: targetSavedProfile.modelId }
              : {}),
            ...(!explicitBaseUrl &&
            inheritOptionalFromProfile &&
            targetPreset === "custom-openai" &&
            targetSavedProfile?.baseUrl
              ? { baseUrl: targetSavedProfile.baseUrl }
              : {}),
            ...(!explicitProtocol && inheritOptionalFromProfile && targetSavedProfile?.apiProtocol
              ? { apiProtocol: targetSavedProfile.apiProtocol }
              : {}),
            ...(!explicitThinking && inheritOptionalFromProfile && targetSavedProfile?.thinkingLevel
              ? { thinkingLevel: targetSavedProfile.thinkingLevel }
              : {}),
          };
        }
      }

      const projectPermissions = { ...saved.codex.projectPermissions };
      if (hasCodex && activeProjectId && Object.hasOwn(parsedInput.codex.projectPermissions, activeProjectId)) {
        Object.defineProperty(projectPermissions, activeProjectId, {
          value: parsedInput.codex.projectPermissions[activeProjectId],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }

      const nextProviders = hasProviders ? parsedInput.providers : saved.providers;
      const nextMediaDefaults = hasMediaDefaults ? parsedInput.mediaDefaults : saved.mediaDefaults;
      const nextCustomInstructions = hasCustomInstructions
        ? parsedInput.customInstructions?.trim()
        : saved.customInstructions;
      const { customInstructions: _ignoredCustomInstructions, ...parsedInputRest } = parsedInput;

      const savedAcp = saved.acp ?? DEFAULT_ACP_SETTINGS;
      let nextAcp = savedAcp;
      if (hasAcp) {
        const rawAcpObj = rawObj.acp as Record<string, unknown>;
        const rawAgentsObj =
          rawAcpObj.agents && typeof rawAcpObj.agents === "object" && !Array.isArray(rawAcpObj.agents)
            ? (rawAcpObj.agents as Record<string, unknown>)
            : null;
        const mergedAgents: Record<string, AcpAgentSettings> = { ...(savedAcp.agents ?? {}) };
        if (rawAgentsObj && parsedInput.acp?.agents) {
          for (const id of Object.keys(rawAgentsObj)) {
            const parsedAgent = parsedInput.acp.agents[id];
            if (parsedAgent) {
              mergedAgents[id] = {
                ...DEFAULT_ACP_AGENT_SETTINGS,
                ...parsedAgent,
              };
            }
          }
        }
        nextAcp = {
          activeAgentId: Object.hasOwn(rawAcpObj, "activeAgentId")
            ? (parsedInput.acp?.activeAgentId ?? savedAcp.activeAgentId)
            : savedAcp.activeAgentId,
          agents: mergedAgents,
        };
      }

      const mergedRaw: AiSettings = {
        ...parsedInputRest,
        activeEngine: hasActiveEngine ? parsedInput.activeEngine : saved.activeEngine,
        ...(nextCustomInstructions ? { customInstructions: nextCustomInstructions } : {}),
        byok: effectiveByok,
        codex: hasCodex ? { ...parsedInput.codex, projectPermissions } : { ...saved.codex, projectPermissions },
        claudeCode: hasClaudeCode
          ? { ...DEFAULT_CLAUDE_CODE_SETTINGS, ...(parsedInput.claudeCode ?? {}) }
          : (saved.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS }),
        acp: nextAcp,
        ...(nextProviders !== undefined ? { providers: nextProviders } : {}),
        ...(nextCustomProviders !== undefined ? { customProviders: nextCustomProviders } : {}),
        ...(nextMediaDefaults !== undefined ? { mediaDefaults: nextMediaDefaults } : {}),
        media: hasMedia
          ? { ...DEFAULT_MEDIA_GENERATION_SETTINGS, ...(parsedInput.media ?? {}) }
          : (saved.media ?? { ...DEFAULT_MEDIA_GENERATION_SETTINGS }),
      };

      const next = this.normalizeSettings(mergedRaw, existingProfiles);
      await mkdir(path.dirname(this.settingsPath), { recursive: true });
      const tmpPath = `${this.settingsPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        await rename(tmpPath, this.settingsPath);
      } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
      this.cachedSettings = next;
      this.codexProbe = {};
      this.claudeProbe = {};
      this.acpProbes.clear();
      if (hasProviders || hasCustomProviders) {
        this.byokModelsCache.clear();
      }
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

  async probeCodex(opts?: { binaryPath?: string; forceRefresh?: boolean }): Promise<CodexDiscoveryStatus> {
    const loaded = await this.getSettings();
    const savedPath = (this.cachedSettings ?? loaded).codex.binaryPath;
    const binaryPath = opts?.binaryPath ?? savedPath;
    const probe = () => probeCodexStatus(binaryPath ? { binaryPath } : undefined);
    if (binaryPath !== savedPath) return probe();
    return probeCli(this.codexProbe, opts?.forceRefresh || Boolean(opts?.binaryPath), probe);
  }

  async testByok(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  }): Promise<ByokConnectionTestResult> {
    const settings = await this.getSettings();
    const requestedId = overrides?.providerId?.trim() || "";
    const requestedCustom = this.findCustomProvider(settings, requestedId);
    const isVoxaMcp =
      requestedId === "voxa3d" || requestedCustom?.model3dProtocol === "voxa-3d-mcp";
    if (isVoxaMcp) {
      const providerId = requestedId || "voxa3d";
      const modelId =
        overrides?.modelId?.trim() ||
        requestedCustom?.model3dModels?.[0] ||
        DEFAULT_VOXA_MODEL;
      const baseUrl =
        overrides?.baseUrl?.trim() ||
        settings.providers?.[providerId]?.baseUrl?.trim() ||
        requestedCustom?.baseUrl?.trim() ||
        DEFAULT_VOXA_MCP_URL;
      const apiKey = (await this.getAiSecret(providerId))?.trim() || "";
      const keylessAllowed = isLoopbackBaseUrl(baseUrl);
      if (!apiKey && !keylessAllowed) {
        return {
          ok: false,
          latencyMs: 0,
          providerId,
          modelId,
          errorMessage: `尚未保存 "${providerId}" 的 API Key，请先填写并保存。`,
        };
      }
      const secrets = await this.collectAllStoredSecrets(apiKey);
      const probe = await testVoxaMcpConnection({
        protocol: "voxa-3d-mcp",
        providerId,
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        diagnosticSecrets: secrets,
      });
      const preview = probe.ok
        ? `Voxa3D MCP 鉴权通过（${probe.toolCount ?? 0} 个工具${probe.balanceSummary ? ` · ${probe.balanceSummary}` : ""}；未试跑生成）`
        : undefined;
      return {
        ok: probe.ok,
        latencyMs: probe.latencyMs,
        providerId,
        modelId,
        ...(preview ? { replyPreview: redactSecrets(preview, secrets) } : {}),
        ...(probe.errorMessage ? { errorMessage: redactSecrets(probe.errorMessage, secrets) } : {}),
      };
    }

    const llmProviderId = requestedId || (!overrides?.presetId ? settings.byok.providerId : "");
    const builtinMediaOnly = llmProviderId
      ? BUILTIN_PROVIDER_DEFINITIONS.find(
          (def) => def.id === llmProviderId && !def.capabilities.includes("llm"),
        )
      : undefined;
    if (builtinMediaOnly) {
      const modelId =
        overrides?.modelId?.trim() ||
        builtinMediaOnly.model3dModels?.[0] ||
        builtinMediaOnly.speechModels[0] ||
        builtinMediaOnly.sfxModels?.[0] ||
        builtinMediaOnly.musicModels?.[0] ||
        builtinMediaOnly.id;
      return {
        ok: false,
        latencyMs: 0,
        providerId: builtinMediaOnly.id,
        modelId,
        errorMessage: `服务商「${builtinMediaOnly.displayName}」仅用于媒体素材生成，不支持对话接口连通性测试；保存 API Key 后可直接用于对应素材生成。`,
      };
    }

    const effective = this.resolveLlmEndpoint(settings, overrides);

    const apiKey = (await this.getAiSecret(effective.providerId))?.trim() || "";
    const keylessAllowed = Boolean(effective.baseUrl && isLoopbackBaseUrl(effective.baseUrl));
    if (!apiKey && !keylessAllowed) {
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
      ...(effective.isCustomProvider ? {} : { presetId: effective.presetId }),
      providerId: effective.providerId,
      modelId: effective.modelId,
      ...(apiKey ? { apiKey } : {}),
      ...(effective.baseUrl ? { baseUrl: effective.baseUrl } : {}),
      apiProtocol: effective.apiProtocol,
      allowBaseUrlOverride: effective.allowBaseUrlOverride,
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
    playSession?: UnifiedHostToolCallbacks["playSession"],
    playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
  ): Promise<CodingRunResult> {
    const projectKey = codexProjectPoolKey(params.project.projectId, params.workspaceDir ?? params.request.workspaceDir);
    const token = params.turnToken;
    const pinned = token ? this.pinnedTurnSettings.get(token) : undefined;
    const settings = pinned?.projectKey === projectKey ? pinned.settings : await this.getSettings();
    const toolSurface = pinned?.projectKey === projectKey ? pinned.toolSurface :
      params.toolSurface ?? resolveDesktopToolSurface(process.env);
    if (token && pinned?.projectKey !== projectKey) {
      this.pinnedTurnSettings.set(token, { projectKey, settings, toolSurface });
    }

    const allSecrets = await this.collectAllStoredSecrets();
    let byokEffective: ResolvedDesktopLlmEndpoint | null = null;
    let byokApiKey = "";
    if (settings.activeEngine === "pi-byok") {
      byokEffective = this.resolveLlmEndpoint(settings);
      const customProvider = this.findCustomProvider(settings, byokEffective.providerId);
      const isDisabledCustom = Boolean(customProvider && customProvider.enabled === false);
      const isDisabledBuiltin = settings.providers?.[byokEffective.providerId]?.enabled === false;
      if (isDisabledCustom || isDisabledBuiltin) {
        throw new Error("服务商已停用，请在「设置 → 服务商」中启用后再使用。");
      }
      byokApiKey = (await this.getAiSecret(byokEffective.providerId))?.trim() || "";
      const managedGateway = detectManagedCloudGateway(settings);
      const matchesManagedGateway = Boolean(
        managedGateway.configured &&
          managedGateway.gatewayUrl &&
          byokEffective.baseUrl &&
          normalizeManagedGatewayUrl(byokEffective.baseUrl) === managedGateway.gatewayUrl,
      );
      const keylessAllowed =
        Boolean(byokEffective.baseUrl && isLoopbackBaseUrl(byokEffective.baseUrl)) ||
        matchesManagedGateway;
      if (!byokApiKey && !keylessAllowed) {
        throw new Error(
          `尚未配置 "${byokEffective.providerId}" 的 API Key：请打开「设置 → 服务商」填入 Key，或切换到本机 Codex / Claude Code / Antigravity / 本地免 Key 服务商。`,
        );
      }
      if (byokApiKey && !allSecrets.includes(byokApiKey)) allSecrets.push(byokApiKey);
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
      const configuredProviders = await this.listAiCredentialIds();
      const mediaCaps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });

      const noticeScope = params.request.attemptId;
      const hostToolCallbacks: UnifiedHostToolCallbacks = {
        toolSurface,
        libraryRoots: this.libraryRoots,
        mediaOperationScope: token ?? params.request.attemptId,
        getMediaCollectionOptions: (kind, operationId) =>
          this.getOrOpenMediaJobJournal().getJobByOperationId(params.project.projectId, kind, operationId)?.collectionOptions ?? null,
        drainMediaReadyNotices: () =>
          this.backgroundMediaJobs.drainNotices({
            projectId: params.project.projectId,
          }),
        resumeMediaOperation: (kind, operationId, resumeSignal, opts) =>
          this.resumeMediaOperation(params.project.projectId, kind, operationId, resumeSignal ?? signal, {
            ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
            noticeScope,
          }),
        ...(params.project.engineId === "godot-4" && this.godotToolsProvider
          ? { godot: this.godotToolsProvider(params.request.workspaceDir, signal) }
          : {}),
        ...(playtestCandidate ? { playtestCandidate } : {}),
        ...(playSession ? { playSession } : {}),
        ...(mediaCaps.imageAvailable
          ? {
              generateImage: (args) =>
                this.generateImageOperationWithSettings(
                  settings,
                  {
                    projectId: params.project.projectId,
                    ...(args.operationId ? { idempotencyKey: args.operationId } : {}),
                    prompt: args.prompt,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.modelId ? { modelId: args.modelId } : {}),
                    ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
                    ...(args.transparentBackground !== undefined
                      ? { transparentBackground: args.transparentBackground }
                      : {}),
                    ...(args.referenceImages ? { referenceImages: args.referenceImages } : {}),
                    ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                  },
                  args.signal ?? signal,
                  {
                    ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                    noticeScope,
                  },
                ),
            }
          : {}),
        ...(mediaCaps.speechAvailable
          ? {
              generateTts: (args) =>
                this.generateTtsOperationWithSettings(
                  settings,
                  {
                    projectId: params.project.projectId,
                    ...(args.operationId ? { idempotencyKey: args.operationId } : {}),
                    text: args.text,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.voice ? { voice: args.voice } : {}),
                    ...(args.stylePrompt ? { stylePrompt: args.stylePrompt } : {}),
                    ...(args.model ? { model: args.model } : {}),
                    ...(args.speakers ? { speakers: args.speakers } : {}),
                    ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                  },
                  args.signal ?? signal,
                  {
                    ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                    noticeScope,
                  },
                ),
            }
          : {}),
        ...(mediaCaps.sfxAvailable
          ? {
              generateSfx: (args) =>
                this.generateAudioWithSettings(
                  "sfx",
                  settings,
                  {
                    projectId: params.project.projectId,
                    prompt: args.prompt,
                    idempotencyKey: args.operationId,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.model ? { model: args.model } : {}),
                    ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
                    ...(args.promptInfluence !== undefined ? { promptInfluence: args.promptInfluence } : {}),
                    ...(args.loop !== undefined ? { loop: args.loop } : {}),
                    ...(args.preset ? { preset: args.preset } : {}),
                    ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                  },
                  args.signal ?? signal,
                  {
                    ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                    noticeScope,
                  },
                ),
            }
          : {}),
        ...(mediaCaps.musicAvailable
          ? {
              generateMusic: (args) =>
                this.generateAudioWithSettings(
                  "music",
                  settings,
                  {
                    projectId: params.project.projectId,
                    prompt: args.prompt,
                    idempotencyKey: args.operationId,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.model ? { model: args.model } : {}),
                    ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
                    ...(args.instrumental !== undefined ? { instrumental: args.instrumental } : {}),
                    ...(args.loop !== undefined ? { loop: args.loop } : {}),
                    ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                  },
                  args.signal ?? signal,
                  {
                    ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                    noticeScope,
                  },
                ),
            }
          : {}),
        ...(mediaCaps.model3dAvailable
          ? {
              generateModel3d: (args) =>
                this.generateModel3dWithSettings(
                  settings,
                  {
                    projectId: params.project.projectId,
                    prompt: args.prompt,
                    idempotencyKey: args.operationId,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.modelId ? { modelId: args.modelId } : {}),
                    ...(args.mode ? { mode: args.mode } : {}),
                    ...(args.referenceImage ? { referenceImage: args.referenceImage } : {}),
                    ...(args.targetPolycount !== undefined ? { targetPolycount: args.targetPolycount } : {}),
                    ...(args.texture !== undefined ? { texture: args.texture } : {}),
                    ...(args.pbr !== undefined ? { pbr: args.pbr } : {}),
                    ...(args.rig !== undefined ? { rig: args.rig } : {}),
                    ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                  },
                  args.signal ?? signal,
                  {
                    ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                    noticeScope,
                  },
                ),
            }
          : {}),
      };

      const turnMode = params.request.mode ?? "execute";
      const isExecuteMode = turnMode === "execute";
      const effectiveHostToolCallbacks = turnMode === "text" ? undefined : hostToolCallbacks;
      const unifiedToolGuidance =
        toolSurface === "unified" && turnMode !== "text"
          ? formatUnifiedToolGuidance({
              mode: turnMode,
              engineId: params.project.engineId,
              toolSurface,
              callbacks: effectiveHostToolCallbacks,
            })
          : "";
      const pendingMediaContext = isExecuteMode
        ? this.formatCrossTurnMediaReceipts(params.project.projectId, toolSurface)
        : "";
      const globalInstructions = settings.customInstructions?.trim();
      const effectiveSystemPrompt = [
        params.request.systemPrompt,
        unifiedToolGuidance,
        pendingMediaContext,
        globalInstructions ? `[Global Creator Custom Instructions]\n${globalInstructions}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const effectiveRequest = {
        ...params.request,
        systemPrompt: effectiveSystemPrompt,
        signal,
      };
      let result: CodingRunResult;
      if (settings.activeEngine === "codex-cli") {
        if (!settings.codex.enabled) {
          throw new Error("本机 Codex CLI 尚未启用，请在「设置 → 对话大脑」中先开启连接。");
        }
        const sandboxBaseDir = path.join(app.getPath("userData"), "codex-work");
        const allPermissions = settings.codex.projectPermissions;
        const permissions = CodexProjectPermissionsSchema.parse(
          isExecuteMode && Object.hasOwn(allPermissions, params.project.projectId)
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
          ...(settings.codex.serviceTier ? { serviceTier: settings.codex.serviceTier } : {}),
          imageGenerationEnabled: settings.codex.imageGenerationEnabled,
          webSearchMode: settings.codex.webSearchMode,
          shellNetworkMode: permissions.shellNetworkMode,
          allowedMcpServers: permissions.allowedMcpServers,
          serverPool: this.codexPool,
          projectKey: params.project.projectId,
          engineId: params.project.engineId,
          toolSurface,
          sandboxBaseDir,
          ...(params.workspaceDir ? { projectDir: params.workspaceDir } : {}),
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        if (isExecuteMode) {
          this.codexAttempts.delete(attemptKey);
          this.codexAttempts.set(attemptKey, { session: activeSession, ...(token ? { turnToken: token } : {}) });
          if (this.codexAttempts.size > 32) {
            const oldest = this.codexAttempts.keys().next().value;
            if (oldest) this.codexAttempts.delete(oldest);
          }
        }
        result = await activeSession.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks, {
          toolSurface,
        });
      } else if (settings.activeEngine === "claude-code") {
        const claudeCfg: NonNullable<AiSettings["claudeCode"]> = {
          ...DEFAULT_CLAUDE_CODE_SETTINGS,
          ...(settings.claudeCode ?? {}),
        };
        if (!claudeCfg.enabled) {
          throw new Error("本机 Claude Code CLI 尚未启用，请在「设置 → 对话大脑」中先开启连接。");
        }
        const session = new ClaudeCodeCodingSession({
          ...(claudeCfg.binaryPath ? { binaryPath: claudeCfg.binaryPath } : {}),
          ...(claudeCfg.modelId ? { modelId: claudeCfg.modelId } : {}),
          ...(claudeCfg.effort ? { effort: claudeCfg.effort } : {}),
          permissionMode: claudeCfg.permissionMode,
          engineId: params.project.engineId,
          ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks);
      } else if (settings.activeEngine === "acp-cli") {
        const acpSettings = settings.acp ?? DEFAULT_ACP_SETTINGS;
        const agentId = acpSettings.activeAgentId || "antigravity";
        const profile = getAcpAgentProfile(agentId);
        if (!profile) {
          throw new Error(`未找到 ACP 编程代理配置 "${agentId}"。`);
        }
        const agentCfg: AcpAgentSettings = {
          ...DEFAULT_ACP_AGENT_SETTINGS,
          ...(acpSettings.agents?.[agentId] ?? {}),
        };
        if (!agentCfg.enabled) {
          throw new Error(
            `本机 ${profile.displayName} 尚未启用，请在「设置 → 对话大脑」中先开启连接。`,
          );
        }
        const runtimeStateDir = path.join(path.dirname(this.settingsPath), "acp-runtime");
        const session = new AcpCodingSession({
          agentId: profile.id,
          ...(agentCfg.binaryPath ? { binaryPath: agentCfg.binaryPath } : {}),
          ...(agentCfg.modelId ? { modelId: agentCfg.modelId } : {}),
          ...(agentCfg.effort ? { effort: agentCfg.effort } : {}),
          permissionMode: agentCfg.permissionMode,
          sandbox: agentCfg.sandbox,
          engineId: params.project.engineId,
          toolSurface,
          runtimeStateDir,
          projectId: params.project.projectId,
          ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks);
      } else {
        const cachedMeta = this.findCachedByokModelMetadata(
          byokEffective!.presetId,
          byokEffective!.providerId,
          byokEffective!.modelId,
        );
        // Omit presetId when using a custom provider or explicit built-in baseUrl override so PiCodingSession honors baseUrl directly.
        const useDirectEndpoint =
          byokEffective!.isCustomProvider ||
          (byokEffective!.allowBaseUrlOverride && Boolean(byokEffective!.baseUrl));
        const session = new PiCodingSession({
          cwd: params.request.workspaceDir,
          ...(useDirectEndpoint ? {} : { presetId: byokEffective!.presetId }),
          provider: byokEffective!.providerId,
          modelId: byokEffective!.modelId,
          ...(byokEffective!.baseUrl ? { baseUrl: byokEffective!.baseUrl } : {}),
          apiProtocol: byokEffective!.apiProtocol,
          ...(settings.byok.thinkingLevel ? { thinkingLevel: settings.byok.thinkingLevel } : {}),
          ...(cachedMeta ? { modelMetadata: cachedMeta } : {}),
          ...(byokApiKey ? { apiKey: byokApiKey } : {}),
          engineId: params.project.engineId,
          ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run(effectiveRequest, safeOnEvent);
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
    const loaded = await this.getSettings();
    const savedPath = (this.cachedSettings ?? loaded).claudeCode?.binaryPath;
    const binaryPath = opts?.binaryPath ?? savedPath;
    const probe = () => probeClaudeCodeStatus(binaryPath ? { binaryPath } : undefined);
    if (binaryPath !== savedPath) return probe();
    return probeCli(this.claudeProbe, opts?.forceRefresh || Boolean(opts?.binaryPath), probe);
  }

  async probeAcpAgent(opts?: {
    agentId?: string;
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<AcpDiscoveryStatus> {
    const loaded = await this.getSettings();
    const settings = this.cachedSettings ?? loaded;
    const agentId = opts?.agentId?.trim() || settings.acp?.activeAgentId || "antigravity";
    const profile = getAcpAgentProfile(agentId);
    if (!profile) {
      throw new Error(`不支持的 ACP 代理：${agentId}`);
    }
    const savedPath = settings.acp?.agents?.[profile.id]?.binaryPath;
    const binaryPath = opts?.binaryPath ?? savedPath;
    const probe = () => probeAcpAgentStatus(profile, binaryPath ? { binaryPath } : {});
    if (binaryPath !== savedPath) return probe();
    let state = this.acpProbes.get(profile.id);
    if (!state) {
      state = {};
      this.acpProbes.set(profile.id, state);
    }
    return probeCli(state, opts?.forceRefresh || Boolean(opts?.binaryPath), probe);
  }

  async getMediaCapabilities(): Promise<MediaCapabilitiesStatus> {
    const settings = await this.getSettings();
    const configuredProviders = await this.listAiCredentialIds();
    return resolveMediaCapabilitiesStatus({ settings, configuredProviders });
  }

  private resolveTargetImageProvider(
    settings: AiSettings,
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;

    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider) {
        throw new Error(`未找到生图服务商 "${cleanProviderId}"，请先在「设置 → 服务商」中添加。`);
      }
      if (!provider.capabilities.includes("image") || !provider.imageProtocol) {
        throw new Error(`服务商「${provider.displayName}」不支持图片生成能力。`);
      }
      if (
        !provider.connected ||
        !provider.enabled ||
        (provider.id === "codex-cli" && !settings.codex.imageGenerationEnabled)
      ) {
        throw new Error(
          `服务商「${provider.displayName}」尚未连接或已停用，请先在「设置 → 服务商」中检查配置。`,
        );
      }
      const modelId = cleanModelId || provider.imageModels[0] || "";
      if (!modelId) {
        throw new Error(`服务商「${provider.displayName}」未配置可用生图模型 ID，请先在设置中填写。`);
      }
      return { provider, modelId };
    }

    if (cleanModelId) {
      const matched = caps.availableModels.image.find((m) => m.modelId === cleanModelId);
      if (matched) {
        const provider = providersById.get(matched.providerId);
        if (provider) return { provider, modelId: matched.modelId };
      }
    }

    const configuredImage = caps.configuredDefaults.image;
    if (configuredImage) {
      const configuredProvider = providersById.get(configuredImage.providerId);
      const configuredReady = Boolean(
        configuredProvider &&
          configuredProvider.connected &&
          configuredProvider.enabled &&
          configuredProvider.imageProtocol &&
          (configuredProvider.id !== "codex-cli" || settings.codex.imageGenerationEnabled),
      );
      if (configuredReady && configuredProvider) {
        return {
          provider: configuredProvider,
          modelId: cleanModelId || configuredImage.modelId || configuredProvider.imageModels[0] || "",
        };
      }
    }

    if (caps.resolvedDefaults.image) {
      const resolvedProvider = providersById.get(caps.resolvedDefaults.image.providerId);
      if (resolvedProvider) {
        return {
          provider: resolvedProvider,
          modelId: cleanModelId || caps.resolvedDefaults.image.modelId,
        };
      }
    }

    throw new Error(
      "尚未连接支持图片生成的服务商：请先在「设置 → 服务商」连接支持图片能力的服务商（如 OpenAI、Google Gemini、OpenRouter、本机 Codex 或自定义生图网关）。",
    );
  }

  private resolveTargetSpeechProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;

    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider) {
        throw new Error(`未找到配音服务商 "${cleanProviderId}"，请先在「设置 → 服务商」中添加。`);
      }
      if (!provider.capabilities.includes("speech") || !provider.speechProtocol) {
        throw new Error(`服务商「${provider.displayName}」不支持语音合成（配音）能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(
          `服务商「${provider.displayName}」尚未连接或已停用，请先在「设置 → 服务商」中检查配置。`,
        );
      }
      const modelId = cleanModelId || provider.speechModels[0] || "";
      if (!modelId) {
        throw new Error(`服务商「${provider.displayName}」未配置可用配音模型 ID，请先在设置中填写。`);
      }
      return { provider, modelId };
    }

    if (cleanModelId) {
      const matched = caps.availableModels.speech.find((m) => m.modelId === cleanModelId);
      if (matched) {
        const provider = providersById.get(matched.providerId);
        if (provider) return { provider, modelId: matched.modelId };
      }
    }

    const configuredSpeech = caps.configuredDefaults.speech;
    if (configuredSpeech) {
      const configuredProvider = providersById.get(configuredSpeech.providerId);
      if (
        configuredProvider &&
        configuredProvider.connected &&
        configuredProvider.enabled &&
        configuredProvider.speechProtocol
      ) {
        return {
          provider: configuredProvider,
          modelId: cleanModelId || configuredSpeech.modelId || configuredProvider.speechModels[0] || "",
        };
      }
    }

    if (caps.resolvedDefaults.speech) {
      const resolvedProvider = providersById.get(caps.resolvedDefaults.speech.providerId);
      if (resolvedProvider) {
        return {
          provider: resolvedProvider,
          modelId: cleanModelId || caps.resolvedDefaults.speech.modelId,
        };
      }
    }

    throw new Error(
      "尚未连接支持配音的服务商：请先在「设置 → 服务商」连接支持语音合成能力的服务商（如 OpenAI、Google Gemini 或自定义 TTS 网关）。",
    );
  }

  private async readImageJob(job: MediaJobRecord): Promise<ImageAssetGenerationOutcome> {
    const provider = job.providerId;
    const model = job.model;
    if (job.status !== "completed") {
      if (job.status === "failed") {
        return {
          outcome: "failed",
          provider,
          model,
          retryable: job.confirmedNotExecuted,
          errorMessage: job.errorMessage ?? "Image generation failed",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      if (job.status === "unknown_outcome") {
        return {
          outcome: "unknown_outcome",
          provider,
          model,
          errorMessage: job.errorMessage ?? "Image generation outcome is pending reconciliation",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      return {
        outcome: "pending",
        provider,
        model,
        jobId: job.jobId,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      };
    }
    const bytes = await this.readPersistedMediaArtifact(job);
    const meta = JSON.parse(job.resultJson ?? "{}") as {
      appliedArtDirection?: boolean;
      transparentBackground?: boolean;
    };
    const mediaType =
      job.mediaType === "image/jpeg" || job.mediaType === "image/webp" ? job.mediaType : "image/png";
    return {
      outcome: "completed",
      bytesBase64: bytes.toString("base64"),
      mediaType,
      provider,
      model,
      costUsd: job.costUsd,
      ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      ...(meta.appliedArtDirection !== undefined ? { appliedArtDirection: meta.appliedArtDirection } : {}),
      ...(meta.transparentBackground !== undefined ? { transparentBackground: meta.transparentBackground } : {}),
    };
  }

  private async readSpeechJob(job: MediaJobRecord): Promise<SpeechAssetGenerationOutcome> {
    const provider = job.providerId;
    const model = job.model;
    if (job.status !== "completed") {
      if (job.status === "failed") {
        return {
          outcome: "failed",
          provider,
          model,
          retryable: job.confirmedNotExecuted,
          errorMessage: job.errorMessage ?? "Speech synthesis failed",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      if (job.status === "unknown_outcome") {
        return {
          outcome: "unknown_outcome",
          provider,
          model,
          errorMessage: job.errorMessage ?? "Speech synthesis outcome is pending reconciliation",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      return {
        outcome: "pending",
        provider,
        model,
        jobId: job.jobId,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      };
    }
    const bytes = await this.readPersistedMediaArtifact(job);
    const meta = JSON.parse(job.resultJson ?? "{}") as {
      voice?: string;
      sampleRate?: number;
      durationSec?: number;
    };
    const parsed = TtsGenerationResultSchema.parse({
      provider,
      model,
      voice: meta.voice || "default",
      mediaType: job.mediaType,
      costUsd: job.costUsd,
      bytesBase64: bytes.toString("base64"),
      sampleRate: meta.sampleRate ?? 24000,
      durationSec: meta.durationSec ?? 0,
    });
    return {
      outcome: "completed",
      ...parsed,
      ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
    };
  }

  private async generateImageOperationWithSettings(
    settings: AiSettings,
    params: MainImageGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<ImageAssetGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("Image generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const configuredProviders = await this.listAiCredentialIds();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = this.resolveTargetImageProvider(
      settings,
      caps,
      params.providerId,
      params.modelId,
    );
    const protocol = provider.imageProtocol!;
    const apiKey = (await this.getAiSecret(provider.id))?.trim() || "";
    const keylessAllowed =
      !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
    if (!apiKey && !keylessAllowed) {
      throw new Error(
        `服务商「${provider.displayName}」尚未保存 API Key，请先在「设置 → 服务商」中填写并保存。`,
      );
    }

    const allSecrets = await this.collectAllStoredSecrets(apiKey);
    const safeText = (text: string) => redactMediaProviderText(redactSecrets(text, allSecrets), allSecrets);

    const runUnjournaled = async (execSignal: AbortSignal): Promise<ImageAssetGenerationOutcome> => {
      try {
        const res = await generateImageViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          prompt: params.prompt,
          ...(modelId ? { model: modelId } : {}),
          ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
          ...(params.transparentBackground !== undefined
            ? { transparentBackground: params.transparentBackground }
            : {}),
          ...(params.referenceImages ? { referenceImages: params.referenceImages } : {}),
          ...(settings.codex.binaryPath ? { codexBinaryPath: settings.codex.binaryPath } : {}),
          codexImageImpl: generateImageWithCodex,
          signal: execSignal,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        return {
          outcome: "completed",
          bytesBase64: res.bytesBase64,
          mediaType: res.mediaType,
          provider: res.provider,
          model: res.model,
          costUsd: res.costUsd,
          ...(params.collectionOptions?.appliedArtDirection !== undefined
            ? { appliedArtDirection: params.collectionOptions.appliedArtDirection }
            : {}),
          ...(params.transparentBackground !== undefined
            ? { transparentBackground: params.transparentBackground }
            : {}),
        };
      } catch (err) {
        const msg = safeText(err instanceof Error ? err.message : String(err));
        const sanitized = new Error(msg);
        if (err instanceof Error && err.name) sanitized.name = err.name;
        throw sanitized;
      }
    };

    if (!params.projectId || !params.idempotencyKey) {
      return runUnjournaled(signal);
    }

    const operationId = MediaOperationIdSchema.parse(params.idempotencyKey);
    const referenceDigests = (params.referenceImages ?? []).map((ref) => ({
      sha256: sha256Hex(Buffer.from(ref.dataBase64, "base64")),
      mediaType: ref.mediaType ?? null,
      role: ref.role ?? null,
    }));
    const requestFingerprint = computeCanonicalFingerprint({
      provider: provider.id,
      modelId: modelId ?? null,
      protocol,
      baseUrl: provider.baseUrl ?? null,
      prompt: params.prompt,
      aspectRatio: params.aspectRatio ?? null,
      transparentBackground: params.transparentBackground ?? false,
      references: referenceDigests,
    });
    signal.throwIfAborted();
    const journal = this.getOrOpenMediaJobJournal();
    const claim = journal.enqueueSubmission({
      projectId: params.projectId,
      kind: "image",
      providerId: safeText(provider.id),
      providerAccountId: provider.id,
      model: safeText(modelId || provider.id),
      idempotencyKey: operationId,
      operationScoped: true,
      requestFingerprint,
      ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
    });

    const makeImagePending = ({
      jobId,
      provider: p,
      model: m,
      providerJobId,
      progressPct,
      elapsedMs,
    }: BackgroundMediaJobSnapshot): ImageAssetGenerationOutcome => ({
      outcome: "pending",
      provider: p,
      model: m,
      jobId,
      ...(providerJobId ? { providerJobId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      elapsedMs,
    });

    if (claim.action === "in_progress") {
      const attached = await this.backgroundMediaJobs.attachIfActive<ImageAssetGenerationOutcome>(claim.job.jobId, {
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        makePending: makeImagePending,
      });
      if (attached.found) return attached.result;
      return this.readImageJob(journal.resumeJob(claim.job.jobId).job);
    }
    if (claim.action !== "submit") {
      return this.readImageJob(claim.job);
    }

    let job = claim.job;
    const runJournaledImage = async (execSignal: AbortSignal): Promise<ImageAssetGenerationOutcome> => {
      if (job.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(job.jobId, { expectedVersion: job.version });
        job = transitioned.job;
        if (!transitioned.claimed) return this.readImageJob(job);
      }
      try {
        const res = await generateImageViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          prompt: params.prompt,
          ...(modelId ? { model: modelId } : {}),
          ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
          ...(params.transparentBackground !== undefined
            ? { transparentBackground: params.transparentBackground }
            : {}),
          ...(params.referenceImages ? { referenceImages: params.referenceImages } : {}),
          ...(settings.codex.binaryPath ? { codexBinaryPath: settings.codex.binaryPath } : {}),
          codexImageImpl: generateImageWithCodex,
          signal: execSignal,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        const bytes = Buffer.from(res.bytesBase64, "base64");
        const contentHash = sha256Hex(bytes);
        const localPath = await this.persistMediaArtifact({ job, bytes, mediaType: res.mediaType, contentHash });
        const appliedArtDirection = params.collectionOptions?.appliedArtDirection;
        const transparentBackground = params.transparentBackground ?? params.collectionOptions?.transparentBackground;
        job = journal.recordCompleted(job.jobId, {
          localPath,
          contentHash,
          mediaType: res.mediaType,
          costUsd: res.costUsd,
          resultJson: JSON.stringify({
            ...(appliedArtDirection !== undefined ? { appliedArtDirection } : {}),
            ...(transparentBackground !== undefined ? { transparentBackground } : {}),
          }),
          expectedVersion: job.version,
        });
        return {
          outcome: "completed",
          bytesBase64: res.bytesBase64,
          mediaType: res.mediaType,
          provider: job.providerId,
          model: job.model,
          costUsd: res.costUsd,
          ...(appliedArtDirection !== undefined ? { appliedArtDirection } : {}),
          ...(transparentBackground !== undefined ? { transparentBackground } : {}),
        };
      } catch (err) {
        const failure = {
          errorMessage: safeText(err instanceof Error ? err.message : String(err)),
          expectedVersion: job.version,
        };
        const updated = isConfirmedNotExecutedMediaError(err)
          ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: true })
          : journal.recordUnknownOutcome(job.jobId, failure);
        return this.readImageJob(updated);
      }
    };

    return this.backgroundMediaJobs.runOrAttach<ImageAssetGenerationOutcome>({
      key: job.jobId,
      projectId: params.projectId,
      kind: "image",
      operationId,
      provider: job.providerId,
      model: job.model,
      providerAccountId: job.providerAccountId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      start: ({ signal: jobSignal }) => runJournaledImage(jobSignal),
      makePending: makeImagePending,
      classifyOutcome: classifyMediaOutcome,
    });
  }

  private async generateImageWithSettings(
    settings: AiSettings,
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const outcome = await this.generateImageOperationWithSettings(settings, params, signal);
    if (outcome.outcome !== "completed") {
      throw new Error(
        "errorMessage" in outcome && outcome.errorMessage
          ? outcome.errorMessage
          : `Image generation ended with status "${outcome.outcome}"`,
      );
    }
    return {
      bytesBase64: outcome.bytesBase64,
      mediaType: outcome.mediaType,
      provider: outcome.provider,
      model: outcome.model,
      costUsd: outcome.costUsd ?? 0,
      ...(outcome.providerJobId ? { providerJobId: outcome.providerJobId } : {}),
    };
  }

  async generateImage(
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const settings = await this.getSettings();
    return this.generateImageWithSettings(settings, params, signal);
  }

  async generateImageOperation(
    params: MainImageGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<ImageAssetGenerationOutcome> {
    const settings = await this.getSettings();
    return this.generateImageOperationWithSettings(settings, params, signal, opts);
  }

  async recoverWorkerImage(projectId: string, operationId: string, signal: AbortSignal): Promise<ImageAssetGenerationOutcome> {
    signal.throwIfAborted();
    const journal = this.getOrOpenMediaJobJournal();
    const job = journal.getJobByOperationId(projectId, "image", MediaOperationIdSchema.parse(operationId));
    if (job) return this.readImageJob(journal.resumeJob(job.jobId).job);
    return {
      outcome: "unknown_outcome", provider: "media-router", model: "auto-image",
      errorMessage: "No image receipt is available in the media journal",
    };
  }

  private async generateTtsOperationWithSettings(
    settings: AiSettings,
    params: MainTtsGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<SpeechAssetGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("TTS generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const configuredProviders = await this.listAiCredentialIds();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = this.resolveTargetSpeechProvider(
      caps,
      params.providerId,
      params.model,
    );
    const protocol = provider.speechProtocol!;
    const apiKey = (await this.getAiSecret(provider.id))?.trim() || "";
    const keylessAllowed =
      !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
    if (!apiKey && !keylessAllowed) {
      throw new Error(
        `服务商「${provider.displayName}」尚未保存 API Key，请先在「设置 → 服务商」中填写并保存。`,
      );
    }

    const legacyGeminiVoice =
      protocol === "gemini-tts" ? settings.media?.geminiTtsVoice?.trim() || undefined : undefined;
    const effectiveVoice =
      params.voice?.trim() ||
      settings.mediaDefaults?.defaultSpeechVoice?.trim() ||
      legacyGeminiVoice ||
      provider.defaultSpeechVoice?.trim() ||
      (protocol === "gemini-tts" ? "Sadaltager" : "coral");

    const allSecrets = await this.collectAllStoredSecrets(apiKey);
    const safeText = (text: string) => redactMediaProviderText(redactSecrets(text, allSecrets), allSecrets);

    const runUnjournaled = async (execSignal: AbortSignal): Promise<SpeechAssetGenerationOutcome> => {
      try {
        const res = await generateSpeechViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          text: params.text,
          voice: effectiveVoice,
          ...(params.stylePrompt ? { stylePrompt: params.stylePrompt } : {}),
          ...(modelId ? { model: modelId } : {}),
          ...(params.speakers ? { speakers: params.speakers } : {}),
          signal: execSignal,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        return { outcome: "completed", ...res };
      } catch (err) {
        const msg = safeText(err instanceof Error ? err.message : String(err));
        const sanitized = new Error(msg);
        if (err instanceof Error && err.name) sanitized.name = err.name;
        throw sanitized;
      }
    };

    if (!params.projectId || !params.idempotencyKey) {
      return runUnjournaled(signal);
    }

    const operationId = MediaOperationIdSchema.parse(params.idempotencyKey);
    const requestFingerprint = computeCanonicalFingerprint({
      provider: provider.id,
      modelId: modelId ?? null,
      protocol,
      baseUrl: provider.baseUrl ?? null,
      text: params.text,
      voice: effectiveVoice,
      stylePrompt: params.stylePrompt ?? null,
      speakers: params.speakers ?? null,
    });
    signal.throwIfAborted();
    const journal = this.getOrOpenMediaJobJournal();
    const claim = journal.enqueueSubmission({
      projectId: params.projectId,
      kind: "speech",
      providerId: safeText(provider.id),
      providerAccountId: provider.id,
      model: safeText(modelId || provider.id),
      idempotencyKey: operationId,
      operationScoped: true,
      requestFingerprint,
      ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
    });

    const makeSpeechPending = ({
      jobId,
      provider: p,
      model: m,
      providerJobId,
      progressPct,
      elapsedMs,
    }: BackgroundMediaJobSnapshot): SpeechAssetGenerationOutcome => ({
      outcome: "pending",
      provider: p,
      model: m,
      jobId,
      ...(providerJobId ? { providerJobId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      elapsedMs,
    });

    if (claim.action === "in_progress") {
      const attached = await this.backgroundMediaJobs.attachIfActive<SpeechAssetGenerationOutcome>(claim.job.jobId, {
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        makePending: makeSpeechPending,
      });
      if (attached.found) return attached.result;
      return this.readSpeechJob(journal.resumeJob(claim.job.jobId).job);
    }
    if (claim.action !== "submit") {
      return this.readSpeechJob(claim.job);
    }

    let job = claim.job;
    const runJournaledSpeech = async (execSignal: AbortSignal): Promise<SpeechAssetGenerationOutcome> => {
      if (job.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(job.jobId, { expectedVersion: job.version });
        job = transitioned.job;
        if (!transitioned.claimed) return this.readSpeechJob(job);
      }
      try {
        const res = await generateSpeechViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          text: params.text,
          voice: effectiveVoice,
          ...(params.stylePrompt ? { stylePrompt: params.stylePrompt } : {}),
          ...(modelId ? { model: modelId } : {}),
          ...(params.speakers ? { speakers: params.speakers } : {}),
          signal: execSignal,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        const bytes = Buffer.from(res.bytesBase64, "base64");
        const contentHash = sha256Hex(bytes);
        const localPath = await this.persistMediaArtifact({ job, bytes, mediaType: res.mediaType, contentHash });
        job = journal.recordCompleted(job.jobId, {
          localPath,
          contentHash,
          mediaType: res.mediaType,
          costUsd: res.costUsd,
          resultJson: JSON.stringify({
            voice: safeText(res.voice),
            sampleRate: res.sampleRate,
            durationSec: res.durationSec,
          }),
          expectedVersion: job.version,
        });
        return { outcome: "completed", ...res, voice: safeText(res.voice), provider: job.providerId, model: job.model };
      } catch (err) {
        const failure = {
          errorMessage: safeText(err instanceof Error ? err.message : String(err)),
          expectedVersion: job.version,
        };
        const updated = isConfirmedNotExecutedMediaError(err)
          ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: true })
          : journal.recordUnknownOutcome(job.jobId, failure);
        return this.readSpeechJob(updated);
      }
    };

    return this.backgroundMediaJobs.runOrAttach<SpeechAssetGenerationOutcome>({
      key: job.jobId,
      projectId: params.projectId,
      kind: "speech",
      operationId,
      provider: job.providerId,
      model: job.model,
      providerAccountId: job.providerAccountId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      start: ({ signal: jobSignal }) => runJournaledSpeech(jobSignal),
      makePending: makeSpeechPending,
      classifyOutcome: classifyMediaOutcome,
    });
  }

  private async generateTtsWithSettings(
    settings: AiSettings,
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const outcome = await this.generateTtsOperationWithSettings(settings, params, signal);
    if (outcome.outcome !== "completed") {
      throw new Error(
        "errorMessage" in outcome && outcome.errorMessage
          ? outcome.errorMessage
          : `TTS synthesis ended with status "${outcome.outcome}"`,
      );
    }
    return {
      bytesBase64: outcome.bytesBase64,
      mediaType: outcome.mediaType,
      sampleRate: outcome.sampleRate,
      durationSec: outcome.durationSec,
      provider: outcome.provider,
      model: outcome.model,
      voice: outcome.voice,
      costUsd: outcome.costUsd,
    };
  }

  async generateTts(
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const settings = await this.getSettings();
    return this.generateTtsWithSettings(settings, params, signal);
  }

  async generateTtsOperation(
    params: MainTtsGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<SpeechAssetGenerationOutcome> {
    const settings = await this.getSettings();
    return this.generateTtsOperationWithSettings(settings, params, signal, opts);
  }

  private resolveTargetSfxProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;
    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider || !provider.sfxProtocol) {
        throw new Error(`服务商「${cleanProviderId}」不支持音效（SFX）能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(`服务商「${provider.displayName}」未连接或已禁用。`);
      }
      return { provider, modelId: cleanModelId || provider.sfxModels[0] || "eleven_text_to_sound_v3" };
    }
    const def = caps.resolvedDefaults.sfx ?? caps.availableModels.sfx[0];
    if (def) {
      const provider = providersById.get(def.providerId);
      if (provider && provider.sfxProtocol) {
        return { provider, modelId: cleanModelId || def.modelId };
      }
    }
    throw new Error("当前没有可用的音效（SFX）服务商，请先在「设置 → 服务商」连接 ElevenLabs 或启用内置程序化音频。");
  }

  private resolveTargetMusicProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;
    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider || !provider.musicProtocol) {
        throw new Error(`服务商「${cleanProviderId}」不支持音乐（BGM）能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(`服务商「${provider.displayName}」未连接或已禁用。`);
      }
      return { provider, modelId: cleanModelId || provider.musicModels[0] || "music_v2_5" };
    }
    const def = caps.resolvedDefaults.music ?? caps.availableModels.music[0];
    if (def) {
      const provider = providersById.get(def.providerId);
      if (provider && provider.musicProtocol) {
        return { provider, modelId: cleanModelId || def.modelId };
      }
    }
    throw new Error("当前没有可用的音乐（BGM）服务商，请先在「设置 → 服务商」连接 ElevenLabs 或启用内置程序化音频。");
  }

  private resolveTargetModel3dProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;
    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider || !provider.model3dProtocol) {
        throw new Error(`服务商「${cleanProviderId}」不支持 3D 模型生成能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(`服务商「${provider.displayName}」未连接或已禁用。`);
      }
      const fallbackModel =
        provider.model3dProtocol === "voxa-3d-mcp"
          ? DEFAULT_VOXA_MODEL
          : provider.model3dProtocol === "meshy-3d"
            ? "meshy-6"
            : "v3.0-20250812";
      return { provider, modelId: cleanModelId || provider.model3dModels[0] || fallbackModel };
    }
    const def = caps.resolvedDefaults.model3d ?? caps.availableModels.model3d[0];
    if (def) {
      const provider = providersById.get(def.providerId);
      if (provider && provider.model3dProtocol) {
        return { provider, modelId: cleanModelId || def.modelId };
      }
    }
    throw new Error("尚未连接支持 3D 生成的服务商：请先在「设置 → 服务商」配置 Voxa 3D (MCP)、Tripo 3D 或 Meshy API Key。");
  }

  private async readAudioJob(job: MediaJobRecord): Promise<MainAudioGenerationOutcome> {
    const provider = job.providerId;
    const model = job.model;
    if (job.status !== "completed") {
      const outcome = job.status === "failed" || job.status === "unknown_outcome" ? job.status : "pending";
      return {
        outcome, provider, model, jobId: job.jobId,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        ...(job.errorMessage ? { errorMessage: job.errorMessage } : {}),
        ...(job.status === "failed" ? { retryable: job.confirmedNotExecuted } : {}),
      };
    }
    const bytes = await this.readPersistedMediaArtifact(job);
    const metadata = JSON.parse(job.resultJson ?? "{}") as { sampleRate?: number; durationSec?: number };
    const result = SfxGenerationResultSchema.parse({
      provider, model, mediaType: job.mediaType, costUsd: job.costUsd,
      bytesBase64: bytes.toString("base64"),
      sampleRate: metadata.sampleRate, durationSec: metadata.durationSec,
    });
    return audioWithBudget({ outcome: "completed", ...result });
  }

  private async generateAudioWithSettings(
    kind: "sfx" | "music",
    settings: AiSettings,
    params: MainSfxGenRequest | MainMusicGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("Audio generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const { projectId, collectionOptions, ...rawRequest } = params;
    const operationId = MediaOperationIdSchema.parse(rawRequest.idempotencyKey);
    const makeAudioPending = ({
      jobId,
      provider: p,
      model: m,
      elapsedMs,
    }: BackgroundMediaJobSnapshot): MainAudioGenerationOutcome => ({
      outcome: "pending",
      provider: p,
      model: m,
      jobId,
      elapsedMs,
    });
    const request = kind === "sfx" ? SfxGenerationRequestSchema.parse(rawRequest) : MusicGenerationRequestSchema.parse(rawRequest);
    const configuredProviders = await this.listAiCredentialIds();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = kind === "sfx"
      ? this.resolveTargetSfxProvider(caps, request.providerId, request.model)
      : this.resolveTargetMusicProvider(caps, request.providerId, request.model);
    const sfxProtocol = provider.sfxProtocol;
    const musicProtocol = provider.musicProtocol;
    const protocol = kind === "sfx" ? sfxProtocol : musicProtocol;
    const apiKey = (await this.getAiSecret(provider.id))?.trim() || "";
    const allSecrets = await this.collectAllStoredSecrets(apiKey);
    const safeText = (text: string) => redactMediaProviderText(text, allSecrets);
    signal.throwIfAborted();
    const journal = this.getOrOpenMediaJobJournal();
    const claim = journal.enqueueSubmission({
      projectId, kind, providerId: safeText(provider.id), providerAccountId: provider.id,
      model: safeText(modelId), idempotencyKey: operationId,
      operationScoped: true,
      requestFingerprint: computeCanonicalFingerprint({
        provider: provider.id, modelId, protocol: protocol ?? null, baseUrl: provider.baseUrl ?? null,
        prompt: request.prompt, durationSec: request.durationSec ?? null, loop: request.loop ?? false,
        promptInfluence: "promptInfluence" in request ? request.promptInfluence ?? null : null,
        preset: "preset" in request ? request.preset ?? null : null,
        instrumental: "instrumental" in request ? request.instrumental ?? null : null,
      }),
      ...(collectionOptions ? { collectionOptions } : {}),
    });
    if (claim.action === "in_progress") {
      if (opts?.waitBudgetMs === undefined) return this.readAudioJob(claim.job);
      const attached = await this.backgroundMediaJobs.attachIfActive<MainAudioGenerationOutcome>(claim.job.jobId, {
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        makePending: makeAudioPending,
      });
      if (attached.found) return attached.result;
      return this.readAudioJob(journal.resumeJob(claim.job.jobId).job);
    }
    if (claim.action !== "submit") return this.readAudioJob(claim.job);

    let job = claim.job;
    const runAudio = async (execSignal: AbortSignal): Promise<MainAudioGenerationOutcome> => {
      if (job.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(job.jobId, { expectedVersion: job.version });
        job = transitioned.job;
        if (!transitioned.claimed) return this.readAudioJob(job);
      }
      const args = {
        prompt: request.prompt,
        providerId: provider.id,
        model: modelId,
        ...(request.durationSec !== undefined ? { durationSec: request.durationSec } : {}),
        ...(request.loop !== undefined ? { loop: request.loop } : {}),
        ...("promptInfluence" in request && request.promptInfluence !== undefined ? { promptInfluence: request.promptInfluence } : {}),
        ...("preset" in request && request.preset !== undefined ? { preset: request.preset } : {}),
        ...("instrumental" in request && request.instrumental !== undefined ? { instrumental: request.instrumental } : {}),
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        signal: execSignal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      };
      try {
        let audio: SfxGenerationResult;
        if (kind === "sfx" && sfxProtocol) {
          audio = await generateSfxViaProtocol({ ...args, protocol: sfxProtocol });
        } else if (kind === "music" && musicProtocol) {
          audio = await generateMusicViaProtocol({ ...args, protocol: musicProtocol });
        } else {
          throw new ElevenLabsPreExecutionError("No audio protocol is configured for this operation");
        }
        const bytes = Buffer.from(audio.bytesBase64, "base64");
        const contentHash = sha256Hex(bytes);
        const localPath = await this.persistMediaArtifact({ job, bytes, mediaType: audio.mediaType, contentHash });
        job = journal.recordCompleted(job.jobId, {
          localPath, contentHash, mediaType: audio.mediaType, costUsd: audio.costUsd,
          resultJson: JSON.stringify({ sampleRate: audio.sampleRate, durationSec: audio.durationSec }),
          expectedVersion: job.version,
        });
        return audioWithBudget({ ...audio, provider: job.providerId, model: job.model, outcome: "completed" });
      } catch (err) {
        const failure = { errorMessage: safeText(err instanceof Error ? err.message : String(err)), expectedVersion: job.version };
        const updated = protocol === "procedural-wav" || err instanceof ElevenLabsPreExecutionError
          ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: true })
          : journal.recordUnknownOutcome(job.jobId, failure);
        return this.readAudioJob(updated);
      }
    };

    return this.backgroundMediaJobs.runOrAttach<MainAudioGenerationOutcome>({
      key: job.jobId,
      projectId,
      kind,
      operationId,
      provider: job.providerId,
      model: job.model,
      providerAccountId: job.providerAccountId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      start: ({ signal: jobSignal }) => runAudio(jobSignal),
      makePending: makeAudioPending,
      classifyOutcome: classifyMediaOutcome,
    });
  }

  async generateSfx(
    params: MainSfxGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    return this.withSafeMediaDiagnostics(async () =>
      this.generateAudioWithSettings("sfx", await this.getSettings(), params, signal, opts));
  }

  async generateMusic(
    params: MainMusicGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    return this.withSafeMediaDiagnostics(async () =>
      this.generateAudioWithSettings("music", await this.getSettings(), params, signal, opts));
  }

  private async model3dProviderConfig(provider: ProviderCatalogEntry, model: string): Promise<Model3dProviderConfig | undefined> {
    if (!provider.model3dProtocol) return undefined;
    const apiKey = (await this.getAiSecret(provider.id))?.trim() || "";
    if (!apiKey && provider.requiresSecret && !isLoopbackBaseUrl(provider.baseUrl)) return undefined;
    return {
      protocol: provider.model3dProtocol,
      providerId: provider.id,
      model,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    };
  }

  private async withSafeMediaDiagnostics<T>(operation: (secrets: string[]) => Promise<T>): Promise<T> {
    const secrets = await this.collectAllStoredSecrets();
    try {
      return await operation(secrets);
    } catch (err) {
      const safeMsg = redactMediaProviderText(err instanceof Error ? err.message : String(err), secrets);
      if (err instanceof MediaJobFingerprintMismatchError) {
        throw new MediaJobFingerprintMismatchError(redactMediaProviderText(err.idempotencyKey, secrets), safeMsg);
      }
      if (err instanceof MediaJobConflictError) {
        throw new MediaJobConflictError(safeMsg);
      }
      const wrapped = new Error(safeMsg);
      if (err instanceof Error && err.name && err.name !== "Error") {
        wrapped.name = err.name;
      }
      throw wrapped;
    }
  }

  private async generateModel3dWithSettings(
    settings: AiSettings,
    params: MainModel3dGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<Model3dGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("3D generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    return this.withSafeMediaDiagnostics(async (secrets) => {
      const configuredProviders = await this.listAiCredentialIds();
      const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
      const { provider, modelId } = this.resolveTargetModel3dProvider(caps, params.providerId, params.modelId);
      const config = await this.model3dProviderConfig(provider, modelId);
      if (!config) throw new Error(`服务商「${provider.displayName}」尚未保存 API Key。`);
      const idempotencyKey = MediaOperationIdSchema.parse(params.idempotencyKey);
      const request = Model3dGenerationRequestSchema.parse({
        idempotencyKey,
        providerAccountId: provider.id,
        prompt: params.prompt,
        providerId: provider.id,
        modelId,
        mode: params.mode ?? (params.referenceImage ? "image-to-3d" : "text-to-3d"),
        ...(params.referenceImage ? {
          referenceImage: {
            mediaType: params.referenceImage.mediaType,
            bytesBase64: params.referenceImage.dataBase64,
            role: "concept-mockup" as const,
          },
        } : {}),
        ...(params.targetPolycount !== undefined ? { targetPolycount: params.targetPolycount } : {}),
        texture: params.texture ?? true,
        pbr: params.pbr ?? true,
        rig: params.rig ?? false,
      });

      signal.throwIfAborted();
      const artifactOpts = this.mediaArtifactOptions();
      const diagnosticConfig = { ...config, diagnosticSecrets: secrets };
      let claimed = claimModel3dSubmission({
        projectId: params.projectId,
        config: diagnosticConfig,
        request,
        journal: artifactOpts.journal,
        initialStatus: "queued",
        ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
      });
      if (claimed.claim.action === "in_progress") {
        if (opts?.waitBudgetMs !== undefined) {
          const attached = await this.backgroundMediaJobs.attachIfActive<Model3dGenerationOutcome>(claimed.claim.job.jobId, {
            waitBudgetMs: opts.waitBudgetMs,
            waitSignal: signal,
            makePending: makeModel3dPending,
          });
          if (attached.found) return attached.result;
          claimed = { ...claimed, claim: artifactOpts.journal.resumeJob(claimed.claim.job.jobId) };
        }
      }

      const execute = (jobSignal: AbortSignal, onProgress?: Parameters<typeof executeClaimedModel3dSubmission>[0]["onProgress"]) =>
        executeClaimedModel3dSubmission({
          ...artifactOpts,
          config: diagnosticConfig,
          request,
          projectId: params.projectId,
          signal: jobSignal,
          ...(onProgress ? { onProgress } : {}),
        }, claimed);

      const job = claimed.claim.job;
      if (claimed.claim.action !== "submit" && claimed.claim.action !== "poll_remote") {
        return (await execute(signal)).outcome;
      }
      return this.backgroundMediaJobs.runOrAttach<Model3dGenerationOutcome>({
        key: job.jobId,
        projectId: params.projectId,
        kind: "model3d",
        operationId: idempotencyKey,
        provider: job.providerId,
        model: job.model,
        providerAccountId: job.providerAccountId,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
        ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        start: async ({ signal: jobSignal, update }) => (await execute(jobSignal, ({ job: progressJob, poll }) => {
          update({
            ...(progressJob.providerJobId ? { providerJobId: progressJob.providerJobId } : {}),
            ...(poll.progressPct !== undefined ? { progressPct: poll.progressPct } : {}),
          });
        })).outcome,
        makePending: makeModel3dPending,
        classifyOutcome: classifyMediaOutcome,
      });
    });
  }

  async generateModel3d(
    params: MainModel3dGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<Model3dGenerationOutcome> {
    return this.generateModel3dWithSettings(await this.getSettings(), params, signal, opts);
  }

  async resumeMediaOperation(
    projectId: string,
    kind: MediaOperationKind,
    operationId: string,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MediaAssetOperationResult> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("Media resume cancelled");
      err.name = "AbortError";
      throw err;
    }
    return this.withSafeMediaDiagnostics(async (secrets) => {
      const normalizedOperationId = MediaOperationIdSchema.parse(operationId);
      // Look up durable journal receipt FIRST so provider/setting changes never strand a completed or active job.
      const options = this.mediaArtifactOptions();
      const job = options.journal.getJobByOperationId(projectId, kind, normalizedOperationId);
      if (!job) throw new Error("No media operation with this ID was found in the current project");
      const collectionOptions = () => options.journal.getJob(job.jobId)?.collectionOptions ?? null;

      if (kind === "image") {
        const attached = await this.backgroundMediaJobs.attachIfActive<ImageAssetGenerationOutcome>(job.jobId, {
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          waitSignal: signal,
          makePending: ({ jobId, provider: p, model: m, providerJobId, progressPct, elapsedMs }) => ({
            outcome: "pending",
            provider: p,
            model: m,
            jobId,
            ...(providerJobId ? { providerJobId } : {}),
            ...(progressPct !== undefined ? { progressPct } : {}),
            elapsedMs,
          }),
        });
        if (attached.found) {
          return { kind: "image", operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
        }
        this.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
        return {
          kind: "image",
          operationId: normalizedOperationId,
          result: await this.readImageJob(options.journal.resumeJob(job.jobId).job),
          collectionOptions: collectionOptions(),
        };
      }

      if (kind === "speech") {
        const attached = await this.backgroundMediaJobs.attachIfActive<SpeechAssetGenerationOutcome>(job.jobId, {
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          waitSignal: signal,
          makePending: ({ jobId, provider: p, model: m, providerJobId, progressPct, elapsedMs }) => ({
            outcome: "pending",
            provider: p,
            model: m,
            jobId,
            ...(providerJobId ? { providerJobId } : {}),
            ...(progressPct !== undefined ? { progressPct } : {}),
            elapsedMs,
          }),
        });
        if (attached.found) {
          return { kind: "speech", operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
        }
        this.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
        return {
          kind: "speech",
          operationId: normalizedOperationId,
          result: await this.readSpeechJob(options.journal.resumeJob(job.jobId).job),
          collectionOptions: collectionOptions(),
        };
      }

      if (kind === "sfx" || kind === "music") {
        const attached = await this.backgroundMediaJobs.attachIfActive<MainAudioGenerationOutcome>(job.jobId, {
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          waitSignal: signal,
          makePending: ({ jobId, provider: p, model: m, elapsedMs }) => ({
            outcome: "pending",
            provider: p,
            model: m,
            jobId,
            elapsedMs,
          }),
        });
        if (attached.found) {
          return { kind, operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
        }
        this.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
        return {
          kind,
          operationId: normalizedOperationId,
          result: await this.readAudioJob(options.journal.resumeJob(job.jobId).job),
          collectionOptions: collectionOptions(),
        };
      }

      const attached = await this.backgroundMediaJobs.attachIfActive<Model3dGenerationOutcome>(job.jobId, {
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        makePending: makeModel3dPending,
      });
      if (attached.found) {
        return { kind: "model3d", operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
      }

      const observed = options.journal.resumeJob(job.jobId);
      const latest = observed.job;
      let config: Model3dProviderConfig | undefined;
      const needsProvider = observed.action === "poll_remote" ||
        (observed.action === "reuse_completed" && !latest.localPath && latest.providerJobId !== null);
      if (needsProvider) {
        const settings = await this.getSettings();
        const configuredProviders = await this.listAiCredentialIds();
        const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
        const provider = caps.providers.find((item) => item.id === latest.providerAccountId && item.enabled);
        if (provider) config = await this.model3dProviderConfig(provider, latest.model);
        if (config && !matchesModel3dResumeEndpoint(config, latest)) config = undefined;
      }
      signal.throwIfAborted();
      const diagnosticConfig = config ? { ...config, diagnosticSecrets: secrets } : undefined;
      const execute = (jobSignal: AbortSignal, onProgress?: Parameters<typeof resumeModel3dWithJournal>[0]["onProgress"]) =>
        resumeModel3dWithJournal({ ...options, signal: jobSignal, ...(onProgress ? { onProgress } : {}) }, latest.jobId, diagnosticConfig);
      if (needsProvider && config) {
        const result = await this.backgroundMediaJobs.runOrAttach<Model3dGenerationOutcome>({
          key: latest.jobId,
          projectId,
          kind: "model3d",
          operationId: normalizedOperationId,
          provider: latest.providerId,
          model: latest.model,
          providerAccountId: latest.providerAccountId,
          ...(latest.providerJobId ? { providerJobId: latest.providerJobId } : {}),
          ...(latest.collectionOptions?.outputPath ? { outputPath: latest.collectionOptions.outputPath } : {}),
          ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          waitSignal: signal,
          start: async ({ signal: jobSignal, update }) => (await execute(jobSignal, ({ job: progressJob, poll }) => {
            update({
              ...(progressJob.providerJobId ? { providerJobId: progressJob.providerJobId } : {}),
              ...(poll.progressPct !== undefined ? { progressPct: poll.progressPct } : {}),
            });
          })).outcome,
          makePending: makeModel3dPending,
          classifyOutcome: classifyMediaOutcome,
        });
        return { kind: "model3d", operationId: normalizedOperationId, result, collectionOptions: collectionOptions() };
      }
      const result = await execute(signal);
      if (result.outcome.outcome !== "pending") this.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
      return { kind: "model3d", operationId: normalizedOperationId, result: result.outcome, collectionOptions: collectionOptions() };
    });
  }
}
