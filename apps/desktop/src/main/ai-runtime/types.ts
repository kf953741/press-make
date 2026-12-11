import type {
  AudioCapability,
  AudioIntentReasonCode,
  AudioProvenanceReceipt,
  BackgroundMediaJobManager,
  ByokModelDiscoveryResult,
  CodexCodingSession,
  CodexServerPool,
  estimateAudioBudgetSummary,
  GodotControlledToolsCallbacks,
  HostToolSurface,
  ProceduralAudioConsent,
} from "@pressmake/agent";
import type { MediaJobJournal } from "@pressmake/core";
import type {
  AiSettings,
  AudioAssetGenerationOutcome,
  ByokApiProtocol,
  ByokPresetId,
  CodingRunRequest,
  CustomProviderConfig,
  GlbRuntimeProfile,
  HumanoidPosePreset,
  MediaJobCollectionOptions,
  Model3dAnimationActions,
  Model3dAnimationPromptItem,
  MusicGenerationRequest,
  ProjectMeta,
  SessionSnapshot,
  SfxGenerationRequest,
  TtsSpeakerSpec,
} from "@pressmake/protocol";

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

export interface MainMediaOperation {
  projectId: string;
  idempotencyKey: string;
  collectionOptions?: MediaJobCollectionOptions;
}

export type AgentAudioIntents = Partial<Record<AudioCapability, { providerId: string; providerName: string }>>;

interface MainAudioOperation extends MainMediaOperation {
  retainForAdoption?: boolean | undefined;
  caller?: "agent" | "workbench" | "system" | undefined;
  sessionId?: string | undefined;
  attemptId?: string | undefined;
  proceduralConsent?: ProceduralAudioConsent | undefined;
  agentAudioIntents?: AgentAudioIntents;
}

export type MainSfxGenRequest = Omit<SfxGenerationRequest, "idempotencyKey"> & MainAudioOperation;
export type MainMusicGenRequest = Omit<MusicGenerationRequest, "idempotencyKey"> & MainAudioOperation;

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
  assetProfile?: GlbRuntimeProfile | undefined;
  posePreset?: HumanoidPosePreset | undefined;
  texture?: boolean | undefined;
  pbr?: boolean | undefined;
  rig?: boolean;
  animationPreset?: string | undefined;
  animationPresets?: string[] | undefined;
  animationActions?: Model3dAnimationActions | undefined;
  animationPrompts?: Model3dAnimationPromptItem[] | undefined;
  animationInPlace?: boolean | undefined;
}

export type MainAudioGenerationOutcome = AudioAssetGenerationOutcome & {
  budget?: ReturnType<typeof estimateAudioBudgetSummary>;
  provenance?: AudioProvenanceReceipt;
  userNotice?: string;
  reasonCode?: AudioIntentReasonCode;
  canOfferBuiltinPreview?: boolean;
};

export interface ResolvedDesktopLlmEndpoint {
  presetId: ByokPresetId;
  providerId: string;
  modelId: string;
  baseUrl?: string;
  apiProtocol: ByokApiProtocol;
  allowBaseUrlOverride: boolean;
  isCustomProvider: boolean;
  suggestedModels?: readonly string[];
}

export interface CliProbeState<T> {
  cached?: T;
  pending?: Promise<T>;
}

export type DesktopGodotToolsProvider = (
  workspaceDir: string,
  signal?: AbortSignal,
) => GodotControlledToolsCallbacks & {
  exportWeb?: (opts?: { timeoutMs?: number }) => Promise<unknown>;
};

export interface ByokModelCacheEntry {
  expiresAt: number;
  result: ByokModelDiscoveryResult;
}

export interface PinnedTurnState {
  projectKey: string;
  settings: AiSettings;
  toolSurface: HostToolSurface;
}

export interface CodexAttemptEntry {
  session: CodexCodingSession;
  turnToken?: string;
}

export interface MediaExecutionHost {
  getSettings(): Promise<AiSettings>;
  getAiSecret(providerId: string): Promise<string | null>;
  listAiCredentialIds(): Promise<string[]>;
  collectAllStoredSecrets(extra?: string | null): Promise<string[]>;
  getOrOpenMediaJobJournal(): MediaJobJournal;
  artifactCacheRoot(): string;
  backgroundMediaJobs: BackgroundMediaJobManager;
  fetchImpl?: typeof fetch | undefined;
}

export interface ProviderSessionHost {
  settingsPath: string;
  libraryRoots: readonly string[];
  godotToolsProvider?: DesktopGodotToolsProvider | undefined;
  pinnedTurnSettings: Map<string, PinnedTurnState>;
  codexAttempts: Map<string, CodexAttemptEntry>;
  codexPool: CodexServerPool;
  backgroundMediaJobs: BackgroundMediaJobManager;
  byokModelsCache: Map<string, ByokModelCacheEntry>;
  getSettings(): Promise<AiSettings>;
  getAiSecret(providerId: string): Promise<string | null>;
  listAiCredentialIds(): Promise<string[]>;
  collectAllStoredSecrets(extra?: string | null): Promise<string[]>;
  getOrOpenMediaJobJournal(): MediaJobJournal;
}
