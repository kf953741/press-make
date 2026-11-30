import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import {
  assertStrictHttpsUrl,
  auditPublishDirectory,
  buildReleaseMarker,
  cacheControlForPath,
  redactSecrets,
  verifyUploadedDeployment,
} from "./audit.js";
import {
  PUBLISH_RELEASE_MARKER_PATH,
  type DeployProviderAdapter,
  type DeployReceipt,
  type DeployTargetInput,
} from "./types.js";

export const S3_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface S3R2DeployConfig {
  /** Strict HTTPS S3/R2 API endpoint (e.g. `https://<acct>.r2.cloudflarestorage.com`). */
  endpoint: string;
  /** Strictly validated S3/R2 bucket name (`/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/`). */
  bucket: string;
  /** AWS region (`auto` for Cloudflare R2, or e.g. `us-east-1`). */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Optional object key prefix inside the bucket (no leading/trailing slashes). */
  keyPrefix?: string;
  /** Public strict HTTPS URL where uploaded files are served. */
  publicBaseUrl: string;
  /** Use path-style `endpoint/bucket/key` (default `true`, compatible with Cloudflare R2 & S3). */
  forcePathStyle?: boolean;
  verifyMaxAttempts?: number;
  verifyRetryDelayMs?: number;
}

export interface AwsSigV4SignParams {
  method: string;
  url: URL;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  headers?: Record<string, string>;
  body: Uint8Array;
  now?: Date;
}

export interface AwsSigV4SignedRequest {
  url: string;
  headers: Record<string, string>;
  authorization: string;
  amzDate: string;
  payloadHash: string;
  signedHeaders: string;
  canonicalRequest: string;
}

function sha256HexBytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Uint8Array | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeCanonicalPath(pathname: string): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return normalized
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/**
 * Pure-Node AWS Signature Version 4 (`AWS4-HMAC-SHA256`) request signer using `node:crypto`.
 * Zero external AWS SDK dependencies.
 */
export function signAwsSigV4Request(params: AwsSigV4SignParams): AwsSigV4SignedRequest {
  const service = params.service ?? "s3";
  const method = params.method.toUpperCase();
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const payloadHash = sha256HexBytes(params.body);

  const canonicalHeadersMap = new Map<string, string>();
  canonicalHeadersMap.set("host", params.url.host);
  canonicalHeadersMap.set("x-amz-content-sha256", payloadHash);
  canonicalHeadersMap.set("x-amz-date", amzDate);
  if (params.sessionToken) {
    canonicalHeadersMap.set("x-amz-security-token", params.sessionToken.trim());
  }
  if (params.headers) {
    for (const [k, v] of Object.entries(params.headers)) {
      const lower = k.trim().toLowerCase();
      if (!lower || lower === "authorization") continue;
      canonicalHeadersMap.set(lower, v.trim().replace(/\s+/g, " "));
    }
  }

  const sortedHeaderKeys = [...canonicalHeadersMap.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${canonicalHeadersMap.get(k)!}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const queryPairs: Array<[string, string]> = [];
  for (const [k, v] of params.url.searchParams.entries()) {
    queryPairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  queryPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalUri = encodeCanonicalPath(params.url.pathname);
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256HexBytes(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of canonicalHeadersMap.entries()) {
    if (k === "host") continue;
    outHeaders[k] = v;
  }
  outHeaders.authorization = authorization;

  return {
    url: params.url.toString(),
    headers: outHeaders,
    authorization,
    amzDate,
    payloadHash,
    signedHeaders,
    canonicalRequest,
  };
}

function normalizeKeyPrefix(prefix: string | undefined): string {
  if (!prefix) return "";
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (trimmed.includes("..") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error(`Invalid S3/R2 keyPrefix: ${prefix}`);
  }
  return assertSafeRelativePosixPath(trimmed);
}

function buildObjectUrl(config: S3R2DeployConfig, objectKey: string): URL {
  const endpointUrl = assertStrictHttpsUrl(config.endpoint, "S3/R2 endpoint");
  const forcePathStyle = config.forcePathStyle ?? true;
  const encodedKey = objectKey
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");

  const basePath = endpointUrl.pathname.replace(/\/+$/, "");
  if (forcePathStyle) {
    endpointUrl.pathname = `${basePath}/${encodeRfc3986(config.bucket)}/${encodedKey}`;
  } else {
    endpointUrl.hostname = `${config.bucket}.${endpointUrl.hostname}`;
    endpointUrl.pathname = `${basePath}/${encodedKey}`;
  }
  endpointUrl.search = "";
  endpointUrl.hash = "";
  return endpointUrl;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export class S3R2DeployAdapter implements DeployProviderAdapter<S3R2DeployConfig> {
  readonly id = "s3-r2" as const;
  readonly label = "S3 / Cloudflare R2 (SigV4)";

  validateConfig(config: S3R2DeployConfig): void {
    assertStrictHttpsUrl(config.endpoint, "S3/R2 endpoint");
    assertStrictHttpsUrl(config.publicBaseUrl, "S3/R2 publicBaseUrl");
    if (!S3_BUCKET_RE.test(config.bucket)) {
      throw new Error(
        "S3/R2 bucket must match /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/ (3-63 lowercase letters, digits, or hyphens)",
      );
    }
    if (!REGION_RE.test(config.region)) {
      throw new Error("S3/R2 region must contain only lowercase letters, digits, and hyphens");
    }
    if (!config.accessKeyId || !config.accessKeyId.trim() || /[\r\n]/.test(config.accessKeyId)) {
      throw new Error("S3/R2 accessKeyId is required and must not contain newlines");
    }
    if (
      !config.secretAccessKey ||
      !config.secretAccessKey.trim() ||
      /[\r\n]/.test(config.secretAccessKey)
    ) {
      throw new Error("S3/R2 secretAccessKey is required and must not contain newlines");
    }
    if (config.sessionToken !== undefined && /[\r\n]/.test(config.sessionToken)) {
      throw new Error("S3/R2 sessionToken must not contain newlines");
    }
    normalizeKeyPrefix(config.keyPrefix);
  }

  async deploy(input: DeployTargetInput, config: S3R2DeployConfig): Promise<DeployReceipt> {
    this.validateConfig(config);
    input.signal?.throwIfAborted();

    const fetchFn = input.fetchImpl ?? globalThis.fetch;
    const entry = assertSafeRelativePosixPath(input.entry ?? "index.html");
    const prefix = normalizeKeyPrefix(config.keyPrefix);
    const secrets = [config.accessKeyId, config.secretAccessKey, config.sessionToken];

    const audit = await auditPublishDirectory(input.artifactDir, {
      entry,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    const artifactDigestHex = input.artifactDigestHex ?? audit.contentFingerprint;
    const releaseMarker = buildReleaseMarker({
      provider: this.id,
      artifactDigestHex,
      ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
      contentFingerprint: audit.contentFingerprint,
      entry,
      fileCount: audit.fileCount,
      totalBytes: audit.totalBytes,
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
    });
    const markerBytes = Buffer.from(`${JSON.stringify(releaseMarker, null, 2)}\n`, "utf8");

    const uploadQueue: Array<{ relPath: string; data: Buffer; contentType: string; cacheControl: string }> = [];
    const htmlQueue: Array<{ relPath: string; data: Buffer; contentType: string; cacheControl: string }> = [];

    for (const file of audit.files) {
      input.signal?.throwIfAborted();
      const data = await readFile(path.join(input.artifactDir, file.path));
      const item = {
        relPath: file.path,
        data,
        contentType: file.contentType,
        cacheControl: cacheControlForPath(file.path),
      };
      if (file.path === entry || file.path.toLowerCase().endsWith(".html")) {
        htmlQueue.push(item);
      } else {
        uploadQueue.push(item);
      }
    }

    // Upload immutable/static assets first, HTML entrypoints second, release marker last.
    const orderedUploads = [
      ...uploadQueue,
      ...htmlQueue,
      {
        relPath: PUBLISH_RELEASE_MARKER_PATH,
        data: markerBytes,
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-cache, max-age=0",
      },
    ];

    try {
      for (const item of orderedUploads) {
        input.signal?.throwIfAborted();
        const objectKey = prefix ? `${prefix}/${item.relPath}` : item.relPath;
        const objectUrl = buildObjectUrl(config, objectKey);
        const signed = signAwsSigV4Request({
          method: "PUT",
          url: objectUrl,
          region: config.region,
          service: "s3",
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
          ...(config.sessionToken !== undefined ? { sessionToken: config.sessionToken } : {}),
          headers: {
            "content-type": item.contentType,
            "cache-control": item.cacheControl,
          },
          body: item.data,
        });

        const res = await fetchFn(signed.url, {
          method: "PUT",
          headers: signed.headers,
          body: new Uint8Array(item.data),
          redirect: "manual",
          signal: combineSignal(input.signal, DEFAULT_TIMEOUT_MS),
        });
        if (res.status >= 300 && res.status < 400) {
          throw new Error(
            `S3/R2 upload rejected redirect (${res.status}) while uploading ${item.relPath}`,
          );
        }
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(
            `S3/R2 upload failed for ${item.relPath} (HTTP ${res.status}): ${errText.slice(0, 240)}`,
          );
        }
      }

      const liveUrl = assertStrictHttpsUrl(config.publicBaseUrl, "S3/R2 publicBaseUrl").toString();
      const live = await verifyUploadedDeployment(input, audit, releaseMarker, liveUrl, {
        ...(config.verifyMaxAttempts !== undefined ? { maxAttempts: config.verifyMaxAttempts } : {}),
        ...(config.verifyRetryDelayMs !== undefined ? { retryDelayMs: config.verifyRetryDelayMs } : {}),
      });

      return {
        provider: this.id,
        deploymentId: releaseMarker.releaseId,
        ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
        artifactDigestHex,
        contentFingerprint: audit.contentFingerprint,
        releaseMarker,
        ...live,
        uploadedFileCount: orderedUploads.length,
        skippedFileCount: 0,
        totalBytes: audit.totalBytes + markerBytes.byteLength,
        publishedAt: releaseMarker.publishedAt,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(message, secrets));
    }
  }
}
