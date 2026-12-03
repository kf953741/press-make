import { readFile } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import {
  CLOUDFLARE_SINGLE_FILE_LIMIT_BYTES,
  assertStrictHttpsUrl,
  auditPublishDirectory,
  buildReleaseMarker,
  redactSecrets,
  verifyUploadedDeployment,
} from "./audit.js";
import { cloudflarePagesAssetHash } from "./blake3.js";
import {
  PUBLISH_RELEASE_MARKER_PATH,
  type DeployProviderAdapter,
  type DeployReceipt,
  type DeployTargetInput,
} from "./types.js";

export const DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com";
const DEFAULT_UPLOAD_BATCH_SIZE = 50;
const DEFAULT_UPLOAD_BATCH_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,57}$/;
const BRANCH_RE = /^[a-zA-Z0-9._/-]{1,128}$/;

export interface CloudflarePagesDeployConfig {
  accountId: string;
  projectName: string;
  apiToken: string;
  branch?: string;
  /** Optional strict HTTPS custom domain URL (defaults to Cloudflare deployment URL). */
  customLiveUrl?: string;
  /** Optional strict HTTPS Cloudflare API origin override (defaults to `https://api.cloudflare.com`). */
  apiBaseUrl?: string;
  uploadBatchSize?: number;
  uploadBatchMaxBytes?: number;
  verifyMaxAttempts?: number;
  verifyRetryDelayMs?: number;
}

interface CloudflareApiEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
}

interface PreparedCloudflareAsset {
  manifestPath: string;
  relPath: string;
  hash: string;
  base64: string;
  contentType: string;
  byteLength: number;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function fetchCloudflareJson<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  secrets: readonly (string | undefined)[],
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetchFn(url, {
    ...init,
    redirect: "manual",
    signal: combineSignal(signal, DEFAULT_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      redactSecrets(
        `Cloudflare Pages API rejected redirect (${res.status}) for ${url}`,
        secrets,
      ),
    );
  }
  const rawText = await res.text();
  let parsed: CloudflareApiEnvelope<T>;
  try {
    parsed = JSON.parse(rawText) as CloudflareApiEnvelope<T>;
  } catch {
    throw new Error(
      redactSecrets(
        `Cloudflare Pages API returned non-JSON HTTP ${res.status}: ${rawText.slice(0, 240)}`,
        secrets,
      ),
    );
  }
  if (!res.ok || parsed.success === false) {
    const details =
      parsed.errors?.map((e) => `${e.code ?? ""}:${e.message ?? "error"}`).join("; ") ||
      rawText.slice(0, 240);
    throw new Error(
      redactSecrets(`Cloudflare Pages API error (HTTP ${res.status}): ${details}`, secrets),
    );
  }
  return parsed.result as T;
}

export class CloudflarePagesDeployAdapter
  implements DeployProviderAdapter<CloudflarePagesDeployConfig>
{
  readonly id = "cloudflare-pages" as const;
  readonly label = "Cloudflare Pages (Direct Upload)";

  validateConfig(config: CloudflarePagesDeployConfig): void {
    if (!ACCOUNT_ID_RE.test(config.accountId)) {
      throw new Error("Cloudflare Pages accountId must be 8-64 alphanumeric/underscore/hyphen characters");
    }
    if (!PROJECT_NAME_RE.test(config.projectName)) {
      throw new Error(
        "Cloudflare Pages projectName must be lowercase alphanumeric/hyphens (1-58 chars, starting with letter or digit)",
      );
    }
    if (!config.apiToken || !config.apiToken.trim() || /[\r\n]/.test(config.apiToken)) {
      throw new Error("Cloudflare Pages apiToken is required and must not contain newlines");
    }
    if (config.branch !== undefined) {
      if (!BRANCH_RE.test(config.branch) || config.branch.includes("..")) {
        throw new Error("Cloudflare Pages branch contains invalid characters");
      }
    }
    if (config.apiBaseUrl !== undefined) {
      assertStrictHttpsUrl(config.apiBaseUrl, "Cloudflare apiBaseUrl");
    }
    if (config.customLiveUrl !== undefined) {
      assertStrictHttpsUrl(config.customLiveUrl, "Cloudflare customLiveUrl");
    }
  }

  async deploy(
    input: DeployTargetInput,
    config: CloudflarePagesDeployConfig,
  ): Promise<DeployReceipt> {
    this.validateConfig(config);
    input.signal?.throwIfAborted();

    const fetchFn = input.fetchImpl ?? globalThis.fetch;
    const apiBase = assertStrictHttpsUrl(
      config.apiBaseUrl ?? DEFAULT_CLOUDFLARE_API_BASE,
      "Cloudflare apiBaseUrl",
    )
      .toString()
      .replace(/\/+$/, "");
    const entry = assertSafeRelativePosixPath(input.entry ?? "index.html");
    const audit = await auditPublishDirectory(input.artifactDir, {
      entry,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });

    const oversized = audit.largestFiles[0];
    if (oversized && oversized.bytes > CLOUDFLARE_SINGLE_FILE_LIMIT_BYTES) {
      const size = (oversized.bytes / (1024 * 1024)).toFixed(2);
      throw new Error(
        `Cloudflare Pages cannot publish this package: ${oversized.path} is ${size} MiB (${oversized.bytes} bytes; the per-file limit is 25 MiB). Reduce the file size, choose S3/R2 for the whole package, or export a deployment ZIP for a host that accepts it. No upload was started.`,
      );
    }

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

    const prepared: PreparedCloudflareAsset[] = [];
    for (const file of audit.files) {
      input.signal?.throwIfAborted();
      const data = await readFile(path.join(input.artifactDir, file.path));
      const ext = path.posix.extname(file.path).slice(1);
      prepared.push({
        manifestPath: `/${file.path}`,
        relPath: file.path,
        hash: cloudflarePagesAssetHash(data, ext),
        base64: data.toString("base64"),
        contentType: file.contentType,
        byteLength: data.byteLength,
      });
    }

    const markerBytes = Buffer.from(`${JSON.stringify(releaseMarker, null, 2)}\n`, "utf8");
    prepared.push({
      manifestPath: `/${PUBLISH_RELEASE_MARKER_PATH}`,
      relPath: PUBLISH_RELEASE_MARKER_PATH,
      hash: cloudflarePagesAssetHash(markerBytes, "json"),
      base64: markerBytes.toString("base64"),
      contentType: "application/json; charset=utf-8",
      byteLength: markerBytes.byteLength,
    });

    const byHash = new Map<string, PreparedCloudflareAsset>();
    const manifest: Record<string, string> = {};
    for (const item of [...prepared].sort((a, b) =>
      a.manifestPath < b.manifestPath ? -1 : a.manifestPath > b.manifestPath ? 1 : 0,
    )) {
      manifest[item.manifestPath] = item.hash;
      if (!byHash.has(item.hash)) byHash.set(item.hash, item);
    }
    const allUniqueHashes = [...byHash.keys()];

    let uploadJwt: string | undefined;
    const secrets = () => [config.apiToken, uploadJwt];

    try {
      // Step 1: Request short-lived upload JWT
      const tokenResult = await fetchCloudflareJson<{ jwt?: string }>(
        fetchFn,
        `${apiBase}/client/v4/accounts/${encodeURIComponent(config.accountId)}/pages/projects/${encodeURIComponent(config.projectName)}/upload-token`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${config.apiToken}`,
          },
        },
        secrets(),
        input.signal,
      );
      if (!tokenResult?.jwt || typeof tokenResult.jwt !== "string") {
        throw new Error("Cloudflare Pages upload-token response did not include a JWT");
      }
      uploadJwt = tokenResult.jwt;

      // Step 2: Check which asset hashes are missing in Cloudflare Pages CAS
      const missingRaw = await fetchCloudflareJson<string[]>(
        fetchFn,
        `${apiBase}/client/v4/pages/assets/check-missing`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${uploadJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ hashes: allUniqueHashes }),
        },
        secrets(),
        input.signal,
      );
      const missingSet = new Set(Array.isArray(missingRaw) ? missingRaw : []);
      const missingItems = allUniqueHashes
        .filter((h) => missingSet.has(h))
        .map((h) => byHash.get(h)!);

      // Step 3: Batch-upload missing base64 asset payloads
      const maxCount = Math.max(1, config.uploadBatchSize ?? DEFAULT_UPLOAD_BATCH_SIZE);
      const maxBytes = Math.max(1024, config.uploadBatchMaxBytes ?? DEFAULT_UPLOAD_BATCH_MAX_BYTES);
      let batch: Array<{
        key: string;
        value: string;
        metadata: { contentType: string };
        base64: true;
      }> = [];
      let batchBytes = 0;

      const flushBatch = async (): Promise<void> => {
        if (batch.length === 0) return;
        await fetchCloudflareJson<unknown>(
          fetchFn,
          `${apiBase}/client/v4/pages/assets/upload`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${uploadJwt}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(batch),
          },
          secrets(),
          input.signal,
        );
        batch = [];
        batchBytes = 0;
      };

      for (const item of missingItems) {
        input.signal?.throwIfAborted();
        if (batch.length > 0 && (batch.length >= maxCount || batchBytes + item.byteLength > maxBytes)) {
          await flushBatch();
        }
        batch.push({
          key: item.hash,
          value: item.base64,
          metadata: { contentType: item.contentType },
          base64: true,
        });
        batchBytes += item.byteLength;
      }
      await flushBatch();

      // Step 4: Upsert full hash set so existing assets stay retained
      await fetchCloudflareJson<unknown>(
        fetchFn,
        `${apiBase}/client/v4/pages/assets/upsert-hashes`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${uploadJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ hashes: allUniqueHashes }),
        },
        secrets(),
        input.signal,
      );

      // Step 5: Create deployment with multipart/form-data manifest (+ optional branch)
      const form = new FormData();
      form.append("manifest", JSON.stringify(manifest));
      if (config.branch) {
        form.append("branch", config.branch);
      }
      const deployment = await fetchCloudflareJson<{ id?: string; url?: string }>(
        fetchFn,
        `${apiBase}/client/v4/accounts/${encodeURIComponent(config.accountId)}/pages/projects/${encodeURIComponent(config.projectName)}/deployments`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiToken}`,
          },
          body: form,
        },
        secrets(),
        input.signal,
      );
      if (!deployment?.id || !deployment?.url) {
        throw new Error("Cloudflare Pages deployment response is missing id or url");
      }

      const liveUrl = assertStrictHttpsUrl(
        config.customLiveUrl ?? deployment.url,
        "Cloudflare Pages liveUrl",
      ).toString();

      // Step 6: Fail-closed live deployment verification before surfacing URL
      const live = await verifyUploadedDeployment(input, audit, releaseMarker, liveUrl, {
        ...(config.verifyMaxAttempts !== undefined ? { maxAttempts: config.verifyMaxAttempts } : {}),
        ...(config.verifyRetryDelayMs !== undefined ? { retryDelayMs: config.verifyRetryDelayMs } : {}),
      });

      return {
        provider: this.id,
        deploymentId: deployment.id,
        ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
        artifactDigestHex,
        contentFingerprint: audit.contentFingerprint,
        releaseMarker,
        ...live,
        uploadedFileCount: missingItems.length,
        skippedFileCount: allUniqueHashes.length - missingItems.length,
        totalBytes: audit.totalBytes + markerBytes.byteLength,
        publishedAt: releaseMarker.publishedAt,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(message, secrets()));
    }
  }
}
