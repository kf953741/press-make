import { createHash, randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { renderSVG } from "uqr";
import {
  assertSafeRelativePosixPath,
  canonicalJson,
  inferArtifactContentType,
} from "@pressmake/protocol";
import {
  PUBLISH_RELEASE_MARKER_PATH,
  type DeployProviderId,
  type DeployReceipt,
  type DeployTargetInput,
  type LiveVerificationResult,
  type PublishAuditedFile,
  type PublishContentsAudit,
  type PublishFolderBreakdown,
  type PublishReleaseMarker,
} from "./types.js";

export const CLOUDFLARE_SINGLE_FILE_LIMIT_BYTES = 25 * 1024 * 1024;
const LARGE_BUNDLE_WARN_BYTES = 50 * 1024 * 1024;
const LARGE_WASM_WARN_BYTES = 8 * 1024 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 15_000;
const HASHED_ASSET_RE = /(?:^|[._-])[a-f0-9]{8,}(?:\.[a-z0-9]+)+$/i;

export interface AuditPublishDirectoryOptions {
  entry?: string;
  signal?: AbortSignal;
}

export interface VerifyLiveDeploymentOptions {
  liveUrl: string;
  expectedMarker: Pick<PublishReleaseMarker, "releaseId" | "artifactDigestHex" | "contentFingerprint">;
  audit: PublishContentsAudit;
  entryPath?: string;
  markerPath?: string;
  criticalPaths?: readonly string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  const uniqueSecrets = new Set<string>();
  for (const raw of secrets) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (trimmed.length >= 4) {
      uniqueSecrets.add(trimmed);
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) uniqueSecrets.add(encoded);
    }
  }
  for (const secret of [...uniqueSecrets].sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
  out = out.replace(/(Signature=)[a-f0-9]{16,}/gi, "$1[REDACTED]");
  out = out.replace(/(X-Amz-Signature=)[^&\s]+/gi, "$1[REDACTED]");
  out = out.replace(/(Credential=)[^/,\s]+/gi, "$1[REDACTED]");
  return out;
}

export function assertStrictHttpsUrl(rawUrl: string, label = "URL"): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\0]/.test(trimmed)) {
    throw new Error(`${label} must be a valid https:// URL without control characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid https:// URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https:// (received ${parsed.protocol})`);
  }
  if (!parsed.hostname) {
    throw new Error(`${label} is missing a hostname`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  return parsed;
}

export function isHashedAssetPath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (base === "index.html" || base === PUBLISH_RELEASE_MARKER_PATH || base.toLowerCase().endsWith(".html")) {
    return false;
  }
  return HASHED_ASSET_RE.test(base);
}

export function cacheControlForPath(relPath: string): string {
  const base = path.posix.basename(relPath);
  const lower = base.toLowerCase();
  if (base === PUBLISH_RELEASE_MARKER_PATH || lower === "index.html" || lower.endsWith(".html")) {
    return "no-cache, max-age=0";
  }
  if (isHashedAssetPath(relPath)) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=300, must-revalidate";
}

export function buildReleaseMarker(params: {
  provider: DeployProviderId;
  artifactDigestHex: string;
  sourceDigestHex?: string;
  contentFingerprint: string;
  entry: string;
  fileCount: number;
  totalBytes: number;
  releaseId?: string;
  publishedAt?: string;
}): PublishReleaseMarker {
  const publishedAt = params.publishedAt ?? new Date().toISOString();
  const releaseId =
    params.releaseId?.trim() ||
    `rel-${params.contentFingerprint.slice(0, 12)}-${randomBytes(4).toString("hex")}`;
  return {
    schemaVersion: 1,
    provider: params.provider,
    releaseId,
    artifactDigestHex: params.artifactDigestHex,
    ...(params.sourceDigestHex !== undefined ? { sourceDigestHex: params.sourceDigestHex } : {}),
    contentFingerprint: params.contentFingerprint,
    entry: params.entry,
    publishedAt,
    fileCount: params.fileCount,
    totalBytes: params.totalBytes,
  };
}

export function renderDeployQrSvg(liveUrl: string): string {
  const validated = assertStrictHttpsUrl(liveUrl, "QR liveUrl");
  return renderSVG(validated.toString(), { ecc: "M", border: 2 });
}

function combineAbortSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Walks a sealed publish artifact directory read-only, rejecting symlinks, special files,
 * dotfiles, and `.env*` files. Returns deterministic size breakdown and SHA-256 fingerprint.
 */
export async function auditPublishDirectory(
  artifactDir: string,
  opts?: AuditPublishDirectoryOptions,
): Promise<PublishContentsAudit> {
  opts?.signal?.throwIfAborted();
  const entryPath = assertSafeRelativePosixPath(opts?.entry ?? "index.html");

  const rootStat = await lstat(artifactDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Publish artifact directory cannot be a symlink: ${artifactDir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Publish artifact path is not a directory: ${artifactDir}`);
  }
  const canonicalRoot = await realpath(artifactDir);

  const files: PublishAuditedFile[] = [];
  const folderMap = new Map<string, { fileCount: number; totalBytes: number }>();
  const warnings: string[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<void> {
    opts?.signal?.throwIfAborted();
    const dirEntries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of dirEntries) {
      opts?.signal?.throwIfAborted();
      if (/^\.env(?:\.|$)/i.test(entry.name)) {
        throw new Error(`Forbidden environment secret file inside publish directory: ${entry.name}`);
      }
      if (entry.name.startsWith(".")) {
        throw new Error(`Forbidden dotfile or hidden directory inside publish directory: ${entry.name}`);
      }
      const fullPath = path.join(currentDir, entry.name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Forbidden symlink inside publish directory: ${entry.name}`);
      }
      if (st.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`Forbidden special file inside publish directory: ${entry.name}`);
      }
      const rel = assertSafeRelativePosixPath(
        path.relative(canonicalRoot, fullPath).split(path.sep).join("/"),
      );
      const data = await readFile(fullPath);
      const sha256Hex = createHash("sha256").update(data).digest("hex");
      const contentType = inferArtifactContentType(rel);
      files.push({
        path: rel,
        bytes: data.byteLength,
        sha256Hex,
        contentType,
      });
      totalBytes += data.byteLength;

      const slash = rel.indexOf("/");
      const folder = slash < 0 ? "." : rel.slice(0, slash);
      const bucket = folderMap.get(folder) ?? { fileCount: 0, totalBytes: 0 };
      bucket.fileCount += 1;
      bucket.totalBytes += data.byteLength;
      folderMap.set(folder, bucket);
    }
  }

  await walk(canonicalRoot);

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!files.some((file) => file.path === entryPath)) {
    throw new Error(`Publish directory is missing required entry file: ${entryPath}`);
  }

  for (const file of files) {
    if (file.bytes > CLOUDFLARE_SINGLE_FILE_LIMIT_BYTES) {
      warnings.push(
        `File ${file.path} (${file.bytes} bytes) exceeds Cloudflare Pages 25 MiB per-file limit.`,
      );
    }
  }
  const largeWasm = files.filter((file) => file.path.toLowerCase().endsWith(".wasm") && file.bytes >= LARGE_WASM_WARN_BYTES);
  if (largeWasm.length > 0) {
    const heaviest = largeWasm.reduce((a, b) => b.bytes > a.bytes ? b : a);
    warnings.push(
      `Large WebAssembly file ${heaviest.path} (${(heaviest.bytes / (1024 * 1024)).toFixed(1)} MiB uncompressed). If required at startup, verify compression, caching, and cold start on a real phone. Archive size is not measured download size.`,
    );
  }
  if (totalBytes > LARGE_BUNDLE_WARN_BYTES) {
    warnings.push(
      `Total publish size (${totalBytes} bytes) exceeds 50 MiB; mobile load time may be degraded.`,
    );
  }

  const largestFiles = [...files]
    .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, 8);

  const folders: PublishFolderBreakdown[] = [...folderMap.entries()]
    .map(([folder, stats]) => ({
      folder,
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes || (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));

  const contentFingerprint = createHash("sha256")
    .update(
      canonicalJson({
        schemaVersion: 1,
        files: files.map((file) => ({
          path: file.path,
          bytes: file.bytes,
          sha256Hex: file.sha256Hex,
        })),
      }),
    )
    .digest("hex");

  return {
    totalBytes,
    fileCount: files.length,
    largestFiles,
    folders,
    contentFingerprint,
    warnings,
    files,
  };
}

export function criticalPublishAssetPaths(paths: readonly string[]): string[] {
  return paths.filter((file) => /\.(?:[cm]?js|css|wasm|pck)$/i.test(file));
}

function encodePublishPath(relativePath: string): string {
  return relativePath.split("/").map(encodeURIComponent).join("/");
}

async function verifyServedFile(response: Response, expected: PublishAuditedFile): Promise<void> {
  if (!response.ok) {
    const label = response.status >= 300 && response.status < 400 ? "disallowed redirect status" : "HTTP";
    void response.body?.cancel().catch(() => {});
    throw new Error(`${expected.path} returned ${label} ${response.status}`);
  }
  if (!response.body) throw new Error(`${expected.path} returned an empty response body`);
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > expected.bytes) break;
      hash.update(chunk.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  if (received !== expected.bytes || hash.digest("hex") !== expected.sha256Hex) {
    throw new Error(`Live content digest mismatch for ${expected.path}`);
  }
}

async function readLiveMarker(response: Response): Promise<Partial<PublishReleaseMarker> | null> {
  if (!response.body) throw new Error("Release marker response is empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 16 * 1024) throw new Error("Release marker exceeds the size limit");
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** Verify the release marker and exact audited bytes of the entry and critical files. */
export async function verifyLiveDeployment(opts: VerifyLiveDeploymentOptions): Promise<LiveVerificationResult> {
  const suppliedUrl = assertStrictHttpsUrl(opts.liveUrl, "liveUrl");
  const entryPath = assertSafeRelativePosixPath(opts.entryPath ?? "index.html");
  const encodedEntry = encodePublishPath(entryPath);
  const baseUrl = new URL(suppliedUrl);
  baseUrl.search = "";
  baseUrl.hash = "";
  const explicitEntry = baseUrl.pathname.endsWith(`/${encodedEntry}`);
  if (explicitEntry) {
    baseUrl.pathname = baseUrl.pathname.slice(0, -encodedEntry.length);
  } else if (!baseUrl.pathname.endsWith("/")) {
    baseUrl.pathname += "/";
  }
  const entryUrl = explicitEntry
    ? suppliedUrl.toString()
    : entryPath === "index.html"
      ? baseUrl.toString()
      : new URL(encodedEntry, baseUrl).toString();
  const markerPath = assertSafeRelativePosixPath(opts.markerPath ?? PUBLISH_RELEASE_MARKER_PATH);
  const markerUrl = new URL(encodePublishPath(markerPath), baseUrl).toString();
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const paths = [...new Set([entryPath, ...(opts.criticalPaths ?? []).map(assertSafeRelativePosixPath)])];
  const files = new Map(opts.audit.files.map((file) => [file.path, file]));
  let lastResult: LiveVerificationResult = {
    verifiedLive: false, liveUrl: entryUrl, markerUrl, entryStatus: 0, markerStatus: 0, checkedPaths: [],
  };

  if (opts.audit.contentFingerprint !== opts.expectedMarker.contentFingerprint) {
    return { ...lastResult, failureReason: "Release marker does not match the publish audit" };
  }
  for (const rel of paths) {
    const file = files.get(rel);
    if (!file || (rel === entryPath && file.bytes <= 0)) {
      return { ...lastResult, failureReason: `Missing or empty audited entry or critical file: ${rel}` };
    }
  }

  const fetchFile = (url: string) => fetchFn(url, {
    method: "GET",
    headers: { "cache-control": "no-cache", pragma: "no-cache" },
    redirect: "error",
    signal: combineAbortSignals(opts.signal, timeoutMs),
  });
  for (let attempt = 0; attempt < Math.max(1, opts.maxAttempts ?? 1); attempt++) {
    opts.signal?.throwIfAborted();
    if (attempt > 0) await sleepAbortable(opts.retryDelayMs ?? 0, opts.signal);
    lastResult = { verifiedLive: false, liveUrl: entryUrl, markerUrl, entryStatus: 0, markerStatus: 0, checkedPaths: [] };
    try {
      const entryRes = await fetchFile(entryUrl);
      lastResult.entryStatus = entryRes.status;
      await verifyServedFile(entryRes, files.get(entryPath)!);
      lastResult.checkedPaths.push(entryPath);

      const markerRes = await fetchFile(markerUrl);
      lastResult.markerStatus = markerRes.status;
      if (!markerRes.ok) {
        void markerRes.body?.cancel().catch(() => {});
        throw new Error(`Release marker returned HTTP ${markerRes.status}`);
      }
      const marker = await readLiveMarker(markerRes);
      if (
        marker?.releaseId !== opts.expectedMarker.releaseId ||
        marker.artifactDigestHex !== opts.expectedMarker.artifactDigestHex ||
        marker.contentFingerprint !== opts.expectedMarker.contentFingerprint
      ) {
        throw new Error("Release marker mismatch");
      }
      lastResult.checkedPaths.push(markerPath);

      for (const rel of paths.slice(1)) {
        const response = await fetchFile(new URL(encodePublishPath(rel), baseUrl).toString());
        await verifyServedFile(response, files.get(rel)!);
        lastResult.checkedPaths.push(rel);
      }
      return { ...lastResult, verifiedLive: true };
    } catch (err) {
      opts.signal?.throwIfAborted();
      lastResult.failureReason = err instanceof Error ? err.message : String(err);
    }
  }
  return lastResult;
}

export async function verifyUploadedDeployment(
  input: DeployTargetInput,
  audit: PublishContentsAudit,
  releaseMarker: PublishReleaseMarker,
  liveUrl: string,
  options: { maxAttempts?: number; retryDelayMs?: number },
): Promise<Pick<DeployReceipt, "liveUrl" | "verifiedLive" | "qrSvg" | "verification" | "warnings">> {
  if (input.verifyLive === false) {
    return {
      liveUrl,
      verifiedLive: false,
      warnings: [...audit.warnings, "Upload completed. Live verification was skipped."],
    };
  }
  const verification = await verifyLiveDeployment({
    liveUrl,
    audit,
    expectedMarker: releaseMarker,
    entryPath: releaseMarker.entry,
    criticalPaths: [...criticalPublishAssetPaths(audit.files.map((file) => file.path)), ...(input.criticalPaths ?? [])],
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    maxAttempts: options.maxAttempts ?? 3,
    retryDelayMs: options.retryDelayMs ?? 1000,
  });
  if (!verification.verifiedLive) {
    throw new Error(`Post-deploy live verification failed: ${verification.failureReason ?? "unknown error"}`);
  }
  return {
    liveUrl: verification.liveUrl,
    verifiedLive: true,
    qrSvg: renderDeployQrSvg(verification.liveUrl),
    warnings: audit.warnings,
    verification,
  };
}
