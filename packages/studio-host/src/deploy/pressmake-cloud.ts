import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { renderSVG } from "uqr";
import {
  CLOUD_API_ROUTES,
  CLOUD_ENV_VARS,
  CLOUD_LIMITS,
  CLOUD_REMIX_LIMITS,
  CLOUD_UPLOAD_HEADERS,
  DEFAULT_PORTAL_ORIGIN,
  detectBlockedSecretFilePath,
  getHttpStatusForCloudError,
  inferAllowedCloudContentType,
  isCloudErrorPayload,
  isRetryableCloudError,
  isScannableTextPath,
  isValidReleaseId,
  isValidSha256Hex,
  normalizeCloudOriginConfig,
  scanTextForSecrets,
  validateCoverImageBytes,
  validateDesktopExchangeRequest,
  validateFeedQuery,
  validateProjectSlugParam,
  validatePublishManifest,
  validateRecordViewRequest,
  validateReleaseIdParam,
  validateReleaseMetadataInput,
  validateRemixBundleManifest,
  validateRemixFileRoutePath,
  validateSafeRelativeArtifactPath,
  validateUpdateReleaseRequest,
  type CloudApiResponse,
  type CloudAuthMeResponse,
  type CloudCoverDeclaration,
  type CloudCreatePublishSessionRequest,
  type CloudCreatePublishSessionResponse,
  type CloudDesktopExchangeResponse,
  type CloudDesktopFetchFeedRequest,
  type CloudErrorCode,
  type CloudFeedResponse,
  type CloudLogoutResponse,
  type CloudMyReleasesResponse,
  type CloudProjectResolveResponse,
  type CloudPublishedRelease,
  type CloudPublishManifest,
  type CloudPublishManifestFile,
  type CloudRecordViewResponse,
  type CloudReleaseMetadataInput,
  type CloudRemixBundleManifest,
  type CloudSecretFinding,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
  type CloudToggleLikeResponse,
  type CloudUnpublishReleaseResponse,
  type CloudUpdateReleaseRequest,
  type CloudUploadCoverReceipt,
  type CloudUploadFileReceipt,
  type CloudUploadProgressEvent,
  type CloudUploadStage,
  type CloudViewSource,
  type ValidatedCoverImage,
} from "@pressmake/cloud-contract";
import { redactSecrets, renderDeployQrSvg } from "./audit.js";

const DEFAULT_JSON_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const ABORT_CLEANUP_TIMEOUT_MS = 5_000;
const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_REMIX_MANIFEST_RESPONSE_BYTES = 256 * 1024;
const REMIX_FILE_ROUTE_RE = /^\/api\/v1\/releases\/([a-z0-9]{12,32})\/remix-bundle\/files\/(.+)$/;
const UNAVAILABLE_PROJECT_STATUSES = new Set(["taken_down", "hidden_under_review", "unpublished_by_author"]);

export class PressMakeCloudApiError extends Error {
  readonly code: CloudErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: CloudErrorCode,
    message: string,
    options?: {
      readonly status?: number;
      readonly retryable?: boolean;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly secretsToRedact?: readonly (string | undefined)[];
      readonly cause?: unknown;
    },
  ) {
    const safeMessage = redactSecrets(message, options?.secretsToRedact ?? []);
    super(safeMessage, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PressMakeCloudApiError";
    this.code = code;
    this.status = options?.status ?? getHttpStatusForCloudError(code);
    this.retryable = options?.retryable ?? isRetryableCloudError(code);
    if (options?.details !== undefined) {
      const details = JSON.stringify(options.details);
      if (redactSecrets(details, options.secretsToRedact ?? []) === details) this.details = options.details;
    }
  }
}

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower.endsWith(".localhost");
}

/**
 * Resolves and validates the PressMake Cloud portal origin.
 * Allows `http://` strictly for localhost / 127.0.0.1 / *.localhost (for local dev/tests);
 * all non-localhost origins strictly require `https://`.
 */
export function resolvePressMakeCloudPortalOrigin(opts?: {
  readonly portalOrigin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): { readonly portalOrigin: string; readonly allowLocalhostHttp: boolean } {
  const env = opts?.env ?? process.env;
  const rawCandidate =
    opts?.portalOrigin?.trim() ||
    env[CLOUD_ENV_VARS.desktopPortalOriginOverride]?.trim() ||
    env[CLOUD_ENV_VARS.portalOrigin]?.trim() ||
    DEFAULT_PORTAL_ORIGIN;

  let allowLocalhostHttp = false;
  try {
    const parsed = new URL(rawCandidate);
    allowLocalhostHttp = isLocalhostHostname(parsed.hostname);
  } catch {
    allowLocalhostHttp = false;
  }

  const normalized = normalizeCloudOriginConfig({
    portalOrigin: rawCandidate,
    allowLocalhostHttp,
  });
  return {
    portalOrigin: normalized.portalOrigin,
    allowLocalhostHttp: normalized.allowLocalhostHttp,
  };
}

export interface ValidatedCloudQrPair {
  readonly canonicalUrl: string;
  readonly qrSvg: string;
}

/**
 * Renders a QR SVG for a published play URL with standard 4-module quiet zone & high contrast.
 * Supports `https://` URLs and local loopback `http://` solely for localhost dev/E2E servers.
 */
export function renderCloudPlayQrSvg(playUrl: string): string {
  return renderValidatedCloudQrPair(playUrl).qrSvg;
}

/**
 * Canonicalizes and validates a share URL and binds it explicitly to its locally rendered SVG QR
 * so callers never mismatch `/p/<slug>` and `/g/<releaseId>` QR payloads.
 */
export function renderValidatedCloudQrPair(rawUrl: string): ValidatedCloudQrPair {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\0]/.test(trimmed)) {
    throw new Error("QR playUrl must be a valid URL without control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("QR playUrl is not a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("QR playUrl must not contain credentials");
  }
  const canonicalUrl = parsed.toString();
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocalhostHostname(parsed.hostname))) {
    // Validate https URLs with strict deploy helper when applicable, then render standard 4-module quiet zone.
    if (parsed.protocol === "https:") {
      renderDeployQrSvg(canonicalUrl);
    }
    return {
      canonicalUrl,
      qrSvg: renderSVG(canonicalUrl, {
        ecc: "M",
        border: 4,
        whiteColor: "#ffffff",
        blackColor: "#000000",
      }),
    };
  }
  throw new Error(`QR playUrl must use https:// (received ${parsed.protocol})`);
}

function resolvePortalEndpointUrl(portalOrigin: string, rawPathOrUrl: string): string {
  const base = new URL(portalOrigin);
  let resolved: URL;
  try {
    resolved = new URL(rawPathOrUrl, base);
  } catch {
    throw new PressMakeCloudApiError("INVALID_REQUEST", `Invalid cloud API endpoint: ${rawPathOrUrl}`);
  }
  if (resolved.origin !== base.origin) {
    throw new PressMakeCloudApiError(
      "FORBIDDEN",
      `Refusing cross-origin cloud API endpoint "${resolved.origin}" (expected "${base.origin}")`,
    );
  }
  return resolved.toString();
}

function combineAbortSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError" || /aborted|canceled/i.test(err.message))
  );
}

function mapHttpStatusToCloudErrorCode(status: number): CloudErrorCode {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "RELEASE_NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 410) return "STAGING_EXPIRED";
  if (status === 413) return "BUNDLE_TOO_LARGE";
  if (status === 423) return "RELEASE_HIDDEN";
  if (status === 429) return "RATE_LIMITED";
  if (status === 451) return "RELEASE_TAKEN_DOWN";
  if (status === 503) return "SERVICE_UNAVAILABLE";
  if (status >= 400 && status < 500) return "INVALID_REQUEST";
  return "INTERNAL_ERROR";
}

async function readBoundedTextSnippet(
  response: Response,
  maxBytes = MAX_ERROR_BODY_BYTES,
  rejectOversize = false,
): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (rejectOversize || total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        await reader.cancel().catch(() => {});
        if (rejectOversize) {
          throw new PressMakeCloudApiError("REMIX_BUNDLE_INVALID", "Remix manifest response exceeds its byte limit");
        }
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (!rejectOversize && total === maxBytes) await reader.cancel().catch(() => {});
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

function isUnavailableProjectResolveData(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.available === false &&
    typeof rec.slug === "string" &&
    rec.slug.length > 0 &&
    typeof rec.status === "string" &&
    UNAVAILABLE_PROJECT_STATUSES.has(rec.status) &&
    typeof rec.message === "string"
  );
}

async function parseCloudJsonResponse<T>(
  response: Response,
  secretsToRedact: readonly (string | undefined)[],
  options?: { readonly allowUnavailableProjectStatus?: boolean; readonly maxResponseBytes?: number },
): Promise<T> {
  const rawText = options?.maxResponseBytes === undefined
    ? await response.text()
    : await readBoundedTextSnippet(response, options.maxResponseBytes, true);
  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const envelope = parsed as Partial<CloudApiResponse<T>>;
    if (envelope.ok === true && "data" in envelope) {
      const allowUnavailableOkEnvelope =
        options?.allowUnavailableProjectStatus === true &&
        (response.status === 404 || response.status === 423 || response.status === 451) &&
        isUnavailableProjectResolveData(envelope.data);
      if (response.ok || allowUnavailableOkEnvelope) {
        const data = JSON.stringify(envelope.data);
        if (secretsToRedact.some((secret) => secret && data.includes(secret))) {
          throw new PressMakeCloudApiError("INTERNAL_ERROR", "PressMake Cloud returned credentials in a response field");
        }
        return envelope.data as T;
      }
    }
    if (envelope.ok === false && isCloudErrorPayload(envelope.error)) {
      throw new PressMakeCloudApiError(envelope.error.code, envelope.error.message, {
        status: response.status,
        retryable: envelope.error.retryable,
        ...(envelope.error.details ? { details: envelope.error.details } : {}),
        secretsToRedact,
      });
    }
  }

  if (!response.ok) {
    const snippet = rawText.trim().slice(0, 240);
    throw new PressMakeCloudApiError(
      mapHttpStatusToCloudErrorCode(response.status),
      snippet
        ? `PressMake Cloud HTTP ${response.status}: ${snippet}`
        : `PressMake Cloud request failed with HTTP ${response.status}`,
      { status: response.status, secretsToRedact },
    );
  }

  throw new PressMakeCloudApiError(
    "INTERNAL_ERROR",
    "PressMake Cloud returned an invalid JSON response envelope",
    { status: response.status, secretsToRedact },
  );
}

async function cloudFetchJson<T>(params: {
  readonly portalOrigin: string;
  readonly endpoint: string;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly accessToken?: string;
  readonly body?: unknown;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly extraSecretsToRedact?: readonly (string | undefined)[];
  readonly allowUnavailableProjectStatus?: boolean;
  readonly maxResponseBytes?: number;
}): Promise<T> {
  const secrets = [params.accessToken, ...(params.extraSecretsToRedact ?? [])];
  const url = resolvePortalEndpointUrl(params.portalOrigin, params.endpoint);
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (params.accessToken) {
    headers.authorization = `Bearer ${params.accessToken}`;
  }
  let serializedBody: string | undefined;
  if (params.body !== undefined) {
    headers["content-type"] = "application/json";
    serializedBody = JSON.stringify(params.body);
  }

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: params.method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      redirect: "error",
      signal: combineAbortSignals(params.signal, params.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS),
    });
  } catch (err) {
    if (isAbortError(err, params.signal)) {
      const msg = err instanceof Error ? err.message : "Request aborted";
      const abortErr = new Error(redactSecrets(msg, secrets));
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new PressMakeCloudApiError(
      "SERVICE_UNAVAILABLE",
      `Failed to reach PressMake Cloud: ${detail}`,
      { status: 503, retryable: true, secretsToRedact: secrets, cause: err },
    );
  }

  return parseCloudJsonResponse<T>(response, secrets, params);
}

async function assertNoSymlinkLeafInsideRoot(
  canonicalRoot: string,
  relPosixPath: string,
): Promise<string> {
  const segments = relPosixPath.split("/");
  let current = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    current = path.join(current, seg);
    const st = await lstat(current);
    if (st.isSymbolicLink()) {
      throw new PressMakeCloudApiError(
        "PATH_UNSAFE",
        `Symlink forbidden inside publish artifact directory: ${relPosixPath}`,
      );
    }
    const isLast = i === segments.length - 1;
    if (isLast && !st.isFile()) {
      throw new PressMakeCloudApiError(
        "PATH_UNSAFE",
        `Expected regular file in publish artifact directory: ${relPosixPath}`,
      );
    }
    if (!isLast && !st.isDirectory()) {
      throw new PressMakeCloudApiError(
        "PATH_UNSAFE",
        `Expected directory segment in publish artifact directory: ${relPosixPath}`,
      );
    }
  }
  const canonicalTarget = await realpath(current);
  const rel = path.relative(canonicalRoot, canonicalTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PressMakeCloudApiError(
      "PATH_UNSAFE",
      `Artifact file escapes publish root: ${relPosixPath}`,
    );
  }
  return canonicalTarget;
}

async function hashFileStreaming(
  absPath: string,
  signal?: AbortSignal,
): Promise<{ readonly bytes: number; readonly sha256Hex: string }> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let bytes = 0;
    const stream = createReadStream(absPath, { highWaterMark: STREAM_CHUNK_BYTES });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      stream.destroy();
      const abortErr = new Error("Hashing aborted");
      abortErr.name = "AbortError";
      finish(() => reject(abortErr));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.byteLength;
      if (bytes > CLOUD_LIMITS.maxSingleFileBytes) {
        stream.destroy();
        finish(() => reject(new PressMakeCloudApiError("FILE_TOO_LARGE", "Artifact file grew beyond the file limit")));
        return;
      }
      hash.update(buf);
    });
    stream.on("error", (err) => finish(() => reject(err)));
    stream.on("end", () => finish(() => resolve({ bytes, sha256Hex: hash.digest("hex") })));
  });
}

async function scanTextFileStreamingForSecrets(
  absPath: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<readonly CloudSecretFinding[]> {
  signal?.throwIfAborted();
  const stream = createReadStream(absPath, { highWaterMark: STREAM_CHUNK_BYTES, signal });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  const decode = (chunk?: Uint8Array) => {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new PressMakeCloudApiError("MANIFEST_INVALID", `Text artifact "${relPath}" must use UTF-8`);
    }
  };
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > CLOUD_LIMITS.maxSingleFileBytes) {
      throw new PressMakeCloudApiError("FILE_TOO_LARGE", `Text artifact "${relPath}" exceeds the file limit`);
    }
    chunks.push(decode(chunk));
  }
  chunks.push(decode());
  const text = chunks.join("");
  if (text.includes("\0")) {
    throw new PressMakeCloudApiError("MANIFEST_INVALID", `Text artifact "${relPath}" contains NUL bytes`);
  }
  return scanTextForSecrets(text, relPath);
}

function createStreamingVerifiedUploadBody(params: {
  readonly absPath: string;
  readonly relLabel: string;
  readonly expectedBytes: number;
  readonly expectedSha256Hex: string;
  readonly onChunkBytes: (deltaBytes: number) => void;
  readonly signal?: AbortSignal;
}): ReadableStream<Uint8Array> {
  const { absPath, relLabel, expectedBytes, expectedSha256Hex, onChunkBytes, signal } = params;
  let nodeStream: ReturnType<typeof createReadStream> | null = null;
  let abortListener: (() => void) | null = null;

  const cleanup = () => {
    if (abortListener && signal) {
      signal.removeEventListener("abort", abortListener);
      abortListener = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        const abortErr = new Error("Upload aborted");
        abortErr.name = "AbortError";
        controller.error(abortErr);
        return;
      }

      const hash = createHash("sha256");
      let bytesRead = 0;
      const stream = createReadStream(absPath, { highWaterMark: STREAM_CHUNK_BYTES });
      nodeStream = stream;

      abortListener = () => {
        cleanup();
        stream.destroy();
        const abortErr = new Error("Upload aborted");
        abortErr.name = "AbortError";
        try {
          controller.error(abortErr);
        } catch {
          // stream already errored/closed
        }
      };
      signal?.addEventListener("abort", abortListener, { once: true });

      stream.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        bytesRead += buf.byteLength;
        if (bytesRead > expectedBytes) {
          cleanup();
          stream.destroy();
          controller.error(
            new PressMakeCloudApiError(
              "SIZE_MISMATCH",
              `File "${relLabel}" grew beyond declared byte length (${expectedBytes}) during upload`,
            ),
          );
          return;
        }
        hash.update(buf);
        const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        controller.enqueue(u8);
        onChunkBytes(u8.byteLength);
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          stream.pause();
        }
      });

      stream.on("error", (err) => {
        cleanup();
        try {
          controller.error(err);
        } catch {
          // ignore if already errored
        }
      });

      stream.on("end", () => {
        cleanup();
        const actualDigest = hash.digest("hex");
        if (bytesRead !== expectedBytes) {
          controller.error(
            new PressMakeCloudApiError(
              "SIZE_MISMATCH",
              `File "${relLabel}" byte length changed during upload (expected ${expectedBytes}, got ${bytesRead})`,
            ),
          );
          return;
        }
        if (actualDigest !== expectedSha256Hex) {
          controller.error(
            new PressMakeCloudApiError(
              "SHA256_MISMATCH",
              `File "${relLabel}" SHA-256 digest changed during upload`,
            ),
          );
          return;
        }
        controller.close();
      });
    },
    pull() {
      nodeStream?.resume();
    },
    cancel() {
      cleanup();
      nodeStream?.destroy();
      nodeStream = null;
    },
  });
}

export interface PreparedCloudManifestScanResult {
  readonly canonicalFilesDir: string;
  readonly manifest: CloudPublishManifest;
}

export interface PrepareAndScanCloudManifestParams {
  readonly filesDir: string;
  readonly engineId: CloudSupportedEngineId;
  readonly servingProfile: CloudSupportedServingProfile;
  readonly entry?: string;
  readonly artifactDigestHex?: string;
  readonly expectedFiles?: readonly CloudPublishManifestFile[];
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: CloudUploadStage, message?: string) => void;
}

/**
 * Walks a verified static game artifact directory using streaming SHA-256 hashing and
 * streaming secret scanning, enforcing every Phase 1 manifest & secret policy rule
 * before creating a cloud staging session.
 */
export async function prepareAndScanCloudPublishManifest(
  params: PrepareAndScanCloudManifestParams,
): Promise<PreparedCloudManifestScanResult> {
  params.signal?.throwIfAborted();
  params.onStage?.("preflight", "Validating artifact directory and manifest");

  const rootStat = await lstat(params.filesDir);
  if (rootStat.isSymbolicLink()) {
    throw new PressMakeCloudApiError("PATH_UNSAFE", "Publish artifact directory cannot be a symlink");
  }
  if (!rootStat.isDirectory()) {
    throw new PressMakeCloudApiError("MANIFEST_INVALID", "Publish artifact path is not a directory");
  }
  const canonicalFilesDir = await realpath(params.filesDir);

  const expectedByPath = params.expectedFiles
    ? new Map(params.expectedFiles.map((f) => [f.path, f]))
    : null;

  const collectedFiles: CloudPublishManifestFile[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<void> {
    params.signal?.throwIfAborted();
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      params.signal?.throwIfAborted();
      const absPath = path.join(currentDir, entry.name);
      const relPosix = path.relative(canonicalFilesDir, absPath).split(path.sep).join("/");

      const secretFileCheck = detectBlockedSecretFilePath(relPosix);
      if (secretFileCheck.blocked) {
        throw new PressMakeCloudApiError("SECRET_FILE_BLOCKED", secretFileCheck.reason, {
          details: { path: relPosix },
        });
      }

      const st = await lstat(absPath);
      if (st.isSymbolicLink()) {
        throw new PressMakeCloudApiError(
          "PATH_UNSAFE",
          `Symlink forbidden inside publish directory: ${relPosix}`,
        );
      }
      if (st.isDirectory()) {
        await walk(absPath);
        continue;
      }
      if (!st.isFile()) {
        throw new PressMakeCloudApiError(
          "PATH_UNSAFE",
          `Special file forbidden inside publish directory: ${relPosix}`,
        );
      }

      const pathCheck = validateSafeRelativeArtifactPath(relPosix);
      if (!pathCheck.ok) {
        throw new PressMakeCloudApiError(pathCheck.error.code, pathCheck.error.message, {
          ...(pathCheck.error.details ? { details: pathCheck.error.details } : {}),
        });
      }

      const mimeCheck = inferAllowedCloudContentType(pathCheck.value);
      if (!mimeCheck.ok) {
        throw new PressMakeCloudApiError(mimeCheck.error.code, mimeCheck.error.message, {
          ...(mimeCheck.error.details ? { details: mimeCheck.error.details } : {}),
        });
      }

      if (st.size > CLOUD_LIMITS.maxSingleFileBytes) {
        throw new PressMakeCloudApiError(
          "FILE_TOO_LARGE",
          `File "${pathCheck.value}" (${st.size} bytes) exceeds per-file limit (${CLOUD_LIMITS.maxSingleFileBytes} bytes)`,
          { details: { path: pathCheck.value, bytes: st.size } },
        );
      }

      const hashed = await hashFileStreaming(absPath, params.signal);
      if (expectedByPath) {
        const expected = expectedByPath.get(pathCheck.value);
        if (!expected) {
          throw new PressMakeCloudApiError(
            "MANIFEST_INVALID",
            `Unexpected unsealed file found in artifact directory: ${pathCheck.value}`,
          );
        }
        if (expected.bytes !== hashed.bytes) {
          throw new PressMakeCloudApiError(
            "SIZE_MISMATCH",
            `Sealed artifact file size mismatch for ${pathCheck.value}`,
          );
        }
        if (expected.sha256Hex.toLowerCase() !== hashed.sha256Hex) {
          throw new PressMakeCloudApiError(
            "SHA256_MISMATCH",
            `Sealed artifact SHA-256 mismatch for ${pathCheck.value}`,
          );
        }
      }

      totalBytes += hashed.bytes;
      collectedFiles.push({
        path: pathCheck.value,
        bytes: hashed.bytes,
        sha256Hex: hashed.sha256Hex,
        contentType: mimeCheck.value.contentType,
      });
    }
  }

  await walk(canonicalFilesDir);
  collectedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (expectedByPath && collectedFiles.length !== expectedByPath.size) {
    throw new PressMakeCloudApiError(
      "MANIFEST_INVALID",
      `Artifact directory file count (${collectedFiles.length}) does not match sealed manifest (${expectedByPath.size})`,
    );
  }

  const computedDigest =
    params.artifactDigestHex?.trim().toLowerCase() ||
    createHash("sha256")
      .update(
        JSON.stringify({
          schemaVersion: 1,
          files: collectedFiles.map((f) => ({
            path: f.path,
            bytes: f.bytes,
            sha256Hex: f.sha256Hex,
          })),
        }),
      )
      .digest("hex");

  const manifestResult = validatePublishManifest({
    schemaVersion: 1,
    engineId: params.engineId,
    servingProfile: params.servingProfile,
    entry: params.entry ?? "index.html",
    artifactDigestHex: computedDigest,
    files: collectedFiles,
    totalBytes,
  });
  if (!manifestResult.ok) {
    throw new PressMakeCloudApiError(manifestResult.error.code, manifestResult.error.message, {
      ...(manifestResult.error.details ? { details: manifestResult.error.details } : {}),
    });
  }

  params.onStage?.("scanning_secrets", "Scanning text assets for leaked secrets");
  const allFindings: CloudSecretFinding[] = [];
  for (const file of manifestResult.value.files) {
    params.signal?.throwIfAborted();
    if (!isScannableTextPath(file.path)) continue;
    const absPath = await assertNoSymlinkLeafInsideRoot(canonicalFilesDir, file.path);
    const findings = await scanTextFileStreamingForSecrets(absPath, file.path, params.signal);
    allFindings.push(...findings);
  }

  if (allFindings.length > 0) {
    const first = allFindings[0]!;
    throw new PressMakeCloudApiError(
      "SECRET_CONTENT_BLOCKED",
      `Blocked publish because potential secret was found in "${first.path ?? "artifact"}": ${first.description} (${first.snippetRedacted})`,
      { details: { findings: allFindings } },
    );
  }

  return {
    canonicalFilesDir,
    manifest: manifestResult.value,
  };
}

export interface InspectedCoverFile {
  readonly canonicalPath: string;
  readonly declaration: CloudCoverDeclaration;
  readonly validated: ValidatedCoverImage;
}

/**
 * Validates an optional local cover image file (PNG/JPEG/WebP magic bytes + safe dimensions)
 * and computes its SHA-256 declaration before creating a publish session.
 */
export async function inspectAndValidateCoverFile(
  coverImagePath: string,
  signal?: AbortSignal,
): Promise<InspectedCoverFile> {
  signal?.throwIfAborted();
  const st = await lstat(coverImagePath);
  if (st.isSymbolicLink()) {
    throw new PressMakeCloudApiError("COVER_INVALID", "Cover image cannot be a symlink");
  }
  if (!st.isFile()) {
    throw new PressMakeCloudApiError("COVER_INVALID", "Cover image path is not a regular file");
  }
  if (st.size <= 0 || st.size > CLOUD_LIMITS.maxCoverBytes) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      `Cover image (${st.size} bytes) must be within 1..${CLOUD_LIMITS.maxCoverBytes} bytes`,
      { details: { bytes: st.size, maxBytes: CLOUD_LIMITS.maxCoverBytes } },
    );
  }
  const canonicalPath = await realpath(coverImagePath);
  const raw = await readFile(canonicalPath);
  const validated = validateCoverImageBytes(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  if (!validated.ok) {
    throw new PressMakeCloudApiError(validated.error.code, validated.error.message, {
      ...(validated.error.details ? { details: validated.error.details } : {}),
    });
  }
  const sha256Hex = createHash("sha256").update(raw).digest("hex");
  return {
    canonicalPath,
    validated: validated.value,
    declaration: {
      bytes: raw.byteLength,
      sha256Hex,
      contentType: validated.value.mimeType,
    },
  };
}

export interface PublishArtifactToPressMakeCloudParams {
  readonly portalOrigin?: string;
  readonly accessToken: string;
  readonly publishOpId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly filesDir: string;
  readonly engineId: CloudSupportedEngineId;
  readonly servingProfile: CloudSupportedServingProfile;
  readonly entry?: string;
  readonly artifactDigestHex?: string;
  readonly expectedFiles?: readonly CloudPublishManifestFile[];
  readonly metadata: CloudReleaseMetadataInput;
  readonly coverImagePath?: string;
  readonly turnstileToken?: string;
  /** Explicitly asserts that `(author, projectKey)` has no published release yet (first publish). */
  readonly expectProjectAbsent?: boolean;
  readonly onProgress?: (event: CloudUploadProgressEvent) => void;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly uploadTimeoutMs?: number;
}

export interface PublishArtifactToPressMakeCloudResult {
  readonly sessionId: string;
  readonly release: CloudPublishedRelease;
  readonly manifest: CloudPublishManifest;
  readonly coverUploaded: boolean;
  readonly warnings: readonly string[];
}

/**
 * Streams a verified static game artifact file-by-file to PressMake Cloud staging,
 * validating manifest/secrets/cover locally first, pushing live byte progress events,
 * and automatically cleaning up staging via `DELETE` on cancellation or failure.
 */
export async function publishArtifactToPressMakeCloud(
  params: PublishArtifactToPressMakeCloudParams,
): Promise<PublishArtifactToPressMakeCloudResult> {
  const secrets = [params.accessToken];
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const warnings: string[] = [];

  let totalFiles = params.expectedFiles?.length ?? 0;
  let totalBytes = params.expectedFiles?.reduce((acc, f) => acc + f.bytes, 0) ?? 0;
  let completedFiles = 0;
  let uploadedBytes = 0;

  const emitProgress = (
    stage: CloudUploadStage,
    extra?: { readonly currentFilePath?: string; readonly message?: string },
  ) => {
    params.onProgress?.({
      publishOpId: params.publishOpId,
      projectId: params.projectId,
      revision: params.revision,
      stage,
      completedFiles,
      totalFiles,
      uploadedBytes: Math.min(uploadedBytes, Math.max(totalBytes, uploadedBytes)),
      totalBytes,
      ...(extra?.currentFilePath !== undefined ? { currentFilePath: extra.currentFilePath } : {}),
      ...(extra?.message !== undefined
        ? { message: redactSecrets(extra.message, secrets) }
        : {}),
    });
  };

  let abortUrl: string | null = null;
  let committed = false;
  let commitAttempted = false;

  try {
    params.signal?.throwIfAborted();

    const metadataCheck = validateReleaseMetadataInput(params.metadata);
    if (!metadataCheck.ok) {
      throw new PressMakeCloudApiError(metadataCheck.error.code, metadataCheck.error.message, {
        secretsToRedact: secrets,
      });
    }

    const scanned = await prepareAndScanCloudPublishManifest({
      filesDir: params.filesDir,
      engineId: params.engineId,
      servingProfile: params.servingProfile,
      ...(params.entry ? { entry: params.entry } : {}),
      ...(params.artifactDigestHex ? { artifactDigestHex: params.artifactDigestHex } : {}),
      ...(params.expectedFiles ? { expectedFiles: params.expectedFiles } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      onStage: (stage, message) => emitProgress(stage, message ? { message } : undefined),
    });

    totalFiles = scanned.manifest.files.length;
    totalBytes = scanned.manifest.totalBytes;

    let inspectedCover: InspectedCoverFile | null = null;
    if (params.coverImagePath) {
      inspectedCover = await inspectAndValidateCoverFile(params.coverImagePath, params.signal);
    }

    emitProgress("creating_session", { message: "Creating cloud publish session" });
    const createBody: CloudCreatePublishSessionRequest & {
      readonly expectedProjectAbsent?: true;
    } = {
      manifest: scanned.manifest,
      metadata: metadataCheck.value,
      ...(inspectedCover ? { cover: inspectedCover.declaration } : {}),
      ...(params.expectProjectAbsent && metadataCheck.value.expectedLatestReleaseId === undefined
        ? { expectedProjectAbsent: true }
        : {}),
    };
    type CreatePublishSessionApiResponse = CloudCreatePublishSessionResponse & {
      readonly alreadyCommitted?: boolean;
      readonly release?: CloudPublishedRelease;
    };
    const session = await cloudFetchJson<CreatePublishSessionApiResponse>({
      portalOrigin,
      endpoint: CLOUD_API_ROUTES.publishSessions,
      method: "POST",
      accessToken: params.accessToken,
      body: createBody,
      fetchImpl: fetchFn,
      ...(params.signal ? { signal: params.signal } : {}),
    });

    if (session.alreadyCommitted === true && session.release) {
      if (session.release.releaseId !== session.releaseId) {
        throw new PressMakeCloudApiError(
          "CONFLICT",
          "Recovered cloud publish receipt releaseId does not match session",
          { secretsToRedact: secrets },
        );
      }
      committed = true;
      completedFiles = totalFiles;
      uploadedBytes = totalBytes;
      emitProgress("done", { message: "Release published" });
      return {
        sessionId: session.sessionId,
        release: session.release,
        manifest: scanned.manifest,
        coverUploaded: Boolean(session.release.coverUrl),
        warnings,
      };
    }

    abortUrl = resolvePortalEndpointUrl(portalOrigin, session.abortUrl);

    let coverUploaded = false;
    if (inspectedCover && session.coverUpload) {
      params.signal?.throwIfAborted();
      emitProgress("uploading_cover", { message: "Uploading validated cover image" });
      const coverUrl = resolvePortalEndpointUrl(portalOrigin, session.coverUpload.uploadUrl);
      const coverBody = createStreamingVerifiedUploadBody({
        absPath: inspectedCover.canonicalPath,
        relLabel: "cover",
        expectedBytes: inspectedCover.declaration.bytes,
        expectedSha256Hex: inspectedCover.declaration.sha256Hex,
        onChunkBytes: () => {},
        ...(params.signal ? { signal: params.signal } : {}),
      });
      const coverRes = await fetchFn(coverUrl, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          accept: "application/json",
          "content-type": inspectedCover.declaration.contentType,
          "content-length": String(inspectedCover.declaration.bytes),
          [CLOUD_UPLOAD_HEADERS.sha256]: inspectedCover.declaration.sha256Hex,
          [CLOUD_UPLOAD_HEADERS.contentLength]: String(inspectedCover.declaration.bytes),
        },
        body: coverBody,
        duplex: "half",
        redirect: "error",
        signal: combineAbortSignals(params.signal, params.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS),
      } as RequestInit);
      const coverReceipt = await parseCloudJsonResponse<CloudUploadCoverReceipt>(coverRes, secrets);
      if (coverReceipt.sha256Hex.toLowerCase() !== inspectedCover.declaration.sha256Hex) {
        throw new PressMakeCloudApiError("SHA256_MISMATCH", "Uploaded cover digest mismatch", {
          secretsToRedact: secrets,
        });
      }
      coverUploaded = true;
    }

    const localFilesByPath = new Map(scanned.manifest.files.map((f) => [f.path, f]));
    if (session.uploadFiles.length !== scanned.manifest.files.length) {
      throw new PressMakeCloudApiError(
        "MANIFEST_INVALID",
        `Cloud staging session file plan count (${session.uploadFiles.length}) does not match manifest (${scanned.manifest.files.length})`,
        { secretsToRedact: secrets },
      );
    }

    for (const planned of session.uploadFiles) {
      params.signal?.throwIfAborted();
      const localFile = localFilesByPath.get(planned.path);
      if (!localFile) {
        throw new PressMakeCloudApiError(
          "PATH_UNSAFE",
          `Cloud staging session requested unexpected file path: ${planned.path}`,
          { secretsToRedact: secrets },
        );
      }
      if (
        planned.bytes !== localFile.bytes ||
        planned.sha256Hex.toLowerCase() !== localFile.sha256Hex
      ) {
        throw new PressMakeCloudApiError(
          "MANIFEST_INVALID",
          `Cloud staging plan digest/size mismatch for ${planned.path}`,
          { secretsToRedact: secrets },
        );
      }

      const absPath = await assertNoSymlinkLeafInsideRoot(scanned.canonicalFilesDir, localFile.path);
      const uploadUrl = resolvePortalEndpointUrl(portalOrigin, planned.uploadUrl);
      const bytesBeforeFile = uploadedBytes;

      emitProgress("uploading_files", {
        currentFilePath: localFile.path,
        message: `Uploading ${localFile.path}`,
      });

      const bodyStream = createStreamingVerifiedUploadBody({
        absPath,
        relLabel: localFile.path,
        expectedBytes: localFile.bytes,
        expectedSha256Hex: localFile.sha256Hex,
        onChunkBytes: (delta) => {
          uploadedBytes += delta;
          emitProgress("uploading_files", { currentFilePath: localFile.path });
        },
        ...(params.signal ? { signal: params.signal } : {}),
      });

      let putRes: Response;
      try {
        putRes = await fetchFn(uploadUrl, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${params.accessToken}`,
            accept: "application/json",
            "content-type": localFile.contentType,
            "content-length": String(localFile.bytes),
            [CLOUD_UPLOAD_HEADERS.sha256]: localFile.sha256Hex,
            [CLOUD_UPLOAD_HEADERS.contentLength]: String(localFile.bytes),
          },
          body: bodyStream,
          duplex: "half",
          redirect: "error",
          signal: combineAbortSignals(
            params.signal,
            params.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS,
          ),
        } as RequestInit);
      } catch (err) {
        if (isAbortError(err, params.signal)) {
          const abortErr = new Error(
            redactSecrets(err instanceof Error ? err.message : "Upload canceled", secrets),
          );
          abortErr.name = "AbortError";
          throw abortErr;
        }
        throw new PressMakeCloudApiError(
          "SERVICE_UNAVAILABLE",
          `Streaming upload failed for ${localFile.path}: ${err instanceof Error ? err.message : String(err)}`,
          { status: 503, retryable: true, secretsToRedact: secrets, cause: err },
        );
      }

      const fileReceipt = await parseCloudJsonResponse<CloudUploadFileReceipt>(putRes, secrets);
      if (fileReceipt.sha256Hex.toLowerCase() !== localFile.sha256Hex) {
        throw new PressMakeCloudApiError(
          "SHA256_MISMATCH",
          `Server receipt SHA-256 mismatch for ${localFile.path}`,
          { secretsToRedact: secrets },
        );
      }

      uploadedBytes = bytesBeforeFile + localFile.bytes;
      completedFiles += 1;
      emitProgress("uploading_files", {
        currentFilePath: localFile.path,
        message: `Uploaded ${localFile.path}`,
      });
    }

    params.signal?.throwIfAborted();
    emitProgress("committing", { message: "Committing immutable cloud release" });

    const commitBody: Record<string, unknown> = {
      ...(params.turnstileToken ? { turnstileToken: params.turnstileToken } : {}),
      ...(params.expectProjectAbsent && metadataCheck.value.expectedLatestReleaseId === undefined
        ? { expectedProjectAbsent: true }
        : {}),
    };
    commitAttempted = true;
    let release: CloudPublishedRelease;
    try {
      release = await cloudFetchJson<CloudPublishedRelease>({
        portalOrigin,
        endpoint: session.commitUrl,
        method: "POST",
        accessToken: params.accessToken,
        body: commitBody,
        fetchImpl: fetchFn,
        ...(params.signal ? { signal: params.signal } : {}),
      });
    } catch (commitErr) {
      const canRecoverIdempotentCommit =
        !isAbortError(commitErr, params.signal) &&
        (!(commitErr instanceof PressMakeCloudApiError) || commitErr.retryable);
      if (!canRecoverIdempotentCommit) {
        throw commitErr;
      }
      // Recover idempotently if the server committed right before the client disconnected.
      release = await cloudFetchJson<CloudPublishedRelease>({
        portalOrigin,
        endpoint: session.commitUrl,
        method: "POST",
        accessToken: params.accessToken,
        body: commitBody,
        fetchImpl: fetchFn,
        ...(params.signal ? { signal: params.signal } : {}),
      });
    }
    committed = true;

    emitProgress("done", { message: "Release published" });

    return {
      sessionId: session.sessionId,
      release,
      manifest: scanned.manifest,
      coverUploaded,
      warnings,
    };
  } catch (err) {
    const aborted = isAbortError(err, params.signal);
    const keepSessionForIdempotentRetry =
      commitAttempted &&
      !aborted &&
      (!(err instanceof PressMakeCloudApiError) || err.retryable);
    if (abortUrl && !committed && !keepSessionForIdempotentRetry) {
      await fetchFn(abortUrl, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(ABORT_CLEANUP_TIMEOUT_MS),
      }).catch(() => {});
    }

    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    emitProgress(aborted ? "canceled" : "error", {
      message: aborted ? "Publish canceled" : safeMsg,
    });

    if (err instanceof PressMakeCloudApiError) {
      throw err;
    }
    if (aborted) {
      const abortErr = new Error(safeMsg || "Publish canceled");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    throw new PressMakeCloudApiError("INTERNAL_ERROR", safeMsg, {
      secretsToRedact: secrets,
      cause: err,
    });
  }
}

export interface CloudClientRequestOptions {
  readonly portalOrigin?: string;
  readonly accessToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export async function verifySession(
  opts: CloudClientRequestOptions,
): Promise<CloudAuthMeResponse> {
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(opts.portalOrigin ? { portalOrigin: opts.portalOrigin } : {}),
  });
  return cloudFetchJson<CloudAuthMeResponse>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.authMe,
    method: "GET",
    accessToken: opts.accessToken,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

export async function exchangeDesktopAuthCode(params: {
  readonly portalOrigin?: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<CloudDesktopExchangeResponse> {
  const validated = validateDesktopExchangeRequest({
    code: params.code,
    codeVerifier: params.codeVerifier,
  });
  if (!validated.ok) {
    throw new PressMakeCloudApiError(validated.error.code, validated.error.message, {
      secretsToRedact: [params.code, params.codeVerifier],
    });
  }
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  const response = await cloudFetchJson<CloudDesktopExchangeResponse>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.authDesktopExchange,
    method: "POST",
    body: validated.value,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    extraSecretsToRedact: [params.code, params.codeVerifier],
  });
  const { accessToken, tokenType, expiresAt, user, quotas } = response ?? {};
  const publicData = JSON.stringify({ expiresAt, user, quotas });
  if (typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]{16,512}={0,2}$/.test(accessToken) ||
      tokenType !== "Bearer" || !Number.isFinite(Date.parse(expiresAt)) ||
      !user || typeof user.id !== "string" || !quotas || typeof quotas !== "object" ||
      publicData.includes(accessToken)) {
    throw new PressMakeCloudApiError("INTERNAL_ERROR", "PressMake Cloud returned an invalid desktop session");
  }
  return { accessToken, tokenType, expiresAt, user, quotas };
}

export async function logoutCloudSession(
  opts: CloudClientRequestOptions,
): Promise<CloudLogoutResponse> {
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(opts.portalOrigin ? { portalOrigin: opts.portalOrigin } : {}),
  });
  return cloudFetchJson<CloudLogoutResponse>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.authLogout,
    method: "POST",
    accessToken: opts.accessToken,
    body: {},
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

export interface ListMyCloudReleasesParams extends CloudClientRequestOptions {
  readonly cursor?: string;
  readonly limit?: number;
  readonly projectKey?: string;
}

export async function listMyReleases(
  params: ListMyCloudReleasesParams,
): Promise<CloudMyReleasesResponse> {
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  const url = new URL(CLOUD_API_ROUTES.myReleases, portalOrigin);
  if (params.cursor) url.searchParams.set("cursor", params.cursor);
  if (params.limit !== undefined) url.searchParams.set("limit", String(params.limit));
  if (params.projectKey) url.searchParams.set("projectKey", params.projectKey);
  return cloudFetchJson<CloudMyReleasesResponse>({
    portalOrigin,
    endpoint: `${url.pathname}${url.search}`,
    method: "GET",
    accessToken: params.accessToken,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export interface UpdateCloudReleaseParams extends CloudClientRequestOptions {
  readonly releaseId: string;
  readonly patch: CloudUpdateReleaseRequest;
}

export async function updateRelease(
  params: UpdateCloudReleaseParams,
): Promise<CloudPublishedRelease> {
  if (!isValidReleaseId(params.releaseId)) {
    throw new PressMakeCloudApiError(
      "INVALID_REQUEST",
      `Invalid releaseId "${params.releaseId}"`,
      { secretsToRedact: [params.accessToken] },
    );
  }
  const validated = validateUpdateReleaseRequest(params.patch);
  if (!validated.ok) {
    throw new PressMakeCloudApiError(validated.error.code, validated.error.message, {
      secretsToRedact: [params.accessToken],
    });
  }
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  return cloudFetchJson<CloudPublishedRelease>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.releaseDetail(params.releaseId),
    method: "PATCH",
    accessToken: params.accessToken,
    body: validated.value,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export interface UnpublishCloudReleaseParams extends CloudClientRequestOptions {
  readonly releaseId: string;
}

export async function unpublishRelease(
  params: UnpublishCloudReleaseParams,
): Promise<CloudUnpublishReleaseResponse> {
  if (!isValidReleaseId(params.releaseId)) {
    throw new PressMakeCloudApiError(
      "INVALID_REQUEST",
      `Invalid releaseId "${params.releaseId}"`,
      { secretsToRedact: [params.accessToken] },
    );
  }
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  return cloudFetchJson<CloudUnpublishReleaseResponse>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.releaseDetail(params.releaseId),
    method: "DELETE",
    accessToken: params.accessToken,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export interface FetchCloudCommunityFeedParams {
  readonly portalOrigin?: string;
  readonly accessToken?: string;
  readonly query?: CloudDesktopFetchFeedRequest;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export async function fetchCloudCommunityFeed(
  params: FetchCloudCommunityFeedParams = {},
): Promise<CloudFeedResponse> {
  const accessToken = params.accessToken?.trim() || undefined;
  const query = params.query;
  const validated = validateFeedQuery({
    ...(query?.cursor !== undefined ? { cursor: query.cursor } : {}),
    ...(query?.limit !== undefined ? { limit: query.limit } : {}),
    ...(query?.engineId !== undefined ? { engine: query.engineId } : {}),
    ...(query?.tag !== undefined ? { tag: query.tag } : {}),
    ...(query?.q !== undefined ? { q: query.q } : {}),
    ...(query?.sort !== undefined ? { sort: query.sort } : {}),
    ...(query?.range !== undefined ? { range: query.range } : {}),
    ...(query?.mine !== undefined ? { mine: query.mine } : {}),
  });
  if (!validated.ok) {
    throw new PressMakeCloudApiError(validated.error.code, validated.error.message, {
      secretsToRedact: [accessToken],
    });
  }

  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  const url = new URL(CLOUD_API_ROUTES.feed, portalOrigin);
  if (query?.sort !== undefined) url.searchParams.set("sort", validated.value.sort);
  if (query?.range !== undefined && validated.value.range) {
    url.searchParams.set("range", validated.value.range);
  }
  if (validated.value.mine) url.searchParams.set("mine", "1");
  if (validated.value.engineId) url.searchParams.set("engine", validated.value.engineId);
  if (validated.value.tag) url.searchParams.set("tag", validated.value.tag);
  if (validated.value.q) url.searchParams.set("q", validated.value.q);
  if (validated.value.cursor) url.searchParams.set("cursor", validated.value.cursor);
  if (query?.limit !== undefined) url.searchParams.set("limit", String(validated.value.limit));

  return cloudFetchJson<CloudFeedResponse>({
    portalOrigin,
    endpoint: `${url.pathname}${url.search}`,
    method: "GET",
    ...(accessToken ? { accessToken } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export interface ToggleCloudReleaseLikeParams extends CloudClientRequestOptions {
  readonly releaseId: string;
  readonly liked: boolean;
}

export async function toggleCloudReleaseLike(
  params: ToggleCloudReleaseLikeParams,
): Promise<CloudToggleLikeResponse> {
  const accessToken = params.accessToken?.trim();
  if (!accessToken) {
    throw new PressMakeCloudApiError(
      "UNAUTHORIZED",
      "Authentication required to like or unlike a release",
      { status: 401 },
    );
  }
  const idCheck = validateReleaseIdParam(params.releaseId);
  if (!idCheck.ok) {
    throw new PressMakeCloudApiError(idCheck.error.code, idCheck.error.message, {
      secretsToRedact: [accessToken],
    });
  }
  if (typeof params.liked !== "boolean") {
    throw new PressMakeCloudApiError("INVALID_REQUEST", "liked must be a boolean", {
      secretsToRedact: [accessToken],
    });
  }
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  return cloudFetchJson<CloudToggleLikeResponse>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.releaseLike(idCheck.value),
    method: params.liked ? "POST" : "DELETE",
    accessToken,
    ...(params.liked ? { body: {} } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export interface RecordCloudReleaseViewParams {
  readonly portalOrigin?: string;
  readonly accessToken?: string;
  readonly releaseId: string;
  readonly source?: CloudViewSource;
  readonly sessionNonce?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export async function recordCloudReleaseView(
  params: RecordCloudReleaseViewParams,
): Promise<CloudRecordViewResponse> {
  const accessToken = params.accessToken?.trim() || undefined;
  const idCheck = validateReleaseIdParam(params.releaseId);
  if (!idCheck.ok) {
    throw new PressMakeCloudApiError(idCheck.error.code, idCheck.error.message, {
      secretsToRedact: [accessToken],
    });
  }
  const bodyCheck = validateRecordViewRequest({
    ...(params.source !== undefined ? { source: params.source } : {}),
    ...(params.sessionNonce !== undefined ? { sessionNonce: params.sessionNonce } : {}),
  });
  if (!bodyCheck.ok) {
    throw new PressMakeCloudApiError(bodyCheck.error.code, bodyCheck.error.message, {
      secretsToRedact: [accessToken],
    });
  }
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  return cloudFetchJson<CloudRecordViewResponse>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.releaseView(idCheck.value),
    method: "POST",
    ...(accessToken ? { accessToken } : {}),
    body: bodyCheck.value,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export interface ResolveCloudProjectParams {
  readonly portalOrigin?: string;
  readonly slug: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

/**
 * Resolves a stable `/p/:slug` project pointer via `GET /api/v1/projects/:slug`.
 * Preserves fail-closed unavailable states (451 taken down, 423 hidden, 404 unpublished/not found).
 */
export async function resolveCloudProject(
  params: ResolveCloudProjectParams,
): Promise<CloudProjectResolveResponse> {
  const accessToken = params.accessToken?.trim() || undefined;
  const slugCheck = validateProjectSlugParam(params.slug);
  if (!slugCheck.ok) {
    throw new PressMakeCloudApiError(slugCheck.error.code, slugCheck.error.message, {
      secretsToRedact: [accessToken],
    });
  }
  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  try {
    return await cloudFetchJson<CloudProjectResolveResponse>({
      portalOrigin,
      endpoint: CLOUD_API_ROUTES.projectDetail(slugCheck.value),
      method: "GET",
      ...(accessToken ? { accessToken } : {}),
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      allowUnavailableProjectStatus: true,
    });
  } catch (err) {
    if (err instanceof PressMakeCloudApiError) {
      if (err.code === "RELEASE_TAKEN_DOWN") {
        return {
          available: false,
          slug: slugCheck.value,
          status: "taken_down",
          message: err.message,
        };
      }
      if (err.code === "RELEASE_HIDDEN") {
        return {
          available: false,
          slug: slugCheck.value,
          status: "hidden_under_review",
          message: err.message,
        };
      }
      if (err.code === "RELEASE_NOT_FOUND") {
        return {
          available: false,
          slug: slugCheck.value,
          status: "unpublished_by_author",
          message: err.message,
        };
      }
    }
    throw err;
  }
}

export interface FetchCloudRemixBundleParams {
  readonly portalOrigin?: string;
  readonly releaseId: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

/**
 * Fetches an opt-in Remix bundle manifest and strictly validates every path, extension,
 * size bound, SHA-256 format, and same-origin download URL via `validateRemixBundleManifest`.
 */
export async function fetchCloudRemixBundle(
  params: FetchCloudRemixBundleParams,
): Promise<CloudRemixBundleManifest> {
  const accessToken = params.accessToken?.trim() || undefined;
  const idCheck = validateReleaseIdParam(params.releaseId);
  if (!idCheck.ok) {
    throw new PressMakeCloudApiError(idCheck.error.code, idCheck.error.message, {
      secretsToRedact: [accessToken],
    });
  }
  const { portalOrigin, allowLocalhostHttp } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  const rawManifest = await cloudFetchJson<unknown>({
    portalOrigin,
    endpoint: CLOUD_API_ROUTES.releaseRemixBundle(idCheck.value),
    method: "GET",
    maxResponseBytes: MAX_REMIX_MANIFEST_RESPONSE_BYTES,
    ...(accessToken ? { accessToken } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });

  const validated = validateRemixBundleManifest(rawManifest, {
    originConfig: { portalOrigin, allowLocalhostHttp },
  });
  if (!validated.ok) {
    throw new PressMakeCloudApiError("REMIX_BUNDLE_INVALID", validated.error.message, {
      details: {
        validationCode: validated.error.code,
        ...(validated.error.details ?? {}),
      },
      secretsToRedact: [accessToken],
    });
  }
  if (validated.value.sourceReleaseId !== idCheck.value) {
    throw new PressMakeCloudApiError(
      "REMIX_BUNDLE_INVALID",
      `Remix bundle sourceReleaseId "${validated.value.sourceReleaseId}" does not match requested release "${idCheck.value}"`,
      { secretsToRedact: [accessToken] },
    );
  }
  return validated.value;
}

export interface DownloadAndVerifyRemixFileParams {
  readonly portalOrigin?: string;
  readonly downloadUrl: string;
  readonly expectedBytes: number;
  readonly expectedSha256Hex: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onChunkBytes?: (deltaBytes: number) => void;
}

export interface DownloadedRemixFile {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly contentType: string | null;
}

function validateRemixFileDownloadEndpoint(
  portalOrigin: string,
  rawDownloadUrl: string,
  secrets: readonly (string | undefined)[],
): string {
  if (!rawDownloadUrl || /[\r\n\t\0]/.test(rawDownloadUrl)) {
    throw new PressMakeCloudApiError(
      "FORBIDDEN",
      "Remix downloadUrl contains forbidden control characters or is empty",
      { secretsToRedact: secrets },
    );
  }
  const resolvedStr = resolvePortalEndpointUrl(portalOrigin, rawDownloadUrl);
  const parsed = new URL(resolvedStr);
  if (rawDownloadUrl !== parsed.pathname && rawDownloadUrl !== `${parsed.origin}${parsed.pathname}`) {
    throw new PressMakeCloudApiError(
      "FORBIDDEN",
      "Remix downloadUrl must match the canonical route without credentials, queries, or fragments",
      { secretsToRedact: secrets },
    );
  }
  const match = REMIX_FILE_ROUTE_RE.exec(parsed.pathname);
  if (!match) {
    throw new PressMakeCloudApiError(
      "FORBIDDEN",
      `Refusing non-remix download endpoint "${parsed.pathname}"`,
      { secretsToRedact: secrets },
    );
  }
  const releaseId = match[1]!;
  const rawRelPath = match[2]!;
  if (!isValidReleaseId(releaseId)) {
    throw new PressMakeCloudApiError("FORBIDDEN", `Invalid releaseId in Remix downloadUrl`, {
      secretsToRedact: secrets,
    });
  }
  const relCheck = validateRemixFileRoutePath(rawRelPath);
  if (!relCheck.ok) {
    throw new PressMakeCloudApiError(
      "FORBIDDEN",
      `Unsafe or disallowed Remix file path in downloadUrl: ${relCheck.error.message}`,
      { secretsToRedact: secrets },
    );
  }
  return parsed.toString();
}

/**
 * Downloads a single whitelisted Remix file over a strict same-origin Remix API route
 * (blocking cross-origin SSRF, redirects, and arbitrary portal routes), enforcing an exact
 * streaming byte ceiling and incremental SHA-256 verification.
 */
export async function downloadAndVerifyRemixFile(
  params: DownloadAndVerifyRemixFileParams,
): Promise<DownloadedRemixFile> {
  const accessToken = params.accessToken?.trim() || undefined;
  const secrets = [accessToken];

  if (
    typeof params.expectedBytes !== "number" ||
    !Number.isSafeInteger(params.expectedBytes) ||
    params.expectedBytes < 0
  ) {
    throw new PressMakeCloudApiError("INVALID_REQUEST", "expectedBytes must be a non-negative safe integer", {
      secretsToRedact: secrets,
    });
  }
  if (params.expectedBytes > CLOUD_REMIX_LIMITS.maxSingleFileBytes) {
    throw new PressMakeCloudApiError(
      "FILE_TOO_LARGE",
      `Remix file exceeds maximum single-file limit (${CLOUD_REMIX_LIMITS.maxSingleFileBytes} bytes)`,
      { secretsToRedact: secrets },
    );
  }
  const normalizedExpectedSha = params.expectedSha256Hex.trim().toLowerCase();
  if (!isValidSha256Hex(normalizedExpectedSha)) {
    throw new PressMakeCloudApiError(
      "INVALID_REQUEST",
      "expectedSha256Hex must be a 64-character lowercase SHA-256 hex digest",
      { secretsToRedact: secrets },
    );
  }

  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
  });
  const url = validateRemixFileDownloadEndpoint(portalOrigin, params.downloadUrl, secrets);
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  params.signal?.throwIfAborted();

  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.authorization = `Bearer ${accessToken}`;
  }

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: combineAbortSignals(params.signal, params.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    if (isAbortError(err, params.signal)) {
      const msg = err instanceof Error ? err.message : "Remix download aborted";
      const abortErr = new Error(redactSecrets(msg, secrets));
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new PressMakeCloudApiError(
      "SERVICE_UNAVAILABLE",
      `Failed to download Remix file from PressMake Cloud: ${detail}`,
      { status: 503, retryable: true, secretsToRedact: secrets, cause: err },
    );
  }

  if (!response.ok) {
    const rawText = await readBoundedTextSnippet(response);
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const envelope = parsed as Partial<CloudApiResponse<unknown>>;
      if (envelope.ok === false && isCloudErrorPayload(envelope.error)) {
        throw new PressMakeCloudApiError(envelope.error.code, envelope.error.message, {
          status: response.status,
          retryable: envelope.error.retryable,
          ...(envelope.error.details ? { details: envelope.error.details } : {}),
          secretsToRedact: secrets,
        });
      }
    }
    const snippet = rawText.trim().slice(0, 240);
    throw new PressMakeCloudApiError(
      mapHttpStatusToCloudErrorCode(response.status),
      snippet
        ? `PressMake Cloud Remix download HTTP ${response.status}: ${snippet}`
        : `PressMake Cloud Remix download failed with HTTP ${response.status}`,
      { status: response.status, secretsToRedact: secrets },
    );
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (
      !Number.isSafeInteger(declaredLength) ||
      declaredLength > CLOUD_REMIX_LIMITS.maxSingleFileBytes ||
      declaredLength !== params.expectedBytes
    ) {
      await response.body?.cancel().catch(() => {});
      throw new PressMakeCloudApiError(
        "SIZE_MISMATCH",
        `Remix file Content-Length (${declaredLength}) does not match expected byte length (${params.expectedBytes})`,
        { secretsToRedact: secrets },
      );
    }
  }

  const headerSha = response.headers.get(CLOUD_UPLOAD_HEADERS.sha256)?.trim().toLowerCase();
  if (headerSha && headerSha !== normalizedExpectedSha) {
    await response.body?.cancel().catch(() => {});
    throw new PressMakeCloudApiError(
      "SHA256_MISMATCH",
      "Remix file x-pm-sha256 response header does not match manifest digest",
      { secretsToRedact: secrets },
    );
  }

  const hash = createHash("sha256");
  const buffer = new Uint8Array(params.expectedBytes);
  let totalRead = 0;

  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        params.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (totalRead + value.byteLength > params.expectedBytes) {
          await reader.cancel().catch(() => {});
          throw new PressMakeCloudApiError(
            "SIZE_MISMATCH",
            `Remix file stream exceeded expected byte length (${params.expectedBytes})`,
            { secretsToRedact: secrets },
          );
        }
        buffer.set(value, totalRead);
        totalRead += value.byteLength;
        hash.update(value);
        params.onChunkBytes?.(value.byteLength);
      }
    } catch (err) {
      if (isAbortError(err, params.signal)) {
        await reader.cancel().catch(() => {});
        const msg = err instanceof Error ? err.message : "Remix download aborted";
        const abortErr = new Error(redactSecrets(msg, secrets));
        abortErr.name = "AbortError";
        throw abortErr;
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  if (totalRead !== params.expectedBytes) {
    throw new PressMakeCloudApiError(
      "SIZE_MISMATCH",
      `Remix file byte length mismatch (expected ${params.expectedBytes}, received ${totalRead})`,
      { secretsToRedact: secrets },
    );
  }

  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== normalizedExpectedSha) {
    throw new PressMakeCloudApiError(
      "SHA256_MISMATCH",
      "Downloaded Remix file SHA-256 digest does not match manifest",
      { secretsToRedact: secrets },
    );
  }

  return {
    bytes: buffer,
    byteLength: totalRead,
    sha256Hex: actualSha256,
    contentType: response.headers.get("content-type"),
  };
}

export class PressMakeCloudClient {
  readonly portalOrigin: string;
  private readonly accessToken: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: {
    readonly portalOrigin?: string;
    readonly accessToken: string;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.portalOrigin = resolvePressMakeCloudPortalOrigin({
      ...(opts.portalOrigin ? { portalOrigin: opts.portalOrigin } : {}),
    }).portalOrigin;
    this.accessToken = opts.accessToken;
    if (opts.fetchImpl) {
      this.fetchImpl = opts.fetchImpl;
    }
  }

  verifySession(signal?: AbortSignal): Promise<CloudAuthMeResponse> {
    return verifySession({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  listMyReleases(
    opts?: { readonly cursor?: string; readonly limit?: number; readonly projectKey?: string; readonly signal?: AbortSignal },
  ): Promise<CloudMyReleasesResponse> {
    return listMyReleases({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      ...(opts?.cursor ? { cursor: opts.cursor } : {}),
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts?.projectKey ? { projectKey: opts.projectKey } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  updateRelease(
    releaseId: string,
    patch: CloudUpdateReleaseRequest,
    signal?: AbortSignal,
  ): Promise<CloudPublishedRelease> {
    return updateRelease({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      releaseId,
      patch,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  unpublishRelease(
    releaseId: string,
    signal?: AbortSignal,
  ): Promise<CloudUnpublishReleaseResponse> {
    return unpublishRelease({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      releaseId,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  logout(signal?: AbortSignal): Promise<CloudLogoutResponse> {
    return logoutCloudSession({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  fetchCloudCommunityFeed(
    query?: CloudDesktopFetchFeedRequest,
    signal?: AbortSignal,
  ): Promise<CloudFeedResponse> {
    return fetchCloudCommunityFeed({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      ...(query ? { query } : {}),
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  toggleCloudReleaseLike(
    releaseId: string,
    liked: boolean,
    signal?: AbortSignal,
  ): Promise<CloudToggleLikeResponse> {
    return toggleCloudReleaseLike({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      releaseId,
      liked,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  recordCloudReleaseView(
    releaseId: string,
    opts?: {
      readonly source?: CloudViewSource;
      readonly sessionNonce?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<CloudRecordViewResponse> {
    return recordCloudReleaseView({
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      releaseId,
      ...(opts?.source !== undefined ? { source: opts.source } : {}),
      ...(opts?.sessionNonce !== undefined ? { sessionNonce: opts.sessionNonce } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  resolveProject(
    slug: string,
    signal?: AbortSignal,
  ): Promise<CloudProjectResolveResponse> {
    return resolveCloudProject({
      portalOrigin: this.portalOrigin,
      slug,
      accessToken: this.accessToken,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  fetchRemixBundle(
    releaseId: string,
    signal?: AbortSignal,
  ): Promise<CloudRemixBundleManifest> {
    return fetchCloudRemixBundle({
      portalOrigin: this.portalOrigin,
      releaseId,
      accessToken: this.accessToken,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  downloadAndVerifyRemixFile(
    params: Omit<DownloadAndVerifyRemixFileParams, "portalOrigin" | "accessToken" | "fetchImpl">,
  ): Promise<DownloadedRemixFile> {
    return downloadAndVerifyRemixFile({
      ...params,
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  publishArtifact(
    params: Omit<PublishArtifactToPressMakeCloudParams, "portalOrigin" | "accessToken" | "fetchImpl">,
  ): Promise<PublishArtifactToPressMakeCloudResult> {
    return publishArtifactToPressMakeCloud({
      ...params,
      portalOrigin: this.portalOrigin,
      accessToken: this.accessToken,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }
}
