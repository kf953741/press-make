import { lookup } from "node:dns/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import {
  MAX_MODEL3D_FILE_BYTES,
  MODEL3D_DRACO_DEFAULT,
  MODEL3D_TARGET_TEXTURE_SIZE,
  Model3dGenerationRequestSchema,
  Model3dJobPollResultSchema,
  VOXA_HUMANOID_POSE_PROMPT_VERSION,
  type MediaJobCheckpoint,
  type MediaJobCollectionOptions,
  type MediaJobKind,
  type MediaJobRecord,
  type Model3dAdapterProtocol,
  type Model3dGenerationOutcome,
  type Model3dGenerationRequest,
  type Model3dJobPollResult,
  type Model3dResumeSettings,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import {
  assessGlbRuntimeIntake,
  classifyModel3dAssetTier,
  inspectGlbBufferAsync,
  inspectGlbTextures,
  optimizeGlbZeroBlender,
  readGlbDocument,
  resolveModel3dTargetPolycount,
} from "@pressmake/core";
import { sniffImageMediaType } from "./codex/images.js";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import { normalizeMediaProviderBaseUrl, parseMediaTransportUrl, redactMediaProviderText } from "./media-network.js";
import {
  BUILTIN_IMAGE_PROVIDER_HOSTS,
  isTunFakeIpAddress,
  normalizeProviderHostname,
  queryPublicDohAddresses,
  resolveProviderHostAddresses,
} from "./provider-dns.js";
import {
  Model3dProviderError,
  type DownloadedModel3dArtifact,
  type Model3dErrorCategory,
  type Model3dProviderConfig,
  type Model3dSubmitResult,
  type RigModel3dOptions,
  type RigModel3dResult,
  type RigResumeState,
} from "./model3d-shared.js";
import {
  DEFAULT_VOXA_MAX_WAIT_MS,
  DEFAULT_VOXA_MCP_URL,
  DEFAULT_VOXA_MODEL,
  formatVoxa3dConcurrencyQueueHint,
  pollVoxaMcpModel3dJob,
  prepareVoxaHumanoidTextRequest,
  resolveVoxaMode,
  submitVoxaMcpModel3dJob,
} from "./voxa-mcp.js";
import { rigVoxaModel3dTask } from "./voxa-rig-animate.js";

export const DEFAULT_TRIPO_BASE_URL = "https://openapi.tripo3d.ai/v3";
export const DEFAULT_TRIPO_MODEL = "v3.0-20250812";
export const DEFAULT_MESHY_BASE_URL = "https://api.meshy.ai/openapi/v1";
export const DEFAULT_MESHY_MODEL = "meshy-6";
export const DEFAULT_MODEL3D_MAX_BYTES = MAX_MODEL3D_FILE_BYTES;

const MAX_REFERENCE_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 2_500;
const DEFAULT_MAX_WAIT_MS = 300_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 120;
const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB
const VOXA_CAPACITY_RETRY_LIMIT = 24;

export {
  Model3dProviderError,
  type Model3dErrorCategory,
  type Model3dProviderConfig,
  type Model3dSubmitResult,
  type DownloadedModel3dArtifact,
  type RigResumeState,
  type RigModel3dOptions,
  type RigModel3dResult,
};

export interface MediaJobClaimInputLike {
  projectId: string;
  kind: MediaJobKind;
  providerId: string;
  providerAccountId?: string;
  model: string;
  idempotencyKey: string;
  requestFingerprint: string;
  ownerPid?: number;
  operationScoped?: boolean;
  initialStatus?: "claimed" | "queued";
  model3dResume?: Model3dResumeSettings;
  collectionOptions?: MediaJobCollectionOptions;
  legacyRequestFingerprint?: string;
}

export interface MediaJobClaimResultLike {
  action: "submit" | "reuse_completed" | "poll_remote" | "in_progress" | "failed_terminal";
  job: MediaJobRecord;
}

/** Structural interface matching `MediaJobJournal` from `@pressmake/core`. */
export interface MediaJobJournalLike {
  claimSubmission(input: MediaJobClaimInputLike): MediaJobClaimResultLike;
  transitionQueuedToClaimed(
    jobId: string,
    params: { expectedVersion: number; ownerPid?: number },
  ): { claimed: boolean; job: MediaJobRecord };
  recordCheckpoint(
    jobId: string,
    params: { checkpoint: MediaJobCheckpoint; expectedVersion?: number },
  ): MediaJobRecord;
  claimRemoteProcessing(jobId: string, expectedVersion: number, ownerPid?: number): { claimed: boolean; job: MediaJobRecord };
  releaseRemoteProcessing(jobId: string, expectedVersion: number): MediaJobRecord;
  claimMeshyRefine(jobId: string, params: {
    previewProviderJobId: string;
    expectedVersion: number;
    ownerPid?: number;
  }): { claimed: boolean; job: MediaJobRecord };
  claimModel3dRig(jobId: string, expectedVersion: number, ownerPid?: number): { claimed: boolean; job: MediaJobRecord };
  resumeJob(jobId: string): MediaJobClaimResultLike;
  recordRemoteSubmitted(
    jobId: string,
    params: { providerJobId: string; expectedVersion?: number },
  ): MediaJobRecord;
  recordCompleted(
    jobId: string,
    params: {
      localPath?: string;
      contentHash: string;
      mediaType: string;
      costUsd?: number;
      providerJobId?: string;
      resultJson?: string;
      expectedVersion?: number;
    },
  ): MediaJobRecord;
  recordUnknownOutcome(
    jobId: string,
    params: { errorMessage: string; providerJobId?: string; expectedVersion?: number },
  ): MediaJobRecord;
  recordFailed(
    jobId: string,
    params: {
      errorMessage: string;
      confirmedNotExecuted: boolean;
      providerJobId?: string;
      expectedVersion?: number;
    },
  ): MediaJobRecord;
  getJob(jobId: string): MediaJobRecord | null;
  getJobByOperationId?(projectId: string, kind: MediaJobKind, operationId: string): MediaJobRecord | null;
  getJobByKey(key: {
    projectId: string;
    kind: MediaJobKind;
    providerAccountId?: string;
    idempotencyKey: string;
  }): MediaJobRecord | null;
}

export interface DownloadModel3dOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface GenerateModel3dWithJournalParams {
  projectId: string;
  config: Model3dProviderConfig;
  request: Model3dGenerationRequest;
  journal: MediaJobJournalLike;
  persistArtifact?: (artifact: {
    job: MediaJobRecord;
    bytes: Uint8Array;
    mediaType: "model/gltf-binary";
    contentHash: string;
    providerJobId: string;
  }) => Promise<{ localPath: string; contentHash?: string } | string>;
  readPersistedArtifact?: (job: MediaJobRecord) => Promise<Uint8Array>;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
  pollIntervalMs?: number;
  exportMaxPolls?: number;
  exportMaxWaitMs?: number;
  maxPollAttempts?: number;
  maxWaitMs?: number;
  maxBytes?: number;
  /** For Meshy v2 text-to-3d when texture=true, automatically run stage-2 refine (default true). */
  meshyRefine?: boolean;
  /** Skip local zero-Blender WASM post-processing (defaults to false). */
  skipLocalOptimization?: boolean;
  ownerPid?: number;
  initialStatus?: "claimed" | "queued";
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  onProgress?: (update: { job: MediaJobRecord; poll: Omit<Model3dJobPollResult, "downloadUrl"> }) => void;
}

export interface GenerateModel3dWithJournalResult {
  outcome: Model3dGenerationOutcome;
  job: MediaJobRecord;
  reused: boolean;
  localPath?: string;
  contentHash?: string;
}

function makeRedactedError(message: string, apiKey?: string, cause?: unknown): Error {
  const safeMsg = redactMediaProviderText(message, apiKey ? [apiKey] : []);
  const err = new Error(safeMsg);
  if (cause instanceof Error && cause.name === "AbortError") {
    err.name = "AbortError";
  }
  return err;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function normalizeBaseUrl(rawUrl: string): string {
  try {
    return normalizeMediaProviderBaseUrl(rawUrl);
  } catch {
    throw new Model3dProviderError("3D provider base URL must use HTTPS or loopback HTTP and contain no credentials, query or fragment", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
    });
  }
}

function safeTaskId(value: unknown, apiKey?: string, secrets: readonly string[] = []): string | undefined {
  const id = typeof value === "string" ? value.trim() : "";
  const bare = id.replace(/^(?:preview|refine|image):/, "");
  return /^[A-Za-z0-9_-]{1,200}$/.test(bare) && redactMediaProviderText(id, apiKey ? [apiKey, ...secrets] : secrets) === id
    ? id
    : undefined;
}

function safeRigTaskId(value: unknown, cfg?: Model3dProviderConfig): string | undefined {
  const id = safeTaskId(value, cfg?.apiKey, cfg?.diagnosticSecrets);
  return id && id.length <= 160 && !id.includes(":") ? id : undefined;
}

function resolveAuthHeader(
  baseUrl: string,
  apiKey: string | undefined,
  providerLabel: string,
): Record<string, string> {
  const trimmedKey = apiKey?.trim() ?? "";
  if (!trimmedKey) {
    if (isLoopbackBaseUrl(baseUrl)) {
      return {};
    }
    throw new Model3dProviderError(`Missing API key for ${providerLabel}`, {
      category: "auth",
      confirmedNotExecuted: true,
      retryable: false,
    });
  }
  return { Authorization: `Bearer ${trimmedKey}` };
}

const MAX_TRIPO_PROMPT_CHARS = 1000;
const MAX_MESHY_PROMPT_CHARS = 600;

function clampProviderPrompt(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, maxChars);
  const boundary = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf(","), slice.lastIndexOf("，"), slice.lastIndexOf("。"));
  const clean = boundary >= Math.floor(maxChars * 0.7) ? slice.slice(0, boundary).trim() : slice.trim();
  return clean.length > 0 ? clean : slice;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractErrorDetail(rawBody: string, parsed: unknown, apiKey?: string): string {
  const safe = (text: string) => redactMediaProviderText(text.trim(), apiKey ? [apiKey] : []).slice(0, 400);
  const rec = asRecord(parsed);
  if (rec) {
    const errObj = asRecord(rec.error);
    if (errObj && typeof errObj.message === "string" && errObj.message.trim()) {
      return safe(errObj.message);
    }
    if (typeof rec.error === "string" && rec.error.trim()) {
      return safe(rec.error);
    }
    if (typeof rec.message === "string" && rec.message.trim()) {
      return safe(rec.message);
    }
    const taskErr = asRecord(rec.task_error);
    if (taskErr && typeof taskErr.message === "string" && taskErr.message.trim()) {
      return safe(taskErr.message);
    }
  }
  const trimmed = rawBody.trim();
  return trimmed ? safe(trimmed) : "empty response body";
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  apiKey?: string,
  label = "response",
): Promise<Buffer> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const parsedLen = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw makeRedactedError(
        `${label} size (${parsedLen}B) exceeds maximum allowed limit (${maxBytes}B)`,
        apiKey,
      );
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw makeRedactedError(
            `${label} exceeds maximum allowed limit (${maxBytes}B)`,
            apiKey,
          );
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arr = await response.arrayBuffer();
  if (arr.byteLength > maxBytes) {
    throw makeRedactedError(
      `${label} size (${arr.byteLength}B) exceeds maximum allowed limit (${maxBytes}B)`,
      apiKey,
    );
  }
  return Buffer.from(arr);
}

function decodeReferenceImage(
  ref: NonNullable<Model3dGenerationRequest["referenceImage"]>,
  apiKey?: string,
): { bytes: Buffer; mimeType: "image/png" | "image/jpeg" | "image/webp"; base64: string } {
  const raw = ref.bytesBase64.trim();
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
  const cleanB64 = (dataUrlMatch ? dataUrlMatch[2]! : raw).replace(/\s+/g, "");
  if (
    cleanB64.length === 0 ||
    cleanB64.length > Math.ceil(MAX_REFERENCE_IMAGE_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
  ) {
    throw new Model3dProviderError("Invalid or oversized reference image base64", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
  }
  const bytes = Buffer.from(cleanB64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REFERENCE_IMAGE_BYTES) {
    throw new Model3dProviderError("Reference image exceeds allowed 16 MiB byte budget", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
  }
  const sniffed = sniffImageMediaType(bytes);
  const mimeType = sniffed ?? ref.mediaType;
  if (!sniffed) {
    throw new Model3dProviderError(
      "Reference image has unrecognized magic bytes (requires valid PNG, JPEG, or WebP)",
      {
        category: "bad_request",
        confirmedNotExecuted: true,
        retryable: false,
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
    );
  }
  return { bytes, mimeType, base64: cleanB64 };
}

function pickUrlString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  const rec = asRecord(value);
  if (rec && typeof rec.url === "string" && rec.url.trim()) return rec.url.trim();
  return undefined;
}

function clampProgressPct(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, value));
}

async function fetchJsonSafe(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  apiKey: string | undefined,
  label: string,
): Promise<{ status: number; ok: boolean; rawBody: string; parsed: unknown }> {
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, redirect: "manual" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Model3dProviderError(`${label} network error: ${msg}`, {
      category: "network",
      confirmedNotExecuted: false,
      retryable: true,
      ...(apiKey !== undefined ? { apiKey } : {}),
      cause: err,
    });
  }
  if ((response.status >= 300 && response.status < 400) || response.redirected) {
    await response.body?.cancel().catch(() => {});
    throw new Model3dProviderError(`${label} refused an API redirect (HTTP ${response.status})`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      httpStatus: response.status,
    });
  }
  let rawBytes: Buffer;
  try {
    rawBytes = await readBoundedResponseBytes(response, MAX_JSON_RESPONSE_BYTES, apiKey, label);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Model3dProviderError(`${label} response read error: ${msg}`, {
      category: "network",
      confirmedNotExecuted: false,
      retryable: true,
      httpStatus: response.status,
      ...(apiKey !== undefined ? { apiKey } : {}),
      cause: err,
    });
  }
  const rawBody = rawBytes.toString("utf8");
  let parsed: unknown = null;
  if (rawBody.trim()) {
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }
  }
  return { status: response.status, ok: response.ok, rawBody, parsed };
}

function parseTripoEnvelope(
  res: { status: number; ok: boolean; rawBody: string; parsed: unknown },
  apiKey: string | undefined,
  actionLabel: string,
): Record<string, unknown> {
  const rec = asRecord(res.parsed);
  const code = typeof rec?.code === "number" ? rec.code : undefined;

  if (!res.ok || !rec || code !== 0) {
    const detail = extractErrorDetail(res.rawBody, res.parsed, apiKey);
    const auth = res.status === 401 || res.status === 403;
    const rejected = auth || res.status === 400 || res.status === 422;
    throw new Model3dProviderError(
      `Tripo 3D ${auth ? "authentication failed" : "request failed"} (${actionLabel}, HTTP ${res.status}${code !== undefined ? `, code ${code}` : ""}): ${detail}`,
      {
        category: auth ? "auth" : res.status === 429 ? "rate_limit" : rejected ? "bad_request" : res.status >= 500 ? "server" : "protocol",
        confirmedNotExecuted: rejected,
        retryable: false,
        httpStatus: res.status,
        ...(code !== undefined ? { providerCode: code } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
    );
  }

  const data = asRecord(rec.data);
  if (!data) {
    throw new Model3dProviderError(`Tripo 3D response missing data object (${actionLabel})`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      httpStatus: res.status,
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
  }
  return data;
}

function throwMeshyHttpError(
  res: { status: number; rawBody: string; parsed: unknown },
  apiKey: string | undefined,
  actionLabel: string,
): never {
  const detail = extractErrorDetail(res.rawBody, res.parsed, apiKey);
  if (res.status === 401 || res.status === 403) {
    throw new Model3dProviderError(
      `Meshy authentication failed (${actionLabel}, HTTP ${res.status}): ${detail}`,
      {
        category: "auth",
        confirmedNotExecuted: true,
        retryable: false,
        httpStatus: res.status,
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
    );
  }
  if (res.status === 429) {
    throw new Model3dProviderError(
      `Meshy rate limited (${actionLabel}, HTTP 429): ${detail}`,
      {
        category: "rate_limit",
        confirmedNotExecuted: true,
        retryable: true,
        httpStatus: res.status,
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
    );
  }
  const isClientRejection = res.status >= 400 && res.status < 500 && res.status !== 408;
  throw new Model3dProviderError(
    `Meshy request failed (${actionLabel}, HTTP ${res.status}): ${detail}`,
    {
      category: isClientRejection ? "bad_request" : "server",
      confirmedNotExecuted: isClientRejection,
      retryable: !isClientRejection,
      httpStatus: res.status,
      ...(apiKey !== undefined ? { apiKey } : {}),
    },
  );
}

function resolveMeshyV2Base(baseUrl: string): string {
  return baseUrl.replace(/\/v1$/i, "/v2");
}

function resolveMeshyV1Base(baseUrl: string): string {
  return baseUrl.replace(/\/v2$/i, "/v1");
}

export const MESHY_V2_MAX_ANIMATION_ACTIONS = 10;
export const TRIPO_V3_MAX_ANIMATION_ACTIONS = 5;

export function computeAnimationActionSetFingerprint(params: {
  animationPreset?: string | undefined;
  animationPresets?: readonly string[] | undefined;
  animationActions?: Readonly<Record<string, string | number>> | undefined;
  animationPrompts?: ReadonlyArray<{ clipName: string; prompt: string }> | undefined;
  animationInPlace?: boolean | undefined;
}): string {
  const normalizedActions = params.animationActions
    ? Object.entries(params.animationActions).map(([k, v]) => [k.trim(), typeof v === "string" ? v.trim() : v])
    : undefined;
  const normalizedPresets = params.animationPresets?.map((p) => p.trim()).filter(Boolean);
  const normalizedPrompts = params.animationPrompts?.map((p) => ({
    clipName: p.clipName.trim(),
    prompt: p.prompt.trim(),
  }));
  return computeCanonicalFingerprint({
    animationPreset: params.animationPreset?.trim() ?? null,
    animationPresets: normalizedPresets && normalizedPresets.length > 0 ? normalizedPresets : null,
    animationActions: normalizedActions?.length ? normalizedActions : null,
    ...(normalizedPrompts && normalizedPrompts.length > 0 ? { animationPrompts: normalizedPrompts } : {}),
    animationInPlace: params.animationInPlace ?? null,
  });
}

export function computeModel3dRequestFingerprint(params: {
  protocol: Model3dAdapterProtocol;
  providerId: string;
  model: string;
  request: Model3dGenerationRequest;
}): string {
  const req = Model3dGenerationRequestSchema.parse(params.request);
  const semantic: Record<string, unknown> = {
    protocol: params.protocol,
    providerId: params.providerId,
    model: params.model,
    mode: req.mode,
    prompt: req.prompt,
    texture: req.texture,
    pbr: req.texture ? req.pbr : false,
    rig: req.rig,
  };
  if (req.targetPolycount !== undefined) {
    semantic.targetPolycount = req.targetPolycount;
  }
  if (req.animationPreset !== undefined) {
    semantic.animationPreset = req.animationPreset;
  }
  if (req.animationPresets !== undefined) {
    semantic.animationPresets = req.animationPresets;
  }
  if (req.animationActions !== undefined) {
    // Slot order defines which requests fit into a limited provider batch.
    semantic.animationActions = Object.entries(req.animationActions);
  }
  if (req.animationPrompts !== undefined) {
    semantic.animationPrompts = req.animationPrompts;
  }
  if (req.animationInPlace !== undefined) {
    semantic.animationInPlace = req.animationInPlace;
  }
  if (params.protocol === "voxa-3d-mcp" && req.mode === "text-to-3d" &&
      req.assetProfile === "animated-humanoid" && req.poseEncodingVersion !== undefined) {
    semantic.assetProfile = req.assetProfile;
    semantic.posePreset = req.posePreset;
    semantic.poseEncodingVersion = req.poseEncodingVersion;
  }
  if (req.referenceImage !== undefined) {
    const cleanB64 = req.referenceImage.bytesBase64.trim().replace(/\s+/g, "");
    const decoded = Buffer.from(
      cleanB64.replace(/^data:image\/(?:png|jpeg|jpg|webp);base64,/i, ""),
      "base64",
    );
    semantic.referenceImage = {
      mediaType: req.referenceImage.mediaType,
      role: req.referenceImage.role,
      bytesSha256: sha256Hex(decoded),
    };
  }
  return computeCanonicalFingerprint(semantic);
}

export async function submitTripoModel3dJob(
  cfg: Model3dProviderConfig,
  rawRequest: Model3dGenerationRequest,
  signal?: AbortSignal,
): Promise<Model3dSubmitResult> {
  const req = Model3dGenerationRequestSchema.parse(rawRequest);
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_TRIPO_BASE_URL);
  const model = req.modelId ?? cfg.model ?? DEFAULT_TRIPO_MODEL;
  const provider = cfg.providerId ?? req.providerId ?? "tripo";
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Tripo 3D");
  const effectivePbr = req.texture ? req.pbr : false;

  if (req.mode === "image-to-3d") {
    if (!req.referenceImage) {
      throw new Model3dProviderError("Tripo image-to-3d requires a referenceImage", {
        category: "bad_request",
        confirmedNotExecuted: true,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    const decoded = decodeReferenceImage(req.referenceImage, cfg.apiKey);
    if (decoded.mimeType === "image/webp") {
      throw new Model3dProviderError("Tripo file upload requires a PNG or JPEG reference image", {
        category: "bad_request",
        confirmedNotExecuted: true,
        retryable: false,
      });
    }
    const ext = decoded.mimeType === "image/png" ? "png" : "jpg";
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(decoded.bytes)], { type: decoded.mimeType }),
      `reference.${ext}`,
    );

    const uploadRes = await fetchJsonSafe(
      fetchFn,
      `${baseUrl}/files`,
      {
        method: "POST",
        headers: { ...authHeaders, Accept: "application/json" },
        body: form,
        signal: combineSignal(signal, timeoutMs),
      },
      cfg.apiKey,
      "Tripo 3D file upload",
    );
    const uploadData = parseTripoEnvelope(uploadRes, cfg.apiKey, "file upload");
    const fileToken =
      typeof uploadData.file_token === "string" && uploadData.file_token.trim()
        ? uploadData.file_token.trim()
        : typeof uploadData.image_token === "string" && uploadData.image_token.trim()
          ? uploadData.image_token.trim()
          : "";
    if (!fileToken) {
      throw new Model3dProviderError("Tripo 3D file upload response missing data.file_token", {
        category: "protocol",
        confirmedNotExecuted: true,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }

    const body: Record<string, unknown> = {
      model,
      input: fileToken,
      texture: req.texture,
      pbr: effectivePbr,
      ...(req.targetPolycount !== undefined ? { face_limit: req.targetPolycount } : {}),
    };
    const submitRes = await fetchJsonSafe(
      fetchFn,
      `${baseUrl}/generation/image-to-model`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: combineSignal(signal, timeoutMs),
      },
      cfg.apiKey,
      "Tripo 3D image-to-model",
    );
    const submitData = parseTripoEnvelope(submitRes, cfg.apiKey, "image-to-model");
    const taskId = safeTaskId(submitData.task_id, cfg.apiKey, cfg.diagnosticSecrets);
    if (!taskId) {
      throw new Model3dProviderError("Tripo 3D image-to-model response missing data.task_id", {
        category: "protocol",
        confirmedNotExecuted: false,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    return { providerJobId: taskId, provider, model };
  }

  const body: Record<string, unknown> = {
    model,
    prompt: clampProviderPrompt(req.prompt, MAX_TRIPO_PROMPT_CHARS),
    texture: req.texture,
    pbr: effectivePbr,
    ...(req.targetPolycount !== undefined ? { face_limit: req.targetPolycount } : {}),
  };
  const submitRes = await fetchJsonSafe(
    fetchFn,
    `${baseUrl}/generation/text-to-model`,
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: combineSignal(signal, timeoutMs),
    },
    cfg.apiKey,
    "Tripo 3D text-to-model",
  );
  const submitData = parseTripoEnvelope(submitRes, cfg.apiKey, "text-to-model");
  const taskId = safeTaskId(submitData.task_id, cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId) {
    throw new Model3dProviderError("Tripo 3D text-to-model response missing data.task_id", {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  return { providerJobId: taskId, provider, model };
}

export async function pollTripoModel3dJob(
  cfg: Model3dProviderConfig,
  providerJobId: string,
  signal?: AbortSignal,
): Promise<Model3dJobPollResult> {
  const taskId = safeTaskId(providerJobId, cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId) {
    throw new Model3dProviderError("Tripo 3D poll requires a non-empty task ID", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_TRIPO_BASE_URL);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Tripo 3D");

  const pollRes = await fetchJsonSafe(
    fetchFn,
    `${baseUrl}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: "GET",
      headers: { ...authHeaders, Accept: "application/json" },
      signal: combineSignal(signal, timeoutMs),
    },
    cfg.apiKey,
    "Tripo 3D poll task",
  );
  const data = parseTripoEnvelope(pollRes, cfg.apiKey, "poll task");
  const rawStatus = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
  const progressPct = clampProgressPct(data.progress);

  if (rawStatus === "queued" || rawStatus === "pending") {
    return Model3dJobPollResultSchema.parse({
      status: "pending",
      providerJobId: taskId,
      ...(progressPct !== undefined ? { progressPct } : {}),
    });
  }
  if (rawStatus === "running" || rawStatus === "in_progress" || rawStatus === "processing") {
    return Model3dJobPollResultSchema.parse({
      status: "running",
      providerJobId: taskId,
      ...(progressPct !== undefined ? { progressPct } : {}),
    });
  }
  if (rawStatus === "success" || rawStatus === "succeeded" || rawStatus === "completed") {
    const output = asRecord(data.output) ?? asRecord(data.result);
    const downloadUrl =
      pickUrlString(output?.model_url) ??
      pickUrlString(output?.pbr_model) ??
      pickUrlString(output?.model) ??
      pickUrlString(output?.base_model);
    if (!downloadUrl) {
      return Model3dJobPollResultSchema.parse({
        status: "unknown_outcome",
        providerJobId: taskId,
        errorMessage: "Tripo 3D task reported success without a GLB model URL",
      });
    }
    return Model3dJobPollResultSchema.parse({
      status: "completed",
      providerJobId: taskId,
      progressPct: progressPct ?? 100,
      downloadUrl,
      mediaType: "model/gltf-binary",
    });
  }
  if (
    rawStatus === "failed" ||
    rawStatus === "cancelled" ||
    rawStatus === "canceled" ||
    rawStatus === "banned" ||
    rawStatus === "expired"
  ) {
    const rawMsg =
      typeof data.message === "string" && data.message.trim()
        ? data.message.trim()
        : typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : `Tripo 3D task ${rawStatus}`;
    return Model3dJobPollResultSchema.parse({
      status: "failed",
      confirmedNotExecuted: false,
      providerJobId: taskId,
      errorMessage: redactMediaProviderText(rawMsg, cfg.apiKey ? [cfg.apiKey] : []),
    });
  }

  return Model3dJobPollResultSchema.parse({
    status: "unknown_outcome",
    providerJobId: taskId,
    errorMessage: redactMediaProviderText(
      `Tripo 3D returned unrecognized task status "${rawStatus || "missing"}"`,
      cfg.apiKey ? [cfg.apiKey] : [],
    ),
  });
}

function extractMeshyTaskId(parsed: unknown): string {
  const rec = asRecord(parsed);
  if (!rec) return "";
  for (const field of ["result", "id", "task_id"]) {
    const val = rec[field];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export async function submitMeshyModel3dJob(
  cfg: Model3dProviderConfig,
  rawRequest: Model3dGenerationRequest,
  signal?: AbortSignal,
): Promise<Model3dSubmitResult> {
  const req = Model3dGenerationRequestSchema.parse(rawRequest);
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_MESHY_BASE_URL);
  const model = req.modelId ?? cfg.model ?? DEFAULT_MESHY_MODEL;
  const provider = cfg.providerId ?? req.providerId ?? "meshy";
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Meshy");

  const smartTopology = model === "meshy-t2" || model === "meshy-t2.5";
  const geometry = {
    ai_model: model,
    ...(smartTopology ? { model_type: "smart-topology" } : { should_remesh: true }),
    topology: "triangle",
    ...(req.targetPolycount !== undefined ? { target_polycount: req.targetPolycount } : {}),
  };

  if (req.mode === "image-to-3d") {
    if (!req.referenceImage) {
      throw new Model3dProviderError("Meshy image-to-3d requires a referenceImage", {
        category: "bad_request",
        confirmedNotExecuted: true,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    const decoded = decodeReferenceImage(req.referenceImage, cfg.apiKey);
    const v1Base = resolveMeshyV1Base(baseUrl);
    const body: Record<string, unknown> = {
      image_url: `data:${decoded.mimeType};base64,${decoded.base64}`,
      ...geometry,
      should_texture: req.texture,
      enable_pbr: req.texture && req.pbr,
    };
    const res = await fetchJsonSafe(
      fetchFn,
      `${v1Base}/image-to-3d`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: combineSignal(signal, timeoutMs),
      },
      cfg.apiKey,
      "Meshy image-to-3d",
    );
    if (!res.ok) {
      throwMeshyHttpError(res, cfg.apiKey, "image-to-3d");
    }
    const taskId = safeTaskId(extractMeshyTaskId(res.parsed), cfg.apiKey, cfg.diagnosticSecrets);
    if (!taskId) {
      throw new Model3dProviderError("Meshy image-to-3d response missing task ID", {
        category: "protocol",
        confirmedNotExecuted: false,
        retryable: false,
        httpStatus: res.status,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    return { providerJobId: `image:${taskId}`, provider, model };
  }

  const v2Base = resolveMeshyV2Base(baseUrl);
  const body: Record<string, unknown> = {
    mode: "preview",
    prompt: clampProviderPrompt(req.prompt, MAX_MESHY_PROMPT_CHARS),
    ...geometry,
  };
  const res = await fetchJsonSafe(
    fetchFn,
    `${v2Base}/text-to-3d`,
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: combineSignal(signal, timeoutMs),
    },
    cfg.apiKey,
    "Meshy text-to-3d preview",
  );
  if (!res.ok) {
    throwMeshyHttpError(res, cfg.apiKey, "text-to-3d preview");
  }
  const taskId = safeTaskId(extractMeshyTaskId(res.parsed), cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId) {
    throw new Model3dProviderError("Meshy text-to-3d preview response missing task ID", {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      httpStatus: res.status,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  return { providerJobId: `preview:${taskId}`, provider, model };
}

export async function submitMeshyRefineTask(
  cfg: Model3dProviderConfig,
  params: { previewTaskId: string; enablePbr: boolean },
  signal?: AbortSignal,
): Promise<Model3dSubmitResult> {
  const previewTaskId = safeTaskId(params.previewTaskId, cfg.apiKey, cfg.diagnosticSecrets)?.replace(/^preview:/, "");
  if (!previewTaskId) {
    throw new Model3dProviderError("Meshy refine requires a non-empty previewTaskId", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_MESHY_BASE_URL);
  const v2Base = resolveMeshyV2Base(baseUrl);
  const model = cfg.model ?? DEFAULT_MESHY_MODEL;
  const provider = cfg.providerId ?? "meshy";
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Meshy");

  const res = await fetchJsonSafe(
    fetchFn,
    `${v2Base}/text-to-3d`,
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        mode: "refine",
        preview_task_id: previewTaskId,
        enable_pbr: params.enablePbr,
      }),
      signal: combineSignal(signal, timeoutMs),
    },
    cfg.apiKey,
    "Meshy text-to-3d refine",
  );
  if (!res.ok) {
    throwMeshyHttpError(res, cfg.apiKey, "text-to-3d refine");
  }
  const taskId = safeTaskId(extractMeshyTaskId(res.parsed), cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId) {
    throw new Model3dProviderError("Meshy text-to-3d refine response missing task ID", {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      httpStatus: res.status,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  return { providerJobId: `refine:${taskId}`, provider, model };
}

export async function pollMeshyModel3dJob(
  cfg: Model3dProviderConfig,
  providerJobId: string,
  opts?: { mode?: "text-to-3d" | "image-to-3d"; signal?: AbortSignal },
): Promise<Model3dJobPollResult> {
  const trimmed = safeTaskId(providerJobId, cfg.apiKey, cfg.diagnosticSecrets);
  if (!trimmed) {
    throw new Model3dProviderError("Meshy poll requires a non-empty task ID", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_MESHY_BASE_URL);
  const v1Base = resolveMeshyV1Base(baseUrl);
  const v2Base = resolveMeshyV2Base(baseUrl);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Meshy");

  let endpointUrl: string;
  if (trimmed.startsWith("preview:")) {
    const rawId = trimmed.slice("preview:".length);
    endpointUrl = `${v2Base}/text-to-3d/${encodeURIComponent(rawId)}`;
  } else if (trimmed.startsWith("refine:")) {
    const rawId = trimmed.slice("refine:".length);
    endpointUrl = `${v2Base}/text-to-3d/${encodeURIComponent(rawId)}`;
  } else if (trimmed.startsWith("image:")) {
    const rawId = trimmed.slice("image:".length);
    endpointUrl = `${v1Base}/image-to-3d/${encodeURIComponent(rawId)}`;
  } else if (opts?.mode === "image-to-3d") {
    endpointUrl = `${v1Base}/image-to-3d/${encodeURIComponent(trimmed)}`;
  } else {
    endpointUrl = `${v2Base}/text-to-3d/${encodeURIComponent(trimmed)}`;
  }

  const res = await fetchJsonSafe(
    fetchFn,
    endpointUrl,
    {
      method: "GET",
      headers: { ...authHeaders, Accept: "application/json" },
      signal: combineSignal(opts?.signal, timeoutMs),
    },
    cfg.apiKey,
    "Meshy poll task",
  );
  if (!res.ok) {
    throwMeshyHttpError(res, cfg.apiKey, "poll task");
  }
  const rec = asRecord(res.parsed);
  if (!rec) {
    throw new Model3dProviderError("Meshy poll response was not a JSON object", {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      httpStatus: res.status,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  const statusUpper = typeof rec.status === "string" ? rec.status.trim().toUpperCase() : "";
  const progressPct = clampProgressPct(rec.progress);

  if (statusUpper === "SUCCEEDED" || statusUpper === "COMPLETED") {
    const modelUrls = asRecord(rec.model_urls);
    const downloadUrl = pickUrlString(modelUrls?.glb);
    if (!downloadUrl) {
      return Model3dJobPollResultSchema.parse({
        status: "unknown_outcome",
        providerJobId: trimmed,
        errorMessage: "Meshy task succeeded without model_urls.glb",
      });
    }
    return Model3dJobPollResultSchema.parse({
      status: "completed",
      providerJobId: trimmed,
      progressPct: progressPct ?? 100,
      downloadUrl,
      mediaType: "model/gltf-binary",
    });
  }

  if (
    statusUpper === "FAILED" ||
    statusUpper === "CANCELED" ||
    statusUpper === "CANCELLED" ||
    statusUpper === "EXPIRED"
  ) {
    const detail = extractErrorDetail("", rec, cfg.apiKey);
    return Model3dJobPollResultSchema.parse({
      status: "failed",
      confirmedNotExecuted: false,
      providerJobId: trimmed,
      errorMessage: redactMediaProviderText(
        detail === "empty response body" ? `Meshy task ${statusUpper}` : detail,
        cfg.apiKey ? [cfg.apiKey] : [],
      ),
    });
  }

  if (statusUpper === "PENDING" || statusUpper === "QUEUED") {
    return Model3dJobPollResultSchema.parse({
      status: "pending",
      providerJobId: trimmed,
      ...(progressPct !== undefined ? { progressPct } : {}),
    });
  }

  if (statusUpper === "IN_PROGRESS" || statusUpper === "RUNNING" || statusUpper === "PROCESSING") {
    return Model3dJobPollResultSchema.parse({
      status: "running",
      providerJobId: trimmed,
      ...(progressPct !== undefined ? { progressPct } : {}),
    });
  }

  return Model3dJobPollResultSchema.parse({
    status: "pending",
    providerJobId: trimmed,
    ...(progressPct !== undefined ? { progressPct } : {}),
  });
}

function stripMeshyTaskPrefix(taskId: string): string {
  return taskId.replace(/^(?:preview|refine|image):/, "");
}

function hasUnconfirmedRigSubmission(state?: RigResumeState): boolean {
  const stage = state?.rigStage;
  return (stage?.startsWith("check_") === true && !state?.checkTaskId) ||
    (stage?.startsWith("rig_") === true && !state?.rigTaskId) ||
    (stage?.startsWith("animation_") === true && !state?.animationTaskId);
}

function rigResumeState(checkpoint: MediaJobCheckpoint | null | undefined, config: Model3dProviderConfig): RigResumeState | undefined {
  return checkpoint ? {
    checkTaskId: safeRigTaskId(checkpoint.rigCheckTaskId, config),
    rigTaskId: safeRigTaskId(checkpoint.rigTaskId, config),
    animationTaskId: safeRigTaskId(checkpoint.animationTaskId, config),
    rigType: checkpoint.rigType,
    rigStage: checkpoint.rigStage,
    rigSettledResultHash: checkpoint.rigSettledResultHash,
    ...(checkpoint.voxaModelId !== undefined ? { voxaModelId: checkpoint.voxaModelId } : {}),
    ...(checkpoint.voxaRigSourceModelId !== undefined ? { voxaRigSourceModelId: checkpoint.voxaRigSourceModelId } : {}),
    ...(checkpoint.voxaRemeshTaskId !== undefined ? { voxaRemeshTaskId: checkpoint.voxaRemeshTaskId } : {}),
    ...(checkpoint.voxaRemeshIdempotencyKey !== undefined ? { voxaRemeshIdempotencyKey: checkpoint.voxaRemeshIdempotencyKey } : {}),
    ...(checkpoint.voxaRemeshTargetFaces !== undefined ? { voxaRemeshTargetFaces: checkpoint.voxaRemeshTargetFaces } : {}),
    ...(checkpoint.voxaRigIdempotencyKey !== undefined ? { voxaRigIdempotencyKey: checkpoint.voxaRigIdempotencyKey } : {}),
    ...(checkpoint.voxaRiggedModelId !== undefined ? { voxaRiggedModelId: checkpoint.voxaRiggedModelId } : {}),
    ...(checkpoint.voxaRigVersionId !== undefined ? { voxaRigVersionId: checkpoint.voxaRigVersionId } : {}),
    ...(checkpoint.voxaAnimationSubtasks !== undefined ? { voxaAnimationSubtasks: checkpoint.voxaAnimationSubtasks } : {}),
  } : undefined;
}

function animationRigOptions(settings?: Pick<Model3dResumeSettings,
  "animationPreset" | "animationPresets" | "animationActions" | "animationPrompts" | "animationInPlace"> | null): RigModel3dOptions {
  return {
    ...(settings?.animationPreset !== undefined ? { animationPreset: settings.animationPreset } : {}),
    ...(settings?.animationPresets !== undefined ? { animationPresets: settings.animationPresets } : {}),
    ...(settings?.animationActions !== undefined ? { animationActions: settings.animationActions } : {}),
    ...(settings?.animationPrompts !== undefined ? { animationPrompts: settings.animationPrompts } : {}),
    ...(settings?.animationInPlace !== undefined ? { animationInPlace: settings.animationInPlace } : {}),
  };
}

function safeRigFailure(cfg: Model3dProviderConfig, err: unknown): Model3dProviderError {
  return new Model3dProviderError(safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets), {
    category: "network", confirmedNotExecuted: false, retryable: true,
  });
}

function isRetryableRigTransportError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (err instanceof Model3dProviderError) {
    if (err.retryable) return true;
    return err.category === "network" || err.category === "server" || err.category === "rate_limit";
  }
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    return /timeout|timed out|econnreset|etimedout|eai_again|enotfound|fetch failed|network|socket|502|503|504|429/i.test(
      `${err.name} ${err.message}`,
    );
  }
  return false;
}

function extractClipMetadataFromProviderResponse(
  rec: Record<string, unknown>,
  result: Record<string, unknown>,
): { byKey: Map<string, string>; ordered: string[] } {
  const byKey = new Map<string, string>();
  const ordered: string[] = [];

  const clipNamesRaw = result.clip_names ?? rec.clip_names;
  if (Array.isArray(clipNamesRaw)) {
    for (const item of clipNamesRaw) {
      if (typeof item === "string" && item.trim()) ordered.push(item.trim());
    }
  } else {
    const mapRec = asRecord(clipNamesRaw);
    if (mapRec) {
      for (const [k, v] of Object.entries(mapRec)) {
        if (typeof v === "string" && v.trim()) byKey.set(k.trim(), v.trim());
      }
    }
  }

  for (const field of [result.animations, rec.animations, result.clips, rec.clips]) {
    if (!Array.isArray(field)) continue;
    for (const item of field) {
      if (typeof item === "string" && item.trim()) {
        ordered.push(item.trim());
        continue;
      }
      const itemRec = asRecord(item);
      if (!itemRec) continue;
      const clipName =
        (typeof itemRec.clip_name === "string" && itemRec.clip_name.trim()) ||
        (typeof itemRec.name === "string" && itemRec.name.trim()) ||
        "";
      if (!clipName) continue;
      ordered.push(clipName);
      if (typeof itemRec.action_id === "number" || typeof itemRec.action_id === "string") {
        byKey.set(String(itemRec.action_id), clipName);
      }
      if (typeof itemRec.preset === "string" && itemRec.preset.trim()) {
        byKey.set(itemRec.preset.trim(), clipName);
      }
      if (typeof itemRec.slot === "string" && itemRec.slot.trim()) {
        byKey.set(itemRec.slot.trim(), clipName);
      }
    }
  }

  return { byKey, ordered };
}

function parseMeshyActionId(value: string | number): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  const trimmed = value.trim();
  const match = /^(?:action[_:-]?)?(\d+)$/i.exec(trimmed);
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function resolveMeshyRequestedActions(opts?: RigModel3dOptions): {
  entries: Array<{ slot: string; actionId: number }>;
  uniqueActionIds: number[];
  error?: string;
} {
  const entries: Array<{ slot: string; actionId: number }> = [];
  if (opts?.animationActions && Object.keys(opts.animationActions).length) {
    for (const [slot, rawVal] of Object.entries(opts.animationActions)) {
      const trimmedSlot = slot.trim();
      if (!trimmedSlot) continue;
      const parsed = parseMeshyActionId(rawVal);
      if (parsed === null) {
        return {
          entries: [],
          uniqueActionIds: [],
          error: `Invalid Meshy v2 action_id "${String(rawVal)}" for slot "${trimmedSlot}"`,
        };
      }
      entries.push({ slot: trimmedSlot, actionId: parsed });
    }
  } else if (opts?.animationPresets && opts.animationPresets.length > 0) {
    opts.animationPresets.forEach((rawVal, idx) => {
      const parsed = parseMeshyActionId(rawVal);
      if (parsed !== null) {
        entries.push({ slot: `clip_${idx}`, actionId: parsed });
      }
    });
    if (entries.length !== opts.animationPresets.length) {
      return {
        entries: [],
        uniqueActionIds: [],
        error: "Meshy v2 animationPresets must contain integer action_ids (e.g. '0', 'action:30')",
      };
    }
  }

  const uniqueActionIds: number[] = [];
  const seen = new Set<number>();
  for (const e of entries) {
    if (!seen.has(e.actionId)) {
      seen.add(e.actionId);
      uniqueActionIds.push(e.actionId);
    }
  }
  if (uniqueActionIds.length > MESHY_V2_MAX_ANIMATION_ACTIONS) {
    return {
      entries: [],
      uniqueActionIds: [],
      error: `Meshy v2 multi-clip animation supports at most ${MESHY_V2_MAX_ANIMATION_ACTIONS} action_ids per batch (requested ${uniqueActionIds.length})`,
    };
  }
  return { entries, uniqueActionIds };
}

function buildSlotToClipMap(params: {
  entries: ReadonlyArray<{ readonly slot: string; readonly key: string; readonly uniqueIndex: number }>;
  providerMeta: { byKey: Map<string, string>; ordered: string[] };
  glbClipNames: readonly string[];
  requestOrderMatchesGlb: boolean;
}): Record<string, string> {
  const namedClips = new Set(params.glbClipNames);
  const bindings: [string, string][] = [];
  const actionForClip = new Map<string, string>();
  for (const entry of params.entries) {
    const presetName = entry.key.slice(entry.key.lastIndexOf(":") + 1).toLowerCase();
    const byPreset = params.glbClipNames.filter((name) => {
      const value = name.toLowerCase();
      return value === presetName || value === entry.key;
    });
    const resolved = params.requestOrderMatchesGlb ? params.glbClipNames[entry.uniqueIndex]
      : [params.providerMeta.byKey.get(entry.key), params.providerMeta.byKey.get(entry.slot),
        byPreset.length === 1 ? byPreset[0] : undefined, params.providerMeta.ordered[entry.uniqueIndex]]
        .find((name): name is string => !!name && namedClips.has(name));
    if (!resolved || (actionForClip.has(resolved) && actionForClip.get(resolved) !== entry.key)) {
      throw new Error("The animation GLB does not contain a distinct, bindable clip for every submitted action");
    }
    actionForClip.set(resolved, entry.key);
    bindings.push([entry.slot, resolved]);
  }
  return Object.fromEntries(bindings);
}

async function verifyMultiClipArtifact(
  cfg: Model3dProviderConfig, artifact: DownloadedModel3dArtifact, expectedClips: number, signal?: AbortSignal,
): Promise<string[]> {
  const bytes = Buffer.from(artifact.bytes.buffer, artifact.bytes.byteOffset, artifact.bytes.byteLength);
  const inspection = await inspectGlbBufferAsync(bytes, signal ? { signal } : {});
  if (!inspection.valid || !inspection.selfContained || !inspection.geometryVerified ||
      !inspection.hasSkinningAttributes || inspection.unsupportedSkinningInfluences || inspection.triangleCount < 1 ||
      inspection.playableAnimationCount !== expectedClips) {
    throw new Error("The provider did not return a self-contained rigged GLB with the requested clips");
  }
  const { doc } = readGlbDocument(bytes);
  const animationNames = (Array.isArray(doc.animations) ? doc.animations : []).map((raw, index) => {
    const clip = asRecord(raw);
    const name = typeof clip?.name === "string" && clip.name ? clip.name : `animation_${index}`;
    if (name.length > 160 || safeErrorMessage(name, cfg.apiKey, cfg.diagnosticSecrets) !== name) {
      throw new Error("The provider returned an unsafe GLB clip name");
    }
    return name;
  });
  if (animationNames.length !== expectedClips || new Set(animationNames).size !== animationNames.length) {
    throw new Error("The provider returned an unexpected or ambiguous GLB clip set");
  }
  return animationNames;
}

function resolveMeshyRigDownload(
  rec: Record<string, unknown>,
  animationPreset?: string,
): { url?: string; presetApplied?: string } {
  const result = asRecord(rec.output) ?? asRecord(rec.result) ?? rec;
  const riggedCharUrl =
    pickUrlString(result.rigged_character_glb_url) ??
    pickUrlString(rec.rigged_character_glb_url);
  const basicAnims = asRecord(result.basic_animations) ?? asRecord(rec.basic_animations);
  const walkingUrl = pickUrlString(basicAnims?.walking_glb_url);
  const runningUrl = pickUrlString(basicAnims?.running_glb_url);
  const fallbackUrl =
    pickUrlString(asRecord(rec.model_urls)?.glb) ??
    pickUrlString(result.animation_glb_url);

  const requestedPreset = animationPreset?.trim();
  const presetLower = requestedPreset?.toLowerCase();
  if (presetLower && (presetLower === "walk" || presetLower === "walking" || presetLower.endsWith(":walk") || presetLower.endsWith(":walking"))) {
    if (walkingUrl) {
      return { url: walkingUrl, ...(requestedPreset ? { presetApplied: requestedPreset } : {}) };
    }
  }
  if (presetLower && (presetLower === "run" || presetLower === "running" || presetLower.endsWith(":run") || presetLower.endsWith(":running"))) {
    if (runningUrl) {
      return { url: runningUrl, ...(requestedPreset ? { presetApplied: requestedPreset } : {}) };
    }
  }

  const preferred = riggedCharUrl ?? walkingUrl ?? runningUrl ?? fallbackUrl;
  return preferred ? { url: preferred } : {};
}

async function pollMeshyJsonTask(
  cfg: Model3dProviderConfig,
  pollUrl: string,
  actionLabel: string,
  opts: {
    authHeaders: Record<string, string>;
    timeoutMs: number;
    maxPollAttempts: number;
    pollIntervalMs: number;
    deadline: number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<{ ok: true; rec: Record<string, unknown> } | { ok: false; reason: string; transient: boolean }> {
  const fetchFn = cfg.fetchImpl ?? fetch;
  const secrets = [...(cfg.apiKey ? [cfg.apiKey] : []), ...(cfg.diagnosticSecrets ?? [])];

  for (let attempt = 0; attempt < opts.maxPollAttempts && Date.now() <= opts.deadline; attempt++) {
    opts.signal?.throwIfAborted();
    const pollRes = await fetchJsonSafe(
      fetchFn,
      pollUrl,
      {
        method: "GET",
        headers: { ...opts.authHeaders, Accept: "application/json" },
        signal: combineSignal(opts.signal, opts.timeoutMs),
      },
      cfg.apiKey,
      actionLabel,
    );
    if (!pollRes.ok) {
      throwMeshyHttpError(pollRes, cfg.apiKey, actionLabel);
    }
    const rec = asRecord(pollRes.parsed);
    if (!rec) {
      return { ok: false, reason: `${actionLabel} response was not a JSON object`, transient: false };
    }
    const statusUpper = typeof rec.status === "string" ? rec.status.trim().toUpperCase() : "";
    if (statusUpper === "SUCCEEDED" || statusUpper === "COMPLETED") {
      return { ok: true, rec };
    }
    if (
      statusUpper === "FAILED" ||
      statusUpper === "CANCELED" ||
      statusUpper === "CANCELLED" ||
      statusUpper === "EXPIRED"
    ) {
      const detail = extractErrorDetail("", rec, cfg.apiKey);
      return {
        ok: false,
        reason: redactMediaProviderText(
          detail === "empty response body" ? `${actionLabel} task ${statusUpper}` : detail,
          secrets,
        ),
        transient: false,
      };
    }
    if (attempt + 1 < opts.maxPollAttempts && Date.now() < opts.deadline) {
      await opts.sleep(opts.pollIntervalMs, opts.signal);
    }
  }
  return { ok: false, reason: `Timed out waiting for ${actionLabel}`, transient: true };
}

export async function rigMeshyModel3dTask(
  cfg: Model3dProviderConfig,
  inputTaskId: string,
  opts?: RigModel3dOptions,
): Promise<RigModel3dResult> {
  if (hasUnconfirmedRigSubmission(opts?.resumeState)) {
    return { rigged: false, rigFallbackReason: "Meshy did not confirm a prior rigging or animation submission" };
  }
  const useV2 =
    opts?.meshyRigVersion === "v2" ||
    Boolean(opts?.inputGlbUrl) ||
    Boolean(opts?.resumeState?.animationTaskId) ||
    Boolean(opts?.animationActions && Object.keys(opts.animationActions).length > 0) ||
    Boolean(opts?.animationPresets && opts.animationPresets.length > 0);

  const rawTaskId = opts?.inputGlbUrl
    ? undefined
    : safeTaskId(stripMeshyTaskPrefix(inputTaskId), cfg.apiKey, cfg.diagnosticSecrets);
  if (!opts?.inputGlbUrl && !rawTaskId && !opts?.resumeState?.rigTaskId && !opts?.resumeState?.animationTaskId) {
    return { rigged: false, rigFallbackReason: "Invalid Meshy task ID for cloud rigging" };
  }

  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_MESHY_BASE_URL);
  const v1Base = resolveMeshyV1Base(baseUrl);
  const v2Base = resolveMeshyV2Base(baseUrl);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Meshy");
  const sleep = opts?.sleepImpl ?? defaultSleep;
  const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollAttempts = opts?.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const deadline = Date.now() + (opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const maxBytes = Math.min(opts?.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES);

  let rigTaskId = safeRigTaskId(opts?.resumeState?.rigTaskId, cfg);
  let animationTaskId = safeRigTaskId(opts?.resumeState?.animationTaskId, cfg);

  const parsedActions = useV2 ? resolveMeshyRequestedActions(opts) : { entries: [], uniqueActionIds: [] };
  if (parsedActions.error) {
    return { rigged: false, rigFallbackReason: safeErrorMessage(parsedActions.error, cfg.apiKey, cfg.diagnosticSecrets) };
  }

  const rigEndpointBase = useV2 ? v2Base : v1Base;

  try {
    opts?.signal?.throwIfAborted();
    let rigPollRec: Record<string, unknown> | undefined;

    // Stage 1: Rigging (skip if we already have a persisted animationTaskId to resume!)
    if (!animationTaskId) {
      if (!rigTaskId) {
        const rigBody = opts?.inputGlbUrl
          ? { model_url: assertValidDownloadUrl(opts.inputGlbUrl).href }
          : { input_task_id: rawTaskId };
        opts?.onCheckpoint?.({ rigStage: "rig_submitting" });
        const submitRes = await fetchJsonSafe(
          fetchFn,
          `${rigEndpointBase}/rigging`,
          {
            method: "POST",
            headers: {
              ...authHeaders,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify(rigBody),
            signal: combineSignal(opts?.signal, timeoutMs),
          },
          cfg.apiKey,
          "Meshy rigging submit",
        );
        if (!submitRes.ok) {
          throwMeshyHttpError(submitRes, cfg.apiKey, "rigging");
        }
        rigTaskId = safeRigTaskId(extractMeshyTaskId(submitRes.parsed), cfg);
        if (!rigTaskId) {
          return { rigged: false, rigFallbackReason: "Meshy rigging response missing task ID" };
        }
        opts?.onCheckpoint?.({ rigTaskId, rigStage: "rig_submitted" });
      }

      const rigPoll = await pollMeshyJsonTask(
        cfg,
        `${rigEndpointBase}/${useV2 ? "tasks" : "rigging"}/${encodeURIComponent(rigTaskId)}`,
        "Meshy rigging poll",
        {
          authHeaders,
          timeoutMs,
          maxPollAttempts,
          pollIntervalMs,
          deadline,
          sleep,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
      );
      if (!rigPoll.ok) {
        if (rigPoll.transient && opts?.rethrowTransientAfterSubmit && rigTaskId) {
          throw new Model3dProviderError(rigPoll.reason, {
            category: "network",
            confirmedNotExecuted: false,
            retryable: true,
            ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
          });
        }
        return { rigged: false, rigTaskId, rigFallbackReason: rigPoll.reason };
      }
      rigPollRec = rigPoll.rec;
      opts?.onCheckpoint?.({ rigTaskId, rigStage: "rig_completed" });
    }

    // Stage 2: Meshy v2 multi-clip animation (`action_ids` up to 10 -> single multi-clip animation_glb_url)
    if (useV2 && (parsedActions.uniqueActionIds.length > 0 || animationTaskId)) {
      if (!animationTaskId) {
        if (!rigTaskId) {
          return { rigged: false, rigFallbackReason: "Meshy v2 animation requires a completed rigTaskId" };
        }
        opts?.onCheckpoint?.({ rigStage: "animation_submitting" });
        const animSubmit = await fetchJsonSafe(
          fetchFn,
          `${v2Base}/animations`,
          {
            method: "POST",
            headers: {
              ...authHeaders,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              rig_task_id: rigTaskId,
              action_ids: parsedActions.uniqueActionIds,
            }),
            signal: combineSignal(opts?.signal, timeoutMs),
          },
          cfg.apiKey,
          "Meshy v2 animation submit",
        );
        if (!animSubmit.ok) {
          throwMeshyHttpError(animSubmit, cfg.apiKey, "v2 animation");
        }
        animationTaskId = safeRigTaskId(extractMeshyTaskId(animSubmit.parsed), cfg);
        if (!animationTaskId) {
          return {
            rigged: false,
            ...(rigTaskId ? { rigTaskId } : {}),
            rigFallbackReason: "Meshy v2 animation response missing task ID",
          };
        }
        opts?.onCheckpoint?.({
          ...(rigTaskId ? { rigTaskId } : {}),
          animationTaskId,
          rigStage: "animation_submitted",
        });
      }

      const animPoll = await pollMeshyJsonTask(
        cfg,
        `${v2Base}/tasks/${encodeURIComponent(animationTaskId)}`,
        "Meshy v2 animation poll",
        {
          authHeaders,
          timeoutMs,
          maxPollAttempts,
          pollIntervalMs,
          deadline,
          sleep,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
      );
      if (!animPoll.ok) {
        if (animPoll.transient && opts?.rethrowTransientAfterSubmit && animationTaskId) {
          throw new Model3dProviderError(animPoll.reason, {
            category: "network",
            confirmedNotExecuted: false,
            retryable: true,
            ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
          });
        }
        return {
          rigged: false,
          ...(rigTaskId ? { rigTaskId } : {}),
          animationTaskId,
          rigFallbackReason: animPoll.reason,
        };
      }

      const animRec = animPoll.rec;
      const animResult = asRecord(animRec.output) ?? asRecord(animRec.result) ?? animRec;
      const animGlbUrl =
        pickUrlString(animResult.animation_glb_url) ??
        pickUrlString(animRec.animation_glb_url) ??
        pickUrlString(animResult.glb_url) ??
        pickUrlString(asRecord(animRec.model_urls)?.glb);
      if (!animGlbUrl) {
        return {
          rigged: false,
          ...(rigTaskId ? { rigTaskId } : {}),
          animationTaskId,
          rigFallbackReason: "Meshy v2 animation succeeded without an animation_glb_url",
        };
      }

      const artifact = await downloadModel3dArtifact(cfg, animGlbUrl, {
        maxBytes,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      const providerMeta = extractClipMetadataFromProviderResponse(animRec, animResult);
      const glbClipNames = await verifyMultiClipArtifact(cfg, artifact, parsedActions.uniqueActionIds.length, opts?.signal);
      assertRigResultHash(artifact, opts?.resumeState);
      const uniqueIndexByActionId = new Map<number, number>(
        parsedActions.uniqueActionIds.map((id, idx) => [id, idx]),
      );
      const animationClipMap = buildSlotToClipMap({
        entries: parsedActions.entries.map((e) => ({
          slot: e.slot,
          key: String(e.actionId),
          uniqueIndex: uniqueIndexByActionId.get(e.actionId) ?? 0,
        })),
        providerMeta,
        glbClipNames,
        requestOrderMatchesGlb: true,
      });

      opts?.onCheckpoint?.({
        ...(rigTaskId ? { rigTaskId } : {}),
        animationTaskId,
        rigStage: "animation_completed",
        rigSettledResultHash: artifact.contentHash,
      });

      return {
        rigged: true,
        artifact,
        ...(rigTaskId ? { rigTaskId } : {}),
        animationTaskId,
        animationClipMap,
        appliedActions: parsedActions.uniqueActionIds,
        animationPresetApplied: `meshy-v2:${parsedActions.uniqueActionIds.join(",")}`,
      };
    }

    // Rig-only (v1 or v2 without multi-clip action_ids)
    const resolved = resolveMeshyRigDownload(rigPollRec ?? {}, opts?.animationPreset);
    if (!resolved.url) {
      return {
        rigged: false,
        ...(rigTaskId ? { rigTaskId } : {}),
        rigFallbackReason: "Meshy rigging succeeded without a rigged GLB URL",
      };
    }
    const artifact = await downloadModel3dArtifact(cfg, resolved.url, {
      maxBytes,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    assertRigResultHash(artifact, opts?.resumeState);
    opts?.onCheckpoint?.({
      ...(rigTaskId ? { rigTaskId } : {}),
      rigStage: "settled",
      rigSettledResultHash: artifact.contentHash,
    });
    return {
      rigged: true,
      artifact,
      ...(rigTaskId ? { rigTaskId } : {}),
      ...(resolved.presetApplied ? { animationPresetApplied: safeErrorMessage(resolved.presetApplied, cfg.apiKey, cfg.diagnosticSecrets) } : {}),
    };
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw makeRedactedError(safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets), cfg.apiKey, err);
    }
    if (opts?.rethrowTransientAfterSubmit && (rigTaskId || animationTaskId) && isRetryableRigTransportError(err, opts.signal)) {
      throw safeRigFailure(cfg, err);
    }
    return {
      rigged: false,
      ...(rigTaskId ? { rigTaskId } : {}),
      ...(animationTaskId ? { animationTaskId } : {}),
      rigFallbackReason: safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets),
    };
  }
}

function assertRigResultHash(artifact: DownloadedModel3dArtifact, state?: RigResumeState): void {
  if (state?.rigSettledResultHash && state.rigSettledResultHash !== artifact.contentHash) {
    throw new Error("The provider GLB changed after the rigging artifact was recorded");
  }
}

function isTripoV2Base(baseUrl: string): boolean {
  return /\/v2(?:\/openapi)?$/i.test(baseUrl);
}

function resolveTripoRigModelAndPreset(rigType: string, animationPreset?: string): { rigModel: string; preset?: string } {
  const trimmed = animationPreset?.trim();
  if (rigType === "biped") {
    if (trimmed && trimmed.startsWith("preset:biped:")) {
      return { rigModel: "v1.0-20240301", preset: trimmed };
    }
    return { rigModel: "v3.0-20260909", ...(trimmed ? { preset: trimmed } : {}) };
  }
  if (!trimmed) {
    return { rigModel: "v2.5-20260210" };
  }
  const singleColonMatch = /^preset:([^:]+)$/.exec(trimmed);
  const normalizedPreset = singleColonMatch ? `preset:${rigType}:${singleColonMatch[1]!}` : trimmed;
  return { rigModel: "v2.5-20260210", preset: normalizedPreset };
}

async function pollTripoSubtaskById(
  cfg: Model3dProviderConfig,
  params: {
    taskId: string;
    pollUrlBase: string;
    actionLabel: string;
    pollIntervalMs: number;
    maxPollAttempts: number;
    deadline: number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<{ taskId: string; data: Record<string, unknown>; output: Record<string, unknown> | undefined }> {
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_TRIPO_BASE_URL);
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Tripo 3D");

  for (let attempt = 0; attempt < params.maxPollAttempts && Date.now() <= params.deadline; attempt++) {
    params.signal?.throwIfAborted();
    const pollRes = await fetchJsonSafe(
      fetchFn,
      `${params.pollUrlBase}/${encodeURIComponent(params.taskId)}`,
      {
        method: "GET",
        headers: { ...authHeaders, Accept: "application/json" },
        signal: combineSignal(params.signal, timeoutMs),
      },
      cfg.apiKey,
      `Tripo 3D poll ${params.actionLabel}`,
    );
    const data = parseTripoEnvelope(pollRes, cfg.apiKey, `poll ${params.actionLabel}`);
    const rawStatus = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
    if (rawStatus === "success" || rawStatus === "succeeded" || rawStatus === "completed") {
      return { taskId: params.taskId, data, output: asRecord(data.output) ?? asRecord(data.result) };
    }
    if (
      rawStatus === "failed" ||
      rawStatus === "cancelled" ||
      rawStatus === "canceled" ||
      rawStatus === "banned" ||
      rawStatus === "expired"
    ) {
      const rawMsg =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : typeof data.error === "string" && data.error.trim()
            ? data.error.trim()
            : `Tripo 3D ${params.actionLabel} task ${rawStatus}`;
      throw new Model3dProviderError(rawMsg, {
        category: "bad_request",
        confirmedNotExecuted: false,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    if (
      rawStatus !== "queued" &&
      rawStatus !== "pending" &&
      rawStatus !== "running" &&
      rawStatus !== "in_progress" &&
      rawStatus !== "processing"
    ) {
      throw new Model3dProviderError(`Tripo 3D ${params.actionLabel} returned unrecognized status "${rawStatus || "missing"}"`, {
        category: "protocol",
        confirmedNotExecuted: false,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    if (attempt + 1 < params.maxPollAttempts && Date.now() < params.deadline) {
      await params.sleep(params.pollIntervalMs, params.signal);
    }
  }
  throw new Model3dProviderError(`Timed out waiting for Tripo 3D ${params.actionLabel}`, {
    category: "network",
    confirmedNotExecuted: false,
    retryable: true,
    ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
  });
}

async function submitAndPollTripoSubtask(
  cfg: Model3dProviderConfig,
  params: {
    submitUrl: string;
    pollUrlBase: string;
    body: Record<string, unknown>;
    actionLabel: string;
    existingTaskId?: string;
    beforeSubmit?: () => void;
    onSubmitted?: (taskId: string) => void;
    pollIntervalMs: number;
    maxPollAttempts: number;
    deadline: number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<{ taskId: string; data: Record<string, unknown>; output: Record<string, unknown> | undefined }> {
  let taskId = params.existingTaskId;
  if (!taskId) {
    const fetchFn = cfg.fetchImpl ?? fetch;
    const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_TRIPO_BASE_URL);
    const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Tripo 3D");

    params.signal?.throwIfAborted();
    params.beforeSubmit?.();
    const submitRes = await fetchJsonSafe(
      fetchFn,
      params.submitUrl,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(params.body),
        signal: combineSignal(params.signal, timeoutMs),
      },
      cfg.apiKey,
      `Tripo 3D ${params.actionLabel}`,
    );
    const submitData = parseTripoEnvelope(submitRes, cfg.apiKey, params.actionLabel);
    taskId = safeRigTaskId(submitData.task_id, cfg);
    if (!taskId) {
      throw new Model3dProviderError(`Tripo 3D ${params.actionLabel} response missing data.task_id`, {
        category: "protocol",
        confirmedNotExecuted: false,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    params.onSubmitted?.(taskId);
  }

  return pollTripoSubtaskById(cfg, {
    taskId,
    pollUrlBase: params.pollUrlBase,
    actionLabel: params.actionLabel,
    pollIntervalMs: params.pollIntervalMs,
    maxPollAttempts: params.maxPollAttempts,
    deadline: params.deadline,
    sleep: params.sleep,
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

function resolveTripoMultiClipBatch(
  rigType: string,
  opts?: RigModel3dOptions,
): {
  isMultiClip: boolean;
  entries: Array<{ slot: string; preset: string }>;
  uniquePresets: string[];
  rigModel: string;
  warning?: string;
} {
  const rawEntries: Array<{ slot: string; rawPreset: string }> = [];
  if (opts?.animationActions && Object.keys(opts.animationActions).length > 0) {
    for (const [slot, val] of Object.entries(opts.animationActions)) {
      const s = slot.trim();
      const p = String(val).trim();
      if (s && p) rawEntries.push({ slot: s, rawPreset: p });
    }
  } else if (opts?.animationPresets && opts.animationPresets.length > 0) {
    opts.animationPresets.forEach((rawPreset, idx) => {
      const p = rawPreset.trim();
      if (!p) return;
      const tail = p.includes(":") ? p.slice(p.lastIndexOf(":") + 1) : p;
      rawEntries.push({ slot: tail || `clip_${idx}`, rawPreset: p });
    });
  }

  if (rawEntries.length === 0) {
    const single = resolveTripoRigModelAndPreset(rigType, opts?.animationPreset);
    return {
      isMultiClip: false,
      entries: single.preset ? [{ slot: single.preset, preset: single.preset }] : [],
      uniquePresets: single.preset ? [single.preset] : [],
      rigModel: single.rigModel,
    };
  }

  const normalizedEntries: Array<{ slot: string; preset: string }> = [];
  let rigModel = rigType === "biped" ? "v3.0-20260909" : "v2.5-20260210";
  const uniquePresets: string[] = [];
  const seenPresets = new Set<string>();
  const trimmedSlots: string[] = [];

  for (const item of rawEntries) {
    const resolved = resolveTripoRigModelAndPreset(rigType, item.rawPreset);
    const preset = resolved.preset ?? item.rawPreset;
    if (resolved.rigModel === "v1.0-20240301") rigModel = resolved.rigModel;
    if (!seenPresets.has(preset)) {
      if (uniquePresets.length >= TRIPO_V3_MAX_ANIMATION_ACTIONS) {
        trimmedSlots.push(item.slot);
        continue;
      }
      seenPresets.add(preset);
      uniquePresets.push(preset);
    }
    normalizedEntries.push({ slot: item.slot, preset });
  }

  const warning =
    trimmedSlots.length > 0
      ? `Tripo v3 retarget supports at most ${TRIPO_V3_MAX_ANIMATION_ACTIONS} clips per single GLB batch; kept first ${uniquePresets.length} clips and deferred slots [${trimmedSlots.join(", ")}] to procedural fallback without stitching separate meshes.`
      : undefined;

  return {
    isMultiClip: true,
    entries: normalizedEntries,
    uniquePresets,
    rigModel,
    ...(warning ? { warning } : {}),
  };
}

export async function rigTripoModel3dTask(
  cfg: Model3dProviderConfig,
  originalModelTaskId: string,
  opts?: RigModel3dOptions,
): Promise<RigModel3dResult> {
  if (hasUnconfirmedRigSubmission(opts?.resumeState)) {
    return { rigged: false, rigFallbackReason: "Tripo did not confirm a prior rigging or animation submission" };
  }
  const taskId = safeTaskId(originalModelTaskId, cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId && !opts?.resumeState?.checkTaskId && !opts?.resumeState?.rigTaskId && !opts?.resumeState?.animationTaskId) {
    return { rigged: false, rigFallbackReason: "Invalid Tripo task ID for cloud rigging" };
  }
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_TRIPO_BASE_URL);
  const useV2 = isTripoV2Base(baseUrl);
  if (useV2 && (opts?.animationPresets?.length || Object.keys(opts?.animationActions ?? {}).length)) {
    return { rigged: false, rigFallbackReason: "Multi-clip retargeting requires a Tripo v3 endpoint" };
  }
  const requestedPresets = [opts?.animationPreset, ...(opts?.animationPresets ?? []), ...Object.values(opts?.animationActions ?? {})];
  if (requestedPresets.some((preset) => preset !== undefined && (typeof preset !== "string" ||
      !/^preset:[a-z0-9_]+(?::[a-z0-9_]+)?$/.test(preset.trim()) ||
      safeErrorMessage(preset, cfg.apiKey, cfg.diagnosticSecrets) !== preset))) {
    return { rigged: false, rigFallbackReason: "Tripo retargeting requires a valid preset identifier" };
  }
  const pollUrlBase = useV2 ? `${baseUrl}/task` : `${baseUrl}/tasks`;
  const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollAttempts = opts?.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const deadline = Date.now() + (opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const sleep = opts?.sleepImpl ?? defaultSleep;
  const maxBytes = Math.min(opts?.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES);

  let checkTaskId = safeRigTaskId(opts?.resumeState?.checkTaskId, cfg);
  let rigTaskId = safeRigTaskId(opts?.resumeState?.rigTaskId, cfg);
  let animationTaskId = safeRigTaskId(opts?.resumeState?.animationTaskId, cfg);
  let rigType: string = opts?.resumeState?.rigType?.trim() || "biped";

  try {
    // Stage 1: Rig check (skipped when resuming a persisted rigTaskId or animationTaskId)
    if (!rigTaskId && !animationTaskId) {
      const checkResult = await submitAndPollTripoSubtask(cfg, {
        submitUrl: useV2 ? `${baseUrl}/task` : `${baseUrl}/animations/rig-check`,
        pollUrlBase,
        body: useV2
          ? { type: "animate_prerigcheck", original_model_task_id: taskId }
          : { input: taskId },
        actionLabel: "animate_prerigcheck",
        ...(checkTaskId ? { existingTaskId: checkTaskId } : {}),
        beforeSubmit: () => opts?.onCheckpoint?.({ rigStage: "check_submitting" }),
        onSubmitted: (id) => {
          checkTaskId = id;
          opts?.onCheckpoint?.({ rigCheckTaskId: id, rigStage: "check_submitted" });
        },
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        sleep,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      checkTaskId = checkResult.taskId;
      const riggable = checkResult.output?.riggable === true || checkResult.data.riggable === true;
      if (!riggable) {
        const reason =
          typeof checkResult.output?.reason === "string" && checkResult.output.reason.trim()
            ? checkResult.output.reason.trim()
            : "Tripo prerigcheck reported model is not riggable";
        return {
          rigged: false,
          checkTaskId,
          rigFallbackReason: redactMediaProviderText(reason, cfg.apiKey ? [cfg.apiKey, ...(cfg.diagnosticSecrets ?? [])] : (cfg.diagnosticSecrets ?? [])),
        };
      }
      const rawRigType = checkResult.output?.topology ?? checkResult.output?.rig_type;
      rigType = typeof rawRigType === "string" && rawRigType.trim() ? rawRigType.trim() : "biped";
      if (!["biped", "quadruped", "hexapod", "octopod", "avian", "serpentine", "aquatic", "others"].includes(rigType)) {
        return { rigged: false, checkTaskId, rigFallbackReason: "Tripo rig check returned an unsupported rig type" };
      }
      opts?.onCheckpoint?.({ rigCheckTaskId: checkTaskId, rigType, rigStage: "check_completed" });
    }

    const batch = resolveTripoMultiClipBatch(rigType, opts);

    // Stage 2: Auto-rig (skipped when resuming a persisted animationTaskId)
    let finalOutput: Record<string, unknown> | undefined;
    let finalData: Record<string, unknown> = {};

    if (!animationTaskId) {
      const rigResult = await submitAndPollTripoSubtask(cfg, {
        submitUrl: useV2 ? `${baseUrl}/task` : `${baseUrl}/animations/rig`,
        pollUrlBase,
        body: useV2
          ? { type: "animate_rig", original_model_task_id: taskId, out_format: "glb" }
          : {
              input: taskId,
              model: batch.rigModel,
              rig_type: rigType,
              spec: "tripo",
              out_format: "glb",
            },
        actionLabel: "animate_rig",
        ...(rigTaskId ? { existingTaskId: rigTaskId } : {}),
        beforeSubmit: () => opts?.onCheckpoint?.({ rigStage: "rig_submitting" }),
        onSubmitted: (id) => {
          rigTaskId = id;
          opts?.onCheckpoint?.({
            ...(checkTaskId ? { rigCheckTaskId: checkTaskId } : {}),
            rigTaskId: id,
            rigStage: "rig_submitted",
          });
        },
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        sleep,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      rigTaskId = rigResult.taskId;
      finalOutput = rigResult.output;
      finalData = rigResult.data;
      opts?.onCheckpoint?.({
        ...(checkTaskId ? { rigCheckTaskId: checkTaskId } : {}),
        rigTaskId,
        rigStage: "rig_completed",
      });
    }

    // Stage 3: Retarget (legacy single preset OR Tripo v3 multi-`animations` in-place batch up to 5 clips)
    let presetApplied: string | undefined;
    if (batch.uniquePresets.length > 0 || animationTaskId) {
      const retargetBody = useV2
        ? {
            type: "animate_retarget",
            original_model_task_id: rigTaskId,
            animation: batch.uniquePresets[0],
            out_format: "glb",
          }
        : batch.isMultiClip
          ? {
              input: rigTaskId,
              animations: batch.uniquePresets,
              out_format: "glb",
              animate_in_place: opts?.animationInPlace !== false,
              export_with_geometry: true,
            }
          : {
              input: rigTaskId,
              animation: batch.uniquePresets[0]!,
              out_format: "glb",
              ...(opts?.animationInPlace !== undefined ? { animate_in_place: opts.animationInPlace } : {}),
              export_with_geometry: true,
            };

      const retargetResult = await submitAndPollTripoSubtask(cfg, {
        submitUrl: useV2 ? `${baseUrl}/task` : `${baseUrl}/animations/retarget`,
        pollUrlBase,
        body: retargetBody,
        actionLabel: "animate_retarget",
        ...(animationTaskId ? { existingTaskId: animationTaskId } : {}),
        beforeSubmit: () => opts?.onCheckpoint?.({ rigStage: "animation_submitting" }),
        onSubmitted: (id) => {
          animationTaskId = id;
          opts?.onCheckpoint?.({
            ...(checkTaskId ? { rigCheckTaskId: checkTaskId } : {}),
            ...(rigTaskId ? { rigTaskId } : {}),
            animationTaskId: id,
            rigStage: "animation_submitted",
          });
        },
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        sleep,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      animationTaskId = retargetResult.taskId;
      finalOutput = retargetResult.output;
      finalData = retargetResult.data;
      presetApplied = batch.isMultiClip
        ? batch.uniquePresets.join(",")
        : batch.uniquePresets[0];
    }

    const downloadUrl =
      pickUrlString(finalOutput?.model_url) ??
      pickUrlString(finalOutput?.pbr_model) ??
      pickUrlString(finalOutput?.model) ??
      pickUrlString(finalOutput?.base_model);
    if (!downloadUrl) {
      return {
        rigged: false,
        ...(checkTaskId ? { checkTaskId } : {}),
        ...(rigTaskId ? { rigTaskId } : {}),
        ...(animationTaskId ? { animationTaskId } : {}),
        rigFallbackReason: "Tripo rigging succeeded without a GLB URL",
      };
    }
    const artifact = await downloadModel3dArtifact(cfg, downloadUrl, {
      maxBytes,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    assertRigResultHash(artifact, opts?.resumeState);

    let animationClipMap: Record<string, string> | undefined;
    if (batch.isMultiClip && batch.entries.length > 0) {
      const providerMeta = extractClipMetadataFromProviderResponse(finalData, finalOutput ?? {});
      const glbClipNames = await verifyMultiClipArtifact(cfg, artifact, batch.uniquePresets.length, opts?.signal);
      const uniqueIdxByPreset = new Map<string, number>(
        batch.uniquePresets.map((p, idx) => [p, idx]),
      );
      animationClipMap = buildSlotToClipMap({
        entries: batch.entries.map((e) => ({
          slot: e.slot,
          key: e.preset,
          uniqueIndex: uniqueIdxByPreset.get(e.preset) ?? 0,
        })),
        providerMeta,
        glbClipNames,
        requestOrderMatchesGlb: false,
      });
    }

    opts?.onCheckpoint?.({
      ...(checkTaskId ? { rigCheckTaskId: checkTaskId } : {}),
      ...(rigTaskId ? { rigTaskId } : {}),
      ...(animationTaskId ? { animationTaskId } : {}),
      rigStage: animationTaskId ? "animation_completed" : "settled",
      rigSettledResultHash: artifact.contentHash,
    });

    return {
      rigged: true,
      artifact,
      ...(checkTaskId ? { checkTaskId } : {}),
      ...(rigTaskId ? { rigTaskId } : {}),
      ...(animationTaskId ? { animationTaskId } : {}),
      ...(presetApplied ? { animationPresetApplied: presetApplied } : {}),
      ...(animationClipMap ? { animationClipMap } : {}),
      ...(batch.isMultiClip ? { appliedActions: batch.uniquePresets } : {}),
      ...(batch.warning ? { warning: safeErrorMessage(batch.warning, cfg.apiKey, cfg.diagnosticSecrets) } : {}),
    };
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw makeRedactedError(safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets), cfg.apiKey, err);
    }
    if (
      opts?.rethrowTransientAfterSubmit &&
      (checkTaskId || rigTaskId || animationTaskId) &&
      isRetryableRigTransportError(err, opts.signal)
    ) {
      throw safeRigFailure(cfg, err);
    }
    return {
      rigged: false,
      ...(checkTaskId ? { checkTaskId } : {}),
      ...(rigTaskId ? { rigTaskId } : {}),
      ...(animationTaskId ? { animationTaskId } : {}),
      rigFallbackReason: safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets),
    };
  }
}

export async function rigCloudModel3dTask(
  cfg: Model3dProviderConfig,
  params: { baseTaskId: string } & RigModel3dOptions,
): Promise<RigModel3dResult> {
  const { baseTaskId, ...opts } = params;
  if (cfg.protocol === "voxa-3d-mcp") {
    return rigVoxaModel3dTask(cfg, baseTaskId, downloadModel3dArtifact, opts);
  }
  if (cfg.protocol === "meshy-3d") {
    return rigMeshyModel3dTask(cfg, baseTaskId, opts);
  }
  if (cfg.protocol === "tripo-3d") {
    return rigTripoModel3dTask(cfg, baseTaskId, opts);
  }
  return {
    rigged: false,
    rigFallbackReason: `Provider protocol "${cfg.protocol}" does not expose cloud auto-rigging`,
  };
}

export async function submitModel3dJob(
  cfg: Model3dProviderConfig,
  request: Model3dGenerationRequest,
  signal?: AbortSignal,
): Promise<Model3dSubmitResult> {
  if (cfg.protocol === "voxa-3d-mcp") {
    return submitVoxaMcpModel3dJob(cfg, request, signal);
  }
  if (cfg.protocol === "tripo-3d") {
    return submitTripoModel3dJob(cfg, request, signal);
  }
  return submitMeshyModel3dJob(cfg, request, signal);
}

export async function pollModel3dJob(
  cfg: Model3dProviderConfig,
  providerJobId: string,
  opts?: {
    mode?: "text-to-3d" | "image-to-3d";
    model?: string;
    targetPolycount?: number;
    waitSeconds?: number;
    exportPollIntervalMs?: number;
    exportMaxPolls?: number;
    exportStartedAtMs?: number;
    exportMaxWaitMs?: number;
    existingExportId?: string;
    existingExportFallbackReason?: string;
    beforeExportCreate?: () => boolean;
    onExportCreated?: (info: { exportId: string; targetPolycount: number; textureSize?: number }) => void;
    onExportFallback?: (reason: string) => void;
    onModelId?: (modelId: string) => void;
    nowImpl?: () => number;
    sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<Model3dJobPollResult> {
  if (cfg.protocol === "voxa-3d-mcp") {
    return pollVoxaMcpModel3dJob(cfg, providerJobId, {
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.targetPolycount !== undefined ? { targetPolycount: opts.targetPolycount } : {}),
      ...(opts?.waitSeconds !== undefined ? { waitSeconds: opts.waitSeconds } : {}),
      ...(opts?.exportPollIntervalMs !== undefined ? { exportPollIntervalMs: opts.exportPollIntervalMs } : {}),
      ...(opts?.exportMaxPolls !== undefined ? { exportMaxPolls: opts.exportMaxPolls } : {}),
      ...(opts?.exportStartedAtMs !== undefined ? { exportStartedAtMs: opts.exportStartedAtMs } : {}),
      ...(opts?.exportMaxWaitMs !== undefined ? { exportMaxWaitMs: opts.exportMaxWaitMs } : {}),
      ...(opts?.existingExportId !== undefined ? { existingExportId: opts.existingExportId } : {}),
      ...(opts?.existingExportFallbackReason !== undefined ? { existingExportFallbackReason: opts.existingExportFallbackReason } : {}),
      ...(opts?.beforeExportCreate !== undefined ? { beforeExportCreate: opts.beforeExportCreate } : {}),
      ...(opts?.onExportCreated !== undefined ? { onExportCreated: opts.onExportCreated } : {}),
      ...(opts?.onExportFallback !== undefined ? { onExportFallback: opts.onExportFallback } : {}),
      ...(opts?.onModelId !== undefined ? { onModelId: opts.onModelId } : {}),
      ...(opts?.nowImpl !== undefined ? { nowImpl: opts.nowImpl } : {}),
      ...(opts?.sleepImpl !== undefined ? { sleepImpl: opts.sleepImpl } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    });
  }
  if (cfg.protocol === "tripo-3d") {
    return pollTripoModel3dJob(cfg, providerJobId, opts?.signal);
  }
  return pollMeshyModel3dJob(cfg, providerJobId, opts);
}

function hasValidGlbHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return header.getUint32(0, true) === 0x46546c67 &&
    header.getUint32(4, true) === 2 &&
    header.getUint32(8, true) === bytes.byteLength;
}

async function readGlbDownload(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const limitError = () => new Error(`Downloaded 3D GLB artifact exceeds maximum allowed limit (${maxBytes}B)`);
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw limitError();
  }
  if (!response.body) throw new Error("3D GLB artifact has an empty body");
  const reader = response.body.getReader();
  const header = Buffer.alloc(12);
  let bytes: Buffer | undefined;
  let received = 0;
  let complete = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      let chunk = value;
      if (chunk.byteLength > maxBytes - received) throw limitError();
      if (!bytes) {
        const prefix = Math.min(header.byteLength - received, chunk.byteLength);
        header.set(chunk.subarray(0, prefix), received);
        received += prefix;
        chunk = chunk.subarray(prefix);
        if (received !== header.byteLength) continue;
        const declaredBytes = header.readUInt32LE(8);
        if (header.readUInt32LE(0) !== 0x46546c67 || header.readUInt32LE(4) !== 2 || declaredBytes < header.byteLength) {
          throw new Error('Downloaded 3D artifact failed GLB magic byte check (expected "glTF")');
        }
        if (declaredBytes > maxBytes) throw limitError();
        bytes = Buffer.allocUnsafe(declaredBytes);
        bytes.set(header);
      }
      if (chunk.byteLength > bytes.byteLength - received) throw new Error("GLB download exceeds its declared length");
      bytes.set(chunk, received);
      received += chunk.byteLength;
    }
    if (!bytes || received !== bytes.byteLength) throw new Error("GLB download is truncated");
    complete = true;
    return bytes;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

function isFullGlbDocument(bytes: Uint8Array): boolean {
  if (!hasValidGlbHeader(bytes) || bytes.byteLength < 28) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonChunkLen = dv.getUint32(12, true);
  const jsonChunkType = dv.getUint32(16, true);
  return jsonChunkType === 0x4e4f534a && jsonChunkLen >= 2 && 20 + jsonChunkLen <= bytes.byteLength;
}

async function optimizeDownloadedModel3dArtifact(
  artifact: DownloadedModel3dArtifact,
  opts: {
    targetPolycount: number;
    maxBytes?: number;
    skipLocalOptimization?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ artifact: DownloadedModel3dArtifact; warning?: string }> {
  if (opts.skipLocalOptimization || !isFullGlbDocument(artifact.bytes)) {
    return { artifact };
  }
  const buf = Buffer.isBuffer(artifact.bytes)
    ? artifact.bytes
    : Buffer.from(artifact.bytes.buffer, artifact.bytes.byteOffset, artifact.bytes.byteLength);
  let inspection;
  try {
    inspection = await inspectGlbBufferAsync(buf, opts.signal ? { signal: opts.signal } : {});
  } catch (err) {
    opts.signal?.throwIfAborted();
    return { artifact };
  }
  if (!inspection.valid || !inspection.selfContained || inspection.triangleCount < 1) {
    return { artifact };
  }
  const needsSimplify = inspection.triangleCount > Math.ceil(opts.targetPolycount * 1.02);
  const hasDraco = inspection.extensionsUsed?.includes("KHR_draco_mesh_compression") === true;
  const needsDraco = MODEL3D_DRACO_DEFAULT && !hasDraco;
  let needsTextureOptimization = false;
  if (inspection.textureCount > 0) {
    try {
      const texInfo = inspectGlbTextures(buf);
      needsTextureOptimization =
        texInfo.canEncodeWebp ||
        texInfo.images.some((img) => Math.max(img.width, img.height) > MODEL3D_TARGET_TEXTURE_SIZE);
    } catch {
      needsTextureOptimization = false;
    }
  }
  if (!needsSimplify && !needsDraco && !needsTextureOptimization) {
    return { artifact };
  }
  try {
    const optimized = await optimizeGlbZeroBlender(buf, {
      targetPolycount: opts.targetPolycount,
      maxTextureDimension: MODEL3D_TARGET_TEXTURE_SIZE,
      draco: MODEL3D_DRACO_DEFAULT,
      textureEncoding: "webp",
      preserveDeformationGeometry: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const outBytes = Buffer.from(
      optimized.bytes.buffer,
      optimized.bytes.byteOffset,
      optimized.bytes.byteLength,
    );
    if (outBytes.byteLength > Math.min(opts.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES)) {
      return { artifact, warning: "优化后的文件超出大小上限，已保留原模型。" };
    }
    return {
      artifact: {
        bytes: outBytes,
        mediaType: "model/gltf-binary",
        contentHash: sha256Hex(outBytes),
      },
      ...(optimized.warnings.length > 0 ? { warning: "模型已生成，部分内容保留原样。" } : {}),
    };
  } catch {
    opts.signal?.throwIfAborted();
    return {
      artifact,
      warning: "本机优化未完成，已保留原模型。",
    };
  }
}

const nonPublicV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublicV4.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  specialV6.addSubnet(address, prefix, "ipv6");
}

function isPublicDownloadAddress(address: string, family: number): boolean {
  if (family === 4) return !nonPublicV4.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !specialV6.check(address, "ipv6");
}

function downloadHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function assertValidDownloadUrl(rawUrl: string, loopbackOrigin?: string): URL {
  let url: URL;
  try {
    url = parseMediaTransportUrl(rawUrl);
  } catch {
    throw new Error("3D artifact download URL must use HTTPS or the configured loopback origin and contain no credentials");
  }
  if (url.origin === loopbackOrigin) return url;
  const hostname = downloadHostname(url);
  const family = isIP(hostname);
  if (url.protocol !== "https:" || hostname === "localhost" ||
    (family !== 0 && !isPublicDownloadAddress(hostname, family))) {
    throw new Error("3D artifact download must use a public HTTPS address or the configured loopback origin");
  }
  return url;
}

async function requestPublicArtifact(
  url: URL, signal: AbortSignal, allowLoopback: boolean, allowVoxaCdnDnsRecovery: boolean,
): Promise<Response> {
  const hostname = downloadHostname(url);
  const normalizedHost = normalizeProviderHostname(hostname);
  const family = isIP(hostname);
  signal.throwIfAborted();
  let reachable: { address: string; family: number }[] = [];
  if (!family && !allowLoopback && allowVoxaCdnDnsRecovery && BUILTIN_IMAGE_PROVIDER_HOSTS.has(normalizedHost)) {
    const resolved = await resolveProviderHostAddresses({
      url,
      loopback: false,
      allowedFakeIpHosts: BUILTIN_IMAGE_PROVIDER_HOSTS,
      signal,
      errorLabel: "3D artifact download host",
    }).catch(() => null);
    if (resolved?.addresses.length) {
      reachable = resolved.addresses.filter((entry) =>
        resolved.source === "fake_ip_tls_fallback"
          ? isTunFakeIpAddress(entry.address, entry.family)
          : isPublicDownloadAddress(entry.address, entry.family),
      );
    }
  }
  if (!reachable.length) {
    const addresses = family ? [{ address: hostname, family }] : await new Promise<{ address: string; family: number }[]>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void lookup(hostname, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
    const isLoopback = (address: string) => address === "127.0.0.1" || address === "::1";
    reachable = addresses.filter((entry) =>
      allowLoopback ? isLoopback(entry.address) : isPublicDownloadAddress(entry.address, entry.family));
    // Split DNS (TUN Fake-IP) can hand a CDN host a 192.0.2.0/24 or 198.18.0.0/15 proxy IP.
    // Query DoH with CNAME chasing and strict public-IP verification before connecting.
    const allFakeIp =
      !allowLoopback &&
      addresses.length > 0 &&
      addresses.every((entry) => isTunFakeIpAddress(entry.address, entry.family));
    if (!reachable.length && allowVoxaCdnDnsRecovery && allFakeIp && url.protocol === "https:" && (!url.port || url.port === "443")) {
      reachable = (await queryPublicDohAddresses(hostname, signal).catch(() => []))
        .filter((entry) => isPublicDownloadAddress(entry.address, entry.family));
    }
  }
  if (!reachable.length) throw new Error(`3D artifact download host did not resolve to a public address (${hostname})`);
  signal.throwIfAborted();
  // Use the checked IPs for this connection while preserving the original hostname for TLS and Host.
  return new Promise<Response>((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const request = get(url, {
      agent: false,
      signal,
      ...(url.protocol === "https:" ? { rejectUnauthorized: true, servername: hostname } : {}),
      headers: { "Accept-Encoding": "identity" },
      lookup: (_host, options, callback) => {
        const candidates = options.family ? reachable.filter((entry) => entry.family === options.family) : reachable;
        const first = candidates[0];
        if (!first) callback(new Error("No allowed address for requested IP family"), "", 0);
        else if (options.all) callback(null, candidates);
        else callback(null, first.address, first.family);
      },
    }, (incoming) => {
      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
        const status = incoming.statusCode ?? 502;
        if (status < 200 || status > 599) throw new Error("Unexpected artifact HTTP status");
        const body = status === 204 || status === 205 || status === 304 ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        if (!body) incoming.resume();
        resolve(new Response(body, { headers, status }));
      } catch (err) {
        incoming.destroy();
        reject(err);
      }
    });
    request.once("error", reject);
  });
}

/** Download a GLB over a bounded chain of unauthenticated, individually verified CDN requests. */
export async function downloadModel3dArtifact(
  cfg: Pick<Model3dProviderConfig, "apiKey" | "baseUrl" | "fetchImpl" | "timeoutMs" | "diagnosticSecrets"> &
    Partial<Pick<Model3dProviderConfig, "protocol">>,
  downloadUrl: string,
  opts?: DownloadModel3dOptions,
): Promise<DownloadedModel3dArtifact> {
  const loopbackOrigin = cfg.baseUrl && isLoopbackBaseUrl(cfg.baseUrl) ? new URL(cfg.baseUrl).origin : undefined;
  const builtinVoxa = cfg.protocol === "voxa-3d-mcp" &&
    (cfg.baseUrl ?? DEFAULT_VOXA_MCP_URL).trim().replace(/\/+$/, "") === DEFAULT_VOXA_MCP_URL;
  let url = assertValidDownloadUrl(downloadUrl, loopbackOrigin);
  const maxBytes = Math.min(opts?.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 12) throw new Error("Invalid 3D download byte limit");
  const signal = combineSignal(opts?.signal, opts?.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const secrets = [cfg.apiKey, ...(cfg.diagnosticSecrets ?? [])].filter((key): key is string => !!key && key.length >= 4);
  let buf: Buffer;
  for (let redirects = 0; ; redirects++) {
    const queryValues = Array.from(url.searchParams.values());
    const pathParts = url.pathname.split("/").map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    if (secrets.some((key) => url.href.includes(key) || [...queryValues, ...pathParts].some((part) => part.includes(key)))) {
      throw new Error("Refused to send provider credentials to an artifact host");
    }
    let response: Response;
    try {
      response = cfg.fetchImpl
        ? await cfg.fetchImpl(url.href, { method: "GET", redirect: "manual", signal })
        : await requestPublicArtifact(url, signal, url.origin === loopbackOrigin, builtinVoxa);
    } catch (err) {
      const detail = err instanceof Error && err.message.startsWith("3D artifact download host did not resolve to a public address")
        ? `CDN DNS returned no usable public address (${url.hostname})`
        : "Network connection to the artifact host failed";
      throw makeRedactedError(`Failed to download 3D GLB artifact: ${detail}`, cfg.apiKey, err);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (redirects >= 5 || !location) {
        throw new Error("3D GLB artifact redirect limit exceeded or Location missing");
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, url).href;
      } catch {
        throw new Error("3D GLB artifact redirect has an invalid Location");
      }
      url = assertValidDownloadUrl(nextUrl, loopbackOrigin);
      continue;
    }
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to download 3D GLB artifact (HTTP ${response.status})`);
    }
    try {
      buf = await readGlbDownload(response, maxBytes, signal);
    } catch (err) {
      throw makeRedactedError(safeErrorMessage(err, cfg.apiKey), cfg.apiKey, err);
    }
    break;
  }

  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const contentHash = sha256Hex(bytes);
  return {
    bytes,
    mediaType: "model/gltf-binary",
    contentHash,
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeRedactedError("3D generation aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeRedactedError("3D generation aborted", undefined, signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeErrorMessage(err: unknown, apiKey?: string, secrets: readonly string[] = []): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactMediaProviderText(raw || "Unknown 3D generation error", apiKey ? [apiKey, ...secrets] : secrets);
}

type Model3dExecutionOptions = Omit<GenerateModel3dWithJournalParams, "projectId" | "request" | "config">;

function model3dEndpointFingerprint(config: Model3dProviderConfig): string {
  const defaultUrl =
    config.protocol === "voxa-3d-mcp"
      ? DEFAULT_VOXA_MCP_URL
      : config.protocol === "tripo-3d"
        ? DEFAULT_TRIPO_BASE_URL
        : DEFAULT_MESHY_BASE_URL;
  const url = config.baseUrl ?? defaultUrl;
  return computeCanonicalFingerprint({ protocol: config.protocol, url: url.trim().replace(/\/+$/, "") });
}

export function matchesModel3dResumeEndpoint(config: Model3dProviderConfig, job: MediaJobRecord): boolean {
  return !job.model3dResume || model3dEndpointFingerprint(config) === job.model3dResume.endpointFingerprint;
}

function jobIdentity(job: MediaJobRecord, config?: Model3dProviderConfig) {
  const secrets = [...(config?.apiKey ? [config.apiKey] : []), ...(config?.diagnosticSecrets ?? [])];
  const providerJobId = safeTaskId(job.providerJobId, config?.apiKey, config?.diagnosticSecrets);
  return {
    provider: redactMediaProviderText(job.providerId, secrets),
    model: redactMediaProviderText(job.model, secrets),
    ...(providerJobId ? { providerJobId } : {}),
  };
}

function currentJobResult(job: MediaJobRecord, config?: Model3dProviderConfig): GenerateModel3dWithJournalResult {
  const secrets = [...(config?.apiKey ? [config.apiKey] : []), ...(config?.diagnosticSecrets ?? [])];
  const provider = redactMediaProviderText(job.providerId, secrets);
  const model = redactMediaProviderText(job.model, secrets);
  const remoteId = safeTaskId(job.providerJobId, config?.apiKey, config?.diagnosticSecrets);
  const errorMessage = job.errorMessage
    ? safeErrorMessage(job.errorMessage, config?.apiKey, config?.diagnosticSecrets)
    : "3D generation is awaiting provider reconciliation";
  switch (job.status) {
    case "unknown_outcome":
      return {
        job,
        reused: false,
        outcome: {
          provider,
          model,
          ...(remoteId ? { providerJobId: remoteId } : {}),
          outcome: "unknown_outcome",
          errorMessage,
        },
      };
    case "failed":
      return {
        job,
        reused: false,
        outcome: {
          provider,
          model,
          ...(remoteId ? { providerJobId: remoteId } : {}),
          outcome: "failed",
          errorMessage,
          retryable: job.confirmedNotExecuted,
        },
      };
    default:
      return {
        job,
        reused: false,
        outcome: {
          provider,
          model,
          jobId: job.jobId,
          ...(remoteId ? { providerJobId: remoteId } : {}),
          outcome: "pending",
        },
      };
  }
}

function extractPersistedRigMeta(
  resultJson: string | null,
  config?: Model3dProviderConfig,
): {
  rigged?: boolean;
  rigFallbackReason?: string;
  animationPresetApplied?: string;
  animationClipMap?: Record<string, string>;
  checkTaskId?: string;
  rigTaskId?: string;
  animationTaskId?: string;
  remeshTaskId?: string;
  voxaModelId?: string;
  rigInputGlbHash?: string;
  rigActionSetFingerprint?: string;
  rigSettledResultHash?: string;
  exportFallbackReason?: string;
  warning?: string;
} {
  if (!resultJson) return {};
  try {
    const parsed = asRecord(JSON.parse(resultJson));
    if (!parsed) return {};
    const out: {
      rigged?: boolean;
      rigFallbackReason?: string;
      animationPresetApplied?: string;
      animationClipMap?: Record<string, string>;
      checkTaskId?: string;
      rigTaskId?: string;
      animationTaskId?: string;
      remeshTaskId?: string;
      voxaModelId?: string;
      rigInputGlbHash?: string;
      rigActionSetFingerprint?: string;
      rigSettledResultHash?: string;
      exportFallbackReason?: string;
      warning?: string;
    } = {};
    if (typeof parsed.rigged === "boolean") out.rigged = parsed.rigged;
    if (typeof parsed.rigFallbackReason === "string" && parsed.rigFallbackReason.trim()) {
      out.rigFallbackReason = safeErrorMessage(parsed.rigFallbackReason, config?.apiKey, config?.diagnosticSecrets);
    }
    if (typeof parsed.animationPresetApplied === "string" && parsed.animationPresetApplied.trim()) {
      out.animationPresetApplied = safeErrorMessage(parsed.animationPresetApplied, config?.apiKey, config?.diagnosticSecrets);
    }
    const rawClipMap = asRecord(parsed.animationClipMap);
    if (rawClipMap) {
      const entries = Object.entries(rawClipMap).flatMap(([key, name]) =>
        typeof name === "string" && name.trim() && safeErrorMessage(key, config?.apiKey, config?.diagnosticSecrets) === key &&
        safeErrorMessage(name, config?.apiKey, config?.diagnosticSecrets) === name ? [[key, name] as const] : []);
      if (entries.length) out.animationClipMap = Object.fromEntries(entries);
    }
    for (const key of ["checkTaskId", "rigTaskId", "animationTaskId", "remeshTaskId", "voxaModelId"] as const) {
      const id = safeRigTaskId(parsed[key], config);
      if (id) out[key] = id;
    }
    if (typeof parsed.rigInputGlbHash === "string" && parsed.rigInputGlbHash.trim()) out.rigInputGlbHash = parsed.rigInputGlbHash;
    if (typeof parsed.rigActionSetFingerprint === "string" && parsed.rigActionSetFingerprint.trim()) {
      out.rigActionSetFingerprint = parsed.rigActionSetFingerprint;
    }
    if (typeof parsed.rigSettledResultHash === "string" && parsed.rigSettledResultHash.trim()) {
      out.rigSettledResultHash = parsed.rigSettledResultHash;
    }
    if (typeof parsed.exportFallbackReason === "string" && parsed.exportFallbackReason.trim()) {
      out.exportFallbackReason = safeErrorMessage(parsed.exportFallbackReason, config?.apiKey, config?.diagnosticSecrets);
    }
    if (typeof parsed.warning === "string" && parsed.warning.trim()) {
      out.warning = safeErrorMessage(parsed.warning, config?.apiKey, config?.diagnosticSecrets);
    }
    return out;
  } catch {
    return {};
  }
}

async function completedModel3d(
  opts: Model3dExecutionOptions,
  job: MediaJobRecord,
  config?: Model3dProviderConfig,
): Promise<GenerateModel3dWithJournalResult> {
  const maxBytes = Math.min(opts.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES);
  let bytes: Uint8Array;
  if (job.localPath && opts.readPersistedArtifact) {
    bytes = await opts.readPersistedArtifact(job);
  } else if (!job.localPath && config && job.providerJobId && opts.persistArtifact) {
    // Before the artifact cache existed, completed rows stored only the hash and task ID.
    const checkpoint = job.checkpoint;
    const rigMeta = extractPersistedRigMeta(job.resultJson, config);
    const resumeState = rigResumeState(checkpoint, config);
    let artifact: DownloadedModel3dArtifact;
    if (rigMeta.rigged) {
      if (!resumeState?.rigTaskId && !resumeState?.animationTaskId) {
        throw new Error("The completed rigged GLB is unavailable in the local artifact cache");
      }
      const result = await rigCloudModel3dTask(config, {
        baseTaskId: job.providerJobId,
        ...animationRigOptions(job.model3dResume),
        resumeState,
        maxBytes,
        onCheckpoint: ({ rigStage }) => {
          if (rigStage?.endsWith("_submitting")) throw new Error("Completed rigging recovery requires a provider task ID");
        },
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!result.artifact) throw new Error("The provider no longer has a downloadable copy of the completed rigged GLB");
      artifact = result.artifact;
    } else {
      const exportFallback = checkpoint?.voxaExportFallbackReason ?? rigMeta.exportFallbackReason;
      const poll = await pollModel3dJob(config, job.providerJobId, {
        mode: job.model3dResume?.mode ?? "text-to-3d",
        model: job.model,
        ...(job.model3dResume?.targetPolycount !== undefined
          ? { targetPolycount: job.model3dResume.targetPolycount }
          : {}),
        ...(opts.pollIntervalMs !== undefined ? { exportPollIntervalMs: opts.pollIntervalMs } : {}),
        ...(checkpoint?.voxaExportId ? { existingExportId: checkpoint.voxaExportId } : {}),
        ...(exportFallback ? { existingExportFallbackReason: exportFallback } : {}),
        beforeExportCreate: () => false,
        ...(opts.sleepImpl !== undefined ? { sleepImpl: opts.sleepImpl } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (poll.status !== "completed" || !poll.downloadUrl) {
        throw new Error("The provider no longer has a downloadable copy of this completed GLB");
      }
      artifact = await downloadModel3dArtifact(config, poll.downloadUrl, {
        maxBytes, ...(opts.signal ? { signal: opts.signal } : {}),
      });
    }
    if (artifact.contentHash !== job.contentHash && job.model3dResume?.targetPolycount !== undefined) {
      artifact = (await optimizeDownloadedModel3dArtifact(artifact, {
        targetPolycount: job.model3dResume.targetPolycount, maxBytes, ...(opts.signal ? { signal: opts.signal } : {}),
      })).artifact;
    }
    if (artifact.contentHash !== job.contentHash) {
      throw new Error("The provider's GLB does not match the completed operation's SHA-256");
    }
    const persisted = await opts.persistArtifact({ ...artifact, job, providerJobId: job.providerJobId });
    const localPath = typeof persisted === "string" ? persisted : persisted.localPath;
    const latest = opts.journal.getJob(job.jobId) ?? job;
    job = latest.localPath ? latest : opts.journal.recordCompleted(job.jobId, {
      localPath, contentHash: artifact.contentHash, mediaType: artifact.mediaType, expectedVersion: latest.version,
    });
    bytes = artifact.bytes;
  } else {
    throw new Error("The completed GLB is unavailable in the local artifact cache");
  }
  if (!hasValidGlbHeader(bytes) || bytes.byteLength > maxBytes || sha256Hex(bytes) !== job.contentHash) {
    throw new Error("The cached GLB failed size, format or SHA-256 verification");
  }
  const rigMeta = extractPersistedRigMeta(job.resultJson, config);
  return {
    outcome: {
      ...jobIdentity(job, config),
      outcome: "completed",
      bytes,
      mediaType: "model/gltf-binary",
      costUsd: job.costUsd,
      ...rigMeta,
    },
    job, reused: true, contentHash: job.contentHash,
    ...(job.localPath ? { localPath: job.localPath } : {}),
  };
}

async function continueModel3dJob(
  opts: Model3dExecutionOptions,
  initialJob: MediaJobRecord,
  config: Model3dProviderConfig,
  settings: Pick<
    Model3dResumeSettings,
    | "mode"
    | "refine"
    | "pbr"
    | "targetPolycount"
    | "assetTier"
    | "assetProfile"
    | "rig"
    | "animationPreset"
    | "animationPresets"
    | "animationActions"
    | "animationPrompts"
    | "animationInPlace"
  >,
): Promise<GenerateModel3dWithJournalResult> {
  const { journal, signal } = opts;
  const processing = journal.claimRemoteProcessing(initialJob.jobId, initialJob.version, opts.ownerPid);
  let job = processing.job;
  if (!processing.claimed) {
    return job.status === "completed" ? completedModel3d(opts, job, config) : currentJobResult(job, config);
  }
  const now = opts.nowImpl ?? Date.now;
  const resolveEffectiveTargetPolycount = () => {
    const basePoly = resolveModel3dTargetPolycount({
      targetPolycount:
        job.checkpoint?.voxaExportPolycount ??
        settings.targetPolycount ??
        job.collectionOptions?.requestedPolycount,
      assetTier: settings.assetTier ?? job.collectionOptions?.assetTier,
      outputPath: job.collectionOptions?.outputPath,
    });
    const maxGameCap = job.collectionOptions?.maxGameTriangles;
    return maxGameCap !== undefined ? Math.min(basePoly, maxGameCap) : basePoly;
  };
  const buildPollOptions = () => {
    const targetPolycount = resolveEffectiveTargetPolycount();
    const parsedExportStartedAt = job.checkpoint?.voxaExportStartedAt
      ? Date.parse(job.checkpoint.voxaExportStartedAt)
      : Number.NaN;
    return {
      mode: settings.mode,
      model: job.model,
      ...(targetPolycount !== undefined ? { targetPolycount } : {}),
      ...(config.protocol === "voxa-3d-mcp" && opts.pollIntervalMs === undefined && !opts.sleepImpl
        ? { waitSeconds: 10 }
        : {}),
      ...(opts.pollIntervalMs !== undefined ? { exportPollIntervalMs: opts.pollIntervalMs } : {}),
      ...(opts.exportMaxPolls !== undefined ? { exportMaxPolls: opts.exportMaxPolls } : {}),
      ...(opts.exportMaxWaitMs !== undefined ? { exportMaxWaitMs: opts.exportMaxWaitMs } : {}),
      ...(Number.isFinite(parsedExportStartedAt) ? { exportStartedAtMs: parsedExportStartedAt } : {}),
      ...(job.checkpoint?.voxaExportId
        ? { existingExportId: job.checkpoint.voxaExportId }
        : {}),
      ...(job.checkpoint?.voxaExportFallbackReason
        ? { existingExportFallbackReason: job.checkpoint.voxaExportFallbackReason }
        : {}),
      ...(config.protocol === "voxa-3d-mcp"
        ? {
            beforeExportCreate: () => {
              if (job.checkpoint?.voxaExportStarted || job.checkpoint?.voxaExportId) return false;
              job = journal.recordCheckpoint(job.jobId, {
                checkpoint: { voxaExportStarted: true, voxaExportStartedAt: new Date(now()).toISOString() },
                expectedVersion: job.version,
              });
              return true;
            },
            onExportCreated: (info: { exportId: string; targetPolycount: number; textureSize?: number }) => {
              job = journal.recordCheckpoint(job.jobId, {
                checkpoint: {
                  voxaExportId: info.exportId,
                  voxaExportPolycount: info.targetPolycount,
                  ...(info.textureSize !== undefined ? { voxaExportTextureSize: info.textureSize } : {}),
                },
                expectedVersion: job.version,
              });
            },
            onExportFallback: (reason: string) => {
              job = journal.recordCheckpoint(job.jobId, {
                checkpoint: { voxaExportFallbackReason: reason },
                expectedVersion: job.version,
              });
            },
            onModelId: (modelId: string) => {
              if (job.checkpoint?.voxaModelId !== modelId) {
                job = journal.recordCheckpoint(job.jobId, {
                  checkpoint: { voxaModelId: modelId },
                  expectedVersion: job.version,
                });
              }
            },
          }
        : {}),
      ...(opts.nowImpl !== undefined ? { nowImpl: opts.nowImpl } : {}),
      ...(opts.sleepImpl !== undefined ? { sleepImpl: opts.sleepImpl } : {}),
      ...(signal ? { signal } : {}),
    };
  };
  const defaultMaxWait = config.protocol === "voxa-3d-mcp" ? DEFAULT_VOXA_MAX_WAIT_MS : DEFAULT_MAX_WAIT_MS;
  const deadline = now() + (opts.maxWaitMs ?? defaultMaxWait);
  const maxPollAttempts = opts.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const sleep = opts.sleepImpl ?? defaultSleep;
  const MAX_TRANSIENT_POLL_RETRIES = 4;
  const MAX_TRANSIENT_DOWNLOAD_RETRIES = 2;
  const isTransientRecoveryError = (err: unknown): boolean => {
    if (signal?.aborted) return false;
    if (err instanceof Model3dProviderError) {
      if (err.retryable) return true;
      if (err.category === "network" || err.category === "server" || err.category === "rate_limit") {
        return true;
      }
      return err.httpStatus === 429 || (err.httpStatus !== undefined && err.httpStatus >= 500);
    }
    if (err instanceof Error) {
      if (err.name === "AbortError") return false;
      return /timeout|timed out|econnreset|etimedout|eai_again|enotfound|fetch failed|network|socket|502|503|504|429/i.test(
        `${err.name} ${err.message}`,
      );
    }
    return false;
  };
  let consecutivePollErrors = 0;
  let transientDownloadErrors = 0;
  let lastPollResult: Model3dJobPollResult | null = null;
  try {
    if (config.protocol === "voxa-3d-mcp" && job.checkpoint?.voxaExportId && !job.checkpoint.voxaExportStartedAt) {
      // Legacy exports have no persisted clock. Start their bounded wait once, before making another call.
      job = journal.recordCheckpoint(job.jobId, {
        checkpoint: { voxaExportStartedAt: new Date(now()).toISOString() },
        expectedVersion: job.version,
      });
    }
    for (let attempt = 0; attempt < maxPollAttempts && now() <= deadline; attempt++) {
      const providerJobId = job.providerJobId;
      if (!providerJobId) return currentJobResult(job, config);
      signal?.throwIfAborted();
      let pollResult: Model3dJobPollResult;
      try {
        pollResult = await pollModel3dJob(config, providerJobId, buildPollOptions());
        consecutivePollErrors = 0;
      } catch (pollErr) {
        if (
          isTransientRecoveryError(pollErr) &&
          consecutivePollErrors < MAX_TRANSIENT_POLL_RETRIES &&
          attempt + 1 < maxPollAttempts &&
          now() < deadline
        ) {
          consecutivePollErrors += 1;
          const backoffMs =
            opts.pollIntervalMs ?? Math.min(15_000, 2_000 * 2 ** (consecutivePollErrors - 1));
          await sleep(backoffMs, signal);
          continue;
        }
        throw pollErr;
      }
      lastPollResult = pollResult;
      const { downloadUrl, ...poll } = pollResult;
      if (poll.errorMessage) poll.errorMessage = safeErrorMessage(poll.errorMessage, config.apiKey, config.diagnosticSecrets);
      opts.onProgress?.({ job, poll });

      if (poll.status === "pending" || poll.status === "running") {
        if (attempt + 1 < maxPollAttempts && now() < deadline) {
          await sleep(opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, signal);
        }
        continue;
      }
      if (poll.status === "failed") {
        job = journal.recordFailed(job.jobId, {
          errorMessage: poll.errorMessage ?? "Remote 3D generation failed",
          confirmedNotExecuted: false,
          expectedVersion: job.version,
        });
        return currentJobResult(job, config);
      }
      if (poll.status !== "completed" || !downloadUrl) {
        throw new Error(poll.errorMessage ?? "Remote 3D generation did not return a GLB");
      }

      if (settings.refine && providerJobId.startsWith("preview:")) {
        signal?.throwIfAborted();
        const claim = journal.claimMeshyRefine(job.jobId, {
          previewProviderJobId: providerJobId,
          expectedVersion: job.version,
          ...(opts.ownerPid !== undefined ? { ownerPid: opts.ownerPid } : {}),
        });
        job = claim.job;
        if (!claim.claimed) {
          return job.status === "completed" ? await completedModel3d(opts, job, config) : currentJobResult(job, config);
        }
        const refine = await submitMeshyRefineTask(config, { previewTaskId: providerJobId, enablePbr: settings.pbr }, signal);
        job = journal.recordRemoteSubmitted(job.jobId, {
          providerJobId: refine.providerJobId, expectedVersion: job.version,
        });
        const refined = journal.claimRemoteProcessing(job.jobId, job.version, opts.ownerPid);
        job = refined.job;
        if (!refined.claimed) {
          return job.status === "completed" ? completedModel3d(opts, job, config) : currentJobResult(job, config);
        }
        continue;
      }

      let finalArtifact: DownloadedModel3dArtifact;
      try {
        finalArtifact = await downloadModel3dArtifact(config, downloadUrl, {
          ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (downloadErr) {
        if (
          isTransientRecoveryError(downloadErr) &&
          transientDownloadErrors < MAX_TRANSIENT_DOWNLOAD_RETRIES &&
          attempt + 1 < maxPollAttempts &&
          now() < deadline
        ) {
          transientDownloadErrors += 1;
          const backoffMs =
            opts.pollIntervalMs ?? Math.min(10_000, 2_000 * transientDownloadErrors);
          await sleep(backoffMs, signal);
          // Re-poll on the next iteration so an expired signed CDN URL is also refreshed.
          continue;
        }
        throw downloadErr;
      }
      const baseStaticArtifact = finalArtifact;
      let rigAlreadyOptimized = false;
      let rigMeta: {
        rigged?: boolean;
        rigFallbackReason?: string;
        animationPresetApplied?: string;
        animationClipMap?: Record<string, string>;
        checkTaskId?: string;
        rigTaskId?: string;
        animationTaskId?: string;
        remeshTaskId?: string;
        voxaModelId?: string;
        rigInputGlbHash?: string;
        rigActionSetFingerprint?: string;
        rigSettledResultHash?: string;
      } = {};
      let rigWarning: string | undefined;
      if (settings.rig) {
        const inputGlbHash = finalArtifact.contentHash;
        const actionSetFingerprint = computeAnimationActionSetFingerprint({
          animationPreset: settings.animationPreset,
          animationPresets: settings.animationPresets,
          animationActions: settings.animationActions,
          animationPrompts: settings.animationPrompts,
          animationInPlace: settings.animationInPlace,
        });
        const checkpoint = job.checkpoint;
        const resumeState = rigResumeState(checkpoint, config);
        const persistedTaskIdPresent = Boolean(
          resumeState?.checkTaskId ||
          resumeState?.rigTaskId ||
          resumeState?.animationTaskId ||
          resumeState?.voxaRemeshTaskId,
        );
        const hasPersistedVoxaRigState =
          config.protocol === "voxa-3d-mcp" &&
          Boolean(
            checkpoint?.voxaRemeshIdempotencyKey ||
            checkpoint?.voxaRigIdempotencyKey ||
            (checkpoint?.voxaAnimationSubtasks && checkpoint.voxaAnimationSubtasks.length > 0),
          );
        const fingerprintMatches =
          checkpoint?.rigActionSetFingerprint === actionSetFingerprint;
        const inputHashMatches =
          checkpoint?.rigInputGlbHash === inputGlbHash;

        const recordRigCheckpoint = (patch: Partial<MediaJobCheckpoint>): void => {
          const cleanPatch: MediaJobCheckpoint = {};
          if (patch.rigCheckTaskId !== undefined) cleanPatch.rigCheckTaskId = patch.rigCheckTaskId;
          if (patch.rigTaskId !== undefined) cleanPatch.rigTaskId = patch.rigTaskId;
          if (patch.animationTaskId !== undefined) cleanPatch.animationTaskId = patch.animationTaskId;
          if (patch.rigInputGlbHash !== undefined) cleanPatch.rigInputGlbHash = patch.rigInputGlbHash;
          if (patch.rigActionSetFingerprint !== undefined) cleanPatch.rigActionSetFingerprint = patch.rigActionSetFingerprint;
          if (patch.rigSettledResultHash !== undefined) cleanPatch.rigSettledResultHash = patch.rigSettledResultHash;
          if (patch.rigStage !== undefined) cleanPatch.rigStage = patch.rigStage;
          if (patch.rigType !== undefined) cleanPatch.rigType = patch.rigType;
          if (patch.voxaModelId !== undefined) cleanPatch.voxaModelId = patch.voxaModelId;
          if (patch.voxaRigSourceModelId !== undefined) cleanPatch.voxaRigSourceModelId = patch.voxaRigSourceModelId;
          if (patch.voxaRemeshTaskId !== undefined) cleanPatch.voxaRemeshTaskId = patch.voxaRemeshTaskId;
          if (patch.voxaRemeshIdempotencyKey !== undefined) cleanPatch.voxaRemeshIdempotencyKey = patch.voxaRemeshIdempotencyKey;
          if (patch.voxaRemeshTargetFaces !== undefined) cleanPatch.voxaRemeshTargetFaces = patch.voxaRemeshTargetFaces;
          if (patch.voxaRigIdempotencyKey !== undefined) cleanPatch.voxaRigIdempotencyKey = patch.voxaRigIdempotencyKey;
          if (patch.voxaRiggedModelId !== undefined) cleanPatch.voxaRiggedModelId = patch.voxaRiggedModelId;
          if (patch.voxaRigVersionId !== undefined) cleanPatch.voxaRigVersionId = patch.voxaRigVersionId;
          if (patch.voxaAnimationSubtasks !== undefined) cleanPatch.voxaAnimationSubtasks = patch.voxaAnimationSubtasks;
          if (Object.keys(cleanPatch).length === 0) return;
          job = journal.recordCheckpoint(job.jobId, {
            checkpoint: cleanPatch,
            expectedVersion: job.version,
          });
        };

        const unconfirmed = config.protocol === "voxa-3d-mcp"
          ? (!persistedTaskIdPresent && !hasPersistedVoxaRigState)
          : (hasUnconfirmedRigSubmission(resumeState) || !persistedTaskIdPresent);
        if (job.model3dResume?.rigAttemptStarted && (unconfirmed || checkpoint?.rigStage === "fallback_base" ||
            !fingerprintMatches || !inputHashMatches)) {
          rigMeta = {
            rigged: false,
            rigFallbackReason: unconfirmed
              ? "An earlier cloud rigging attempt was interrupted before a provider task ID was recorded; recovered the original GLB without resubmitting it"
              : checkpoint?.rigStage === "fallback_base"
                ? "Recovered the original GLB after an earlier cloud rigging fallback"
                : "Persisted rigging checkpoint did not match the requested GLB or action set; recovered the original GLB without resubmitting it",
            ...(resumeState?.checkTaskId ? { checkTaskId: resumeState.checkTaskId } : {}),
            ...(resumeState?.rigTaskId ? { rigTaskId: resumeState.rigTaskId } : {}),
            ...(resumeState?.animationTaskId ? { animationTaskId: resumeState.animationTaskId } : {}),
            ...(resumeState?.voxaRemeshTaskId ? { remeshTaskId: resumeState.voxaRemeshTaskId } : {}),
            ...(resumeState?.voxaModelId ? { voxaModelId: resumeState.voxaModelId } : {}),
            rigInputGlbHash: checkpoint?.rigInputGlbHash ?? inputGlbHash,
            rigActionSetFingerprint: checkpoint?.rigActionSetFingerprint ?? actionSetFingerprint,
          };
          recordRigCheckpoint({ rigStage: "fallback_base" });
        } else {
          signal?.throwIfAborted();
          if (!job.model3dResume?.rigAttemptStarted) {
            const claim = journal.claimModel3dRig(job.jobId, job.version, opts.ownerPid);
            job = claim.job;
            if (!claim.claimed) {
              return job.status === "completed" ? await completedModel3d(opts, job, config) : currentJobResult(job, config);
            }
            recordRigCheckpoint({
              rigInputGlbHash: inputGlbHash,
              rigActionSetFingerprint: actionSetFingerprint,
            });
          }

          let sourceTriangleCount: number | undefined;
          if (config.protocol === "voxa-3d-mcp" && isFullGlbDocument(finalArtifact.bytes)) {
            try {
              const baseBuf = Buffer.from(
                finalArtifact.bytes.buffer,
                finalArtifact.bytes.byteOffset,
                finalArtifact.bytes.byteLength,
              );
              const baseInspection = await inspectGlbBufferAsync(baseBuf, signal ? { signal } : {});
              if (baseInspection.triangleCount > 0) {
                sourceTriangleCount = baseInspection.triangleCount;
              }
            } catch {
              signal?.throwIfAborted();
            }
          }

          const effectiveTargetPolycount = resolveEffectiveTargetPolycount();
          const effectiveProfileForRig = settings.assetProfile ?? job.collectionOptions?.assetProfile;
          const maxGameTrianglesForRig =
            job.collectionOptions?.assetUsage === "source"
              ? undefined
              : job.collectionOptions?.maxGameTriangles ??
                (effectiveProfileForRig === "animated-humanoid" ? effectiveTargetPolycount : undefined);
          const rigResult = await rigCloudModel3dTask(config, {
            baseTaskId: providerJobId,
            jobId: job.jobId,
            targetPolycount: effectiveTargetPolycount,
            ...(maxGameTrianglesForRig !== undefined ? { maxGameTriangles: maxGameTrianglesForRig } : {}),
            ...(sourceTriangleCount !== undefined ? { sourceTriangleCount } : {}),
            ...animationRigOptions(settings),
            ...(resumeState ? { resumeState } : {}),
            onCheckpoint: recordRigCheckpoint,
            onProgress: (rigUpdate) => {
              opts.onProgress?.({
                job,
                poll: {
                  status: rigUpdate.status,
                  providerJobId,
                  ...(rigUpdate.progressPct !== undefined ? { progressPct: rigUpdate.progressPct } : {}),
                  ...(rigUpdate.warning !== undefined ? { warning: rigUpdate.warning } : {}),
                },
              });
            },
            rethrowTransientAfterSubmit: true,
            ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
            ...(opts.maxPollAttempts !== undefined ? { maxPollAttempts: opts.maxPollAttempts } : {}),
            ...(opts.maxWaitMs !== undefined ? { maxWaitMs: opts.maxWaitMs } : {}),
            ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
            ...(opts.nowImpl !== undefined ? { nowImpl: opts.nowImpl } : {}),
            ...(opts.sleepImpl !== undefined ? { sleepImpl: opts.sleepImpl } : {}),
            ...(signal ? { signal } : {}),
          });
          if (rigResult.warning) rigWarning = rigResult.warning;
          if (rigResult.rigged && rigResult.artifact) {
            const rigOpt = await optimizeDownloadedModel3dArtifact(rigResult.artifact, {
              targetPolycount: effectiveTargetPolycount,
              ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
              ...(opts.skipLocalOptimization ? { skipLocalOptimization: true } : {}),
              ...(signal ? { signal } : {}),
            });
            let acceptedRigArtifact = rigOpt.artifact;
            let rigIntakeRejectedReason: string | undefined;
            const effectiveProfile = settings.assetProfile ?? job.collectionOptions?.assetProfile;
            if (
              isFullGlbDocument(acceptedRigArtifact.bytes) &&
              effectiveProfile === "animated-humanoid" &&
              job.collectionOptions?.assetUsage !== "source"
            ) {
              try {
                const rigBuf = Buffer.from(
                  acceptedRigArtifact.bytes.buffer,
                  acceptedRigArtifact.bytes.byteOffset,
                  acceptedRigArtifact.bytes.byteLength,
                );
                const rigInspection = await inspectGlbBufferAsync(rigBuf, signal ? { signal } : {});
                const resolvedTier = settings.assetTier ?? job.collectionOptions?.assetTier;
                const rigIntake = assessGlbRuntimeIntake(rigBuf, {
                  profile: "animated-humanoid",
                  ...(resolvedTier !== undefined ? { assetTier: resolvedTier } : {}),
                  maxTriangles: effectiveTargetPolycount,
                  ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
                  ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
                  inspection: rigInspection,
                });
                if (rigIntake.status === "source-only") {
                  rigIntakeRejectedReason = `Cloud-rigged GLB failed runtime intake (${rigIntake.issues.join(", ")}; ${rigIntake.actual.triangles} triangles vs ${rigIntake.budget.triangles} budget); fell back to static base GLB`;
                }
              } catch (intakeErr) {
                signal?.throwIfAborted();
                rigIntakeRejectedReason = `Cloud-rigged GLB failed runtime verification (${safeErrorMessage(intakeErr, config.apiKey, config.diagnosticSecrets)}); fell back to static base GLB`;
              }
            }

            if (rigIntakeRejectedReason) {
              finalArtifact = baseStaticArtifact;
              rigAlreadyOptimized = false;
              rigMeta = {
                rigged: false,
                rigFallbackReason: rigIntakeRejectedReason,
                ...(rigResult.checkTaskId ? { checkTaskId: rigResult.checkTaskId } : {}),
                ...(rigResult.rigTaskId ? { rigTaskId: rigResult.rigTaskId } : {}),
                ...(rigResult.animationTaskId ? { animationTaskId: rigResult.animationTaskId } : {}),
                ...(rigResult.remeshTaskId ? { remeshTaskId: rigResult.remeshTaskId } : {}),
                ...(rigResult.voxaModelId ? { voxaModelId: rigResult.voxaModelId } : {}),
                rigInputGlbHash: inputGlbHash,
                rigActionSetFingerprint: actionSetFingerprint,
              };
              recordRigCheckpoint({ rigStage: "fallback_base" });
            } else {
              finalArtifact = acceptedRigArtifact;
              rigAlreadyOptimized = true;
              if (rigOpt.warning) {
                rigWarning = [rigWarning, rigOpt.warning].filter(Boolean).join(" ");
              }
              rigMeta = {
                rigged: true,
                ...(rigResult.animationPresetApplied ? { animationPresetApplied: rigResult.animationPresetApplied } : {}),
                ...(rigResult.animationClipMap ? { animationClipMap: rigResult.animationClipMap } : {}),
                ...(rigResult.checkTaskId ? { checkTaskId: rigResult.checkTaskId } : {}),
                ...(rigResult.rigTaskId ? { rigTaskId: rigResult.rigTaskId } : {}),
                ...(rigResult.animationTaskId ? { animationTaskId: rigResult.animationTaskId } : {}),
                ...(rigResult.remeshTaskId ? { remeshTaskId: rigResult.remeshTaskId } : {}),
                ...(rigResult.voxaModelId ? { voxaModelId: rigResult.voxaModelId } : {}),
                rigInputGlbHash: inputGlbHash,
                rigActionSetFingerprint: actionSetFingerprint,
                rigSettledResultHash: rigResult.artifact.contentHash,
              };
            }
          } else {
            rigMeta = {
              rigged: false,
              rigFallbackReason: rigResult.rigFallbackReason ?? "Cloud rigging unavailable; preserved textured base GLB",
              ...(rigResult.checkTaskId ? { checkTaskId: rigResult.checkTaskId } : {}),
              ...(rigResult.rigTaskId ? { rigTaskId: rigResult.rigTaskId } : {}),
              ...(rigResult.animationTaskId ? { animationTaskId: rigResult.animationTaskId } : {}),
              ...(rigResult.remeshTaskId ? { remeshTaskId: rigResult.remeshTaskId } : {}),
              ...(rigResult.voxaModelId ? { voxaModelId: rigResult.voxaModelId } : {}),
              rigInputGlbHash: inputGlbHash,
              rigActionSetFingerprint: actionSetFingerprint,
            };
            recordRigCheckpoint({ rigStage: "fallback_base" });
          }
        }
      }
      const optimized = rigAlreadyOptimized
        ? { artifact: finalArtifact, warning: undefined }
        : await optimizeDownloadedModel3dArtifact(finalArtifact, {
            targetPolycount: resolveEffectiveTargetPolycount(),
            ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
            ...(opts.skipLocalOptimization ? { skipLocalOptimization: true } : {}),
            ...(signal ? { signal } : {}),
          });
      finalArtifact = optimized.artifact;
      let localPath: string | undefined;
      if (opts.persistArtifact) {
        const persisted = await opts.persistArtifact({ ...finalArtifact, job, providerJobId });
        localPath = typeof persisted === "string" ? persisted : persisted.localPath;
      }
      const combinedWarning = [poll.warning, rigWarning, optimized.warning]
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .join(" ");
      const exportWarningMeta: { exportFallbackReason?: string; warning?: string } = {
        ...(poll.exportFallbackReason
          ? { exportFallbackReason: safeErrorMessage(poll.exportFallbackReason, config.apiKey, config.diagnosticSecrets) }
          : {}),
        ...(combinedWarning
          ? { warning: safeErrorMessage(combinedWarning, config.apiKey, config.diagnosticSecrets) }
          : {}),
      };
      job = journal.recordCompleted(job.jobId, {
        ...(localPath ? { localPath } : {}),
        contentHash: finalArtifact.contentHash,
        mediaType: finalArtifact.mediaType,
        ...(poll.costUsd !== undefined ? { costUsd: poll.costUsd } : {}),
        resultJson: JSON.stringify({ bytes: finalArtifact.bytes.byteLength, ...rigMeta, ...exportWarningMeta }),
        expectedVersion: job.version,
      });
      return {
        outcome: {
          ...jobIdentity(job, config),
          outcome: "completed",
          bytes: finalArtifact.bytes,
          mediaType: finalArtifact.mediaType,
          costUsd: job.costUsd,
          ...rigMeta,
          ...exportWarningMeta,
        },
        job, reused: false, contentHash: finalArtifact.contentHash, ...(localPath ? { localPath } : {}),
      };
    }
    if (
      config.protocol === "voxa-3d-mcp" &&
      job.checkpoint?.voxaExportId &&
      !job.checkpoint.voxaExportFallbackReason &&
      (lastPollResult?.status === "running" || lastPollResult?.status === "pending")
    ) {
      job = journal.releaseRemoteProcessing(job.jobId, job.version);
      return {
        job,
        reused: false,
        outcome: {
          ...jobIdentity(job, config),
          outcome: "pending",
          jobId: job.jobId,
          ...(lastPollResult.progressPct !== undefined ? { progressPct: lastPollResult.progressPct } : {}),
        },
      };
    }
    throw new Error(job.checkpoint?.voxaExportFallbackReason
      ? `${job.checkpoint.voxaExportFallbackReason}; timed out waiting for a raw GLB download URL`
      : "Timed out waiting for remote 3D generation task");
  } catch (err) {
    const latest = journal.getJob(job.jobId);
    if (latest && latest.version !== job.version) {
      return latest.status === "completed" ? completedModel3d(opts, latest, config) : currentJobResult(latest, config);
    }
    if (job.status === "completed") throw err;
    const confirmedRefineRejection = job.status === "claimed" && job.previewProviderJobId &&
      err instanceof Model3dProviderError && err.confirmedNotExecuted;
    const failure = { errorMessage: safeErrorMessage(err, config.apiKey, config.diagnosticSecrets), expectedVersion: job.version };
    job = confirmedRefineRejection
      ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: false })
      : journal.recordUnknownOutcome(job.jobId, failure);
    return currentJobResult(job, config);
  }
}

export interface ClaimedModel3dSubmission {
  claim: MediaJobClaimResultLike;
  request: Model3dGenerationRequest;
  model3dResume: Model3dResumeSettings;
}

/**
 * Validate inputs and atomically claim/enqueue the 3D job in `MediaJobJournal` BEFORE
 * dispatching any remote request or attaching to an in-memory background runner.
 */
export function claimModel3dSubmission(
  params: Pick<
    GenerateModel3dWithJournalParams,
    "projectId" | "config" | "request" | "journal" | "meshyRefine" | "ownerPid" | "initialStatus" | "collectionOptions"
  >,
): ClaimedModel3dSubmission {
  const rawParsed = Model3dGenerationRequestSchema.parse(params.request);
  const { config, journal } = params;
  const existing = journal.getJobByOperationId?.(params.projectId, "model3d", rawParsed.idempotencyKey);
  const existingPoseVersion = existing?.model3dResume?.poseEncodingVersion;
  const effectiveAssetProfile =
    rawParsed.assetProfile ?? params.collectionOptions?.assetProfile ?? existing?.model3dResume?.assetProfile;
  const shouldApplyHumanoidPose =
    config.protocol === "voxa-3d-mcp" &&
    rawParsed.mode === "text-to-3d" &&
    effectiveAssetProfile === "animated-humanoid" &&
    !(existing && !existingPoseVersion);
  const posePreset =
    rawParsed.posePreset ??
    params.collectionOptions?.posePreset ??
    (existing && existingPoseVersion && existingPoseVersion !== VOXA_HUMANOID_POSE_PROMPT_VERSION
      ? (existing.model3dResume?.posePreset ?? (existingPoseVersion === "humanoid-pose-v1" ? "a-pose" : undefined))
      : undefined);
  const req = shouldApplyHumanoidPose
    ? prepareVoxaHumanoidTextRequest(
        {
          ...rawParsed,
          assetProfile: "animated-humanoid",
          ...(posePreset ? { posePreset } : {}),
        },
        existingPoseVersion ? { poseEncodingVersion: existingPoseVersion } : undefined,
      )
    : { ...rawParsed, poseEncodingVersion: undefined };
  const animationInputs = [
    req.animationPreset,
    ...(req.animationPresets ?? []),
    ...Object.entries(req.animationActions ?? {}).flat(),
    ...(req.animationPrompts ?? []).flatMap((p) => [p.clipName, p.prompt]),
  ];
  if (animationInputs.some((value) => typeof value === "string" &&
      safeErrorMessage(value, config.apiKey, config.diagnosticSecrets) !== value)) {
    throw new Error("Animation slots and presets must contain public identifiers");
  }
  const providerId =
    config.providerId ??
    req.providerId ??
    (config.protocol === "voxa-3d-mcp" ? "voxa3d" : config.protocol === "tripo-3d" ? "tripo" : "meshy");
  const rawModel =
    req.modelId ??
    config.model ??
    (config.protocol === "voxa-3d-mcp"
      ? DEFAULT_VOXA_MODEL
      : config.protocol === "tripo-3d"
        ? DEFAULT_TRIPO_MODEL
        : DEFAULT_MESHY_MODEL);
  const model =
    config.protocol === "voxa-3d-mcp"
      ? resolveVoxaMode(rawModel, req.texture)
      : rawModel;
  const resolvedAssetTier =
    req.assetTier ??
    params.collectionOptions?.assetTier ??
    classifyModel3dAssetTier({
      outputPath: params.collectionOptions?.outputPath,
      prompt: req.prompt,
    });
  const effectiveTargetPolycount = resolveModel3dTargetPolycount({
    targetPolycount: req.targetPolycount ?? params.collectionOptions?.requestedPolycount,
    assetTier: req.assetTier ?? params.collectionOptions?.assetTier,
    outputPath: params.collectionOptions?.outputPath,
    prompt: req.prompt,
  });
  const model3dResume: Model3dResumeSettings = {
    protocol: config.protocol,
    endpointFingerprint: model3dEndpointFingerprint(config),
    mode: req.mode,
    refine: config.protocol === "meshy-3d" && req.mode === "text-to-3d" && req.texture && params.meshyRefine !== false,
    pbr: req.texture && req.pbr,
    targetPolycount: effectiveTargetPolycount,
    assetTier: resolvedAssetTier,
    ...(req.assetProfile !== undefined ? { assetProfile: req.assetProfile } : {}),
    ...(req.posePreset !== undefined ? { posePreset: req.posePreset } : {}),
    ...(req.poseEncodingVersion !== undefined ? { poseEncodingVersion: req.poseEncodingVersion } : {}),
    ...(req.rig ? { rig: true } : {}),
    ...(req.animationPreset !== undefined ? { animationPreset: req.animationPreset } : {}),
    ...(req.animationPresets !== undefined ? { animationPresets: req.animationPresets } : {}),
    ...(req.animationActions !== undefined ? { animationActions: req.animationActions } : {}),
    ...(req.animationPrompts !== undefined ? { animationPrompts: req.animationPrompts } : {}),
    ...(req.animationInPlace !== undefined ? { animationInPlace: req.animationInPlace } : {}),
  };
  // Old Voxa rows hashed the configured mode, while new rows hash the submitted mode.
  const fingerprintModel = config.protocol === "voxa-3d-mcp" && existing &&
    resolveVoxaMode(existing.model, req.texture) === model ? existing.model : model;
  const legacyRequestFingerprint = computeModel3dRequestFingerprint({
    protocol: config.protocol, providerId, model: fingerprintModel, request: req,
  });
  const semanticFingerprint = existing && !existing.model3dResume?.assetTier
    ? legacyRequestFingerprint
    : computeModel3dRequestFingerprint({
        protocol: config.protocol, providerId, model: fingerprintModel,
        request: { ...req, targetPolycount: effectiveTargetPolycount },
      });
  const secrets = [...(config.apiKey ? [config.apiKey] : []), ...(config.diagnosticSecrets ?? [])];
  const requestFingerprint = computeCanonicalFingerprint({
    request: semanticFingerprint,
    endpoint: model3dResume.endpointFingerprint,
    refine: model3dResume.refine,
  });
  const claim = journal.claimSubmission({
    projectId: params.projectId,
    kind: "model3d",
    providerId: redactMediaProviderText(providerId, secrets),
    providerAccountId: req.providerAccountId,
    model: redactMediaProviderText(model, secrets),
    idempotencyKey: req.idempotencyKey,
    operationScoped: true,
    ...(params.initialStatus ? { initialStatus: params.initialStatus } : {}),
    requestFingerprint,
    legacyRequestFingerprint,
    model3dResume,
    ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
    ...(params.ownerPid !== undefined ? { ownerPid: params.ownerPid } : {}),
  });
  return { claim, request: req, model3dResume: claim.job.model3dResume ?? model3dResume };
}

/**
 * Execute an already claimed/queued 3D submission: atomically transitions `queued -> claimed`
 * right before remote dispatch (so restarts cleanly recover un-dispatched `queued` jobs),
 * runs reference upload + capacity retries + remote submission + polling + artifact persistence.
 */
export async function executeClaimedModel3dSubmission(
  params: GenerateModel3dWithJournalParams,
  claimed: ClaimedModel3dSubmission,
): Promise<GenerateModel3dWithJournalResult> {
  const { config, journal, signal } = params;
  const { claim, request: req, model3dResume } = claimed;
  let job = claim.job;
  if (claim.action === "reuse_completed") return completedModel3d(params, job, config);
  if (claim.action === "in_progress" || claim.action === "failed_terminal") return currentJobResult(job, config);

  if (claim.action === "submit") {
    if (job.status === "queued") {
      const transitioned = journal.transitionQueuedToClaimed(job.jobId, {
        expectedVersion: job.version,
        ...(params.ownerPid !== undefined ? { ownerPid: params.ownerPid } : {}),
      });
      job = transitioned.job;
      if (!transitioned.claimed) {
        return job.status === "completed" ? completedModel3d(params, job, config) : currentJobResult(job, config);
      }
    }
    try {
      // Provider idempotency is account-wide, whereas operation IDs are project-scoped.
      const submission = config.protocol === "voxa-3d-mcp" ? {
        ...req,
        idempotencyKey: job.jobId,
        ...(model3dResume.targetPolycount !== undefined ? { targetPolycount: model3dResume.targetPolycount } : {}),
      } : req;
      const wait = params.sleepImpl ?? defaultSleep;
      let submitted: Model3dSubmitResult;
      for (let retries = 0; ; retries++) {
        try {
          submitted = config.protocol === "voxa-3d-mcp"
            ? await submitVoxaMcpModel3dJob(config, submission, signal, "claimed")
            : await submitModel3dJob(config, submission, signal);
          break;
        } catch (error) {
          if (!(error instanceof Model3dProviderError) || !error.waitingForCapacity ||
              !error.confirmedNotExecuted || retries >= VOXA_CAPACITY_RETRY_LIMIT) throw error;
          params.onProgress?.({
            job,
            poll: {
              status: "pending",
              providerJobId: job.providerJobId ?? job.jobId,
              warning: error.userMessage ?? formatVoxa3dConcurrencyQueueHint(),
            },
          });
          // Retain the journal claim and idempotency key. Only a confirmed
          // rejection may be retried; a transport timeout can create a task.
          const delay = Math.min(28_000, 4_000 * 2 ** retries) + Math.random() * 2_000;
          try {
            await wait(delay, signal);
            signal?.throwIfAborted();
          } catch {
            throw error;
          }
        }
      }
      job = journal.recordRemoteSubmitted(job.jobId, { providerJobId: submitted.providerJobId, expectedVersion: job.version });
    } catch (err) {
      const failure = { errorMessage: safeErrorMessage(err, config.apiKey, config.diagnosticSecrets), expectedVersion: job.version };
      job = err instanceof Model3dProviderError && err.confirmedNotExecuted
        ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: true })
        : journal.recordUnknownOutcome(job.jobId, failure);
      return currentJobResult(job, config);
    }
  }
  return continueModel3dJob(params, job, config, model3dResume);
}

export async function generateModel3dWithJournal(
  params: GenerateModel3dWithJournalParams,
): Promise<GenerateModel3dWithJournalResult> {
  const claimed = claimModel3dSubmission(params);
  return executeClaimedModel3dSubmission(params, claimed);
}

/** Resume from a journal row. Only a known provider task may be polled; initial POSTs are never replayed here. */
export async function resumeModel3dWithJournal(
  opts: Model3dExecutionOptions,
  jobId: string,
  config?: Model3dProviderConfig,
): Promise<GenerateModel3dWithJournalResult> {
  const { action, job } = opts.journal.resumeJob(jobId);
  const settings = job.model3dResume;
  if (config && !matchesModel3dResumeEndpoint(config, job)) {
    config = undefined;
  }
  if (action === "reuse_completed") return completedModel3d(opts, job, config);
  if (action !== "poll_remote") return currentJobResult(job, config);
  if (!config) throw new Error("Reconnect the original 3D provider endpoint to resume this operation");
  return continueModel3dJob(opts, job, config, settings ?? { mode: "text-to-3d", refine: false, pbr: false });
}
