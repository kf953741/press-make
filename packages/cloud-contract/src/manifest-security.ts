/**
 * Publish Manifest, relative POSIX path safety, extension/MIME allowlist,
 * private/secret filename blocker, secret content scanner, and safe raster cover validator.
 *
 * Pure TypeScript, zero `node:*` imports, shared identically by:
 * - Worker 2A (Cloudflare Worker upload intake & commit gate)
 * - Worker 2B (Desktop/StudioHost pre-upload scan & streaming manifest builder)
 * - Worker 2C (Workbench preflight UX & error display)
 */

import {
  CLOUD_COVER_CAPTURE_SPEC,
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
} from "./constants.js";
import { validationFail, validationOk, type ValidationResult } from "./errors.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._@-]+$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Strict Phase 1 extension -> canonical MIME allowlist for standard-static 2D/3D web games.
 * Explicitly excludes executable binaries, archives, sourcemaps, Godot `.pck`, and key files.
 */
export const CLOUD_ALLOWED_EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ktx2": "image/ktx2",
  ".svg": "image/svg+xml",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".u8z": "application/octet-stream",
  ".hdr": "application/octet-stream",
  ".exr": "application/octet-stream",
};

export const CLOUD_COVER_MIME_TO_EXTENSION = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
} as const;

export type CloudCoverMimeType = keyof typeof CLOUD_COVER_MIME_TO_EXTENSION;
export type CloudCoverExtension = (typeof CLOUD_COVER_MIME_TO_EXTENSION)[CloudCoverMimeType];

const SCANNABLE_TEXT_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".txt",
  ".svg",
  ".gltf",
]);

const BLOCKED_SECRET_FILENAMES = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
  "credentials.json",
  "credentials.enc.json",
  "service-account.json",
  "service_account.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secret.txt",
  "private.key",
  "privatekey",
  "kubeconfig",
  "wrangler.toml",
  "terraform.tfstate",
  "terraform.tfvars",
  "npmrc",
  "pypirc",
  "netrc",
  "htpasswd",
]);

const BLOCKED_SECRET_EXTENSIONS = new Set([
  ".env",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".ovpn",
  ".ppk",
  ".gpg",
  ".asc",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".map",
]);

export interface CloudPublishManifestFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly contentType: string;
}

export interface CloudPublishManifest {
  readonly schemaVersion: 1;
  readonly engineId: CloudSupportedEngineId;
  readonly servingProfile: CloudSupportedServingProfile;
  readonly entry: string;
  readonly artifactDigestHex: string;
  readonly files: readonly CloudPublishManifestFile[];
  readonly totalBytes: number;
}

export interface ManifestValidationLimits {
  readonly maxTotalBytes?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxFilesPerRelease?: number;
}

export interface CloudSecretFinding {
  readonly ruleId: string;
  readonly description: string;
  readonly path?: string;
  readonly snippetRedacted: string;
}

export interface ValidatedCoverImage {
  readonly mimeType: CloudCoverMimeType;
  readonly extension: CloudCoverExtension;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export interface CoverValidationLimits {
  readonly maxBytes?: number;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
}

export interface CloudCoverQualityAssessment {
  readonly isWidescreen16x9: boolean;
  readonly isHdSocialReady: boolean;
  readonly meetsOgRecommendedSize: boolean;
  readonly isPreferredFormat: boolean;
  readonly aspectRatio: number;
  readonly warnings: readonly string[];
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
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

/**
 * Checks whether a relative POSIX path corresponds to a dotfile, environment secret,
 * private key, credential dump, database, or sourcemap that must NEVER be uploaded.
 */
export function detectBlockedSecretFilePath(
  relPath: string,
): { readonly blocked: true; readonly reason: string } | { readonly blocked: false } {
  const segments = relPath.split("/");
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (/^\.env(?:\.|$)/i.test(lower)) {
      return { blocked: true, reason: `Environment secret file blocked: ${segment}` };
    }
    if (lower.startsWith(".")) {
      return { blocked: true, reason: `Dotfile or hidden directory blocked: ${segment}` };
    }
    if (BLOCKED_SECRET_FILENAMES.has(lower)) {
      return { blocked: true, reason: `Sensitive credential filename blocked: ${segment}` };
    }
    if (/^env(?:\.(?:local|prod|production|dev|development|staging))?$/i.test(lower)) {
      return { blocked: true, reason: `Environment config filename blocked: ${segment}` };
    }
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  for (const ext of BLOCKED_SECRET_EXTENSIONS) {
    if (base.endsWith(ext)) {
      return { blocked: true, reason: `Sensitive file extension "${ext}" blocked: ${relPath}` };
    }
  }
  return { blocked: false };
}

/**
 * Validates a relative POSIX artifact path for strict 1:1 URL identity and cross-platform safety.
 */
export function validateSafeRelativeArtifactPath(relPath: unknown): ValidationResult<string> {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return validationFail("PATH_UNSAFE", "Artifact file path must be a non-empty string");
  }
  if (relPath.length > CLOUD_LIMITS.maxPathLength) {
    return validationFail(
      "PATH_UNSAFE",
      `Artifact file path exceeds maximum length (${CLOUD_LIMITS.maxPathLength}): ${relPath.slice(0, 64)}`,
    );
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    return validationFail("PATH_UNSAFE", `Artifact path contains forbidden characters: ${relPath}`);
  }
  if (relPath.startsWith("/") || relPath.endsWith("/")) {
    return validationFail("PATH_UNSAFE", `Artifact path must be relative without leading/trailing slash: ${relPath}`);
  }
  if (relPath.includes("%") || relPath.includes("?") || relPath.includes("#")) {
    return validationFail(
      "PATH_UNSAFE",
      `Percent-encoding, query, or fragment characters are forbidden in artifact path: ${relPath}`,
    );
  }
  if (relPath === "api/v1" || relPath.startsWith("api/v1/")) {
    return validationFail("PATH_UNSAFE", "Artifact paths cannot use the reserved API namespace");
  }

  const segments = relPath.split("/");
  if (segments.length > CLOUD_LIMITS.maxPathDepth) {
    return validationFail(
      "PATH_UNSAFE",
      `Artifact path depth (${segments.length}) exceeds maximum (${CLOUD_LIMITS.maxPathDepth}): ${relPath}`,
    );
  }

  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg)) {
      return validationFail("PATH_UNSAFE", `Invalid or unsafe path segment "${seg}" in ${relPath}`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      return validationFail("PATH_UNSAFE", `Trailing dot or space forbidden in path segment "${seg}"`);
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      return validationFail("PATH_UNSAFE", `Windows reserved device name forbidden in path segment "${seg}"`);
    }
  }

  const secretCheck = detectBlockedSecretFilePath(relPath);
  if (secretCheck.blocked) {
    return validationFail("SECRET_FILE_BLOCKED", secretCheck.reason, { path: relPath });
  }

  const resolved = new URL(relPath, "https://artifact.invalid/");
  if (resolved.pathname !== `/${relPath}` || resolved.search !== "" || resolved.hash !== "") {
    return validationFail("PATH_UNSAFE", `Artifact path changes under URL normalization: ${relPath}`);
  }

  return validationOk(relPath);
}

export function inferAllowedCloudContentType(
  relPath: string,
): ValidationResult<{ readonly extension: string; readonly contentType: string }> {
  const ext = getLowercaseExtension(relPath);
  if (!ext) {
    return validationFail("EXTENSION_NOT_ALLOWED", `File is missing an allowed extension: ${relPath}`, {
      path: relPath,
    });
  }
  const contentType = CLOUD_ALLOWED_EXTENSION_MIME_MAP[ext];
  if (!contentType) {
    return validationFail("EXTENSION_NOT_ALLOWED", `File extension "${ext}" is not allowed: ${relPath}`, {
      path: relPath,
      extension: ext,
    });
  }
  return validationOk({ extension: ext, contentType });
}

export function isAllowedContentTypeForPath(relPath: string, providedContentType: string): boolean {
  const expected = inferAllowedCloudContentType(relPath);
  if (!expected.ok) return false;
  const expectedBase = normalizeMimeBase(expected.value.contentType);
  const providedBase = normalizeMimeBase(providedContentType);
  if (expectedBase === providedBase) return true;
  // Accept legacy `application/javascript` as an input alias for `.js`/`.mjs`, though server serves canonical `text/javascript; charset=utf-8`.
  if (expectedBase === "text/javascript" && providedBase === "application/javascript") return true;
  return false;
}

export function isScannableTextPath(relPath: string): boolean {
  return SCANNABLE_TEXT_EXTENSIONS.has(getLowercaseExtension(relPath));
}

interface SecretScanRule {
  readonly ruleId: string;
  readonly description: string;
  readonly pattern: RegExp;
}

const SECRET_SCAN_RULES: readonly SecretScanRule[] = [
  {
    ruleId: "private_key_block",
    description: "Embedded PEM/OpenSSH private key block detected",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    ruleId: "github_token",
    description: "GitHub personal/OAuth/fine-grained access token detected",
    pattern: /\b(?:gh[pous]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    ruleId: "openai_key",
    description: "OpenAI API key detected",
    pattern: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    ruleId: "anthropic_key",
    description: "Anthropic API key detected",
    pattern: /\bsk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    ruleId: "stripe_live_key",
    description: "Stripe live secret key detected",
    pattern: /\bsk_live_[0-9A-Za-z]{24,}\b/g,
  },
  {
    ruleId: "google_api_key",
    description: "Google / Gemini API key detected",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    ruleId: "aws_access_key_id",
    description: "AWS Access Key ID detected",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    ruleId: "slack_token",
    description: "Slack API token detected",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    ruleId: "resend_api_key",
    description: "Resend API key detected",
    pattern: /\bre_(?=[A-Za-z0-9_]{24,}\b)(?=[A-Za-z0-9_]*[0-9])[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/g,
  },
  {
    ruleId: "named_env_secret_assignment",
    description: "Hardcoded provider secret or API key assignment detected",
    pattern:
      /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|R2_SECRET_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_CLIENT_SECRET|RESEND_API_KEY|TURNSTILE_SECRET_KEY|ELEVENLABS_API_KEY)\s*[:=]\s*["'][A-Za-z0-9._~+/=-]{12,}["']/g,
  },
];

function redactMatch(matched: string): string {
  if (matched.length <= 10) return "[REDACTED]";
  return `${matched.slice(0, 4)}...${matched.slice(-3)} (${matched.length} chars)`;
}

/**
 * Scans UTF-8 artifact text (JS, HTML, JSON, CSS, SVG) for leaked secrets/private keys.
 * Returned findings strictly redact secret values so error messages never leak credentials.
 */
export function scanTextForSecrets(text: string, relPath?: string): CloudSecretFinding[] {
  if (!text) return [];
  const findings: CloudSecretFinding[] = [];
  for (const rule of SECRET_SCAN_RULES) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(text);
    if (match) {
      findings.push({
        ruleId: rule.ruleId,
        description: rule.description,
        ...(relPath !== undefined ? { path: relPath } : {}),
        snippetRedacted: redactMatch(match[0]),
      });
    }
  }
  return findings;
}

/**
 * Determines whether a validated manifest needs `'wasm-unsafe-eval'` in its sandbox CSP.
 * `three-3d` bundles Three's `MeshoptDecoder` (inline WASM), and any explicit `.wasm` file also requires it.
 */
export function manifestRequiresWasmEval(
  manifest: Pick<CloudPublishManifest, "engineId" | "files">,
): boolean {
  if (manifest.engineId === "three-3d") return true;
  return manifest.files.some((file) => file.path.toLowerCase().endsWith(".wasm"));
}

/**
 * Pure runtime validator for `CloudPublishManifest`.
 * Enforces supported Phase 1 engines/profiles, file count/size limits, path safety,
 * secret filename blocking, MIME/extension allowlist, route collision prevention, and byte totals.
 */
export function validatePublishManifest(
  raw: unknown,
  limits: ManifestValidationLimits = {},
): ValidationResult<CloudPublishManifest> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return validationFail("MANIFEST_INVALID", "Publish manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return validationFail("MANIFEST_INVALID", "Publish manifest schemaVersion must be 1");
  }

  if (
    typeof obj.engineId !== "string" ||
    !(CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(obj.engineId)
  ) {
    return validationFail(
      "UNSUPPORTED_ENGINE",
      `Unsupported engineId "${String(obj.engineId)}"; Phase 1 supports only ${CLOUD_PHASE1_SUPPORTED_ENGINES.join(", ")}`,
      { engineId: obj.engineId },
    );
  }
  const engineId = obj.engineId as CloudSupportedEngineId;

  if (
    typeof obj.servingProfile !== "string" ||
    !(CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES as readonly string[]).includes(obj.servingProfile)
  ) {
    return validationFail(
      "UNSUPPORTED_SERVING_PROFILE",
      `Unsupported servingProfile "${String(obj.servingProfile)}"; Phase 1 supports only ${CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES.join(", ")}`,
      { servingProfile: obj.servingProfile },
    );
  }
  const servingProfile = obj.servingProfile as CloudSupportedServingProfile;

  const entryCheck = validateSafeRelativeArtifactPath(obj.entry);
  if (!entryCheck.ok) {
    return entryCheck;
  }
  const entry = entryCheck.value;
  if (!entry.toLowerCase().endsWith(".html")) {
    return validationFail("MISSING_ENTRY_FILE", `Manifest entry must be an .html file: ${entry}`);
  }

  if (!isValidSha256Hex(obj.artifactDigestHex)) {
    return validationFail("MANIFEST_INVALID", "artifactDigestHex must be a 64-character lowercase SHA-256 hex digest");
  }

  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    return validationFail("MANIFEST_INVALID", "Manifest files[] must be a non-empty array");
  }

  const maxFiles = limits.maxFilesPerRelease ?? CLOUD_LIMITS.maxFilesPerRelease;
  const maxSingleFileBytes = limits.maxSingleFileBytes ?? CLOUD_LIMITS.maxSingleFileBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? CLOUD_LIMITS.maxTotalBytes;

  if (obj.files.length > maxFiles) {
    return validationFail(
      "TOO_MANY_FILES",
      `Release contains ${obj.files.length} files, exceeding limit of ${maxFiles}`,
      { fileCount: obj.files.length, maxFiles },
    );
  }

  const seenPaths = new Set<string>();
  const seenLowerPaths = new Set<string>();
  const validatedFiles: CloudPublishManifestFile[] = [];
  let sumBytes = 0;
  let hasEntry = false;

  for (const item of obj.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return validationFail("MANIFEST_INVALID", "Every manifest file entry must be an object");
    }
    const f = item as Record<string, unknown>;
    const pathCheck = validateSafeRelativeArtifactPath(f.path);
    if (!pathCheck.ok) return pathCheck;
    const relPath = pathCheck.value;

    if (seenPaths.has(relPath)) {
      return validationFail("MANIFEST_INVALID", `Duplicate file path in manifest: ${relPath}`);
    }
    const lowerPath = relPath.toLowerCase();
    if (seenLowerPaths.has(lowerPath)) {
      return validationFail("MANIFEST_INVALID", `Case-insensitive file route collision in manifest: ${relPath}`);
    }
    seenPaths.add(relPath);
    seenLowerPaths.add(lowerPath);

    const extCheck = inferAllowedCloudContentType(relPath);
    if (!extCheck.ok) return extCheck;

    if (typeof f.contentType !== "string" || !isAllowedContentTypeForPath(relPath, f.contentType)) {
      return validationFail(
        "MIME_NOT_ALLOWED",
        `Content-Type "${String(f.contentType)}" does not match allowed MIME "${extCheck.value.contentType}" for ${relPath}`,
        { path: relPath, contentType: f.contentType, expected: extCheck.value.contentType },
      );
    }

    if (typeof f.bytes !== "number" || !Number.isSafeInteger(f.bytes) || f.bytes < 0) {
      return validationFail("MANIFEST_INVALID", `Invalid file byte size for ${relPath}`);
    }
    if (f.bytes > maxSingleFileBytes) {
      return validationFail(
        "FILE_TOO_LARGE",
        `File "${relPath}" (${f.bytes} bytes) exceeds per-file limit (${maxSingleFileBytes} bytes)`,
        { path: relPath, bytes: f.bytes, maxSingleFileBytes },
      );
    }

    if (!isValidSha256Hex(f.sha256Hex)) {
      return validationFail("MANIFEST_INVALID", `Invalid sha256Hex for ${relPath}`);
    }

    sumBytes += f.bytes;
    if (!Number.isSafeInteger(sumBytes) || sumBytes > maxTotalBytes) {
      return validationFail(
        "BUNDLE_TOO_LARGE",
        `Release total size exceeds limit (${maxTotalBytes} bytes)`,
        { totalBytes: sumBytes, maxTotalBytes },
      );
    }

    if (relPath === entry) {
      if (f.bytes <= 0) {
        return validationFail("MISSING_ENTRY_FILE", `Entry file "${entry}" cannot be empty`);
      }
      hasEntry = true;
    }

    validatedFiles.push({
      path: relPath,
      bytes: f.bytes,
      sha256Hex: f.sha256Hex,
      // Canonicalize served Content-Type strictly from extension map.
      contentType: extCheck.value.contentType,
    });
  }

  if (!hasEntry) {
    return validationFail("MISSING_ENTRY_FILE", `Required entry file "${entry}" is missing from files[]`);
  }

  if (typeof obj.totalBytes !== "number" || !Number.isSafeInteger(obj.totalBytes) || obj.totalBytes !== sumBytes) {
    return validationFail(
      "MANIFEST_INVALID",
      `Manifest totalBytes (${String(obj.totalBytes)}) does not match sum of file bytes (${sumBytes})`,
    );
  }
  if (sumBytes <= 0) {
    return validationFail("MANIFEST_INVALID", "Release bundle cannot be empty");
  }

  return validationOk({
    schemaVersion: 1,
    engineId,
    servingProfile,
    entry,
    artifactDigestHex: obj.artifactDigestHex,
    files: validatedFiles,
    totalBytes: sumBytes,
  });
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const ihdrLen = readUint32BE(bytes, 8);
  if (
    ihdrLen !== 13 ||
    bytes[12] !== 0x49 || // I
    bytes[13] !== 0x48 || // H
    bytes[14] !== 0x44 || // D
    bytes[15] !== 0x52 // R
  ) {
    return null;
  }
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;
    // Standalone markers without length field (TEM, RST0..RST7, SOI, EOI)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) return null;
      continue;
    }
    if (offset + 2 > bytes.byteLength) return null;
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return null;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7 || offset + 7 > bytes.byteLength) return null;
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segmentLength;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30) return null;
  if (
    bytes[0] !== 0x52 || // R
    bytes[1] !== 0x49 || // I
    bytes[2] !== 0x46 || // F
    bytes[3] !== 0x46 || // F
    bytes[8] !== 0x57 || // W
    bytes[9] !== 0x45 || // E
    bytes[10] !== 0x42 || // B
    bytes[11] !== 0x50 // P
  ) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X") {
    const width = readUint24LE(bytes, 24) + 1;
    const height = readUint24LE(bytes, 27) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 ") {
    // Keyframe start code 9D 01 2A at byte 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = readUint16LE(bytes, 26) & 0x3fff;
    const height = readUint16LE(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    const height = (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Server- and client-side safe raster cover image validator.
 * Inspects exact binary magic bytes + header dimensions (PNG / JPEG / WebP ONLY);
 * strictly rejects SVG, HTML, GIF, corrupt payloads, and out-of-range dimensions.
 */
export function validateCoverImageBytes(
  bytes: Uint8Array,
  limits: CoverValidationLimits = {},
): ValidationResult<ValidatedCoverImage> {
  const maxBytes = limits.maxBytes ?? CLOUD_LIMITS.maxCoverBytes;
  const minWidth = limits.minWidth ?? CLOUD_LIMITS.minCoverWidth;
  const minHeight = limits.minHeight ?? CLOUD_LIMITS.minCoverHeight;
  const maxWidth = limits.maxWidth ?? CLOUD_LIMITS.maxCoverWidth;
  const maxHeight = limits.maxHeight ?? CLOUD_LIMITS.maxCoverHeight;

  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return validationFail("COVER_INVALID", "Cover image payload is empty");
  }
  if (bytes.byteLength > maxBytes) {
    return validationFail(
      "COVER_INVALID",
      `Cover image (${bytes.byteLength} bytes) exceeds maximum (${maxBytes} bytes)`,
      { bytes: bytes.byteLength, maxBytes },
    );
  }

  let mimeType: CloudCoverMimeType | null = null;
  let dims: { width: number; height: number } | null = null;

  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    mimeType = "image/png";
    dims = parsePngDimensions(bytes);
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    mimeType = "image/jpeg";
    dims = parseJpegDimensions(bytes);
  } else if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    mimeType = "image/webp";
    dims = parseWebpDimensions(bytes);
  }

  if (!mimeType || !dims) {
    return validationFail(
      "COVER_INVALID",
      "Cover image must be a valid PNG, JPEG, or WebP raster image",
    );
  }

  if (
    dims.width < minWidth ||
    dims.height < minHeight ||
    dims.width > maxWidth ||
    dims.height > maxHeight
  ) {
    return validationFail(
      "COVER_INVALID",
      `Cover image dimensions (${dims.width}x${dims.height}) must be within ${minWidth}x${minHeight}..${maxWidth}x${maxHeight}`,
      { width: dims.width, height: dims.height },
    );
  }

  return validationOk({
    mimeType,
    extension: CLOUD_COVER_MIME_TO_EXTENSION[mimeType],
    width: dims.width,
    height: dims.height,
    bytes: bytes.byteLength,
  });
}

/**
 * Pure advisory quality check for Phase 2 HD 16:9 covers (up to 1280x720 WebP/PNG).
 * Strictly non-blocking: any cover passing `validateCoverImageBytes()` remains publishable
 * for full backward compatibility with Phase 1 and `inspectAndValidateCoverFile()`.
 */
export function assessCoverForCloudPublish(
  cover: ValidatedCoverImage,
): CloudCoverQualityAssessment {
  const aspectRatio = cover.width / cover.height;
  const isWidescreen16x9 =
    Math.abs(aspectRatio - CLOUD_COVER_CAPTURE_SPEC.aspectRatio) <=
    CLOUD_COVER_CAPTURE_SPEC.aspectRatioTolerance;
  const isHdSocialReady =
    cover.width >= CLOUD_COVER_CAPTURE_SPEC.recommendedMinWidth &&
    cover.height >= CLOUD_COVER_CAPTURE_SPEC.recommendedMinHeight;
  const meetsOgRecommendedSize =
    cover.width >= CLOUD_COVER_CAPTURE_SPEC.ogIdealWidth &&
    cover.height >= CLOUD_COVER_CAPTURE_SPEC.ogIdealHeight;
  const isPreferredFormat = (
    CLOUD_COVER_CAPTURE_SPEC.preferredFormats as readonly string[]
  ).includes(cover.mimeType);

  const warnings: string[] = [];
  if (!isWidescreen16x9) {
    warnings.push(
      `Cover aspect ratio (${cover.width}x${cover.height}) is not 16:9; 1280x720 is recommended for gallery and social cards.`,
    );
  }
  if (!isHdSocialReady) {
    warnings.push(
      `Cover resolution (${cover.width}x${cover.height}) is below recommended 640x360 HD minimum (1280x720 ideal).`,
    );
  }

  return {
    isWidescreen16x9,
    isHdSocialReady,
    meetsOgRecommendedSize,
    isPreferredFormat,
    aspectRatio,
    warnings,
  };
}
