/**
 * Phase 2 Opt-In Declarative Remix strict allowlist, path safety, manifest validation,
 * and static attribution record builders.
 *
 * Pure TypeScript, zero `node:*` imports, shared identically by:
 * - Worker 3A (Cloudflare Worker `GET /api/v1/releases/:id/remix-bundle` & file streaming)
 * - Worker 3B (StudioHost/Desktop streaming download, SHA-256 verification & zero-execution static import)
 * - Worker 3C (Workbench Remix preview confirmation & attribution badges)
 */

import {
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES,
  CLOUD_REMIX_LIMITS,
  type CloudReleaseStatus,
  type CloudRemixAllowedExtension,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
  type CloudVisibility,
} from "./constants.js";
import { validationFail, validationOk, type ValidationResult } from "./errors.js";
import {
  detectBlockedSecretFilePath,
  isValidSha256Hex,
} from "./manifest-security.js";
import {
  buildPortalPlayUrl,
  buildPortalProjectUrl,
  isAllowedCloudProjectUrl,
  isAllowedDesktopCloudCoverUrl,
  isSafeCloudAvatarUrl,
  isValidProjectSlug,
  isValidReleaseId,
  normalizeCloudOriginConfig,
  type CloudOriginConfigInput,
  type NormalizedCloudOriginConfig,
} from "./origin-policy.js";

const SAFE_REMIX_SEGMENT_RE = /^[A-Za-z0-9._@-]+$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * Exact canonical extension -> MIME allowlist for declarative Remix source/asset bundles.
 * Strictly prohibits native executables, shell scripts, archives, `.wasm`, `.bin`, `.map`,
 * `.env`, key files, and arbitrary binary blobs.
 */
export const CLOUD_REMIX_EXTENSION_MIME_MAP: Readonly<Record<CloudRemixAllowedExtension, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

/**
 * Build-tool, package-manager, and hook configuration filenames that must NEVER be imported
 * from an untrusted community Remix bundle into a local PressMake workspace.
 */
const CLOUD_REMIX_BLOCKED_FILENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "tsconfig.json",
  "jsconfig.json",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
  "vite.config.ts",
  "webpack.config.js",
  "webpack.config.mjs",
  "rollup.config.js",
  "rollup.config.mjs",
  "postcss.config.js",
  "postcss.config.mjs",
  "babel.config.js",
  "babel.config.json",
  "eslint.config.js",
  "eslint.config.mjs",
  "makefile",
  "dockerfile",
  "procfile",
]);

export interface CloudRemixBundleAuthor {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
}

export interface CloudRemixBundleFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly contentType: string;
  /**
   * Relative portal API path (`/api/v1/releases/<sourceReleaseId>/remix-bundle/files/<path>`)
   * or canonical same-origin portal URL matching that exact path.
   */
  readonly downloadUrl: string;
}

export interface CloudRemixBundleManifest {
  readonly schemaVersion: 1;
  readonly sourceReleaseId: string;
  readonly sourceTitle: string;
  readonly sourceDescription: string;
  readonly sourceTags: readonly string[];
  readonly sourceEngineId: CloudSupportedEngineId;
  readonly sourceServingProfile: CloudSupportedServingProfile;
  readonly sourceAuthor: CloudRemixBundleAuthor;
  readonly sourcePlayUrl: string;
  readonly sourceProjectSlug?: string;
  readonly sourceProjectUrl?: string;
  readonly sourceCoverUrl?: string;
  readonly sourcePublishedAt: string;
  readonly entry: string;
  readonly artifactDigestHex: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: readonly CloudRemixBundleFile[];
  /** Non-downloadable source paths omitted because they fall outside the strict Remix allowlist. */
  readonly omittedPaths?: readonly string[];
}

export interface RemixBundleValidationLimits {
  readonly maxFilesPerRemix?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly originConfig?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
}

/**
 * Static attribution metadata persisted to `.pressmake/remix-attribution.json` inside a
 * newly imported PressMake workspace. Zero executable code; read back automatically when
 * publishing a Remix to preserve original creator credit.
 */
export interface CloudRemixAttributionRecord {
  readonly schemaVersion: 1;
  readonly remixedFromReleaseId: string;
  readonly remixedFromTitle: string;
  readonly remixedFromAuthorHandle: string;
  readonly remixedFromAuthorDisplayName: string;
  readonly remixedFromPlayUrl: string;
  readonly remixedFromProjectSlug?: string;
  readonly remixedFromProjectUrl?: string;
  readonly sourceEngineId: CloudSupportedEngineId;
  readonly sourceArtifactDigestHex: string;
  readonly importedAt: string;
  readonly importedFileCount: number;
  readonly importedTotalBytes: number;
}

function getLowercaseExtension(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

function normalizeMimeBase(contentType: string): string {
  const semi = contentType.indexOf(";");
  return (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
}

export function isAllowedRemixFileExtension(relPath: string): boolean {
  const ext = getLowercaseExtension(relPath);
  return Boolean(ext && Object.prototype.hasOwnProperty.call(CLOUD_REMIX_EXTENSION_MIME_MAP, ext));
}

export function inferAllowedRemixContentType(
  relPath: string,
): ValidationResult<{ readonly extension: CloudRemixAllowedExtension; readonly contentType: string }> {
  const ext = getLowercaseExtension(relPath);
  if (!ext || !Object.prototype.hasOwnProperty.call(CLOUD_REMIX_EXTENSION_MIME_MAP, ext)) {
    return validationFail(
      "EXTENSION_NOT_ALLOWED",
      `File extension "${ext || "(none)"}" is not permitted in Remix bundles: ${relPath}`,
      { path: relPath, extension: ext },
    );
  }
  const typedExt = ext as CloudRemixAllowedExtension;
  return validationOk({
    extension: typedExt,
    contentType: CLOUD_REMIX_EXTENSION_MIME_MAP[typedExt],
  });
}

export function isAllowedRemixContentTypeForPath(
  relPath: string,
  providedContentType: string,
): boolean {
  const expected = inferAllowedRemixContentType(relPath);
  if (!expected.ok) return false;
  const expectedBase = normalizeMimeBase(expected.value.contentType);
  const providedBase = normalizeMimeBase(providedContentType);
  if (expectedBase === providedBase) return true;
  if (expectedBase === "text/javascript" && providedBase === "application/javascript") return true;
  return false;
}

/**
 * Validates a relative POSIX file path for strict Remix safety:
 * - Rejects traversal (`..`, `.`), absolute paths, trailing `/`, backslashes `\`, NUL `\0`,
 *   percent-encoding, query/hash fragments, control characters, and reserved API paths
 * - Rejects dotfiles/dotdirs (including `.pressmake`, `.git`, `.env*`), `node_modules`,
 *   secret files, build-tool config files (`package.json`, `vite.config.*`, etc.),
 *   and Windows reserved device names
 * - Enforces the strict declarative Remix extension allowlist
 */
export function validateSafeRemixRelativePath(relPath: unknown): ValidationResult<string> {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return validationFail("PATH_UNSAFE", "Remix file path must be a non-empty string");
  }
  if (relPath.length > CLOUD_REMIX_LIMITS.maxPathLength) {
    return validationFail(
      "PATH_UNSAFE",
      `Remix file path exceeds maximum length (${CLOUD_REMIX_LIMITS.maxPathLength}): ${relPath.slice(0, 64)}`,
    );
  }
  if (relPath.includes("\0") || relPath.includes("\\") || CONTROL_CHAR_RE.test(relPath)) {
    return validationFail("PATH_UNSAFE", `Remix path contains forbidden characters: ${relPath}`);
  }
  if (relPath.startsWith("/") || relPath.endsWith("/")) {
    return validationFail(
      "PATH_UNSAFE",
      `Remix path must be relative without leading or trailing slash: ${relPath}`,
    );
  }
  if (relPath.includes("%") || relPath.includes("?") || relPath.includes("#")) {
    return validationFail(
      "PATH_UNSAFE",
      `Percent-encoding, query, or fragment characters are forbidden in Remix path: ${relPath}`,
    );
  }
  if (relPath === "api/v1" || relPath.startsWith("api/v1/")) {
    return validationFail("PATH_UNSAFE", "Remix paths cannot use the reserved API namespace");
  }

  const segments = relPath.split("/");
  if (segments.length > CLOUD_REMIX_LIMITS.maxPathDepth) {
    return validationFail(
      "PATH_UNSAFE",
      `Remix path depth (${segments.length}) exceeds maximum (${CLOUD_REMIX_LIMITS.maxPathDepth}): ${relPath}`,
    );
  }

  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_REMIX_SEGMENT_RE.test(seg)) {
      return validationFail("PATH_UNSAFE", `Invalid or unsafe path segment "${seg}" in ${relPath}`);
    }
    if (seg.startsWith(".")) {
      return validationFail("SECRET_FILE_BLOCKED", `Hidden file or directory blocked in Remix: ${seg}`, {
        path: relPath,
      });
    }
    if (seg.toLowerCase() === "node_modules") {
      return validationFail("PATH_UNSAFE", `node_modules path segment is forbidden in Remix: ${relPath}`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      return validationFail("PATH_UNSAFE", `Trailing dot or space forbidden in Remix segment "${seg}"`);
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      return validationFail("PATH_UNSAFE", `Windows reserved device name forbidden in Remix segment "${seg}"`);
    }
  }

  const secretCheck = detectBlockedSecretFilePath(relPath);
  if (secretCheck.blocked) {
    return validationFail("SECRET_FILE_BLOCKED", secretCheck.reason, { path: relPath });
  }

  const baseLower = segments[segments.length - 1]!.toLowerCase();
  if (CLOUD_REMIX_BLOCKED_FILENAMES.has(baseLower)) {
    return validationFail(
      "PATH_UNSAFE",
      `Build or package configuration file "${segments[segments.length - 1]!}" is blocked from Remix import`,
      { path: relPath },
    );
  }

  const resolved = new URL(relPath, "https://remix.invalid/");
  if (resolved.pathname !== `/${relPath}` || resolved.search !== "" || resolved.hash !== "") {
    return validationFail("PATH_UNSAFE", `Remix path changes under URL normalization: ${relPath}`);
  }

  const extCheck = inferAllowedRemixContentType(relPath);
  if (!extCheck.ok) {
    return extCheck;
  }

  return validationOk(relPath);
}

/**
 * Splits a validated Remix relative path into safe non-empty segments so Desktop can join
 * inside a newly created project root and verify zero symlinks at every directory/leaf.
 */
export function resolveRemixImportPathSegments(
  relPath: unknown,
): ValidationResult<readonly string[]> {
  const checked = validateSafeRemixRelativePath(relPath);
  if (!checked.ok) return checked;
  return validationOk(checked.value.split("/"));
}

/**
 * Authoritative opt-in gate for Remix bundle downloads and Remix lineage publishing.
 * A release may be remixed ONLY when:
 *   `status === "active"` AND `visibility === "public"` AND `allowRemix === true`.
 */
export function canReleaseBeRemixed(release: {
  readonly status: CloudReleaseStatus;
  readonly visibility: CloudVisibility;
  readonly allowRemix?: boolean;
}): ValidationResult<true> {
  if (release.status === "taken_down") {
    return validationFail("RELEASE_TAKEN_DOWN", "Release has been taken down and cannot be remixed");
  }
  if (release.status === "hidden_under_review") {
    return validationFail("RELEASE_HIDDEN", "Release is hidden under review and cannot be remixed");
  }
  if (release.status === "unpublished_by_author") {
    return validationFail("RELEASE_NOT_FOUND", "Release is no longer available");
  }
  if (release.visibility !== "public") {
    return validationFail("REMIX_NOT_ALLOWED", "Unlisted releases cannot be remixed");
  }
  if (release.allowRemix !== true) {
    return validationFail("REMIX_NOT_ALLOWED", "The creator has not enabled Remix for this release");
  }
  return validationOk(true);
}

function isExpectedRemixDownloadUrl(
  downloadUrl: string,
  sourceReleaseId: string,
  relPath: string,
  originConfig?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): boolean {
  const expectedPath = `/api/v1/releases/${encodeURIComponent(sourceReleaseId)}/remix-bundle/files/${relPath}`;
  if (downloadUrl === expectedPath) return true;
  const expectedOrigin =
    originConfig && "portalHostname" in originConfig
      ? originConfig.portalOrigin
      : normalizeCloudOriginConfig(originConfig).portalOrigin;
  return downloadUrl === `${expectedOrigin}${expectedPath}`;
}

function isSourcePlayUrl(
  url: unknown,
  releaseId: string,
  projectSlug: unknown,
  originConfig?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): url is string {
  return url === buildPortalPlayUrl(releaseId, originConfig) ||
    (typeof projectSlug === "string" && isValidProjectSlug(projectSlug) &&
      url === buildPortalProjectUrl(projectSlug, originConfig));
}

/**
 * Pure runtime validator for `CloudRemixBundleManifest`.
 * Shared by Cloud Worker (before responding) and Desktop Main (before downloading or
 * writing a single byte to disk).
 */
export function validateRemixBundleManifest(
  raw: unknown,
  limits: RemixBundleValidationLimits = {},
): ValidationResult<CloudRemixBundleManifest> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix bundle manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix bundle schemaVersion must be 1");
  }

  if (typeof obj.sourceReleaseId !== "string" || !isValidReleaseId(obj.sourceReleaseId)) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceReleaseId must be a valid releaseId");
  }
  const sourceReleaseId = obj.sourceReleaseId;

  if (
    typeof obj.sourceTitle !== "string" ||
    obj.sourceTitle.trim().length < CLOUD_LIMITS.minTitleLength ||
    obj.sourceTitle.trim().length > CLOUD_LIMITS.maxTitleLength ||
    CONTROL_CHAR_RE.test(obj.sourceTitle)
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceTitle is missing or invalid");
  }
  const sourceTitle = obj.sourceTitle.trim();

  const sourceDescription =
    typeof obj.sourceDescription === "string" &&
    obj.sourceDescription.length <= CLOUD_LIMITS.maxDescriptionLength &&
    !CONTROL_CHAR_RE.test(obj.sourceDescription)
      ? obj.sourceDescription.trim()
      : obj.sourceDescription === undefined
        ? ""
        : null;
  if (sourceDescription === null) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceDescription is invalid");
  }

  if (
    !Array.isArray(obj.sourceTags) ||
    obj.sourceTags.length > CLOUD_LIMITS.maxTagsPerRelease ||
    obj.sourceTags.some(
      (t) =>
        typeof t !== "string" ||
        t.trim().length === 0 ||
        t.trim().length > CLOUD_LIMITS.maxTagLength ||
        CONTROL_CHAR_RE.test(t),
    )
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceTags must be a valid array of tag strings");
  }
  const sourceTags = obj.sourceTags.map((t) => (t as string).trim());

  if (
    typeof obj.sourceEngineId !== "string" ||
    !(CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(obj.sourceEngineId)
  ) {
    return validationFail("UNSUPPORTED_ENGINE", `Unsupported Remix engineId "${String(obj.sourceEngineId)}"`);
  }
  const sourceEngineId = obj.sourceEngineId as CloudSupportedEngineId;

  if (
    typeof obj.sourceServingProfile !== "string" ||
    !(CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES as readonly string[]).includes(obj.sourceServingProfile)
  ) {
    return validationFail(
      "UNSUPPORTED_SERVING_PROFILE",
      `Unsupported Remix servingProfile "${String(obj.sourceServingProfile)}"`,
    );
  }
  const sourceServingProfile = obj.sourceServingProfile as CloudSupportedServingProfile;

  if (!obj.sourceAuthor || typeof obj.sourceAuthor !== "object" || Array.isArray(obj.sourceAuthor)) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceAuthor is required");
  }
  const authorObj = obj.sourceAuthor as Record<string, unknown>;
  if (
    typeof authorObj.id !== "string" ||
    authorObj.id.trim().length === 0 ||
    typeof authorObj.handle !== "string" ||
    authorObj.handle.trim().length === 0 ||
    typeof authorObj.displayName !== "string" ||
    authorObj.displayName.trim().length === 0 ||
    CONTROL_CHAR_RE.test(authorObj.handle) ||
    CONTROL_CHAR_RE.test(authorObj.displayName)
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceAuthor must contain id, handle, and displayName");
  }
  const rawAvatar =
    typeof authorObj.avatarUrl === "string" ? authorObj.avatarUrl.trim() : "";
  const safeAvatarUrl =
    rawAvatar && isSafeCloudAvatarUrl(rawAvatar, limits.originConfig) ? rawAvatar : undefined;
  const sourceAuthor: CloudRemixBundleAuthor = {
    id: authorObj.id.trim(),
    handle: authorObj.handle.trim(),
    displayName: authorObj.displayName.trim(),
    ...(safeAvatarUrl !== undefined ? { avatarUrl: safeAvatarUrl } : {}),
  };

  if (!isSourcePlayUrl(obj.sourcePlayUrl, sourceReleaseId, obj.sourceProjectSlug, limits.originConfig)) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourcePlayUrl must be a valid canonical PressMake Cloud play URL");
  }
  const sourcePlayUrl = obj.sourcePlayUrl;

  let sourceProjectSlug: string | undefined;
  if (obj.sourceProjectSlug !== undefined) {
    if (typeof obj.sourceProjectSlug !== "string" || !isValidProjectSlug(obj.sourceProjectSlug)) {
      return validationFail("REMIX_BUNDLE_INVALID", "sourceProjectSlug is invalid");
    }
    sourceProjectSlug = obj.sourceProjectSlug;
  }

  let sourceProjectUrl: string | undefined;
  if (obj.sourceProjectUrl !== undefined) {
    if (
      typeof obj.sourceProjectUrl !== "string" ||
      !isAllowedCloudProjectUrl(obj.sourceProjectUrl, limits.originConfig, sourceProjectSlug)
    ) {
      return validationFail("REMIX_BUNDLE_INVALID", "sourceProjectUrl is invalid");
    }
    sourceProjectUrl = obj.sourceProjectUrl;
  }

  let sourceCoverUrl: string | undefined;
  if (obj.sourceCoverUrl !== undefined) {
    if (
      typeof obj.sourceCoverUrl !== "string" ||
      !isAllowedDesktopCloudCoverUrl(obj.sourceCoverUrl, limits.originConfig)
    ) {
      return validationFail("REMIX_BUNDLE_INVALID", "sourceCoverUrl is invalid");
    }
    sourceCoverUrl = obj.sourceCoverUrl;
  }

  if (typeof obj.sourcePublishedAt !== "string" || Number.isNaN(Date.parse(obj.sourcePublishedAt))) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourcePublishedAt must be an ISO timestamp");
  }

  const entryCheck = validateSafeRemixRelativePath(obj.entry);
  if (!entryCheck.ok) return entryCheck;
  if (!entryCheck.value.toLowerCase().endsWith(".html")) {
    return validationFail("MISSING_ENTRY_FILE", `Remix entry must be an .html file: ${entryCheck.value}`);
  }
  const entry = entryCheck.value;

  if (!isValidSha256Hex(obj.artifactDigestHex)) {
    return validationFail("REMIX_BUNDLE_INVALID", "artifactDigestHex must be a 64-character lowercase SHA-256 hex digest");
  }

  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix bundle files[] must be a non-empty array");
  }

  const maxFiles = limits.maxFilesPerRemix ?? CLOUD_REMIX_LIMITS.maxFilesPerRemix;
  const maxSingleFileBytes = limits.maxSingleFileBytes ?? CLOUD_REMIX_LIMITS.maxSingleFileBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? CLOUD_REMIX_LIMITS.maxTotalBytes;

  if (obj.files.length > maxFiles) {
    return validationFail(
      "TOO_MANY_FILES",
      `Remix bundle contains ${obj.files.length} files, exceeding limit of ${maxFiles}`,
      { fileCount: obj.files.length, maxFiles },
    );
  }

  const filePaths = new Set<string>();
  const directoryPaths = new Map<string, string>();
  const validatedFiles: CloudRemixBundleFile[] = [];
  let sumBytes = 0;
  let hasEntry = false;

  for (const item of obj.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return validationFail("REMIX_BUNDLE_INVALID", "Every Remix file entry must be an object");
    }
    const f = item as Record<string, unknown>;
    const pathCheck = validateSafeRemixRelativePath(f.path);
    if (!pathCheck.ok) return pathCheck;
    const relPath = pathCheck.value;

    const lowerPath = relPath.toLowerCase();
    if (filePaths.has(lowerPath) || directoryPaths.has(lowerPath)) {
      return validationFail("REMIX_BUNDLE_INVALID", `File path collision in Remix bundle: ${relPath}`);
    }
    filePaths.add(lowerPath);
    for (let end = relPath.indexOf("/"); end !== -1; end = relPath.indexOf("/", end + 1)) {
      const dir = relPath.slice(0, end);
      const lowerDir = dir.toLowerCase();
      const existing = directoryPaths.get(lowerDir);
      if (filePaths.has(lowerDir) || (existing !== undefined && existing !== dir)) {
        return validationFail("REMIX_BUNDLE_INVALID", `Directory path collision in Remix bundle: ${dir}`);
      }
      directoryPaths.set(lowerDir, dir);
    }

    const extCheck = inferAllowedRemixContentType(relPath);
    if (!extCheck.ok) return extCheck;

    if (typeof f.contentType !== "string" || !isAllowedRemixContentTypeForPath(relPath, f.contentType)) {
      return validationFail(
        "MIME_NOT_ALLOWED",
        `Remix Content-Type "${String(f.contentType)}" does not match allowed MIME "${extCheck.value.contentType}" for ${relPath}`,
        { path: relPath, contentType: f.contentType, expected: extCheck.value.contentType },
      );
    }

    if (typeof f.bytes !== "number" || !Number.isSafeInteger(f.bytes) || f.bytes < 0) {
      return validationFail("REMIX_BUNDLE_INVALID", `Invalid file byte size for ${relPath}`);
    }
    if (f.bytes > maxSingleFileBytes) {
      return validationFail(
        "FILE_TOO_LARGE",
        `Remix file "${relPath}" (${f.bytes} bytes) exceeds per-file limit (${maxSingleFileBytes} bytes)`,
        { path: relPath, bytes: f.bytes, maxSingleFileBytes },
      );
    }

    if (!isValidSha256Hex(f.sha256Hex)) {
      return validationFail("REMIX_BUNDLE_INVALID", `Invalid sha256Hex for Remix file ${relPath}`);
    }

    if (
      typeof f.downloadUrl !== "string" ||
      !isExpectedRemixDownloadUrl(f.downloadUrl, sourceReleaseId, relPath, limits.originConfig)
    ) {
      return validationFail(
        "REMIX_BUNDLE_INVALID",
        `Invalid or untrusted downloadUrl for Remix file "${relPath}"`,
        { path: relPath },
      );
    }

    sumBytes += f.bytes;
    if (!Number.isSafeInteger(sumBytes) || sumBytes > maxTotalBytes) {
      return validationFail(
        "BUNDLE_TOO_LARGE",
        `Remix bundle total size exceeds limit (${maxTotalBytes} bytes)`,
        { totalBytes: sumBytes, maxTotalBytes },
      );
    }

    if (relPath === entry) {
      if (f.bytes <= 0) {
        return validationFail("MISSING_ENTRY_FILE", `Remix entry file "${entry}" cannot be empty`);
      }
      hasEntry = true;
    }

    validatedFiles.push({
      path: relPath,
      bytes: f.bytes,
      sha256Hex: f.sha256Hex,
      contentType: extCheck.value.contentType,
      downloadUrl: f.downloadUrl,
    });
  }

  if (!hasEntry) {
    return validationFail("MISSING_ENTRY_FILE", `Required entry file "${entry}" is missing from Remix files[]`);
  }

  if (typeof obj.fileCount !== "number" || obj.fileCount !== validatedFiles.length) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix bundle fileCount does not match files.length");
  }
  if (typeof obj.totalBytes !== "number" || !Number.isSafeInteger(obj.totalBytes) || obj.totalBytes !== sumBytes) {
    return validationFail(
      "REMIX_BUNDLE_INVALID",
      `Remix bundle totalBytes (${String(obj.totalBytes)}) does not match sum of file bytes (${sumBytes})`,
    );
  }
  if (sumBytes <= 0) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix bundle cannot be empty");
  }

  let omittedPaths: readonly string[] | undefined;
  if (obj.omittedPaths !== undefined) {
    if (
      !Array.isArray(obj.omittedPaths) ||
      obj.omittedPaths.length > CLOUD_REMIX_LIMITS.maxOmittedPathsListed ||
      obj.omittedPaths.some(
        (p) => typeof p !== "string" || p.length === 0 || p.length > CLOUD_REMIX_LIMITS.maxPathLength || CONTROL_CHAR_RE.test(p),
      )
    ) {
      return validationFail("REMIX_BUNDLE_INVALID", "omittedPaths must be a bounded array of safe path strings");
    }
    omittedPaths = obj.omittedPaths as string[];
  }

  return validationOk({
    schemaVersion: 1,
    sourceReleaseId,
    sourceTitle,
    sourceDescription,
    sourceTags,
    sourceEngineId,
    sourceServingProfile,
    sourceAuthor,
    sourcePlayUrl,
    ...(sourceProjectSlug !== undefined ? { sourceProjectSlug } : {}),
    ...(sourceProjectUrl !== undefined ? { sourceProjectUrl } : {}),
    ...(sourceCoverUrl !== undefined ? { sourceCoverUrl } : {}),
    sourcePublishedAt: obj.sourcePublishedAt,
    entry,
    artifactDigestHex: obj.artifactDigestHex,
    fileCount: validatedFiles.length,
    totalBytes: sumBytes,
    files: validatedFiles,
    ...(omittedPaths !== undefined && omittedPaths.length > 0 ? { omittedPaths } : {}),
  });
}

export function buildRemixAttributionRecord(
  manifest: CloudRemixBundleManifest,
  importedAtIso: string,
): CloudRemixAttributionRecord {
  return {
    schemaVersion: 1,
    remixedFromReleaseId: manifest.sourceReleaseId,
    remixedFromTitle: manifest.sourceTitle,
    remixedFromAuthorHandle: manifest.sourceAuthor.handle,
    remixedFromAuthorDisplayName: manifest.sourceAuthor.displayName,
    remixedFromPlayUrl: manifest.sourcePlayUrl,
    ...(manifest.sourceProjectSlug !== undefined
      ? { remixedFromProjectSlug: manifest.sourceProjectSlug }
      : {}),
    ...(manifest.sourceProjectUrl !== undefined
      ? { remixedFromProjectUrl: manifest.sourceProjectUrl }
      : {}),
    sourceEngineId: manifest.sourceEngineId,
    sourceArtifactDigestHex: manifest.artifactDigestHex,
    importedAt: importedAtIso,
    importedFileCount: manifest.fileCount,
    importedTotalBytes: manifest.totalBytes,
  };
}

export function validateRemixAttributionRecord(
  raw: unknown,
  originConfig?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): ValidationResult<CloudRemixAttributionRecord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix attribution record must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return validationFail("REMIX_BUNDLE_INVALID", "Remix attribution schemaVersion must be 1");
  }
  if (typeof obj.remixedFromReleaseId !== "string" || !isValidReleaseId(obj.remixedFromReleaseId)) {
    return validationFail("REMIX_BUNDLE_INVALID", "remixedFromReleaseId must be a valid releaseId");
  }
  if (
    typeof obj.remixedFromTitle !== "string" ||
    obj.remixedFromTitle.trim().length < CLOUD_LIMITS.minTitleLength ||
    obj.remixedFromTitle.trim().length > CLOUD_LIMITS.maxTitleLength ||
    CONTROL_CHAR_RE.test(obj.remixedFromTitle)
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "remixedFromTitle is invalid");
  }
  if (
    typeof obj.remixedFromAuthorHandle !== "string" ||
    obj.remixedFromAuthorHandle.trim().length === 0 ||
    CONTROL_CHAR_RE.test(obj.remixedFromAuthorHandle)
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "remixedFromAuthorHandle is invalid");
  }
  if (
    typeof obj.remixedFromAuthorDisplayName !== "string" ||
    obj.remixedFromAuthorDisplayName.trim().length === 0 ||
    CONTROL_CHAR_RE.test(obj.remixedFromAuthorDisplayName)
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "remixedFromAuthorDisplayName is invalid");
  }
  if (!isSourcePlayUrl(obj.remixedFromPlayUrl, obj.remixedFromReleaseId, obj.remixedFromProjectSlug, originConfig)) {
    return validationFail("REMIX_BUNDLE_INVALID", "remixedFromPlayUrl is invalid");
  }
  if (
    typeof obj.sourceEngineId !== "string" ||
    !(CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(obj.sourceEngineId)
  ) {
    return validationFail("UNSUPPORTED_ENGINE", "Invalid sourceEngineId in Remix attribution");
  }
  if (!isValidSha256Hex(obj.sourceArtifactDigestHex)) {
    return validationFail("REMIX_BUNDLE_INVALID", "sourceArtifactDigestHex is invalid");
  }
  if (typeof obj.importedAt !== "string" || Number.isNaN(Date.parse(obj.importedAt))) {
    return validationFail("REMIX_BUNDLE_INVALID", "importedAt must be an ISO timestamp");
  }
  if (
    typeof obj.importedFileCount !== "number" ||
    !Number.isInteger(obj.importedFileCount) ||
    obj.importedFileCount <= 0 ||
    obj.importedFileCount > CLOUD_REMIX_LIMITS.maxFilesPerRemix
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "importedFileCount is invalid");
  }
  if (
    typeof obj.importedTotalBytes !== "number" ||
    !Number.isSafeInteger(obj.importedTotalBytes) ||
    obj.importedTotalBytes <= 0 ||
    obj.importedTotalBytes > CLOUD_REMIX_LIMITS.maxTotalBytes
  ) {
    return validationFail("REMIX_BUNDLE_INVALID", "importedTotalBytes is invalid");
  }

  let remixedFromProjectSlug: string | undefined;
  if (obj.remixedFromProjectSlug !== undefined) {
    if (typeof obj.remixedFromProjectSlug !== "string" || !isValidProjectSlug(obj.remixedFromProjectSlug)) {
      return validationFail("REMIX_BUNDLE_INVALID", "remixedFromProjectSlug is invalid");
    }
    remixedFromProjectSlug = obj.remixedFromProjectSlug;
  }

  let remixedFromProjectUrl: string | undefined;
  if (obj.remixedFromProjectUrl !== undefined) {
    if (
      typeof obj.remixedFromProjectUrl !== "string" ||
      !isAllowedCloudProjectUrl(obj.remixedFromProjectUrl, originConfig, remixedFromProjectSlug)
    ) {
      return validationFail("REMIX_BUNDLE_INVALID", "remixedFromProjectUrl is invalid");
    }
    remixedFromProjectUrl = obj.remixedFromProjectUrl;
  }

  return validationOk({
    schemaVersion: 1,
    remixedFromReleaseId: obj.remixedFromReleaseId,
    remixedFromTitle: obj.remixedFromTitle.trim(),
    remixedFromAuthorHandle: obj.remixedFromAuthorHandle.trim(),
    remixedFromAuthorDisplayName: obj.remixedFromAuthorDisplayName.trim(),
    remixedFromPlayUrl: obj.remixedFromPlayUrl,
    ...(remixedFromProjectSlug !== undefined ? { remixedFromProjectSlug } : {}),
    ...(remixedFromProjectUrl !== undefined ? { remixedFromProjectUrl } : {}),
    sourceEngineId: obj.sourceEngineId as CloudSupportedEngineId,
    sourceArtifactDigestHex: obj.sourceArtifactDigestHex,
    importedAt: obj.importedAt,
    importedFileCount: obj.importedFileCount,
    importedTotalBytes: obj.importedTotalBytes,
  });
}
