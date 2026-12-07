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
  classifyModel3dAssetTier,
  inspectGlbBufferAsync,
  inspectGlbTextures,
  optimizeGlbZeroBlender,
  resolveModel3dTargetPolycount,
} from "@pressmake/core";
import { sniffImageMediaType } from "./codex/images.js";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import { normalizeMediaProviderBaseUrl, parseMediaTransportUrl, redactMediaProviderText } from "./media-network.js";
import {
  DEFAULT_VOXA_MAX_WAIT_MS,
  DEFAULT_VOXA_MCP_URL,
  DEFAULT_VOXA_MODEL,
  formatVoxa3dConcurrencyQueueHint,
  pollVoxaMcpModel3dJob,
  resolveVoxaMode,
  submitVoxaMcpModel3dJob,
} from "./voxa-mcp.js";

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
const VOXA_ARTIFACT_CDN = "cdn.voxa3d.ai";
const VOXA_CAPACITY_RETRY_LIMIT = 24;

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
  }
}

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

export interface DownloadModel3dOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DownloadedModel3dArtifact {
  bytes: Uint8Array;
  mediaType: "model/gltf-binary";
  contentHash: string;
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

export interface RigModel3dOptions {
  animationPreset?: string;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  maxWaitMs?: number;
  maxBytes?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export interface RigModel3dResult {
  rigged: boolean;
  artifact?: DownloadedModel3dArtifact;
  rigTaskId?: string;
  rigFallbackReason?: string;
  animationPresetApplied?: string;
}

function stripMeshyTaskPrefix(taskId: string): string {
  return taskId.replace(/^(?:preview|refine|image):/, "");
}

function resolveMeshyRigDownload(
  rec: Record<string, unknown>,
  animationPreset?: string,
): { url?: string; presetApplied?: string } {
  const result = asRecord(rec.result) ?? rec;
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

export async function rigMeshyModel3dTask(
  cfg: Model3dProviderConfig,
  inputTaskId: string,
  opts?: RigModel3dOptions,
): Promise<RigModel3dResult> {
  const rawTaskId = safeTaskId(stripMeshyTaskPrefix(inputTaskId), cfg.apiKey, cfg.diagnosticSecrets);
  if (!rawTaskId) {
    return { rigged: false, rigFallbackReason: "Invalid Meshy task ID for cloud rigging" };
  }
  const secrets = [...(cfg.apiKey ? [cfg.apiKey] : []), ...(cfg.diagnosticSecrets ?? [])];
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_MESHY_BASE_URL);
  const v1Base = resolveMeshyV1Base(baseUrl);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const authHeaders = resolveAuthHeader(baseUrl, cfg.apiKey, "Meshy");
  const sleep = opts?.sleepImpl ?? defaultSleep;
  const maxPollAttempts = opts?.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const deadline = Date.now() + (opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const maxBytes = Math.min(opts?.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES);
  let rigTaskId: string | undefined;

  try {
    opts?.signal?.throwIfAborted();
    const submitRes = await fetchJsonSafe(
      fetchFn,
      `${v1Base}/rigging`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ input_task_id: rawTaskId }),
        signal: combineSignal(opts?.signal, timeoutMs),
      },
      cfg.apiKey,
      "Meshy rigging submit",
    );
    if (!submitRes.ok) {
      throwMeshyHttpError(submitRes, cfg.apiKey, "rigging");
    }
    rigTaskId = safeTaskId(extractMeshyTaskId(submitRes.parsed), cfg.apiKey, cfg.diagnosticSecrets);
    if (!rigTaskId) {
      return { rigged: false, rigFallbackReason: "Meshy rigging response missing task ID" };
    }

    for (let attempt = 0; attempt < maxPollAttempts && Date.now() <= deadline; attempt++) {
      opts?.signal?.throwIfAborted();
      const pollRes = await fetchJsonSafe(
        fetchFn,
        `${v1Base}/rigging/${encodeURIComponent(rigTaskId)}`,
        {
          method: "GET",
          headers: { ...authHeaders, Accept: "application/json" },
          signal: combineSignal(opts?.signal, timeoutMs),
        },
        cfg.apiKey,
        "Meshy rigging poll",
      );
      if (!pollRes.ok) {
        throwMeshyHttpError(pollRes, cfg.apiKey, "rigging poll");
      }
      const rec = asRecord(pollRes.parsed);
      if (!rec) {
        return { rigged: false, rigTaskId, rigFallbackReason: "Meshy rigging poll response was not a JSON object" };
      }
      const statusUpper = typeof rec.status === "string" ? rec.status.trim().toUpperCase() : "";
      if (statusUpper === "SUCCEEDED" || statusUpper === "COMPLETED") {
        const resolved = resolveMeshyRigDownload(rec, opts?.animationPreset);
        if (!resolved.url) {
          return { rigged: false, rigTaskId, rigFallbackReason: "Meshy rigging succeeded without a rigged GLB URL" };
        }
        const artifact = await downloadModel3dArtifact(cfg, resolved.url, {
          maxBytes,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        });
        return {
          rigged: true,
          artifact,
          rigTaskId,
          ...(resolved.presetApplied ? { animationPresetApplied: resolved.presetApplied } : {}),
        };
      }
      if (
        statusUpper === "FAILED" ||
        statusUpper === "CANCELED" ||
        statusUpper === "CANCELLED" ||
        statusUpper === "EXPIRED"
      ) {
        const detail = extractErrorDetail("", rec, cfg.apiKey);
        return {
          rigged: false,
          rigTaskId,
          rigFallbackReason: redactMediaProviderText(
            detail === "empty response body" ? `Meshy rigging task ${statusUpper}` : detail,
            secrets,
          ),
        };
      }
      if (attempt + 1 < maxPollAttempts && Date.now() < deadline) {
        await sleep(opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, opts?.signal);
      }
    }
    return { rigged: false, rigTaskId, rigFallbackReason: "Timed out waiting for Meshy rigging task" };
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw err;
    }
    return {
      rigged: false,
      ...(rigTaskId ? { rigTaskId } : {}),
      rigFallbackReason: safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets),
    };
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

async function submitAndPollTripoSubtask(
  cfg: Model3dProviderConfig,
  params: {
    submitUrl: string;
    pollUrlBase: string;
    body: Record<string, unknown>;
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
  const taskId = safeTaskId(submitData.task_id, cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId) {
    throw new Model3dProviderError(`Tripo 3D ${params.actionLabel} response missing data.task_id`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  for (let attempt = 0; attempt < params.maxPollAttempts && Date.now() <= params.deadline; attempt++) {
    params.signal?.throwIfAborted();
    const pollRes = await fetchJsonSafe(
      fetchFn,
      `${params.pollUrlBase}/${encodeURIComponent(taskId)}`,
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
      return { taskId, data, output: asRecord(data.output) ?? asRecord(data.result) };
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

export async function rigTripoModel3dTask(
  cfg: Model3dProviderConfig,
  originalModelTaskId: string,
  opts?: RigModel3dOptions,
): Promise<RigModel3dResult> {
  const taskId = safeTaskId(originalModelTaskId, cfg.apiKey, cfg.diagnosticSecrets);
  if (!taskId) {
    return { rigged: false, rigFallbackReason: "Invalid Tripo task ID for cloud rigging" };
  }
  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_TRIPO_BASE_URL);
  const useV2 = isTripoV2Base(baseUrl);
  const pollUrlBase = useV2 ? `${baseUrl}/task` : `${baseUrl}/tasks`;
  const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollAttempts = opts?.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const deadline = Date.now() + (opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const sleep = opts?.sleepImpl ?? defaultSleep;
  const maxBytes = Math.min(opts?.maxBytes ?? DEFAULT_MODEL3D_MAX_BYTES, DEFAULT_MODEL3D_MAX_BYTES);
  let activeRigTaskId: string | undefined;

  try {
    const checkResult = await submitAndPollTripoSubtask(cfg, {
      submitUrl: useV2 ? `${baseUrl}/task` : `${baseUrl}/animations/rig-check`,
      pollUrlBase,
      body: useV2
        ? { type: "animate_prerigcheck", original_model_task_id: taskId }
        : { input: taskId },
      actionLabel: "animate_prerigcheck",
      pollIntervalMs,
      maxPollAttempts,
      deadline,
      sleep,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    activeRigTaskId = checkResult.taskId;
    const riggable = checkResult.output?.riggable === true || checkResult.data.riggable === true;
    if (!riggable) {
      const reason =
        typeof checkResult.output?.reason === "string" && checkResult.output.reason.trim()
          ? checkResult.output.reason.trim()
          : "Tripo prerigcheck reported model is not riggable";
      return {
        rigged: false,
        rigTaskId: checkResult.taskId,
        rigFallbackReason: redactMediaProviderText(reason, cfg.apiKey ? [cfg.apiKey, ...(cfg.diagnosticSecrets ?? [])] : (cfg.diagnosticSecrets ?? [])),
      };
    }
    const rawRigType = checkResult.output?.topology ?? checkResult.output?.rig_type;
    const rigType = typeof rawRigType === "string" && rawRigType.trim() ? rawRigType.trim() : "biped";
    const { rigModel, preset } = resolveTripoRigModelAndPreset(rigType, opts?.animationPreset);

    const rigResult = await submitAndPollTripoSubtask(cfg, {
      submitUrl: useV2 ? `${baseUrl}/task` : `${baseUrl}/animations/rig`,
      pollUrlBase,
      body: useV2
        ? { type: "animate_rig", original_model_task_id: taskId, out_format: "glb" }
        : {
            input: taskId,
            model: rigModel,
            rig_type: rigType,
            spec: "tripo",
            out_format: "glb",
          },
      actionLabel: "animate_rig",
      pollIntervalMs,
      maxPollAttempts,
      deadline,
      sleep,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    activeRigTaskId = rigResult.taskId;

    let finalTaskId = rigResult.taskId;
    let finalOutput = rigResult.output;
    let presetApplied: string | undefined;

    if (preset) {
      const retargetResult = await submitAndPollTripoSubtask(cfg, {
        submitUrl: useV2 ? `${baseUrl}/task` : `${baseUrl}/animations/retarget`,
        pollUrlBase,
        body: useV2
          ? { type: "animate_retarget", original_model_task_id: rigResult.taskId, animation: preset, out_format: "glb" }
          : {
              input: rigResult.taskId,
              animations: [preset],
              out_format: "glb",
              bake_animation: true,
              export_with_geometry: true,
            },
        actionLabel: "animate_retarget",
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        sleep,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      finalTaskId = retargetResult.taskId;
      finalOutput = retargetResult.output;
      presetApplied = preset;
      activeRigTaskId = finalTaskId;
    }

    const downloadUrl =
      pickUrlString(finalOutput?.model_url) ??
      pickUrlString(finalOutput?.pbr_model) ??
      pickUrlString(finalOutput?.model) ??
      pickUrlString(finalOutput?.base_model);
    if (!downloadUrl) {
      return {
        rigged: false,
        rigTaskId: finalTaskId,
        rigFallbackReason: "Tripo rigging succeeded without a GLB URL",
      };
    }
    const artifact = await downloadModel3dArtifact(cfg, downloadUrl, {
      maxBytes,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    return {
      rigged: true,
      artifact,
      rigTaskId: finalTaskId,
      ...(presetApplied ? { animationPresetApplied: presetApplied } : {}),
    };
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw err;
    }
    return {
      rigged: false,
      ...(activeRigTaskId ? { rigTaskId: activeRigTaskId } : {}),
      rigFallbackReason: safeErrorMessage(err, cfg.apiKey, cfg.diagnosticSecrets),
    };
  }
}

export async function rigCloudModel3dTask(
  cfg: Model3dProviderConfig,
  params: { baseTaskId: string } & RigModel3dOptions,
): Promise<RigModel3dResult> {
  const { baseTaskId, ...opts } = params;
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

async function resolveBuiltinVoxaCdn(signal: AbortSignal): Promise<{ address: string; family: number }[]> {
  const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${VOXA_ARTIFACT_CDN}&type=A`, {
    headers: { Accept: "application/dns-json" },
    redirect: "error",
    signal: combineSignal(signal, 5_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Public DNS lookup for the Voxa3D CDN failed");
  }
  const payload = JSON.parse((await readBoundedResponseBytes(response, 16_384)).toString("utf8")) as {
    Answer?: { data?: unknown; name?: unknown; type?: unknown }[];
  };
  return (Array.isArray(payload.Answer) ? payload.Answer : [])
    .filter((answer): answer is { data: string; name: string; type: 1 } =>
      answer?.type === 1 && typeof answer.name === "string" &&
      answer.name.toLowerCase().replace(/\.$/, "") === VOXA_ARTIFACT_CDN &&
      typeof answer.data === "string" && isIP(answer.data) === 4,
    )
    .map((answer) => ({ address: answer.data, family: 4 }));
}

async function requestPublicArtifact(
  url: URL, signal: AbortSignal, allowLoopback: boolean, allowVoxaCdnDnsRecovery: boolean,
): Promise<Response> {
  const hostname = downloadHostname(url);
  const family = isIP(hostname);
  signal.throwIfAborted();
  const addresses = family ? [{ address: hostname, family }] : await new Promise<{ address: string; family: number }[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void lookup(hostname, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
  const isLoopback = (address: string) => address === "127.0.0.1" || address === "::1";
  let reachable = addresses.filter((entry) =>
    allowLoopback ? isLoopback(entry.address) : isPublicDownloadAddress(entry.address, entry.family));
  // Split DNS can hand the CDN a proxy-only address. Resolve this one built-in
  // origin again and still pin the HTTPS connection to a checked public IP.
  if (!reachable.length && allowVoxaCdnDnsRecovery && url.origin === `https://${VOXA_ARTIFACT_CDN}`) {
    reachable = (await resolveBuiltinVoxaCdn(signal).catch(() => []))
      .filter((entry) => isPublicDownloadAddress(entry.address, entry.family));
  }
  if (!reachable.length) throw new Error("3D artifact download host did not resolve to a public address");
  signal.throwIfAborted();
  // Use the checked IPs for this connection while preserving the original hostname for TLS and Host.
  return new Promise<Response>((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const request = get(url, {
      agent: false,
      signal,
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
  cfg: Pick<Model3dProviderConfig, "apiKey" | "baseUrl" | "fetchImpl" | "timeoutMs"> &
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
  let buf: Buffer;
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = cfg.fetchImpl
        ? await cfg.fetchImpl(url.href, { method: "GET", redirect: "manual", signal })
        : await requestPublicArtifact(url, signal, url.origin === loopbackOrigin, builtinVoxa);
    } catch (err) {
      const detail = err instanceof Error && err.message === "3D artifact download host did not resolve to a public address"
        ? "CDN DNS returned no usable public address"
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
      exportFallbackReason?: string;
      warning?: string;
    } = {};
    if (typeof parsed.rigged === "boolean") out.rigged = parsed.rigged;
    if (typeof parsed.rigFallbackReason === "string" && parsed.rigFallbackReason.trim()) {
      out.rigFallbackReason = safeErrorMessage(parsed.rigFallbackReason, config?.apiKey, config?.diagnosticSecrets);
    }
    if (typeof parsed.animationPresetApplied === "string" && parsed.animationPresetApplied.trim()) {
      out.animationPresetApplied = parsed.animationPresetApplied;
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
    const exportFallback = checkpoint?.voxaExportFallbackReason ?? extractPersistedRigMeta(job.resultJson, config).exportFallbackReason;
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
    const artifact = await downloadModel3dArtifact(config, poll.downloadUrl, {
      maxBytes, ...(opts.signal ? { signal: opts.signal } : {}),
    });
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
  settings: Pick<Model3dResumeSettings, "mode" | "refine" | "pbr" | "targetPolycount" | "assetTier" | "rig" | "animationPreset">,
): Promise<GenerateModel3dWithJournalResult> {
  const { journal, signal } = opts;
  const processing = journal.claimRemoteProcessing(initialJob.jobId, initialJob.version, opts.ownerPid);
  let job = processing.job;
  if (!processing.claimed) {
    return job.status === "completed" ? completedModel3d(opts, job, config) : currentJobResult(job, config);
  }
  const now = opts.nowImpl ?? Date.now;
  const resolveEffectiveTargetPolycount = () =>
    resolveModel3dTargetPolycount({
      targetPolycount:
        job.checkpoint?.voxaExportPolycount ??
        settings.targetPolycount ??
        job.collectionOptions?.requestedPolycount,
      assetTier: settings.assetTier ?? job.collectionOptions?.assetTier,
      outputPath: job.collectionOptions?.outputPath,
    });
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
      let rigMeta: {
        rigged?: boolean;
        rigFallbackReason?: string;
        animationPresetApplied?: string;
      } = {};
      if (settings.rig && job.model3dResume?.rigAttemptStarted) {
        rigMeta = {
          rigged: false,
          rigFallbackReason: "An earlier cloud rigging attempt was interrupted; recovered the original GLB without resubmitting it",
        };
      } else if (settings.rig) {
        signal?.throwIfAborted();
        const claim = journal.claimModel3dRig(job.jobId, job.version, opts.ownerPid);
        job = claim.job;
        if (!claim.claimed) {
          return job.status === "completed" ? await completedModel3d(opts, job, config) : currentJobResult(job, config);
        }
        const rigResult = await rigCloudModel3dTask(config, {
          baseTaskId: providerJobId,
          ...(settings.animationPreset !== undefined ? { animationPreset: settings.animationPreset } : {}),
          ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
          ...(opts.maxPollAttempts !== undefined ? { maxPollAttempts: opts.maxPollAttempts } : {}),
          ...(opts.maxWaitMs !== undefined ? { maxWaitMs: opts.maxWaitMs } : {}),
          ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
          ...(opts.sleepImpl !== undefined ? { sleepImpl: opts.sleepImpl } : {}),
          ...(signal ? { signal } : {}),
        });
        if (rigResult.rigged && rigResult.artifact) {
          finalArtifact = rigResult.artifact;
          rigMeta = {
            rigged: true,
            ...(rigResult.animationPresetApplied ? { animationPresetApplied: rigResult.animationPresetApplied } : {}),
          };
        } else {
          rigMeta = {
            rigged: false,
            rigFallbackReason: rigResult.rigFallbackReason ?? "Cloud rigging unavailable; preserved textured base GLB",
          };
        }
      }
      const optimized = await optimizeDownloadedModel3dArtifact(finalArtifact, {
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
      const combinedWarning = [poll.warning, optimized.warning]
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
  const req = Model3dGenerationRequestSchema.parse(params.request);
  const { config, journal } = params;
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
    ...(req.rig ? { rig: true } : {}),
    ...(req.animationPreset !== undefined ? { animationPreset: req.animationPreset } : {}),
  };
  const existing = journal.getJobByOperationId?.(params.projectId, "model3d", req.idempotencyKey);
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
          submitted = await submitModel3dJob(config, submission, signal);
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
