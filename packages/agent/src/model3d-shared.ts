import type { MediaJobCheckpoint, Model3dAdapterProtocol, Model3dAnimationPromptItem, VoxaAnimationSubtaskCheckpoint } from "@pressmake/protocol";
import { redactMediaProviderText } from "./media-network.js";

export type Model3dErrorCategory =
  | "auth"
  | "rate_limit"
  | "bad_request"
  | "server"
  | "network"
  | "protocol";

export class Model3dProviderError extends Error {
  readonly category: Model3dErrorCategory;
  readonly confirmedNotExecuted: boolean;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly providerCode?: number;
  readonly providerErrorCode?: string;
  readonly errorDetails?: Readonly<Record<string, unknown>>;
  readonly waitingForCapacity: boolean;
  readonly userMessage?: string;

  constructor(
    message: string,
    opts: {
      category: Model3dErrorCategory;
      confirmedNotExecuted: boolean;
      retryable: boolean;
      httpStatus?: number;
      providerCode?: number;
      providerErrorCode?: string;
      errorDetails?: Readonly<Record<string, unknown>>;
      waitingForCapacity?: boolean;
      userMessage?: string;
      apiKey?: string;
      cause?: unknown;
    },
  ) {
    super(redactMediaProviderText(message, opts.apiKey ? [opts.apiKey] : []));
    this.name =
      opts.cause instanceof Error && opts.cause.name === "AbortError"
        ? "AbortError"
        : "Model3dProviderError";
    this.category = opts.category;
    this.confirmedNotExecuted = opts.confirmedNotExecuted;
    this.retryable = opts.retryable;
    this.waitingForCapacity = opts.waitingForCapacity === true;
    if (opts.userMessage !== undefined) {
      this.userMessage = redactMediaProviderText(opts.userMessage, opts.apiKey ? [opts.apiKey] : []);
    }
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
    if (opts.providerCode !== undefined) this.providerCode = opts.providerCode;
    if (opts.providerErrorCode !== undefined) this.providerErrorCode = opts.providerErrorCode;
    if (opts.errorDetails !== undefined) this.errorDetails = opts.errorDetails;
  }
}

export interface Model3dProviderConfig {
  protocol: Model3dAdapterProtocol;
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  diagnosticSecrets?: readonly string[];
}

export interface Model3dSubmitResult {
  providerJobId: string;
  provider: string;
  model: string;
}

export interface DownloadedModel3dArtifact {
  bytes: Uint8Array;
  mediaType: "model/gltf-binary";
  contentHash: string;
}

export interface RigResumeState {
  readonly checkTaskId?: string | undefined;
  readonly rigTaskId?: string | undefined;
  readonly animationTaskId?: string | undefined;
  readonly rigType?: string | undefined;
  readonly rigStage?: MediaJobCheckpoint["rigStage"] | undefined;
  readonly rigSettledResultHash?: string | undefined;
  readonly voxaModelId?: string | undefined;
  readonly voxaRigSourceModelId?: string | undefined;
  readonly voxaRemeshTaskId?: string | undefined;
  readonly voxaRemeshIdempotencyKey?: string | undefined;
  readonly voxaRemeshTargetFaces?: number | undefined;
  readonly voxaRigIdempotencyKey?: string | undefined;
  readonly voxaRiggedModelId?: string | undefined;
  readonly voxaRigVersionId?: string | undefined;
  readonly voxaAnimationSubtasks?: readonly VoxaAnimationSubtaskCheckpoint[] | undefined;
}

export interface RigModel3dOptions {
  animationPreset?: string;
  /** Multi-clip batch list (Meshy v2 up to 10 action IDs; Tripo v3 up to 5 presets; Voxa3D up to 5 presets/prompts). */
  animationPresets?: readonly string[];
  /** Explicit semantic slot -> provider action ID / preset / `prompt:...` map for single multi-clip GLB output. */
  animationActions?: Readonly<Record<string, string | number>>;
  /** Custom natural-language animation prompts with explicit clip names (Voxa3D `animate_model`). */
  animationPrompts?: readonly Model3dAnimationPromptItem[];
  /** Request in-place locomotion animations when supported (default true on multi-clip batches). */
  animationInPlace?: boolean;
  /**
   * Lock horizontal X/Z root-motion travel to the base bind-pose horizontal origin during
   * multi-clip GLB animation merge while keeping vertical Y motion (default true for Voxa3D).
   */
  lockHorizontalRootMotion?: boolean;
  /** Optional external HTTPS GLB URL for Meshy v2 rigging without an input_task_id. */
  inputGlbUrl?: string;
  /** Select Meshy v2 multi-clip rigging/animation endpoints (auto-enabled when multi-clip actions or inputGlbUrl are set). */
  meshyRigVersion?: "v1" | "v2";
  /** Durable journal job ID prefix for deterministic idempotency keys on Voxa3D rig/remesh/animate calls. */
  jobId?: string;
  /** Target triangle budget (used by Voxa3D auto-remesh guardrail when source exceeds 200k faces). */
  targetPolycount?: number;
  /** Optional strict runtime triangle cap (enforced before paid animate_model calls). */
  maxGameTriangles?: number;
  /** Inspected triangle count of downloaded base GLB (fallback if 422 error omits actual_faces). */
  sourceTriangleCount?: number;
  /** Persisted remote task IDs for durable resume without duplicating paid POST submissions. */
  resumeState?: RigResumeState;
  /** Invoked immediately as remote task IDs and settled hashes are obtained. */
  onCheckpoint?: (patch: Partial<MediaJobCheckpoint>) => void;
  /** Optional stage progress callback for UI status updates. */
  onProgress?: (update: { status: "pending" | "running"; progressPct?: number; warning?: string }) => void;
  /** When true, transient network/timeout errors AFTER a task ID is persisted are rethrown so the journal can resume polling. */
  rethrowTransientAfterSubmit?: boolean;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  maxWaitMs?: number;
  maxBytes?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
  signal?: AbortSignal;
}

export interface RigModel3dResult {
  rigged: boolean;
  artifact?: DownloadedModel3dArtifact;
  checkTaskId?: string;
  rigTaskId?: string;
  animationTaskId?: string;
  remeshTaskId?: string;
  voxaModelId?: string;
  rigFallbackReason?: string;
  animationPresetApplied?: string;
  animationClipMap?: Record<string, string>;
  appliedActions?: readonly (string | number)[];
  warning?: string;
}
